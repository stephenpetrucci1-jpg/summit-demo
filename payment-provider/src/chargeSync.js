/**
 * Single place where a charge's status is allowed to change. Both inputs —
 * Wallid webhooks and status polling — funnel through applyChargeStatus(),
 * which persists the transition and notifies HighLevel exactly once per
 * transition (pending -> succeeded/failed).
 *
 * `waitUntil` (from the Workers execution context) keeps the HighLevel
 * notification alive after the response is sent; without it the runtime may
 * cancel in-flight fetches when the handler returns.
 */

import * as processor from './processor.js';
import * as store from './store.js';
import { webhooks } from './highlevel.js';

export async function applyChargeStatus(env, charge, newStatus, statusError, waitUntil) {
  if (charge.status === newStatus) return charge;
  if (charge.status !== 'pending') {
    // succeeded/failed are final — a late or replayed event must not flip them.
    console.warn(
      `[chargeSync] ignoring ${charge.status} -> ${newStatus} for charge ${charge.chargeId} (already final)`
    );
    return charge;
  }

  console.log(`[chargeSync] charge ${charge.chargeId}: pending -> ${newStatus}${statusError ? ` (${statusError})` : ''}`);
  charge.status = newStatus;
  charge.chargedAt = Math.floor(Date.now() / 1000);
  if (statusError) charge.failureReason = statusError;
  await store.updateChargeStatus(env.DB, charge.chargeId, {
    status: charge.status,
    chargedAt: charge.chargedAt,
    failureReason: charge.failureReason,
  });

  const hook = newStatus === 'succeeded' ? webhooks.paymentCaptured : webhooks.paymentFailed;
  const notify = hook(env, charge.locationId, charge).catch((e) =>
    console.error(`[chargeSync] HighLevel webhook for charge ${charge.chargeId} failed:`, e.message)
  );
  if (waitUntil) waitUntil(notify);
  else await notify;
  return charge;
}

/**
 * If the charge is still pending, poll Wallid's GET /status and apply the
 * result. The Wallid docs recommend exactly this as the fallback for missed
 * webhooks.
 */
export async function syncChargeStatus(env, charge, waitUntil) {
  if (charge.status !== 'pending') return charge;
  const ctx = await processor.buildContext(env, charge.locationId, charge.mode);
  const res = await processor.getPaymentStatus(ctx, charge.chargeId);
  if (!res.ok) {
    console.warn(`[chargeSync] status poll failed for ${charge.chargeId}: ${res.error}`);
    return charge;
  }
  if (res.status !== 'pending') {
    await applyChargeStatus(env, charge, res.status, res.statusError, waitUntil);
  }
  return charge;
}
