/**
 * D1-backed store. Every function takes the D1 binding (env.DB) as its first
 * argument. Records survive deploys and restarts — this replaced the v1
 * in-memory Maps.
 */

function randHex(bytes) {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return [...buf].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** HMAC-SHA256 as lowercase hex. Used to derive integration keys. */
async function hmacHex(secret, message) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/* ------------------------------------------------------------------ */
/* Installations (OAuth tokens)                                         */
/* ------------------------------------------------------------------ */

export async function saveInstallation(db, locationId, t) {
  await db
    .prepare(
      `INSERT OR REPLACE INTO installations
       (location_id, access_token, refresh_token, expires_at, company_id, user_type)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6)`
    )
    .bind(locationId, t.accessToken, t.refreshToken, t.expiresAt, t.companyId || null, t.userType || null)
    .run();
}

export async function getInstallation(db, locationId) {
  const row = await db
    .prepare('SELECT * FROM installations WHERE location_id = ?1')
    .bind(locationId)
    .first();
  if (!row) return null;
  return {
    locationId: row.location_id,
    accessToken: row.access_token,
    refreshToken: row.refresh_token,
    expiresAt: row.expires_at,
    companyId: row.company_id,
    userType: row.user_type,
  };
}

/**
 * Agency/company-level installs give a company token (no locationId). We store
 * it in the same table under a `company:<id>` key so we can later mint a
 * location token from it (see highlevel.mintLocationToken). Reusing the table
 * avoids a schema migration.
 */
export async function saveCompanyInstallation(db, companyId, t) {
  await saveInstallation(db, `company:${companyId}`, { ...t, companyId, userType: 'Company' });
}

/** The most recent company install (this is a private, single-agency app). */
export async function getAnyCompanyInstallation(db) {
  const row = await db
    .prepare("SELECT * FROM installations WHERE user_type = 'Company' LIMIT 1")
    .first();
  if (!row) return null;
  return {
    companyId: row.company_id,
    accessToken: row.access_token,
    refreshToken: row.refresh_token,
    expiresAt: row.expires_at,
    userType: row.user_type,
  };
}

/* ------------------------------------------------------------------ */
/* Wallid credentials (from the custom page)                            */
/* ------------------------------------------------------------------ */

/** creds: { mode, test?: {keyId,keySecret,webhookSecret}, live?: {...} } */
export async function saveProcessorCredentials(db, locationId, creds) {
  const existing = (await getProcessorCredentials(db, locationId)) || { test: {}, live: {} };
  const merged = {
    mode: creds.mode || existing.mode || 'test',
    test: { ...existing.test, ...(creds.test || {}) },
    live: { ...existing.live, ...(creds.live || {}) },
  };
  await db
    .prepare(
      `INSERT OR REPLACE INTO processor_credentials
       (location_id, active_mode,
        test_key_id, test_key_secret, test_webhook_secret,
        live_key_id, live_key_secret, live_webhook_secret)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`
    )
    .bind(
      locationId,
      merged.mode,
      merged.test.keyId || null,
      merged.test.keySecret || null,
      merged.test.webhookSecret || null,
      merged.live.keyId || null,
      merged.live.keySecret || null,
      merged.live.webhookSecret || null
    )
    .run();
}

export async function getProcessorCredentials(db, locationId) {
  const row = await db
    .prepare('SELECT * FROM processor_credentials WHERE location_id = ?1')
    .bind(locationId)
    .first();
  if (!row) return null;
  return {
    mode: row.active_mode,
    test: { keyId: row.test_key_id, keySecret: row.test_key_secret, webhookSecret: row.test_webhook_secret },
    live: { keyId: row.live_key_id, keySecret: row.live_key_secret, webhookSecret: row.live_webhook_secret },
  };
}

/** All configured Wallid webhook secrets — used to verify inbound webhooks. */
export async function listWebhookSecrets(db) {
  const { results } = await db
    .prepare('SELECT test_webhook_secret, live_webhook_secret FROM processor_credentials')
    .all();
  const secrets = new Set();
  for (const row of results || []) {
    if (row.test_webhook_secret) secrets.add(row.test_webhook_secret);
    if (row.live_webhook_secret) secrets.add(row.live_webhook_secret);
  }
  return [...secrets];
}

/* ------------------------------------------------------------------ */
/* Integration keys (ours, handed to HighLevel via /connect)            */
/* ------------------------------------------------------------------ */

/**
 * The keys we hand HighLevel via /connect.
 *
 * These MUST stay stable for the life of an install: HighLevel stores them
 * and echoes apiKey on every queryUrl call. If they ever change without
 * HighLevel being told, every call fails auth and the provider silently
 * stops being offered at checkout ("No valid payment method found").
 *
 * So when a row is missing we DERIVE the key from KEY_DERIVATION_SECRET
 * rather than minting a random one. A wiped, rebuilt or re-bound D1 then
 * regenerates byte-identical keys and the install keeps working. Existing
 * rows always win, so setting the secret later never rotates a live key.
 */
export async function getOrCreateIntegrationKeys(env, locationId) {
  const db = env.DB;
  const { results } = await db
    .prepare('SELECT * FROM integration_keys WHERE location_id = ?1')
    .bind(locationId)
    .all();

  const keys = {};
  for (const row of results || []) {
    keys[row.mode] = { apiKey: row.api_key, publishableKey: row.publishable_key };
  }

  const seed = env.KEY_DERIVATION_SECRET || '';
  for (const mode of ['test', 'live']) {
    if (keys[mode]) continue;

    if (seed) {
      keys[mode] = {
        apiKey: `sk_${mode}_${(await hmacHex(seed, `${locationId}:${mode}:api`)).slice(0, 48)}`,
        publishableKey: `pk_${mode}_${(await hmacHex(seed, `${locationId}:${mode}:pub`)).slice(0, 48)}`,
      };
      console.log(`[store] derived ${mode} integration keys for location ${locationId}`);
    } else {
      console.warn(
        '[store] KEY_DERIVATION_SECRET is not set, so integration keys are RANDOM. ' +
          'If D1 is wiped or re-bound, HighLevel keeps the old keys and every /query call ' +
          'returns 401, which shows in HighLevel as no valid payment method. Fix with: ' +
          'npx wrangler secret put KEY_DERIVATION_SECRET'
      );
      keys[mode] = { apiKey: `sk_${mode}_${randHex(24)}`, publishableKey: `pk_${mode}_${randHex(24)}` };
    }

    await db
      .prepare(
        `INSERT OR REPLACE INTO integration_keys (location_id, mode, api_key, publishable_key)
         VALUES (?1, ?2, ?3, ?4)`
      )
      .bind(locationId, mode, keys[mode].apiKey, keys[mode].publishableKey)
      .run();
  }
  return keys;
}

/** Every location this worker has an install for (company rows excluded). */
export async function listLocationIds(db) {
  const { results } = await db.prepare('SELECT location_id, user_type FROM installations').all();
  return (results || [])
    .map((r) => r.location_id)
    .filter((id) => id && !id.startsWith('company:'));
}

/** Resolve an apiKey (queryUrl) or publishableKey (iframe) -> {locationId, mode}. */
export async function resolveIntegrationKey(db, key) {
  if (!key) return null;
  const row = await db
    .prepare('SELECT location_id, mode FROM integration_keys WHERE api_key = ?1 OR publishable_key = ?1')
    .bind(key)
    .first();
  return row ? { locationId: row.location_id, mode: row.mode } : null;
}

/* ------------------------------------------------------------------ */
/* Charges                                                              */
/* ------------------------------------------------------------------ */

function rowToCharge(row) {
  if (!row) return null;
  return {
    chargeId: row.charge_id,
    orderId: row.order_id,
    transactionId: row.transaction_id,
    subscriptionId: row.subscription_id,
    locationId: row.location_id,
    mode: row.mode,
    amount: row.amount,
    currency: row.currency,
    status: row.status,
    chargedAt: row.charged_at,
    paymentLink: row.payment_link,
    failureReason: row.failure_reason,
    refunds: JSON.parse(row.refunds_json || '[]'),
  };
}

export async function recordCharge(db, c) {
  await db
    .prepare(
      `INSERT OR REPLACE INTO charges
       (charge_id, order_id, transaction_id, subscription_id, location_id, mode,
        amount, currency, status, charged_at, payment_link, failure_reason, refunds_json)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)`
    )
    .bind(
      c.chargeId,
      c.orderId || null,
      c.transactionId || null,
      c.subscriptionId || null,
      c.locationId,
      c.mode,
      c.amount,
      c.currency,
      c.status,
      c.chargedAt,
      c.paymentLink || null,
      c.failureReason || null,
      JSON.stringify(c.refunds || [])
    )
    .run();
  return c;
}

export async function getCharge(db, { chargeId, transactionId, orderId }) {
  if (chargeId) {
    const row = await db.prepare('SELECT * FROM charges WHERE charge_id = ?1').bind(chargeId).first();
    if (row) return rowToCharge(row);
  }
  if (transactionId) {
    const row = await db
      .prepare('SELECT * FROM charges WHERE transaction_id = ?1 ORDER BY charged_at DESC LIMIT 1')
      .bind(transactionId)
      .first();
    if (row) return rowToCharge(row);
  }
  if (orderId) {
    const row = await db.prepare('SELECT * FROM charges WHERE order_id = ?1').bind(orderId).first();
    if (row) return rowToCharge(row);
  }
  return null;
}

/** Persist a status transition (chargeSync is the only caller). */
export async function updateChargeStatus(db, chargeId, { status, chargedAt, failureReason }) {
  await db
    .prepare(
      `UPDATE charges SET status = ?2, charged_at = ?3,
       failure_reason = COALESCE(?4, failure_reason) WHERE charge_id = ?1`
    )
    .bind(chargeId, status, chargedAt, failureReason || null)
    .run();
}

export async function appendChargeRefund(db, chargeId, refund) {
  const charge = await getCharge(db, { chargeId });
  if (!charge) return;
  charge.refunds.push(refund);
  await db
    .prepare('UPDATE charges SET refunds_json = ?2 WHERE charge_id = ?1')
    .bind(chargeId, JSON.stringify(charge.refunds))
    .run();
}

/* ------------------------------------------------------------------ */
/* Subscriptions (wiring for when Wallid ships a subscription API)      */
/* ------------------------------------------------------------------ */

export async function recordSubscription(db, s) {
  await db
    .prepare(
      `INSERT OR REPLACE INTO subscriptions
       (ghl_subscription_id, processor_subscription_id, location_id, mode, status,
        created_at, trial_end, next_charge, first_charge_id, amount, currency)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)`
    )
    .bind(
      s.ghlSubscriptionId,
      s.processorSubscriptionId || null,
      s.locationId,
      s.mode,
      s.status,
      s.createdAt || null,
      s.trialEnd || null,
      s.nextCharge || null,
      s.firstChargeId || null,
      s.amount || null,
      s.currency || null
    )
    .run();
  return s;
}

export async function getSubscription(db, ghlSubscriptionId) {
  const row = await db
    .prepare('SELECT * FROM subscriptions WHERE ghl_subscription_id = ?1')
    .bind(ghlSubscriptionId)
    .first();
  if (!row) return null;
  return {
    ghlSubscriptionId: row.ghl_subscription_id,
    processorSubscriptionId: row.processor_subscription_id,
    locationId: row.location_id,
    mode: row.mode,
    status: row.status,
    createdAt: row.created_at,
    trialEnd: row.trial_end,
    nextCharge: row.next_charge,
    firstChargeId: row.first_charge_id,
    amount: row.amount,
    currency: row.currency,
  };
}
