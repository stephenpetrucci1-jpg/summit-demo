/**
 * PROCESSOR adapter — the ONLY file that talks to Wallid Pay.
 * Implements the Wallid Payment Gateway API v0.2 (hosted checkout model):
 *
 *   - POST /create  -> payment session + hosted `payment_link`
 *   - GET  /status  -> poll payment state (NEW/PENDING/SUCCESS/FAILED/EXPIRED)
 *
 * Wallid v0.2 has NO refund, card-vault, or subscription APIs, so those
 * adapter functions return `unsupported` results — the HighLevel wiring
 * reports that truthfully instead of pretending. If Wallid ships those
 * capabilities later, implement them here and nothing else changes.
 *
 * ctx (built by buildContext) = {
 *   mode: 'test' | 'live',
 *   apiBase: string,
 *   credentials: { keyId, keySecret, webhookSecret },
 *   locationId: string,
 * }
 */

const crypto = require('crypto');
const config = require('./config');
const store = require('./store');

/* ------------------------------------------------------------------ */
/* Helpers                                                              */
/* ------------------------------------------------------------------ */

// Currencies with no minor unit (1 JPY is the smallest denomination).
const ZERO_DECIMAL = new Set([
  'BIF', 'CLP', 'DJF', 'GNF', 'JPY', 'KMF', 'KRW', 'MGA',
  'PYG', 'RWF', 'UGX', 'VND', 'VUV', 'XAF', 'XOF', 'XPF',
]);

/** HighLevel sends decimal major units (49.99); Wallid wants minor units. */
function toMinorUnits(amount, currency) {
  const code = String(currency || 'USD').toUpperCase();
  return Math.round(Number(amount) * (ZERO_DECIMAL.has(code) ? 1 : 100));
}

/** Wallid status -> our canonical charge status. */
function mapWallidStatus(status) {
  switch (status) {
    case 'SUCCESS':
      return 'succeeded';
    case 'FAILED':
    case 'EXPIRED':
      return 'failed';
    case 'NEW':
    case 'PENDING':
    default:
      return 'pending';
  }
}

/** Basic-auth JSON request against the Wallid API. Errors are plain text. */
async function wallidRequest(ctx, method, path, body) {
  const { keyId, keySecret } = ctx.credentials;
  if (!keyId || !keySecret) {
    return { status: 0, data: null, text: 'No Wallid API credentials configured for this location' };
  }
  const res = await fetch(`${ctx.apiBase}${path}`, {
    method,
    headers: {
      Authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      Accept: 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch (_) {
    /* plain-text error body — kept in `text` */
  }
  return { status: res.status, data, text };
}

/** Build the ctx for a location. Used by routes before every adapter call. */
function buildContext(locationId, modeOverride) {
  const saved = store.getProcessorCredentials(locationId) || {};
  const mode = modeOverride || saved.mode || config.processor.defaultMode;
  const modeCreds = saved[mode] || {};
  return {
    mode,
    apiBase: mode === 'live' ? config.processor.apiBaseLive : config.processor.apiBaseTest,
    credentials: {
      keyId: modeCreds.keyId || config.processor.fallbackKeyId,
      keySecret: modeCreds.keySecret || config.processor.fallbackKeySecret,
      webhookSecret: modeCreds.webhookSecret || config.processor.fallbackWebhookSecret,
    },
    locationId,
  };
}

/* ------------------------------------------------------------------ */
/* Adapter functions                                                    */
/* ------------------------------------------------------------------ */

/**
 * authenticate(ctx) -> { ok, error? }
 *
 * Wallid has no dedicated auth-check endpoint, so probe GET /status with a
 * random UUID: 404 ("payment not found") proves the credentials work,
 * 401 means they don't.
 */
async function authenticate(ctx) {
  const res = await wallidRequest(ctx, 'GET', `/status?apiPaymentId=${crypto.randomUUID()}`);
  if (res.status === 0) return { ok: false, error: res.text };
  if (res.status === 401) return { ok: false, error: 'Wallid rejected the API key ID / secret (401)' };
  // 404 = auth passed, payment (unsurprisingly) not found. Anything else
  // non-5xx also means we got past auth.
  if (res.status >= 500) return { ok: false, error: `Wallid API error ${res.status}: ${res.text}` };
  return { ok: true };
}

/**
 * charge(ctx, input) -> chargeResult
 *
 * Wallid is a hosted-checkout gateway: "charging" means creating a payment
 * session and sending the customer to `paymentLink`. The result is always
 * `pending`; completion arrives via Wallid's webhook or getPaymentStatus().
 *
 * input = {
 *   amount: number,          // decimal major units from HighLevel (49.99)
 *   currency: string,        // ISO 4217
 *   orderId: string,         // unique per merchant — we suffix HL's id
 *   transactionId?: string,  // HighLevel transaction id (metadata)
 *   description?: string,
 *   customerEmail?: string,
 *   contactId?: string,
 *   items?: [{ name, category, price_minor, image_url, product_url }],
 *   successUrl: string,
 *   failUrl: string,
 * }
 *
 * chargeResult = {
 *   ok: boolean,
 *   chargeId?: string,       // Wallid api_payment_id
 *   status: 'pending' | 'failed',
 *   chargedAt: number,
 *   paymentLink?: string,    // hosted checkout URL to open
 *   expiresAt?: string,
 *   error?: string,
 * }
 */
async function charge(ctx, input) {
  const now = Math.floor(Date.now() / 1000);
  const body = {
    order_id: input.orderId,
    amount: toMinorUnits(input.amount, input.currency),
    currency: String(input.currency || 'USD').toUpperCase(),
    success_url: input.successUrl,
    fail_url: input.failUrl,
    items: input.items,
    ...(input.description ? { description: input.description } : {}),
    ...(input.customerEmail ? { customer_email: input.customerEmail } : {}),
    ...(input.contactId ? { customer_id: input.contactId } : {}),
    metadata: {
      ghlTransactionId: input.transactionId || '',
      ghlLocationId: ctx.locationId,
      ghlMode: ctx.mode,
    },
  };

  const res = await wallidRequest(ctx, 'POST', '/create', body);
  if (res.status !== 200 || !res.data || !res.data.api_payment_id) {
    return {
      ok: false,
      status: 'failed',
      chargedAt: now,
      error: `Wallid create failed (${res.status}): ${res.text}`,
    };
  }
  return {
    ok: true,
    chargeId: res.data.api_payment_id,
    status: mapWallidStatus(res.data.status), // NEW -> pending
    chargedAt: now,
    paymentLink: res.data.payment_link,
    expiresAt: res.data.expires_at,
  };
}

/**
 * getPaymentStatus(ctx, apiPaymentId)
 *   -> { ok, status: 'pending'|'succeeded'|'failed', rawStatus, statusError?, error? }
 *
 * Poll Wallid for the current state of a payment. Used by the iframe's
 * polling loop and by queryUrl `verify` as the webhook fallback the Wallid
 * docs recommend.
 */
async function getPaymentStatus(ctx, apiPaymentId) {
  const res = await wallidRequest(ctx, 'GET', `/status?apiPaymentId=${encodeURIComponent(apiPaymentId)}`);
  if (res.status !== 200 || !res.data) {
    return { ok: false, error: `Wallid status failed (${res.status}): ${res.text}` };
  }
  return {
    ok: true,
    status: mapWallidStatus(res.data.status),
    rawStatus: res.data.status,
    statusError: res.data.statusError || res.data.status_error || '',
  };
}

/**
 * refund(ctx, input) -> { ok: false, unsupported: true, error }
 *
 * Wallid Payment Gateway v0.2 exposes NO refund endpoint. Refunds must be
 * arranged with Wallid directly; HighLevel is told the operation failed so
 * nothing is falsely marked refunded.
 *
 * TODO(WallidPay): implement when Wallid ships a refund API.
 */
async function refund(_ctx, _input) {
  return {
    ok: false,
    unsupported: true,
    status: 'failed',
    error:
      'Wallid Pay (API v0.2) does not support refunds via API. ' +
      'Process the refund with Wallid directly, then record it manually in HighLevel.',
  };
}

/**
 * listPaymentMethods(ctx, input) -> paymentMethod[]
 *
 * Wallid v0.2 has no card vaulting / customer payment-method storage, so
 * there is never anything to list. Returning [] keeps HighLevel from
 * offering saved-card flows.
 *
 * TODO(WallidPay): implement when Wallid ships vaulting.
 */
async function listPaymentMethods(_ctx, _input) {
  return [];
}

/**
 * createSubscription(ctx, input) -> { ok: false, unsupported: true, error }
 *
 * No recurring/subscription API in Wallid v0.2, and with no card vaulting
 * we cannot bill later cycles ourselves. Report unsupported.
 *
 * TODO(WallidPay): implement when Wallid ships subscriptions or vaulting
 * (with vaulting you could schedule charge() calls per cycle and report
 * them via webhooks.subscriptionCharged in src/highlevel.js).
 */
async function createSubscription(_ctx, _input) {
  return {
    ok: false,
    unsupported: true,
    error: 'Wallid Pay (API v0.2) does not support subscriptions. Use one-time payments only.',
  };
}

/**
 * cancelSubscription(ctx, input) -> { ok: false, unsupported: true, error }
 * See createSubscription.
 */
async function cancelSubscription(_ctx, _input) {
  return {
    ok: false,
    unsupported: true,
    error: 'Wallid Pay (API v0.2) does not support subscriptions.',
  };
}

module.exports = {
  buildContext,
  toMinorUnits,
  mapWallidStatus,
  authenticate,
  charge,
  getPaymentStatus,
  refund,
  listPaymentMethods,
  createSubscription,
  cancelSubscription,
};
