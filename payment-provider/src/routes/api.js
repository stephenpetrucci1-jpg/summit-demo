/**
 * Backend endpoints used by our own iframe pages:
 *   POST /api/payments/charge — payment.html submits card details here
 *   POST /api/credentials     — custom-page.html saves processor credentials
 *   POST /api/sso/decrypt     — custom-page.html resolves the HighLevel user
 *                               context (locationId) from the SSO payload
 */

const crypto = require('crypto');
const express = require('express');
const config = require('../config');
const store = require('../store');
const processor = require('../processor');
const highlevel = require('../highlevel');

const router = express.Router();

/* ------------------------------------------------------------------ */
/* Charge from the payments iframe                                      */
/* ------------------------------------------------------------------ */

router.post('/api/payments/charge', async (req, res) => {
  const { publishableKey, transactionId, orderId, subscriptionId, amount, currency, contactId, card } =
    req.body || {};

  const auth = store.resolveIntegrationKey(publishableKey);
  if (!auth) {
    return res.status(401).json({ success: false, error: 'Unknown publishableKey' });
  }
  const { locationId, mode } = auth;
  const ctx = processor.buildContext(locationId, mode);

  console.log(
    `[payments] charge request location=${locationId} mode=${mode} amount=${amount} ${currency} transactionId=${transactionId}`
  );

  try {
    const result = await processor.charge(ctx, {
      amount,
      currency,
      card,
      contactId,
      transactionId,
      description: orderId ? `Order ${orderId}` : undefined,
    });

    if (!result.ok) {
      console.warn(`[payments] charge FAILED: ${result.error}`);
      return res.json({ success: false, error: result.error || 'Payment failed' });
    }

    const charge = store.recordCharge({
      chargeId: result.chargeId,
      transactionId,
      subscriptionId,
      locationId,
      mode,
      amount,
      currency,
      status: result.status,
      chargedAt: result.chargedAt,
      refunds: [],
    });

    // HighLevel confirms via the queryUrl `verify` op after the iframe posts
    // success, so the webhook here is belt-and-braces (and covers flows where
    // verify isn't called, e.g. delayed capture).
    highlevel.webhooks.paymentCaptured(locationId, charge).catch((e) =>
      console.error('[payments] captured webhook failed:', e.message)
    );

    return res.json({ success: true, chargeId: charge.chargeId });
  } catch (err) {
    console.error('[payments] charge threw:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

/* ------------------------------------------------------------------ */
/* Credentials from the custom page                                     */
/* ------------------------------------------------------------------ */

router.post('/api/credentials', async (req, res) => {
  const { locationId, mode, apiKey, merchantId } = req.body || {};
  if (!locationId || !mode || !apiKey) {
    return res.status(400).json({ success: false, error: 'locationId, mode and apiKey are required' });
  }
  if (!['test', 'live'].includes(mode)) {
    return res.status(400).json({ success: false, error: "mode must be 'test' or 'live'" });
  }

  // Save, then validate against the processor before wiring HighLevel up.
  store.saveProcessorCredentials(locationId, {
    mode, // active mode toggle
    [mode]: { apiKey, merchantId: merchantId || '' },
  });

  const ctx = processor.buildContext(locationId, mode);
  const check = await processor.authenticate(ctx);
  if (!check.ok) {
    return res.status(400).json({ success: false, error: `Processor rejected credentials: ${check.error}` });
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
    merchant: check.merchantName,
    highlevel: hlStatus,
  });
});

router.get('/api/credentials/:locationId', (req, res) => {
  const creds = store.getProcessorCredentials(req.params.locationId);
  if (!creds) return res.json({ configured: false });
  // Never send the stored secret back to the browser — only its shape.
  const mask = (c) => (c && c.apiKey ? { apiKeyLast4: c.apiKey.slice(-4), merchantId: c.merchantId } : null);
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
