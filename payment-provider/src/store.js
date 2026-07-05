/**
 * In-memory store for v1.
 *
 * TODO(persistence): swap every Map below for persistent storage (Postgres,
 * Redis, DynamoDB — anything durable). Everything is lost on restart, which
 * means installed locations must re-auth and in-flight charges can no longer
 * be verified. All access goes through this module, so it is the single
 * place to change.
 */

const crypto = require('crypto');

// locationId -> { accessToken, refreshToken, expiresAt, companyId, userType }
const installations = new Map();

// locationId -> {
//   mode: 'test' | 'live',
//   test: { keyId, keySecret, webhookSecret },
//   live: { keyId, keySecret, webhookSecret },
// }
// These are the PROCESSOR (Wallid Pay) credentials entered on the custom page.
const processorCredentials = new Map();

// locationId -> {
//   test: { apiKey, publishableKey },
//   live: { apiKey, publishableKey },
// }
// Keys WE generate and hand to HighLevel via the /connect call. HighLevel
// echoes apiKey back on every queryUrl call (our auth) and gives
// publishableKey to the payments iframe.
const integrationKeys = new Map();

// chargeId (Wallid api_payment_id) -> chargeRecord (see recordCharge)
const charges = new Map();
// ghlTransactionId -> chargeId (so `verify` can look up by transactionId)
const chargesByTransaction = new Map();
// Wallid order_id -> chargeId (webhook events carry order_id too)
const chargesByOrderId = new Map();

// ghlSubscriptionId -> subscriptionRecord
const subscriptions = new Map();

function saveInstallation(locationId, tokens) {
  installations.set(locationId, tokens);
}

function getInstallation(locationId) {
  return installations.get(locationId);
}

function listInstallations() {
  return [...installations.keys()];
}

function saveProcessorCredentials(locationId, creds) {
  const existing = processorCredentials.get(locationId) || {};
  processorCredentials.set(locationId, { ...existing, ...creds });
}

function getProcessorCredentials(locationId) {
  return processorCredentials.get(locationId);
}

/**
 * Get (or lazily create) the integration keys handed to HighLevel for a
 * location. Format is arbitrary but prefixed so logs are self-explanatory.
 */
function getOrCreateIntegrationKeys(locationId) {
  let keys = integrationKeys.get(locationId);
  if (!keys) {
    const rand = () => crypto.randomBytes(24).toString('hex');
    keys = {
      test: { apiKey: `sk_test_${rand()}`, publishableKey: `pk_test_${rand()}` },
      live: { apiKey: `sk_live_${rand()}`, publishableKey: `pk_live_${rand()}` },
    };
    integrationKeys.set(locationId, keys);
  }
  return keys;
}

/**
 * Resolve which location + mode an apiKey (from a queryUrl payload) or
 * publishableKey (from the iframe) belongs to. Returns
 * { locationId, mode } or null.
 */
function resolveIntegrationKey(key) {
  if (!key) return null;
  for (const [locationId, keys] of integrationKeys.entries()) {
    for (const mode of ['test', 'live']) {
      if (keys[mode].apiKey === key || keys[mode].publishableKey === key) {
        return { locationId, mode };
      }
    }
  }
  return null;
}

/**
 * Record a charge so `verify` answers from real state.
 * record: { chargeId, orderId?, transactionId, subscriptionId?, locationId,
 *           mode, amount, currency,
 *           status: 'succeeded'|'failed'|'pending', chargedAt,
 *           paymentLink?, failureReason?, refunds: [] }
 */
function recordCharge(record) {
  charges.set(record.chargeId, record);
  if (record.transactionId) chargesByTransaction.set(record.transactionId, record.chargeId);
  if (record.orderId) chargesByOrderId.set(record.orderId, record.chargeId);
  return record;
}

function getCharge({ chargeId, transactionId, orderId }) {
  if (chargeId && charges.has(chargeId)) return charges.get(chargeId);
  if (transactionId && chargesByTransaction.has(transactionId)) {
    return charges.get(chargesByTransaction.get(transactionId));
  }
  if (orderId && chargesByOrderId.has(orderId)) {
    return charges.get(chargesByOrderId.get(orderId));
  }
  return null;
}

/**
 * All configured Wallid webhook secrets (every location, both modes).
 * Used to verify inbound Wallid webhook signatures — the webhook URL is
 * merchant-global, so we accept a signature matching any known secret.
 */
function listWebhookSecrets() {
  const secrets = new Set();
  for (const creds of processorCredentials.values()) {
    for (const mode of ['test', 'live']) {
      if (creds[mode] && creds[mode].webhookSecret) secrets.add(creds[mode].webhookSecret);
    }
  }
  return [...secrets];
}

function recordSubscription(record) {
  subscriptions.set(record.ghlSubscriptionId, record);
  return record;
}

function getSubscription(ghlSubscriptionId) {
  return subscriptions.get(ghlSubscriptionId);
}

module.exports = {
  saveInstallation,
  getInstallation,
  listInstallations,
  saveProcessorCredentials,
  getProcessorCredentials,
  getOrCreateIntegrationKeys,
  resolveIntegrationKey,
  recordCharge,
  getCharge,
  listWebhookSecrets,
  recordSubscription,
  getSubscription,
};
