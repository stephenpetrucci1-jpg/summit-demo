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

const crypto = require('crypto');
const express = require('express');
const config = require('../config');
const store = require('../store');
const { applyChargeStatus } = require('../chargeSync');

const router = express.Router();

function candidateSecrets() {
  const secrets = store.listWebhookSecrets();
  if (config.processor.fallbackWebhookSecret) secrets.push(config.processor.fallbackWebhookSecret);
  return [...new Set(secrets)];
}

/**
 * Verify against every known secret: the webhook URL is merchant-global,
 * while secrets are stored per location/mode, so any configured secret may
 * have signed this request. Comparison is constant-time per candidate.
 */
function verifySignature(req) {
  const secrets = candidateSecrets();
  if (secrets.length === 0) {
    // No secret configured anywhere — Wallid won't sign. Process, but warn.
    console.warn('[wallid-webhook] no webhook secret configured; accepting UNSIGNED webhook');
    return { ok: true, unsigned: true };
  }

  const sig = req.get('X-Webhook-Signature') || '';
  const tsStr = req.get('X-Webhook-Timestamp') || '';
  const ts = parseInt(tsStr, 10);
  if (!sig) return { ok: false, reason: 'missing X-Webhook-Signature' };
  if (!ts || Math.abs(Date.now() / 1000 - ts) > 300) {
    return { ok: false, reason: 'missing or stale X-Webhook-Timestamp (replay protection)' };
  }

  // Sign the RAW body bytes exactly as received (captured in server.js
  // before JSON parsing), prefixed with "{timestamp}.".
  const message = Buffer.concat([Buffer.from(`${tsStr}.`), req.rawBody || Buffer.alloc(0)]);
  const sigBuf = Buffer.from(sig);
  for (const secret of secrets) {
    const expected = Buffer.from(
      `sha256=${crypto.createHmac('sha256', secret).update(message).digest('hex')}`
    );
    if (expected.length === sigBuf.length && crypto.timingSafeEqual(expected, sigBuf)) {
      return { ok: true };
    }
  }
  return { ok: false, reason: 'signature mismatch' };
}

router.post('/webhooks/wallid', (req, res) => {
  const check = verifySignature(req);
  if (!check.ok) {
    console.warn(`[wallid-webhook] REJECTED: ${check.reason}`);
    // 4xx = permanent per Wallid's retry policy — correct for auth failures.
    return res.status(400).send('signature verification failed');
  }

  const events = (req.body && req.body.events) || [];
  console.log(`[wallid-webhook] received ${events.length} event(s)${check.unsigned ? ' (UNSIGNED)' : ''}`);

  for (const event of events) {
    const charge = store.getCharge({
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
    // HighLevel (async, fire-and-forget — Wallid wants a fast 2xx).
    applyChargeStatus(charge, mapped, event.status_error);
  }

  res.status(200).json({ received: events.length });
});

module.exports = router;
