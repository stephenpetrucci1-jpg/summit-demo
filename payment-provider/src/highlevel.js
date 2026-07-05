/**
 * HighLevel API client: OAuth token exchange/refresh, custom-provider
 * registration, and outbound payment webhooks.
 *
 * Endpoint shapes follow the public docs ("How to build a custom payments
 * integration on the platform", marketplace.gohighlevel.com/docs). If a call
 * starts failing after a HighLevel API version bump, check those docs first.
 */

const config = require('./config');
const store = require('./store');

const TOKEN_URL = `${config.highlevel.apiBase}/oauth/token`;

/* ------------------------------------------------------------------ */
/* OAuth                                                                */
/* ------------------------------------------------------------------ */

async function tokenRequest(params) {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: config.highlevel.clientId,
      client_secret: config.highlevel.clientSecret,
      ...params,
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`HighLevel token endpoint ${res.status}: ${JSON.stringify(body)}`);
  }
  return body;
}

/** Exchange the ?code from /oauth/callback and persist the installation. */
async function exchangeCode(code) {
  const body = await tokenRequest({
    grant_type: 'authorization_code',
    code,
    user_type: 'Location',
    redirect_uri: config.highlevel.redirectUri,
  });
  const installation = {
    accessToken: body.access_token,
    refreshToken: body.refresh_token,
    // refresh 60s early to avoid using a token that dies mid-request
    expiresAt: Date.now() + (body.expires_in - 60) * 1000,
    companyId: body.companyId,
    userType: body.userType,
    locationId: body.locationId,
  };
  if (!installation.locationId) {
    throw new Error('Token response had no locationId — is the app configured for Location-level install?');
  }
  store.saveInstallation(installation.locationId, installation);
  return installation;
}

/** Get a valid access token for a location, refreshing if expired. */
async function getAccessToken(locationId) {
  const installation = store.getInstallation(locationId);
  if (!installation) {
    throw new Error(`No installation for location ${locationId} — has the app been installed (OAuth) yet?`);
  }
  if (Date.now() < installation.expiresAt) return installation.accessToken;

  const body = await tokenRequest({
    grant_type: 'refresh_token',
    refresh_token: installation.refreshToken,
    user_type: 'Location',
  });
  const updated = {
    ...installation,
    accessToken: body.access_token,
    refreshToken: body.refresh_token || installation.refreshToken,
    expiresAt: Date.now() + (body.expires_in - 60) * 1000,
  };
  store.saveInstallation(locationId, updated);
  return updated.accessToken;
}

/* ------------------------------------------------------------------ */
/* Custom provider registration                                         */
/* ------------------------------------------------------------------ */

async function hlRequest(locationId, method, path, body) {
  const token = await getAccessToken(locationId);
  const url = `${config.highlevel.apiBase}${path}${path.includes('?') ? '&' : '?'}locationId=${encodeURIComponent(locationId)}`;
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Version: config.highlevel.apiVersion,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`HighLevel ${method} ${path} ${res.status}: ${JSON.stringify(data)}`);
  }
  return data;
}

/**
 * Register (or re-register) this app as a payment provider on a location.
 * Idempotent enough for our purposes — HighLevel keeps one provider config
 * per app+location.
 */
async function registerProvider(locationId) {
  return hlRequest(locationId, 'POST', '/payments/custom-provider/provider', {
    name: config.provider.name,
    description: config.provider.description,
    imageUrl: config.provider.imageUrl,
    queryUrl: `${config.baseUrl}/query`,
    paymentsUrl: `${config.baseUrl}/payment`,
  });
}

/**
 * Push our generated test/live apiKey+publishableKey pairs to HighLevel.
 * HighLevel echoes apiKey on queryUrl calls and hands publishableKey to the
 * payments iframe — that's how we authenticate traffic back to us.
 */
async function connectProviderConfig(locationId) {
  const keys = store.getOrCreateIntegrationKeys(locationId);
  return hlRequest(locationId, 'POST', '/payments/custom-provider/connect', {
    test: { apiKey: keys.test.apiKey, publishableKey: keys.test.publishableKey },
    live: { apiKey: keys.live.apiKey, publishableKey: keys.live.publishableKey },
  });
}

/* ------------------------------------------------------------------ */
/* Outbound webhooks (us -> HighLevel)                                  */
/* ------------------------------------------------------------------ */

/**
 * Low-level sender. `event` is one of HighLevel's custom-provider event
 * names; `payload` carries the event-specific mandatory fields.
 */
async function sendWebhook(locationId, event, payload) {
  const keys = store.getOrCreateIntegrationKeys(locationId);
  const mode = payload.mode || 'test';
  const body = {
    event,
    locationId,
    apiKey: keys[mode].apiKey,
    ...(config.highlevel.marketplaceAppId
      ? { marketplaceAppId: config.highlevel.marketplaceAppId }
      : {}),
    ...payload,
  };
  delete body.mode;
  console.log(`[webhook->HL] ${event}`, JSON.stringify(body));
  const res = await fetch(config.highlevel.webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) {
    console.error(`[webhook->HL] ${event} FAILED ${res.status}: ${text}`);
    return { ok: false, status: res.status, body: text };
  }
  console.log(`[webhook->HL] ${event} accepted (${res.status})`);
  return { ok: true, status: res.status };
}

const chargeSnapshotOf = (charge) => ({
  status: charge.status, // 'succeeded' | 'failed' | 'pending'
  amount: charge.amount,
  chargeId: charge.chargeId,
  chargedAt: charge.chargedAt,
});

const subscriptionSnapshotOf = (sub) => ({
  id: sub.processorSubscriptionId,
  status: sub.status, // 'trialing' | 'active' | 'expired' | 'canceled' | 'unpaid' | 'pending'
  ...(sub.trialEnd ? { trialEnd: sub.trialEnd } : {}),
  createdAt: sub.createdAt,
  ...(sub.nextCharge ? { nextCharge: sub.nextCharge } : {}),
});

/** Typed helpers so call sites can't get an event's mandatory fields wrong. */
const webhooks = {
  paymentCaptured: (locationId, charge) =>
    sendWebhook(locationId, 'payment.captured', {
      mode: charge.mode,
      chargeId: charge.chargeId,
      ghlTransactionId: charge.transactionId,
      chargeSnapshot: chargeSnapshotOf(charge),
    }),

  paymentFailed: (locationId, charge) =>
    sendWebhook(locationId, 'payment.failed', {
      mode: charge.mode,
      chargeId: charge.chargeId,
      ghlTransactionId: charge.transactionId,
      chargeSnapshot: chargeSnapshotOf(charge),
    }),

  paymentPending: (locationId, charge) =>
    sendWebhook(locationId, 'payment.pending', {
      mode: charge.mode,
      chargeId: charge.chargeId,
      ghlTransactionId: charge.transactionId,
      chargeSnapshot: chargeSnapshotOf(charge),
    }),

  refundProcessed: (locationId, charge, refund) =>
    sendWebhook(locationId, refund.status === 'succeeded' ? 'refund.success' : 'refund.failed', {
      mode: charge.mode,
      chargeId: charge.chargeId,
      ghlTransactionId: charge.transactionId,
      refundId: refund.refundId,
      amount: refund.amount,
      chargeSnapshot: chargeSnapshotOf(charge),
    }),

  subscriptionActive: (locationId, sub, charge) =>
    sendWebhook(locationId, 'subscription.active', {
      mode: sub.mode,
      chargeId: charge ? charge.chargeId : sub.firstChargeId,
      ghlTransactionId: charge ? charge.transactionId : undefined,
      ghlSubscriptionId: sub.ghlSubscriptionId,
      subscriptionSnapshot: subscriptionSnapshotOf(sub),
    }),

  subscriptionTrialing: (locationId, sub, charge) =>
    sendWebhook(locationId, 'subscription.trialing', {
      mode: sub.mode,
      chargeId: charge ? charge.chargeId : sub.firstChargeId,
      ghlTransactionId: charge ? charge.transactionId : undefined,
      ghlSubscriptionId: sub.ghlSubscriptionId,
      subscriptionSnapshot: subscriptionSnapshotOf(sub),
    }),

  /** A recurring cycle billed (or failed) — send both snapshots. */
  subscriptionCharged: (locationId, sub, charge) =>
    sendWebhook(locationId, 'subscription.charged', {
      mode: sub.mode,
      chargeId: charge.chargeId,
      ghlSubscriptionId: sub.ghlSubscriptionId,
      subscriptionSnapshot: subscriptionSnapshotOf(sub),
      chargeSnapshot: chargeSnapshotOf(charge),
    }),

  /** Status change: canceled, unpaid, expired, plan updated, etc. */
  subscriptionUpdated: (locationId, sub) =>
    sendWebhook(locationId, 'subscription.updated', {
      mode: sub.mode,
      ghlSubscriptionId: sub.ghlSubscriptionId,
      subscriptionSnapshot: subscriptionSnapshotOf(sub),
    }),
};

module.exports = {
  exchangeCode,
  getAccessToken,
  registerProvider,
  connectProviderConfig,
  sendWebhook,
  webhooks,
  chargeSnapshotOf,
  subscriptionSnapshotOf,
};
