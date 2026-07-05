/**
 * queryUrl backend — the single POST endpoint HighLevel calls for
 * server-side payment operations. HighLevel sends { type: ..., apiKey: ... }
 * plus op-specific fields; we authenticate via apiKey (the key we handed
 * HighLevel in the /connect call), dispatch to the PROCESSOR adapter, and
 * answer in the shapes HighLevel expects.
 */

const express = require('express');
const store = require('../store');
const processor = require('../processor');
const highlevel = require('../highlevel');

const router = express.Router();

router.post('/query', async (req, res) => {
  const payload = req.body || {};
  const { type } = payload;

  // Requirement: log the full verify payload (and every other op) plus how
  // it was handled. Redact nothing here — these payloads carry no card data.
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
        // HighLevel asks us to confirm a payment/subscription really
        // happened before it marks the order paid. Answer from our own
        // recorded state — never blindly return success.
        const charge = store.getCharge({
          chargeId: payload.chargeId,
          transactionId: payload.transactionId,
        });
        const subscription = payload.subscriptionId
          ? store.getSubscription(payload.subscriptionId)
          : null;

        if (charge) {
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

        if (subscription) {
          const ok = ['active', 'trialing', 'scheduled'].includes(subscription.status);
          console.log(
            `[query] verify: subscription ${payload.subscriptionId} status=${subscription.status} -> ${ok ? 'success' : 'failed'}`
          );
          return respond(
            ok
              ? { success: true, subscriptionSnapshot: highlevel.subscriptionSnapshotOf(subscription) }
              : { failed: true, success: false, subscriptionSnapshot: highlevel.subscriptionSnapshotOf(subscription) }
          );
        }

        console.warn(
          `[query] verify: NO RECORD for chargeId=${payload.chargeId} transactionId=${payload.transactionId} subscriptionId=${payload.subscriptionId} -> failed`
        );
        return respond({ failed: true, success: false, message: 'No matching transaction recorded' });
      }

      /* ---------------------------------------------------------- */
      case 'refund': {
        const charge = store.getCharge({
          chargeId: payload.chargeId,
          transactionId: payload.transactionId,
        });
        const result = await processor.refund(ctx, {
          chargeId: payload.chargeId || (charge && charge.chargeId),
          amount: payload.amount,
        });

        if (charge && result.ok) {
          charge.refunds = charge.refunds || [];
          charge.refunds.push({ refundId: result.refundId, amount: result.amount, at: Date.now() });
          // Fire-and-forget: HighLevel already gets the sync response below.
          highlevel.webhooks.refundProcessed(locationId, charge, result).catch((e) =>
            console.error('[query] refund webhook failed:', e.message)
          );
        }

        return respond(
          result.ok
            ? {
                success: true,
                message: 'Refund successful',
                id: result.refundId,
                amount: result.amount,
                currency: payload.currency || (charge && charge.currency),
              }
            : { success: false, failed: true, message: result.error || 'Refund failed' }
        );
      }

      /* ---------------------------------------------------------- */
      case 'list_payment_methods': {
        const methods = await processor.listPaymentMethods(ctx, {
          contactId: payload.contactId,
        });
        return respond(methods);
      }

      /* ---------------------------------------------------------- */
      case 'charge_payment': // off-session charge of a saved payment method
      case 'charge': {
        const result = await processor.charge(ctx, {
          amount: payload.amount,
          currency: payload.currency,
          paymentMethodId: payload.paymentMethodId,
          contactId: payload.contactId,
          description: payload.chargeDescription,
          transactionId: payload.transactionId,
        });

        const charge = store.recordCharge({
          chargeId: result.chargeId || `failed_${payload.transactionId}`,
          transactionId: payload.transactionId,
          locationId,
          mode,
          amount: payload.amount,
          currency: payload.currency,
          status: result.status,
          chargedAt: result.chargedAt,
          refunds: [],
        });

        const hook =
          result.status === 'succeeded'
            ? highlevel.webhooks.paymentCaptured
            : result.status === 'pending'
              ? highlevel.webhooks.paymentPending
              : highlevel.webhooks.paymentFailed;
        hook(locationId, charge).catch((e) =>
          console.error('[query] charge webhook failed:', e.message)
        );

        return respond({
          success: result.ok,
          ...(result.ok ? {} : { failed: true, message: result.error || 'Charge failed' }),
          chargeId: charge.chargeId,
          chargeSnapshot: {
            id: charge.chargeId,
            ...highlevel.chargeSnapshotOf(charge),
          },
        });
      }

      /* ---------------------------------------------------------- */
      case 'create_subscription': {
        const result = await processor.createSubscription(ctx, {
          contactId: payload.contactId,
          paymentMethodId: payload.paymentMethodId,
          amount: payload.amount,
          recurringAmount: payload.recurringAmount ? Number(payload.recurringAmount) : undefined,
          currency: payload.currency,
          startDate: payload.startDate,
          ghlSubscriptionId: payload.subscriptionId,
          productDetails: payload.productDetails,
        });

        if (!result.ok) {
          return respond({ success: false, failed: true, message: result.error || 'Subscription creation failed' });
        }

        const sub = store.recordSubscription({
          ghlSubscriptionId: payload.subscriptionId,
          processorSubscriptionId: result.subscriptionId,
          locationId,
          mode,
          status: result.status,
          createdAt: result.createdAt,
          trialEnd: result.trialEnd,
          nextCharge: result.nextCharge,
          firstChargeId: result.firstChargeId,
          amount: payload.amount,
          currency: payload.currency,
        });

        const snapshot = highlevel.subscriptionSnapshotOf(sub);
        (sub.status === 'trialing'
          ? highlevel.webhooks.subscriptionTrialing
          : highlevel.webhooks.subscriptionActive)(locationId, sub).catch((e) =>
          console.error('[query] subscription webhook failed:', e.message)
        );

        // Snapshot returned both top-level and nested — the docs show the
        // nested form, older examples the flat one; sending both is safe.
        return respond({
          success: true,
          subscriptionId: result.subscriptionId,
          subscriptionSnapshot: snapshot,
          subscription: { subscriptionSnapshot: snapshot },
        });
      }

      /* ---------------------------------------------------------- */
      case 'cancel_subscription': {
        const sub = store.getSubscription(payload.subscriptionId);
        const result = await processor.cancelSubscription(ctx, {
          subscriptionId: sub ? sub.processorSubscriptionId : payload.subscriptionId,
        });

        if (result.ok && sub) {
          sub.status = 'canceled';
          highlevel.webhooks.subscriptionUpdated(locationId, sub).catch((e) =>
            console.error('[query] cancel webhook failed:', e.message)
          );
        }

        return respond(
          result.ok
            ? { success: true, status: 'canceled' }
            : { success: false, failed: true, message: result.error || 'Cancel failed' }
        );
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
