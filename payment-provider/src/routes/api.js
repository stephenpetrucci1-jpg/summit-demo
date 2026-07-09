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

import { Hono } from 'hono';
import { Buffer } from 'node:buffer';
import { createHash, createDecipheriv } from 'node:crypto';
import { getConfig } from '../config.js';
import * as store from '../store.js';
import * as processor from '../processor.js';
import * as highlevel from '../highlevel.js';
import { syncChargeStatus } from '../chargeSync.js';

const api = new Hono();

function randHex(bytes) {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return [...buf].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/* ------------------------------------------------------------------ */
/* Hosted-checkout session from the payments iframe                     */
/* ------------------------------------------------------------------ */

/**
 * Wallid requires ≥1 line item with ALL of name/category/price_minor/
 * image_url/product_url. HighLevel's productDetails don't reliably carry
 * images or product URLs, so we send one aggregate line item for the order
 * total — sums always match and required fields are satisfied.
 */
function buildItems(config, productDetails, amount, currency, fallbackName) {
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

api.post('/api/payments/session', async (c) => {
  const env = c.env;
  const config = getConfig(env);
  const { publishableKey, transactionId, orderId, subscriptionId, amount, currency, contact, productDetails } =
    await c.req.json().catch(() => ({}));

  const auth = await store.resolveIntegrationKey(env.DB, publishableKey);
  if (!auth) {
    return c.json({ success: false, error: 'Unknown publishableKey' }, 401);
  }
  const { locationId, mode } = auth;
  const ctx = await processor.buildContext(env, locationId, mode);

  console.log(
    `[payments] session request location=${locationId} mode=${mode} amount=${amount} ${currency} transactionId=${transactionId}`
  );

  try {
    // Wallid order_id must be unique per merchant; a retry of the same HL
    // transaction (e.g. after an expired session) needs a fresh order_id.
    const wallidOrderId = `${transactionId || orderId || 'ghl'}-${randHex(3)}`;

    const result = await processor.charge(ctx, {
      amount,
      currency,
      orderId: wallidOrderId,
      transactionId,
      description: orderId ? `HighLevel order ${orderId}` : `HighLevel transaction ${transactionId}`,
      customerEmail: contact && contact.email,
      contactId: contact && (contact.id || contact.contactId),
      items: buildItems(config, productDetails, amount, currency, orderId ? `Order ${orderId}` : 'HighLevel payment'),
      successUrl: `${config.baseUrl}/payment/return?outcome=success`,
      failUrl: `${config.baseUrl}/payment/return?outcome=fail`,
    });

    if (!result.ok) {
      console.warn(`[payments] session creation FAILED: ${result.error}`);
      return c.json({ success: false, error: result.error || 'Could not start payment' });
    }

    await store.recordCharge(env.DB, {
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

    return c.json({
      success: true,
      chargeId: result.chargeId,
      paymentLink: result.paymentLink,
      expiresAt: result.expiresAt,
    });
  } catch (err) {
    console.error('[payments] session threw:', err);
    return c.json({ success: false, error: err.message }, 500);
  }
});

api.get('/api/payments/status', async (c) => {
  const env = c.env;
  const publishableKey = c.req.query('publishableKey');
  const chargeId = c.req.query('chargeId');

  const auth = await store.resolveIntegrationKey(env.DB, publishableKey);
  if (!auth) return c.json({ success: false, error: 'Unknown publishableKey' }, 401);

  const charge = await store.getCharge(env.DB, { chargeId });
  if (!charge || charge.locationId !== auth.locationId) {
    return c.json({ success: false, error: 'Unknown charge' }, 404);
  }

  // Webhook is the primary signal; polling Wallid here is the recommended
  // fallback so a missed webhook can't strand the customer.
  await syncChargeStatus(env, charge, (p) => c.executionCtx.waitUntil(p));

  return c.json({
    success: true,
    chargeId: charge.chargeId,
    status: charge.status, // 'pending' | 'succeeded' | 'failed'
    ...(charge.failureReason ? { reason: charge.failureReason } : {}),
  });
});

/* ------------------------------------------------------------------ */
/* Credentials from the custom page                                     */
/* ------------------------------------------------------------------ */

api.post('/api/credentials', async (c) => {
  const env = c.env;
  const { locationId, mode, keyId, keySecret, webhookSecret } = await c.req.json().catch(() => ({}));
  if (!locationId || !mode || !keyId || !keySecret) {
    return c.json({ success: false, error: 'locationId, mode, keyId and keySecret are required' }, 400);
  }
  if (!['test', 'live'].includes(mode)) {
    return c.json({ success: false, error: "mode must be 'test' or 'live'" }, 400);
  }

  // Save, then validate against Wallid before wiring HighLevel up.
  await store.saveProcessorCredentials(env.DB, locationId, {
    mode, // active mode toggle
    [mode]: { keyId, keySecret, webhookSecret: webhookSecret || '' },
  });

  const ctx = await processor.buildContext(env, locationId, mode);
  const check = await processor.authenticate(ctx);
  if (!check.ok) {
    return c.json({ success: false, error: `Wallid rejected credentials: ${check.error}` }, 400);
  }

  // If the app was installed at agency level (or the stored location token
  // predates a scope change), mint a fresh location token carrying the
  // current scopes before we call the payments API. No-op for a normal
  // location install with an up-to-date token.
  try {
    const refreshed = await highlevel.ensureFreshLocationToken(env, locationId);
    if (refreshed) console.log(`[credentials] minted fresh location token for ${locationId} from agency install`);
  } catch (err) {
    console.error('[credentials] could not mint location token:', err.message);
  }

  // Make sure the provider is registered and our integration keys are
  // connected on the location (both calls are idempotent).
  let hlStatus = 'connected';
  try {
    await highlevel.registerProvider(env, locationId);
    await highlevel.connectProviderConfig(env, locationId);
  } catch (err) {
    hlStatus = `HighLevel connect failed: ${err.message}`;
    console.error('[credentials]', hlStatus);
  }

  console.log(`[credentials] saved ${mode} credentials for location=${locationId}; ${hlStatus}`);
  return c.json({
    success: hlStatus === 'connected',
    mode,
    highlevel: hlStatus,
  });
});

api.get('/api/credentials/:locationId', async (c) => {
  const creds = await store.getProcessorCredentials(c.env.DB, c.req.param('locationId'));
  if (!creds) return c.json({ configured: false });
  // Never send stored secrets back to the browser — only their shape.
  const mask = (cr) =>
    cr && cr.keyId
      ? { keyIdLast4: cr.keyId.slice(-4), hasWebhookSecret: Boolean(cr.webhookSecret) }
      : null;
  return c.json({
    configured: true,
    mode: creds.mode || getConfig(c.env).processor.defaultMode,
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
 * EVP_BytesToKey(MD5). Uses node:crypto via the Workers nodejs_compat flag.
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
    block = createHash('md5').update(Buffer.concat([block, Buffer.from(key), salt])).digest();
    derived = Buffer.concat([derived, block]);
  }
  const decipher = createDecipheriv('aes-256-cbc', derived.subarray(0, 32), derived.subarray(32, 48));
  const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  return JSON.parse(plain);
}

api.post('/api/sso/decrypt', async (c) => {
  const config = getConfig(c.env);
  const { payload } = await c.req.json().catch(() => ({}));
  if (!config.highlevel.ssoKey) {
    return c.json({ success: false, error: 'GHL_SSO_KEY not configured' }, 501);
  }
  if (!payload) {
    return c.json({ success: false, error: 'payload is required' }, 400);
  }
  try {
    const user = decryptSsoPayload(payload, config.highlevel.ssoKey);
    return c.json({ success: true, locationId: user.activeLocation, user });
  } catch (err) {
    return c.json({ success: false, error: `SSO decrypt failed: ${err.message}` }, 400);
  }
});

export default api;
