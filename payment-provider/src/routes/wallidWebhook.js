/**
 * Inbound webhooks FROM Wallid (payment reached a final status).
 *
 * Give Wallid this URL when they ask for your webhook endpoint:
 *   {BASE_URL}/webhooks/wallid
 *
 * Per Wallid's docs:
 *  - events arrive as a JSON array (possibly batched),
 *  - signature = "sha256=" + hex(HMAC-SHA256(secret, "{timestamp}.{raw body}")),
 *  - reject stale timestamps (>5 min) and bad signatures with 4xx (no retry),
 *  - answer 2xx fast; Wallid retries on 5xx/network errors only.
 */

import { Hono } from 'hono';
import { Buffer } from 'node:buffer';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { getConfig } from '../config.js';
import * as store from '../store.js';
import { applyChargeStatus } from '../chargeSync.js';

const wallidWebhook = new Hono();

async function candidateSecrets(env) {
  const config = getConfig(env);
  const secrets = await store.listWebhookSecrets(env.DB);
  if (config.processor.fallbackWebhookSecret) secrets.push(config.processor.fallbackWebhookSecret);
  return [...new Set(secrets)];
}

/**
 * Verify against every known secret: the webhook URL is merchant-global,
 * while secrets are stored per location/mode, so any configured secret may
 * have signed this request. Comparison is constant-time per candidate.
 * The signature covers the RAW body bytes exactly as received.
 */
async function verifySignature(env, rawBody, headers) {
  const secrets = await candidateSecrets(env);
  if (secrets.length === 0) {
    // No secret configured anywhere — Wallid won't sign. Process, but warn.
    console.warn('[wallid-webhook] no webhook secret configured; accepting UNSIGNED webhook');
    return { ok: true, unsigned: true };
  }

  const sig = headers.get('X-Webhook-Signature') || '';
  const tsStr = headers.get('X-Webhook-Timestamp') || '';
  const ts = parseInt(tsStr, 10);
  if (!sig) return { ok: false, reason: 'missing X-Webhook-Signature' };
  if (!ts || Math.abs(Date.now() / 1000 - ts) > 300) {
    return { ok: false, reason: 'missing or stale X-Webhook-Timestamp (replay protection)' };
  }

  const message = Buffer.concat([Buffer.from(`${tsStr}.`), Buffer.from(rawBody)]);
  const sigBuf = Buffer.from(sig);
  for (const secret of secrets) {
    const expected = Buffer.from(
      `sha256=${createHmac('sha256', secret).update(message).digest('hex')}`
    );
    if (expected.length === sigBuf.length && timingSafeEqual(expected, sigBuf)) {
      return { ok: true };
    }
  }
  return { ok: false, reason: 'signature mismatch' };
}

wallidWebhook.post('/webhooks/wallid', async (c) => {
  const env = c.env;
  // Raw bytes first — signature verification must happen before parsing.
  const rawBody = await c.req.arrayBuffer();

  const check = await verifySignature(env, rawBody, c.req.raw.headers);
  if (!check.ok) {
    console.warn(`[wallid-webhook] REJECTED: ${check.reason}`);
    // 4xx = permanent per Wallid's retry policy — correct for auth failures.
    return c.text('signature verification failed', 400);
  }

  let parsed = {};
  try {
    parsed = JSON.parse(new TextDecoder().decode(rawBody));
  } catch (_) {
    return c.text('invalid JSON body', 400);
  }
  const events = parsed.events || [];
  console.log(`[wallid-webhook] received ${events.length} event(s)${check.unsigned ? ' (UNSIGNED)' : ''}`);

  for (const event of events) {
    const charge = await store.getCharge(env.DB, {
      chargeId: event.api_payment_id,
      orderId: event.order_id,
    });
    if (!charge) {
      console.warn(
        `[wallid-webhook] event ${event.event_id}: no local charge for api_payment_id=${event.api_payment_id} order_id=${event.order_id} — ignoring`
      );
      continue;
    }
    const mapped =
      event.status === 'SUCCESS' ? 'succeeded' : ['FAILED', 'EXPIRED'].includes(event.status) ? 'failed' : null;
    if (!mapped) {
      console.warn(`[wallid-webhook] event ${event.event_id}: non-final status ${event.status} — ignoring`);
      continue;
    }
    // Updates the charge and relays payment.captured / payment.failed to
    // HighLevel (kept alive via waitUntil — Wallid wants a fast 2xx).
    await applyChargeStatus(env, charge, mapped, event.status_error, (p) => c.executionCtx.waitUntil(p));
  }

  return c.json({ received: events.length });
});

export default wallidWebhook;
