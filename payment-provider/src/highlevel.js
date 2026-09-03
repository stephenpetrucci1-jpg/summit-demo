/**
 * HighLevel API client: OAuth token exchange/refresh, custom-provider
 * registration, and outbound payment webhooks. Every function takes the
 * Workers `env` (for config vars/secrets and the D1 binding).
 *
 * Endpoint shapes follow the public docs ("How to build a custom payments
 * integration on the platform", marketplace.gohighlevel.com/docs). If a call
 * starts failing after a HighLevel API version bump, check those docs first.
 */

import { getConfig } from './config.js';
import * as store from './store.js';

/* ------------------------------------------------------------------ */
/* OAuth                                                                */
/* ------------------------------------------------------------------ */

async function tokenRequest(env, params) {
  const config = getConfig(env);
  const res = await fetch(`${config.highlevel.apiBase}/oauth/token`, {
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

/**
 * Exchange the ?code from /oauth/callback and persist the installation.
 *
 * HighLevel may hand us EITHER a location-level token (has locationId) or an
 * agency/company-level token (has companyId, no locationId) — which one
 * depends on how the user clicked Install, and that's easy to get "wrong".
 * We accept both: a company install is stored so we can later mint a
 * location token from it (the user supplies the locationId on the settings
 * page). Returns { level: 'location'|'company', locationId?, companyId? }.
 */
export async function exchangeCode(env, code) {
  const config = getConfig(env);
  const body = await tokenRequest(env, {
    grant_type: 'authorization_code',
    code,
    user_type: 'Location',
    redirect_uri: config.highlevel.redirectUri,
  });
  const base = {
    accessToken: body.access_token,
    refreshToken: body.refresh_token,
    // refresh 60s early to avoid using a token that dies mid-request
    expiresAt: Date.now() + (body.expires_in - 60) * 1000,
    companyId: body.companyId,
    userType: body.userType,
  };

  if (body.locationId) {
    await store.saveInstallation(env.DB, body.locationId, { ...base, locationId: body.locationId });
    return { level: 'location', locationId: body.locationId, companyId: body.companyId };
  }

  if (body.companyId) {
    // Agency-level install — no location yet. Keep the company token; the
    // settings page will trigger the location-token exchange.
    await store.saveCompanyInstallation(env.DB, body.companyId, base);
    return { level: 'company', companyId: body.companyId };
  }

  throw new Error('Token response had neither locationId nor companyId — unexpected HighLevel response.');
}

/**
 * Mint (and store) a location-level access token from the stored company
 * token via POST /oauth/locationToken. Used when the app was installed at
 * agency level: HighLevel hands out a company token, and this derives the
 * per-location token the payments API needs. Throws if no company install
 * exists.
 */
export async function mintLocationToken(env, locationId) {
  const config = getConfig(env);
  const company = await store.getAnyCompanyInstallation(env.DB);
  if (!company) {
    throw new Error(`No agency install found — reinstall the app, or install it on location ${locationId}.`);
  }

  // Refresh the company token first if it's expired.
  let companyToken = company.accessToken;
  if (Date.now() >= company.expiresAt) {
    const refreshed = await tokenRequest(env, {
      grant_type: 'refresh_token',
      refresh_token: company.refreshToken,
      user_type: 'Company',
    });
    companyToken = refreshed.access_token;
    await store.saveCompanyInstallation(env.DB, company.companyId, {
      accessToken: refreshed.access_token,
      refreshToken: refreshed.refresh_token || company.refreshToken,
      expiresAt: Date.now() + (refreshed.expires_in - 60) * 1000,
    });
  }

  const res = await fetch(`${config.highlevel.apiBase}/oauth/locationToken`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${companyToken}`,
      Version: config.highlevel.apiVersion,
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: new URLSearchParams({ companyId: company.companyId, locationId }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) {
    throw new Error(`HighLevel locationToken ${res.status}: ${JSON.stringify(body)}`);
  }
  const installation = {
    accessToken: body.access_token,
    refreshToken: body.refresh_token,
    expiresAt: Date.now() + (body.expires_in - 60) * 1000,
    companyId: company.companyId,
    userType: 'Location',
    locationId,
  };
  await store.saveInstallation(env.DB, locationId, installation);
  return installation;
}

/** Get a valid access token for a location, refreshing if expired. */
export async function getAccessToken(env, locationId) {
  let installation = await store.getInstallation(env.DB, locationId);
  if (!installation) {
    // No direct location install — derive one from the agency install if we
    // have it (covers agency-level installs).
    installation = await mintLocationToken(env, locationId);
    return installation.accessToken;
  }
  if (Date.now() < installation.expiresAt) return installation.accessToken;

  // Expired. Try a normal location refresh; if that fails (e.g. this token
  // was itself minted from a company token), re-mint from the company install.
  try {
    const body = await tokenRequest(env, {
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
    await store.saveInstallation(env.DB, locationId, updated);
    return updated.accessToken;
  } catch (err) {
    // HighLevel rotates the refresh token on every use and this worker holds
    // no lock, so a concurrent request may have just consumed ours and stored
    // a fresh pair. Re-read before treating the install as broken.
    const current = await store.getInstallation(env.DB, locationId);
    if (
      current &&
      current.refreshToken !== installation.refreshToken &&
      Date.now() < current.expiresAt
    ) {
      console.log(`[oauth] refresh raced for ${locationId}; using the token the winner stored`);
      return current.accessToken;
    }

    const company = await store.getAnyCompanyInstallation(env.DB);
    if (company) return (await mintLocationToken(env, locationId)).accessToken;
    console.error(
      `[oauth] refresh failed for ${locationId} and there is no agency install to re-mint from. ` +
        'The app must be reinstalled on the location.'
    );
    throw err;
  }
}

/**
 * Re-assert this worker as the location's payment provider: push the current
 * queryUrl/paymentsUrl (which follow BASE_URL) and re-connect the integration
 * keys. Idempotent, and the single repair path for a provider that has gone
 * quiet because BASE_URL moved or D1 lost its rows.
 */
export async function reconnectLocation(env, locationId) {
  await registerProvider(env, locationId);
  await connectProviderConfig(env, locationId);
  const keys = await store.getOrCreateIntegrationKeys(env, locationId);
  return {
    locationId,
    queryUrl: `${getConfig(env).baseUrl}/query`,
    apiKeyLast6: {
      test: keys.test.apiKey.slice(-6),
      live: keys.live.apiKey.slice(-6),
    },
  };
}

/**
 * Force a fresh location token when a company install exists. Called on
 * credential save so a location whose stored token predates a scope change
 * (or was never location-installed) gets a token carrying the CURRENT scopes.
 * No-op if there's no company install to mint from.
 */
export async function ensureFreshLocationToken(env, locationId) {
  const company = await store.getAnyCompanyInstallation(env.DB);
  if (!company) return false;
  await mintLocationToken(env, locationId);
  return true;
}

/* ------------------------------------------------------------------ */
/* Custom provider registration                                         */
/* ------------------------------------------------------------------ */

async function hlRequest(env, locationId, method, path, body) {
  const config = getConfig(env);
  const token = await getAccessToken(env, locationId);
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
export async function registerProvider(env, locationId) {
  const config = getConfig(env);
  // HighLevel requires a non-empty https imageUrl. Fall back to the logo the
  // worker serves at /logo.png so this never fails on an unset PROVIDER_IMAGE_URL.
  const imageUrl = config.provider.imageUrl || `${config.baseUrl}/logo.png`;
  return hlRequest(env, locationId, 'POST', '/payments/custom-provider/provider', {
    name: config.provider.name,
    description: config.provider.description,
    imageUrl,
    queryUrl: `${config.baseUrl}/query`,
    paymentsUrl: `${config.baseUrl}/payment`,
  });
}

/**
 * Delete this app's payment provider record on a location.
 *
 * registerProvider's comment claimed HighLevel keeps one provider config per
 * app+location. It does not: every POST comes back with a new `_id`, so the
 * old cron left hundreds of records behind and checkout stopped being able to
 * resolve one. Deleting first is the only way back to exactly one.
 *
 * A 404 here means there was nothing to delete, which is a success for our
 * purposes, so it is swallowed rather than thrown.
 */
export async function deleteProvider(env, locationId) {
  try {
    await hlRequest(env, locationId, 'DELETE', '/payments/custom-provider/provider');
    return { deleted: true };
  } catch (err) {
    if (/ 404:/.test(err.message)) return { deleted: false, reason: 'nothing to delete' };
    throw err;
  }
}

/**
 * Clear every provider record for a location, then create exactly one and
 * connect it. This is the repair for a location whose provider list has been
 * filled with duplicates.
 */
export async function resetProvider(env, locationId) {
  const removed = await deleteProvider(env, locationId);
  const created = await registerProvider(env, locationId);
  await connectProviderConfig(env, locationId);
  const keys = await store.getOrCreateIntegrationKeys(env, locationId);
  return {
    locationId,
    removed,
    providerId: created && (created._id || created.id) ? created._id || created.id : null,
    queryUrl: `${getConfig(env).baseUrl}/query`,
    apiKeyLast6: { test: keys.test.apiKey.slice(-6), live: keys.live.apiKey.slice(-6) },
  };
}

/**
 * Ask HighLevel a set of read-only questions about this location's payments
 * setup. Registration succeeds whatever we send, so when checkout offers no
 * provider the only way to tell whether HighLevel still has our integration,
 * still honours our token, and still has the app installed is to ask it.
 * Every probe is a GET and failures are captured rather than thrown.
 */
export async function probeHighLevel(env, locationId) {
  const config = getConfig(env);
  // altId/altType is how the newer payments endpoints scope a request; the
  // older ones take locationId. Send both so each probe gets a fair answer.
  const paths = [
    '/payments/custom-provider/connect',
    '/payments/custom-provider/provider',
    `/payments/integrations/provider/whitelabel?altId=${encodeURIComponent(locationId)}&altType=location`,
    `/payments/orders?limit=1&altId=${encodeURIComponent(locationId)}&altType=location`,
  ];

  let token;
  try {
    token = await getAccessToken(env, locationId);
  } catch (err) {
    return { tokenError: err.message };
  }

  const out = {};
  for (const path of paths) {
    const url = `${config.highlevel.apiBase}${path}${path.includes('?') ? '&' : '?'}locationId=${encodeURIComponent(locationId)}`;
    try {
      const res = await fetch(url, {
        headers: {
          Authorization: `Bearer ${token}`,
          Version: config.highlevel.apiVersion,
          Accept: 'application/json',
        },
      });
      const text = await res.text();
      out[path] = { status: res.status, body: text.slice(0, 6000) };
    } catch (err) {
      out[path] = { error: err.message };
    }
  }
  return out;
}

/**
 * Read back what HighLevel actually has stored for this location. Registering
 * succeeds whatever URLs you send, so this is the only way to see the config
 * checkout is really using, including whether the marketplace app's own
 * payment settings are overriding the per-location ones.
 */
export async function fetchProviderConfig(env, locationId) {
  try {
    return await hlRequest(env, locationId, 'GET', '/payments/custom-provider/provider');
  } catch (err) {
    return { error: err.message };
  }
}

/**
 * Push our generated test/live apiKey+publishableKey pairs to HighLevel.
 * HighLevel echoes apiKey on queryUrl calls and hands publishableKey to the
 * payments iframe — that's how we authenticate traffic back to us.
 */
export async function connectProviderConfig(env, locationId) {
  const keys = await store.getOrCreateIntegrationKeys(env, locationId);
  return hlRequest(env, locationId, 'POST', '/payments/custom-provider/connect', {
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
export async function sendWebhook(env, locationId, event, payload) {
  const config = getConfig(env);
  const keys = await store.getOrCreateIntegrationKeys(env, locationId);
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

export const chargeSnapshotOf = (charge) => ({
  status: charge.status, // 'succeeded' | 'failed' | 'pending'
  amount: charge.amount,
  chargeId: charge.chargeId,
  chargedAt: charge.chargedAt,
});

export const subscriptionSnapshotOf = (sub) => ({
  id: sub.processorSubscriptionId,
  status: sub.status, // 'trialing' | 'active' | 'expired' | 'canceled' | 'unpaid' | 'pending'
  ...(sub.trialEnd ? { trialEnd: sub.trialEnd } : {}),
  createdAt: sub.createdAt,
  ...(sub.nextCharge ? { nextCharge: sub.nextCharge } : {}),
});

/** Typed helpers so call sites can't get an event's mandatory fields wrong. */
export const webhooks = {
  paymentCaptured: (env, locationId, charge) =>
    sendWebhook(env, locationId, 'payment.captured', {
      mode: charge.mode,
      chargeId: charge.chargeId,
      ghlTransactionId: charge.transactionId,
      chargeSnapshot: chargeSnapshotOf(charge),
    }),

  paymentFailed: (env, locationId, charge) =>
    sendWebhook(env, locationId, 'payment.failed', {
      mode: charge.mode,
      chargeId: charge.chargeId,
      ghlTransactionId: charge.transactionId,
      chargeSnapshot: chargeSnapshotOf(charge),
    }),

  paymentPending: (env, locationId, charge) =>
    sendWebhook(env, locationId, 'payment.pending', {
      mode: charge.mode,
      chargeId: charge.chargeId,
      ghlTransactionId: charge.transactionId,
      chargeSnapshot: chargeSnapshotOf(charge),
    }),

  refundProcessed: (env, locationId, charge, refund) =>
    sendWebhook(env, locationId, refund.status === 'succeeded' ? 'refund.success' : 'refund.failed', {
      mode: charge.mode,
      chargeId: charge.chargeId,
      ghlTransactionId: charge.transactionId,
      refundId: refund.refundId,
      amount: refund.amount,
      chargeSnapshot: chargeSnapshotOf(charge),
    }),

  subscriptionActive: (env, locationId, sub, charge) =>
    sendWebhook(env, locationId, 'subscription.active', {
      mode: sub.mode,
      chargeId: charge ? charge.chargeId : sub.firstChargeId,
      ghlTransactionId: charge ? charge.transactionId : undefined,
      ghlSubscriptionId: sub.ghlSubscriptionId,
      subscriptionSnapshot: subscriptionSnapshotOf(sub),
    }),

  subscriptionTrialing: (env, locationId, sub, charge) =>
    sendWebhook(env, locationId, 'subscription.trialing', {
      mode: sub.mode,
      chargeId: charge ? charge.chargeId : sub.firstChargeId,
      ghlTransactionId: charge ? charge.transactionId : undefined,
      ghlSubscriptionId: sub.ghlSubscriptionId,
      subscriptionSnapshot: subscriptionSnapshotOf(sub),
    }),

  /** A recurring cycle billed (or failed) — send both snapshots. */
  subscriptionCharged: (env, locationId, sub, charge) =>
    sendWebhook(env, locationId, 'subscription.charged', {
      mode: sub.mode,
      chargeId: charge.chargeId,
      ghlSubscriptionId: sub.ghlSubscriptionId,
      subscriptionSnapshot: subscriptionSnapshotOf(sub),
      chargeSnapshot: chargeSnapshotOf(charge),
    }),

  /** Status change: canceled, unpaid, expired, plan updated, etc. */
  subscriptionUpdated: (env, locationId, sub) =>
    sendWebhook(env, locationId, 'subscription.updated', {
      mode: sub.mode,
      ghlSubscriptionId: sub.ghlSubscriptionId,
      subscriptionSnapshot: subscriptionSnapshotOf(sub),
    }),
};
