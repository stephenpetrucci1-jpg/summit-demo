/**
 * Backend endpoints used by our own iframe pages:
 *   POST /api/payments/session — payment.html creates a Wallid hosted-checkout
 *                                session; customer pays on Wallid's page
 *   GET  /api/payments/status  — payment.html polls until the payment is final
 *   POST /api/credentials      — custom-page.html saves Wallid credentials
 *   GET  /api/credentials/:loc — custom-page.html shows what's configured
 *   POST /api/sso/decrypt      — custom-page.html resolves the HighLevel user
 *                                context (locationId) from the SSO payload
 */

const crypto = require('crypto');
const express = require('express');
const config = require('../config');
const store = require('../store');
const processor = require('../processor');
const highlevel = require('../highlevel');
const { syncChargeStatus } = require('../chargeSync');

const router = express.Router();

/* ------------------------------------------------------------------ */
/* Hosted-checkout session from the payments iframe                     */
/* ------------------------------------------------------------------ */

/**
 * Wallid requires ≥1 line item with ALL of name/category/price_minor/
 * image_url/product_url. HighLevel's productDetails don't reliably carry
 * images or product URLs, so we send one aggregate line item for the order
 * total — sums always match and required fields are satisfied.
 */
function buildItems(productDetails, amount, currency, fallbackName) {
  const names = Array.isArray(productDetails)
    ? productDetails.map((p) => p && (p.name || p.title)).filter(Boolean)
    : [];
  return [
    {
      name: (names.join(', ') || fallbackName).slice(0, 200),
      category: 'HighLevel Order',
      price_minor: processor.toMinorUnits(amount, currency),
      image_url: config.provider.imageUrl || `${config.baseUrl}/logo.png`,
      product_url: config.baseUrl,
    },
  ];
}

router.post('/api/payments/session', async (req, res) => {
  const { publishableKey, transactionId, orderId, subscriptionId, amount, currency, contact, productDetails } =
    req.body || {};

  const auth = store.resolveIntegrationKey(publishableKey);
  if (!auth) {
    return res.status(401).json({ success: false, error: 'Unknown publishableKey' });
  }
  const { locationId, mode } = auth;
  const ctx = processor.buildContext(locationId, mode);

  console.log(
    `[payments] session request location=${locationId} mode=${mode} amount=${amount} ${currency} transactionId=${transactionId}`
  );

  try {
    // Wallid order_id must be unique per merchant; a retry of the same HL
    // transaction (e.g. after an expired session) needs a fresh order_id.
    const wallidOrderId = `${transactionId || orderId || 'ghl'}-${crypto.randomBytes(3).toString('hex')}`;

    const result = await processor.charge(ctx, {
      amount,
      currency,
      orderId: wallidOrderId,
      transactionId,
      description: orderId ? `HighLevel order ${orderId}` : `HighLevel transaction ${transactionId}`,
      customerEmail: contact && contact.email,
      contactId: contact && (contact.id || contact.contactId),
      items: buildItems(productDetails, amount, currency, orderId ? `Order ${orderId}` : 'HighLevel payment'),
      successUrl: `${config.baseUrl}/payment/return?outcome=success`,
      failUrl: `${config.baseUrl}/payment/return?outcome=fail`,
    });

    if (!result.ok) {
      console.warn(`[payments] session creation FAILED: ${result.error}`);
      return res.json({ success: false, error: result.error || 'Could not start payment' });
    }

    store.recordCharge({
      chargeId: result.chargeId, // Wallid api_payment_id
      orderId: wallidOrderId,
      transactionId,
      subscriptionId,
      locationId,
      mode,
      amount,
      currency,
      status: result.status, // 'pending' until webhook/poll says otherwise
      chargedAt: result.chargedAt,
      paymentLink: result.paymentLink,
      refunds: [],
    });

    return res.json({
      success: true,
      chargeId: result.chargeId,
      paymentLink: result.paymentLink,
      expiresAt: result.expiresAt,
    });
  } catch (err) {
    console.error('[payments] session threw:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/api/payments/status', async (req, res) => {
  const { publishableKey, chargeId } = req.query;
  const auth = store.resolveIntegrationKey(publishableKey);
  if (!auth) return res.status(401).json({ success: false, error: 'Unknown publishableKey' });

  const charge = store.getCharge({ chargeId });
  if (!charge || charge.locationId !== auth.locationId) {
    return res.status(404).json({ success: false, error: 'Unknown charge' });
  }

  // Webhook is the primary signal; polling Wallid here is the recommended
  // fallback so a missed webhook can't strand the customer.
  await syncChargeStatus(charge);

  return res.json({
    success: true,
    chargeId: charge.chargeId,
    status: charge.status, // 'pending' | 'succeeded' | 'failed'
    ...(charge.failureReason ? { reason: charge.failureReason } : {}),
  });
});

/* ------------------------------------------------------------------ */
/* Credentials from the custom page                                     */
/* ------------------------------------------------------------------ */

router.post('/api/credentials', async (req, res) => {
  const { locationId, mode, keyId, keySecret, webhookSecret } = req.body || {};
  if (!locationId || !mode || !keyId || !keySecret) {
    return res
      .status(400)
      .json({ success: false, error: 'locationId, mode, keyId and keySecret are required' });
  }
  if (!['test', 'live'].includes(mode)) {
    return res.status(400).json({ success: false, error: "mode must be 'test' or 'live'" });
  }

  // Save, then validate against Wallid before wiring HighLevel up.
  store.saveProcessorCredentials(locationId, {
    mode, // active mode toggle
    [mode]: { keyId, keySecret, webhookSecret: webhookSecret || '' },
  });

  const ctx = processor.buildContext(locationId, mode);
  const check = await processor.authenticate(ctx);
  if (!check.ok) {
    return res.status(400).json({ success: false, error: `Wallid rejected credentials: ${check.error}` });
  }

  // Make sure the provider is registered and our integration keys are
  // connected on the location (both calls are idempotent).
  let hlStatus = 'connected';
  try {
    await highlevel.registerProvider(locationId);
    await highlevel.connectProviderConfig(locationId);
  } catch (err) {
    hlStatus = `HighLevel connect failed: ${err.message}`;
    console.error('[credentials]', hlStatus);
  }

  console.log(`[credentials] saved ${mode} credentials for location=${locationId}; ${hlStatus}`);
  return res.json({
    success: hlStatus === 'connected',
    mode,
    highlevel: hlStatus,
  });
});

router.get('/api/credentials/:locationId', (req, res) => {
  const creds = store.getProcessorCredentials(req.params.locationId);
  if (!creds) return res.json({ configured: false });
  // Never send stored secrets back to the browser — only their shape.
  const mask = (c) =>
    c && c.keyId
      ? { keyIdLast4: c.keyId.slice(-4), hasWebhookSecret: Boolean(c.webhookSecret) }
      : null;
  res.json({
    configured: true,
    mode: creds.mode || config.processor.defaultMode,
    test: mask(creds.test),
    live: mask(creds.live),
  });
});

/* ------------------------------------------------------------------ */
/* HighLevel custom-page SSO decrypt                                    */
/* ------------------------------------------------------------------ */

/**
 * HighLevel custom pages get the user context as an AES-encrypted blob
 * (CryptoJS.AES with the app's shared SSO key). This decrypts it the
 * OpenSSL-compatible way: "Salted__" + salt + ciphertext, key derived via
 * EVP_BytesToKey(MD5).
 */
function decryptSsoPayload(encrypted, key) {
  const data = Buffer.from(encrypted, 'base64');
  if (data.subarray(0, 8).toString('latin1') !== 'Salted__') {
    throw new Error('Unexpected SSO payload format');
  }
  const salt = data.subarray(8, 16);
  const ciphertext = data.subarray(16);
  let derived = Buffer.alloc(0);
  let block = Buffer.alloc(0);
  while (derived.length < 48) {
    block = crypto.createHash('md5').update(Buffer.concat([block, Buffer.from(key), salt])).digest();
    derived = Buffer.concat([derived, block]);
  }
  const decipher = crypto.createDecipheriv('aes-256-cbc', derived.subarray(0, 32), derived.subarray(32, 48));
  const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  return JSON.parse(plain);
}

router.post('/api/sso/decrypt', (req, res) => {
  const { payload } = req.body || {};
  if (!config.highlevel.ssoKey) {
    return res.status(501).json({ success: false, error: 'GHL_SSO_KEY not configured' });
  }
  if (!payload) {
    return res.status(400).json({ success: false, error: 'payload is required' });
  }
  try {
    const user = decryptSsoPayload(payload, config.highlevel.ssoKey);
    res.json({ success: true, locationId: user.activeLocation, user });
  } catch (err) {
    res.status(400).json({ success: false, error: `SSO decrypt failed: ${err.message}` });
  }
});

module.exports = router;
