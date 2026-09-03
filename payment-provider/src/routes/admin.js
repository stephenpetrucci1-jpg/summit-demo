/**
 * Operational endpoints. These exist because the failure that takes this
 * integration down is silent: HighLevel simply stops offering the provider
 * at checkout ("No valid payment method found") with nothing in its UI to
 * say why. The causes are all repairable, but only if you can see them.
 *
 *   GET  /admin/status     what this worker thinks is connected, per location
 *   POST /admin/reconnect       re-register + re-connect a location (or all)
 *   POST /admin/reset-provider  delete the provider records first, then create one
 *
 * Both require the ADMIN_KEY secret in an `x-admin-key` header, so they can
 * be curled from a laptop without opening anything to the internet.
 */

import { Hono } from 'hono';
import { getConfig } from '../config.js';
import * as store from '../store.js';
import * as processor from '../processor.js';
import * as highlevel from '../highlevel.js';
import * as requestLog from '../requestLog.js';

const admin = new Hono();

/** Constant-time-ish compare so the key can't be probed by timing. */
function keyMatches(provided, expected) {
  if (!expected || !provided || provided.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i += 1) diff |= provided.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

admin.use('/admin/*', async (c, next) => {
  const expected = c.env.ADMIN_KEY || '';
  if (!expected) {
    return c.json(
      { error: 'ADMIN_KEY is not set. Run: npx wrangler secret put ADMIN_KEY' },
      501
    );
  }
  if (!keyMatches(c.req.header('x-admin-key') || '', expected)) {
    return c.json({ error: 'Bad or missing x-admin-key header' }, 401);
  }
  await next();
});

/**
 * Everything needed to tell which of the known failure modes is active,
 * without exposing a single secret.
 */
admin.get('/admin/status', async (c) => {
  const env = c.env;
  const config = getConfig(env);
  const only = c.req.query('locationId');
  const locationIds = only ? [only] : await store.listLocationIds(env.DB);

  const locations = [];
  for (const locationId of locationIds) {
    const installation = await store.getInstallation(env.DB, locationId);
    const creds = await store.getProcessorCredentials(env.DB, locationId);
    const keys = await store.getOrCreateIntegrationKeys(env, locationId);
    const mode = (creds && creds.mode) || config.processor.defaultMode;

    // Does the Wallid credential for the ACTIVE mode still authenticate?
    let wallid = 'not configured';
    if (creds && creds[mode] && creds[mode].keyId) {
      const check = await processor.authenticate(await processor.buildContext(env, locationId, mode));
      wallid = check.ok ? 'ok' : `rejected: ${check.error}`;
    }

    locations.push({
      locationId,
      // What HighLevel says it has, not what we think we sent it.
      highlevelProviderConfig: await highlevel.fetchProviderConfig(env, locationId),
      activeMode: mode,
      highlevelInstall: installation
        ? {
            tokenExpiresAt: new Date(installation.expiresAt).toISOString(),
            tokenExpired: Date.now() >= installation.expiresAt,
            userType: installation.userType,
          }
        : 'MISSING - the app is not installed on this location',
      wallidCredentials: wallid,
      integrationKeys: {
        // Compare these against what HighLevel echoes back in the /query logs.
        testApiKeyLast6: keys.test.apiKey.slice(-6),
        liveApiKeyLast6: keys.live.apiKey.slice(-6),
        derived: Boolean(env.KEY_DERIVATION_SECRET),
      },
    });
  }

  return c.json({
    baseUrl: config.baseUrl,
    registeredQueryUrl: `${config.baseUrl}/query`,
    registeredPaymentsUrl: `${config.baseUrl}/payment`,
    keyDerivationConfigured: Boolean(env.KEY_DERIVATION_SECRET),
    agencyInstall: Boolean(await store.getAnyCompanyInstallation(env.DB)),
    locations,
  });
});

/**
 * Repair. Re-registers the provider (pushing the CURRENT BASE_URL) and
 * re-connects the integration keys, which is what the settings page does on
 * save, minus the need to retype the Wallid credentials.
 */
admin.post('/admin/reconnect', async (c) => {
  const env = c.env;
  const body = await c.req.json().catch(() => ({}));
  const locationIds = body.locationId ? [body.locationId] : await store.listLocationIds(env.DB);

  if (!locationIds.length) {
    return c.json({ success: false, error: 'No installed locations found. Reinstall the app.' }, 404);
  }

  const results = [];
  for (const locationId of locationIds) {
    try {
      results.push({ ...(await highlevel.reconnectLocation(env, locationId)), status: 'reconnected' });
      console.log(`[admin] reconnected ${locationId}`);
    } catch (err) {
      results.push({ locationId, status: 'failed', error: err.message });
      console.error(`[admin] reconnect failed for ${locationId}:`, err.message);
    }
  }

  return c.json({ success: results.every((r) => r.status === 'reconnected'), results });
});

/**
 * Harder repair: delete the location's provider records first, then create
 * exactly one and connect it.
 *
 * Use this rather than /admin/reconnect when checkout reports no valid payment
 * method while everything here looks healthy. Re-registering on top of a pile
 * of duplicate records does not clear them; this does.
 */
admin.post('/admin/reset-provider', async (c) => {
  const env = c.env;
  const body = await c.req.json().catch(() => ({}));
  const locationIds = body.locationId ? [body.locationId] : await store.listLocationIds(env.DB);

  if (!locationIds.length) {
    return c.json({ success: false, error: 'No installed locations found. Reinstall the app.' }, 404);
  }

  const results = [];
  for (const locationId of locationIds) {
    try {
      results.push({ ...(await highlevel.resetProvider(env, locationId)), status: 'reset' });
      console.log(`[admin] provider reset for ${locationId}`);
    } catch (err) {
      results.push({ locationId, status: 'failed', error: err.message });
      console.error(`[admin] provider reset failed for ${locationId}:`, err.message);
    }
  }

  return c.json({ success: results.every((r) => r.status === 'reset'), results });
});

/** Ask HighLevel directly what it has for this location. Read-only. */
admin.get('/admin/ghl-probe', async (c) => {
  const locationId = c.req.query('locationId') || (await store.listLocationIds(c.env.DB))[0];
  if (!locationId) return c.json({ error: 'no installed location' }, 404);
  return c.json({ locationId, probes: await highlevel.probeHighLevel(c.env, locationId) });
});

/** Recent inbound traffic. An empty list means HighLevel never called us. */
admin.get('/admin/requests', async (c) => {
  const entries = await requestLog.recent(c.env.DB, Number(c.req.query('limit') || 60));
  return c.json({ count: entries.length, entries });
});

export default admin;
