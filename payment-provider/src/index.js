/**
 * Cloudflare Worker entrypoint. The iframe pages are bundled as text modules
 * (see the [[rules]] block in wrangler.toml) and served straight from the
 * worker — no separate static hosting needed.
 */

import { Hono } from 'hono';
import oauth from './routes/oauth.js';
import query from './routes/query.js';
import api from './routes/api.js';
import wallidWebhook from './routes/wallidWebhook.js';
import admin from './routes/admin.js';
import * as store from './store.js';
import * as highlevel from './highlevel.js';
import paymentHtml from '../public/payment.html';
import customPageHtml from '../public/custom-page.html';
import { logoResponse } from './logo.js';
import * as requestLog from './requestLog.js';

const app = new Hono();

/**
 * Record every inbound request except our own admin reads, so /admin/requests
 * can answer the question that matters when checkout fails: is HighLevel
 * calling this worker at all?
 */
app.use('*', async (c, next) => {
  await next();
  const path = new URL(c.req.url).pathname;
  if (path.startsWith('/admin') || path === '/health' || path === '/logo.png') return;
  c.executionCtx.waitUntil(
    requestLog.record(c.env.DB, {
      method: c.req.method,
      path,
      query: new URL(c.req.url).search.slice(0, 300),
      status: c.res.status,
      note: c.req.header('user-agent') ? c.req.header('user-agent').slice(0, 80) : '',
    })
  );
});

app.route('/', oauth);         // GET  /oauth/callback
app.route('/', query);         // POST /query           (queryUrl)
app.route('/', api);           // /api/*                (iframe backends)
app.route('/', wallidWebhook); // POST /webhooks/wallid (inbound from Wallid)
app.route('/', admin);         // /admin/*              (status + reconnect)

// Iframe pages (loaded inside HighLevel — must never be frame-blocked, and
// Workers don't add X-Frame-Options by default, so nothing to strip).
app.get('/payment', (c) => c.html(paymentHtml));
app.get('/custom-page', (c) => c.html(customPageHtml));

// Where Wallid's hosted checkout redirects the customer afterwards
// (success_url / fail_url). The payment iframe learns the outcome by
// polling, so this page only needs to send the customer back.
app.get('/payment/return', (c) => {
  const ok = c.req.query('outcome') === 'success';
  return c.html(`<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Payment ${ok ? 'complete' : 'not completed'}</title>
<style>body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;
display:flex;align-items:center;justify-content:center;height:100vh;margin:0;color:#1f2937}
.box{text-align:center;max-width:420px;padding:24px}
h1{font-size:22px;margin-bottom:8px}p{color:#6b7280;font-size:15px}</style></head>
<body><div class="box">
<h1>${ok ? 'Payment complete ✔' : 'Payment not completed'}</h1>
<p>${ok
    ? 'You can close this tab and return to the checkout page — your order will finish automatically.'
    : 'The payment was cancelled or declined. Close this tab and return to the checkout page to try again.'}</p>
</div>
<script>setTimeout(function(){ try { window.close(); } catch (e) {} }, 1500);</script>
</body></html>`);
});

// Provider logo — HighLevel requires a public https imageUrl for the payment
// provider, and the payments iframe uses it for Wallid line items too.
app.get('/logo.png', () => logoResponse());

app.get('/health', (c) => c.json({ ok: true }));

/**
 * Scheduled re-registration (cron in wrangler.toml).
 *
 * HighLevel stores the queryUrl, paymentsUrl and integration keys we gave it
 * at install time. If BASE_URL moves or D1 is rebuilt, those go stale and the
 * provider quietly disappears from checkout with no error anywhere. Pushing
 * the current values on a schedule means the integration repairs itself
 * within one cron tick instead of waiting for someone to notice lost sales.
 *
 * Both calls are idempotent, so a healthy install is a no-op.
 */
async function scheduled(event, env, ctx) {
  ctx.waitUntil(
    (async () => {
      const locationIds = await store.listLocationIds(env.DB);
      if (!locationIds.length) {
        console.warn('[cron] no installed locations to re-register');
        return;
      }
      for (const locationId of locationIds) {
        try {
          await highlevel.reconnectLocation(env, locationId);
          console.log(`[cron] re-registered ${locationId}`);
        } catch (err) {
          console.error(`[cron] re-registration failed for ${locationId}:`, err.message);
        }
      }
    })()
  );
}

export default { fetch: app.fetch, scheduled };
