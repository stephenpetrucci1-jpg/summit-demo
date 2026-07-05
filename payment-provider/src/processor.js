/**
 * PROCESSOR adapter — the ONLY file that talks to the payment processor
 * (currently Wallid Pay). Every HighLevel-facing route calls through here,
 * so pasting in the real API integration never touches the HL wiring.
 *
 * Each function receives a `ctx` object:
 *   ctx = {
 *     mode: 'test' | 'live',
 *     apiBase: string,          // processor API base URL for the mode
 *     credentials: {            // from the custom page (or env fallback)
 *       apiKey: string,
 *       merchantId: string,
 *     },
 *     locationId: string,       // HighLevel sub-account, for logging/metadata
 *   }
 *
 * The stubs below SIMULATE success so the whole HighLevel flow can be
 * exercised end-to-end before the real API is wired in. Simulated responses
 * are tagged `simulated: true` so nothing fake is ever mistaken for a real
 * transaction. In test mode a card number ending in 0002 simulates a decline.
 */

const crypto = require('crypto');
const config = require('./config');
const store = require('./store');

const fakeId = (prefix) => `${prefix}_${crypto.randomBytes(10).toString('hex')}`;

/**
 * Build the ctx for a location. Used by routes before every adapter call.
 */
function buildContext(locationId, modeOverride) {
  const saved = store.getProcessorCredentials(locationId) || {};
  const mode = modeOverride || saved.mode || config.processor.defaultMode;
  const modeCreds = (saved[mode]) || {};
  return {
    mode,
    apiBase: mode === 'live' ? config.processor.apiBaseLive : config.processor.apiBaseTest,
    credentials: {
      apiKey: modeCreds.apiKey || config.processor.fallbackApiKey,
      merchantId: modeCreds.merchantId || config.processor.fallbackMerchantId,
    },
    locationId,
  };
}

/**
 * authenticate(ctx) -> { ok: boolean, merchantName?: string, error?: string }
 *
 * Validate the stored credentials against the processor (used when the
 * custom page saves credentials, so bad keys are rejected immediately).
 *
 * TODO(WallidPay): replace with the real auth/ping call, e.g.
 *   GET `${ctx.apiBase}/v1/merchant`  with  Authorization: Bearer ctx.credentials.apiKey
 */
async function authenticate(ctx) {
  if (!ctx.credentials.apiKey) {
    return { ok: false, error: 'No processor API key configured' };
  }
  return { ok: true, merchantName: `Simulated merchant (${ctx.mode})`, simulated: true };
}

/**
 * charge(ctx, input) -> chargeResult
 *
 * input = {
 *   amount: number,            // decimal units, e.g. 49.99
 *   currency: string,          // ISO 4217, e.g. 'USD'
 *   card?: {                   // present for iframe (on-session) payments
 *     number, expMonth, expYear, cvc, name
 *   },
 *   paymentMethodId?: string,  // present for off-session charge_payment ops
 *   description?: string,
 *   contactId?: string,
 *   transactionId?: string,    // HighLevel transaction id, pass as metadata
 * }
 *
 * chargeResult = {
 *   ok: boolean,
 *   chargeId?: string,               // processor's charge/payment id
 *   status: 'succeeded' | 'failed' | 'pending' | 'processing',
 *   chargedAt: number,               // unix seconds
 *   paymentMethodId?: string,        // if the processor vaulted the card
 *   error?: string,
 * }
 *
 * TODO(WallidPay): replace with the real charge call, e.g.
 *   POST `${ctx.apiBase}/v1/charges`
 *   Authorization: Bearer ctx.credentials.apiKey
 *   { merchant_id: ctx.credentials.merchantId, amount, currency, card | token, metadata: { ghlTransactionId } }
 * Map Wallid Pay's response status onto 'succeeded' | 'failed' | 'pending'.
 */
async function charge(ctx, input) {
  const now = Math.floor(Date.now() / 1000);
  const declined = ctx.mode === 'test' && input.card && /0002$/.test(input.card.number || '');
  if (declined) {
    return { ok: false, status: 'failed', chargedAt: now, error: 'Card declined (simulated)', simulated: true };
  }
  return {
    ok: true,
    chargeId: fakeId('ch'),
    status: 'succeeded',
    chargedAt: now,
    paymentMethodId: input.card ? fakeId('pm') : input.paymentMethodId,
    simulated: true,
  };
}

/**
 * refund(ctx, input) -> refundResult
 *
 * input = { chargeId: string, amount: number, currency?: string }
 * refundResult = {
 *   ok: boolean,
 *   refundId?: string,
 *   amount: number,
 *   status: 'succeeded' | 'failed' | 'pending',
 *   error?: string,
 * }
 *
 * TODO(WallidPay): replace with the real refund call, e.g.
 *   POST `${ctx.apiBase}/v1/charges/${input.chargeId}/refunds`  { amount }
 */
async function refund(ctx, input) {
  return {
    ok: true,
    refundId: fakeId('re'),
    amount: input.amount,
    status: 'succeeded',
    simulated: true,
  };
}

/**
 * listPaymentMethods(ctx, input) -> paymentMethod[]
 *
 * input = { contactId: string }
 * paymentMethod = {
 *   id: string,          // processor's vault/payment-method id
 *   type: 'card',
 *   title: string,       // e.g. 'Visa'
 *   subTitle: string,    // e.g. '•••• 4242'
 *   expiry: string,      // e.g. '12/28'
 *   customerId: string,  // processor's customer id
 *   imageUrl?: string,
 * }
 *
 * TODO(WallidPay): replace with the real vault lookup, e.g.
 *   GET `${ctx.apiBase}/v1/customers/${customerId}/payment-methods`
 * You will need a mapping from HighLevel contactId -> processor customerId
 * (store it when a card is first vaulted during charge()).
 */
async function listPaymentMethods(ctx, input) {
  return []; // no vaulted cards until the real API is wired in
}

/**
 * createSubscription(ctx, input) -> subscriptionResult
 *
 * input = {
 *   contactId: string,
 *   paymentMethodId?: string,
 *   amount: number,             // first charge amount
 *   recurringAmount?: number,
 *   currency: string,
 *   startDate?: string,         // 'YYYY-MM-DD'
 *   ghlSubscriptionId: string,  // pass as metadata for webhook reconciliation
 *   productDetails?: object[],
 * }
 *
 * subscriptionResult = {
 *   ok: boolean,
 *   subscriptionId?: string,    // processor's subscription id
 *   status: 'active' | 'trialing' | 'scheduled' | 'incomplete' | 'canceled' | 'unpaid',
 *   createdAt: number,          // unix seconds
 *   trialEnd?: number,
 *   nextCharge?: number,
 *   firstChargeId?: string,     // if the first cycle billed immediately
 *   error?: string,
 * }
 *
 * TODO(WallidPay): replace with the real subscription-create call. If Wallid
 * Pay has no native subscriptions, schedule recurring charge() calls yourself
 * and report cycles to HighLevel via the subscription.charged webhook
 * (src/highlevel.js -> webhooks.subscriptionCharged).
 */
async function createSubscription(ctx, input) {
  const now = Math.floor(Date.now() / 1000);
  return {
    ok: true,
    subscriptionId: fakeId('sub'),
    status: 'active',
    createdAt: now,
    nextCharge: now + 30 * 24 * 3600,
    firstChargeId: fakeId('ch'),
    simulated: true,
  };
}

/**
 * cancelSubscription(ctx, input) -> { ok: boolean, status: 'canceled', error?: string }
 *
 * input = { subscriptionId: string }   // the PROCESSOR's subscription id
 *
 * TODO(WallidPay): replace with the real cancel call, e.g.
 *   DELETE `${ctx.apiBase}/v1/subscriptions/${input.subscriptionId}`
 */
async function cancelSubscription(ctx, input) {
  return { ok: true, status: 'canceled', simulated: true };
}

module.exports = {
  buildContext,
  authenticate,
  charge,
  refund,
  listPaymentMethods,
  createSubscription,
  cancelSubscription,
};
