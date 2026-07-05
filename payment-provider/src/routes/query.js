/**
 * queryUrl backend — the single POST endpoint HighLevel calls for
 * server-side payment operations. HighLevel sends { type: ..., apiKey: ... }
 * plus op-specific fields; we authenticate via apiKey (the key we handed
 * HighLevel in the /connect call), dispatch to the PROCESSOR adapter, and
 * answer in the shapes HighLevel expects.
 *
 * Wallid Pay v0.2 capability notes:
 *   verify               ✔ answered from recorded state + live status poll
 *   refund               ✖ no API — reported as failed with a clear message
 *   list_payment_methods ✔ always [] (no card vaulting)
 *   charge_payment       ✖ needs vaulted cards — reported as failed
 *   create/cancel subscription ✖ no API — reported as failed
 */

const express = require('express');
const store = require('../store');
const processor = require('../processor');
const highlevel = require('../highlevel');
const { syncChargeStatus } = require('../chargeSync');

const router = express.Router();

router.post('/query', async (req, res) => {
  const payload = req.body || {};
  const { type } = payload;

  // Requirement: log the full verify payload (and every other op) plus how
  // it was handled. These payloads carry no card data.
  console.log(`[query] <- type=${type}`, JSON.stringify(payload));

  const auth = store.resolveIntegrationKey(payload.apiKey);
  if (!auth) {
    console.warn(`[query] REJECTED type=${type}: unknown apiKey`);
    return res.status(401).json({ success: false, failed: true, message: 'Unknown apiKey' });
  }
  const { locationId, mode } = auth;
  const ctx = processor.buildContext(locationId, mode);

  const respond = (body) => {
    console.log(`[query] -> type=${type} location=${locationId} mode=${mode}`, JSON.stringify(body));
    res.json(body);
  };

  try {
    switch (type) {
      /* ---------------------------------------------------------- */
      case 'verify': {
        // HighLevel asks us to confirm a payment really happened before it
        // marks the order paid. Answer from recorded state; if the charge is
        // still pending (webhook not yet arrived), poll Wallid live so a
        // just-completed hosted checkout verifies correctly.
        const charge = store.getCharge({
          chargeId: payload.chargeId,
          transactionId: payload.transactionId,
        });

        if (charge) {
          await syncChargeStatus(charge);
          const ok = charge.status === 'succeeded';
          console.log(
            `[query] verify: charge ${charge.chargeId} status=${charge.status} -> ${ok ? 'success' : 'failed'}`
          );
          return respond(
            ok
              ? { success: true, chargeSnapshot: highlevel.chargeSnapshotOf(charge) }
              : { failed: true, success: false, chargeSnapshot: highlevel.chargeSnapshotOf(charge) }
          );
        }

        if (payload.subscriptionId) {
          const subscription = store.getSubscription(payload.subscriptionId);
          if (subscription) {
            const ok = ['active', 'trialing', 'scheduled'].includes(subscription.status);
            return respond(
              ok
                ? { success: true, subscriptionSnapshot: highlevel.subscriptionSnapshotOf(subscription) }
                : { failed: true, success: false, subscriptionSnapshot: highlevel.subscriptionSnapshotOf(subscription) }
            );
          }
        }

        console.warn(
          `[query] verify: NO RECORD for chargeId=${payload.chargeId} transactionId=${payload.transactionId} subscriptionId=${payload.subscriptionId} -> failed`
        );
        return respond({ failed: true, success: false, message: 'No matching transaction recorded' });
      }

      /* ---------------------------------------------------------- */
      case 'refund': {
        // Wallid v0.2 has no refund API — processor.refund() reports
        // unsupported and we tell HighLevel the truth, so nothing gets
        // marked refunded that wasn't.
        const result = await processor.refund(ctx, {
          chargeId: payload.chargeId,
          amount: payload.amount,
        });
        if (result.ok) {
          const charge = store.getCharge({ chargeId: payload.chargeId, transactionId: payload.transactionId });
          if (charge) {
            charge.refunds = charge.refunds || [];
            charge.refunds.push({ refundId: result.refundId, amount: result.amount, at: Date.now() });
            highlevel.webhooks.refundProcessed(locationId, charge, result).catch((e) =>
              console.error('[query] refund webhook failed:', e.message)
            );
          }
          return respond({
            success: true,
            message: 'Refund successful',
            id: result.refundId,
            amount: result.amount,
            currency: payload.currency,
          });
        }
        return respond({ success: false, failed: true, message: result.error || 'Refund failed' });
      }

      /* ---------------------------------------------------------- */
      case 'list_payment_methods': {
        // Wallid v0.2 has no card vaulting — adapter returns [], so
        // HighLevel never offers a saved-card flow.
        const methods = await processor.listPaymentMethods(ctx, {
          contactId: payload.contactId,
        });
        return respond(methods);
      }

      /* ---------------------------------------------------------- */
      case 'charge_payment': // off-session charge of a saved payment method
      case 'charge': {
        // Unreachable in practice (no payment methods are ever listed), but
        // answer truthfully if HighLevel calls it anyway.
        return respond({
          success: false,
          failed: true,
          message:
            'Wallid Pay (API v0.2) has no saved-card charging. The customer must pay through the hosted checkout.',
        });
      }

      /* ---------------------------------------------------------- */
      case 'create_subscription': {
        const result = await processor.createSubscription(ctx, {});
        return respond({ success: false, failed: true, message: result.error });
      }

      case 'cancel_subscription': {
        const result = await processor.cancelSubscription(ctx, {});
        return respond({ success: false, failed: true, message: result.error });
      }

      /* ---------------------------------------------------------- */
      default: {
        console.warn(`[query] UNHANDLED type=${type} — full payload logged above`);
        return res.status(400).json({ success: false, failed: true, message: `Unhandled operation type: ${type}` });
      }
    }
  } catch (err) {
    console.error(`[query] type=${type} threw:`, err);
    return res.status(500).json({ success: false, failed: true, message: err.message });
  }
});

module.exports = router;
