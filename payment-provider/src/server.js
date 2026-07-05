const path = require('path');
const express = require('express');
const config = require('./config');

const app = express();
// Keep the raw body bytes: Wallid webhook signatures are HMACs over the
// exact bytes received, so verification must happen pre-parse.
app.use(express.json({ limit: '1mb', verify: (req, _res, buf) => { req.rawBody = buf; } }));
app.use(express.urlencoded({ extended: true }));

// Both HTML pages are served inside HighLevel iframes — never send
// X-Frame-Options / frame-ancestors that would block that.
app.use((req, res, next) => {
  res.removeHeader('X-Frame-Options');
  next();
});

// Routes
app.use(require('./routes/oauth'));         // GET  /oauth/callback
app.use(require('./routes/query'));         // POST /query           (queryUrl)
app.use(require('./routes/api'));           // /api/*                (iframe backends)
app.use(require('./routes/wallidWebhook')); // POST /webhooks/wallid (inbound from Wallid)

// Iframe pages
app.get('/payment', (_req, res) =>
  res.sendFile(path.join(__dirname, '..', 'public', 'payment.html'))
);
app.get('/custom-page', (_req, res) =>
  res.sendFile(path.join(__dirname, '..', 'public', 'custom-page.html'))
);

// Where Wallid's hosted checkout redirects the customer afterwards
// (success_url / fail_url). The payment iframe learns the outcome by
// polling, so this page only needs to send the customer back.
app.get('/payment/return', (req, res) => {
  const ok = req.query.outcome === 'success';
  res.send(`<!DOCTYPE html>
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

app.get('/health', (_req, res) => res.json({ ok: true }));

app.listen(config.port, () => {
  console.log(`Custom payment provider listening on :${config.port}`);
  console.log('URLs to paste into the HighLevel app config:');
  console.log(`  Redirect URI : ${config.baseUrl}/oauth/callback`);
  console.log(`  queryUrl     : ${config.baseUrl}/query`);
  console.log(`  paymentsUrl  : ${config.baseUrl}/payment`);
  console.log(`  Custom Page  : ${config.baseUrl}/custom-page`);
  console.log('URL to give Wallid for their webhooks:');
  console.log(`  Webhook URL  : ${config.baseUrl}/webhooks/wallid`);
});
