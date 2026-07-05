const path = require('path');
const express = require('express');
const config = require('./config');

const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true }));

// Both HTML pages are served inside HighLevel iframes — never send
// X-Frame-Options / frame-ancestors that would block that.
app.use((req, res, next) => {
  res.removeHeader('X-Frame-Options');
  next();
});

// Routes
app.use(require('./routes/oauth'));   // GET  /oauth/callback
app.use(require('./routes/query'));   // POST /query        (queryUrl)
app.use(require('./routes/api'));     // POST /api/*        (iframe backends)

// Iframe pages
app.get('/payment', (_req, res) =>
  res.sendFile(path.join(__dirname, '..', 'public', 'payment.html'))
);
app.get('/custom-page', (_req, res) =>
  res.sendFile(path.join(__dirname, '..', 'public', 'custom-page.html'))
);

app.get('/health', (_req, res) => res.json({ ok: true }));

app.listen(config.port, () => {
  console.log(`Custom payment provider listening on :${config.port}`);
  console.log('URLs to paste into the HighLevel app config:');
  console.log(`  Redirect URI : ${config.baseUrl}/oauth/callback`);
  console.log(`  queryUrl     : ${config.baseUrl}/query`);
  console.log(`  paymentsUrl  : ${config.baseUrl}/payment`);
  console.log(`  Custom Page  : ${config.baseUrl}/custom-page`);
});
