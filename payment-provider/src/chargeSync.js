/**
 * Single place where a charge's status is allowed to change. Both inputs —
 * Wallid webhooks and status polling — funnel through applyChargeStatus(),
 * which updates the store and notifies HighLevel exactly once per
 * transition (pending -> succeeded/failed).
 */

const processor = require('./processor');
const highlevel = require('./highlevel');

function applyChargeStatus(charge, newStatus, statusError) {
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

  const hook =
    newStatus === 'succeeded' ? highlevel.webhooks.paymentCaptured : highlevel.webhooks.paymentFailed;
  hook(charge.locationId, charge).catch((e) =>
    console.error(`[chargeSync] HighLevel webhook for charge ${charge.chargeId} failed:`, e.message)
  );
  return charge;
}

/**
 * If the charge is still pending, poll Wallid's GET /status and apply the
 * result. The Wallid docs recommend exactly this as the fallback for missed
 * webhooks.
 */
async function syncChargeStatus(charge) {
  if (charge.status !== 'pending') return charge;
  const ctx = processor.buildContext(charge.locationId, charge.mode);
  const res = await processor.getPaymentStatus(ctx, charge.chargeId);
  if (!res.ok) {
    console.warn(`[chargeSync] status poll failed for ${charge.chargeId}: ${res.error}`);
    return charge;
  }
  if (res.status !== 'pending') applyChargeStatus(charge, res.status, res.statusError);
  return charge;
}

module.exports = { applyChargeStatus, syncChargeStatus };
