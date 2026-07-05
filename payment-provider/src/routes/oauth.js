/**
 * OAuth install flow.
 *
 * GET /oauth/callback?code=... — HighLevel redirects here after the user
 * approves the app install. We exchange the code for tokens, store them,
 * then immediately register the payment provider on the location so it
 * shows up under Payments > Integrations.
 */

const express = require('express');
const highlevel = require('../highlevel');

const router = express.Router();

router.get('/oauth/callback', async (req, res) => {
  const { code, error } = req.query;
  if (error) {
    return res.status(400).send(`<h2>Install failed</h2><p>HighLevel returned: ${String(error)}</p>`);
  }
  if (!code) {
    return res.status(400).send('<h2>Missing ?code parameter</h2>');
  }

  try {
    const installation = await highlevel.exchangeCode(code);
    console.log(`[oauth] installed on location ${installation.locationId}`);

    // Register the provider right away so the integration appears in
    // Payments > Integrations without a separate manual step.
    let registration = 'ok';
    try {
      await highlevel.registerProvider(installation.locationId);
    } catch (err) {
      // Non-fatal: the custom page's "Save" retries registration.
      registration = err.message;
      console.error('[oauth] provider registration failed (will retry on credential save):', err.message);
    }

    res.send(`
      <h2>${registration === 'ok' ? 'App installed ✔' : 'App installed (provider registration pending)'}</h2>
      <p>Location: <code>${installation.locationId}</code></p>
      ${registration === 'ok'
        ? '<p>Next: open the app\'s Custom Page inside HighLevel and enter your Wallid Pay credentials.</p>'
        : `<p>Provider registration error (retried automatically when you save credentials): <code>${registration}</code></p>`}
    `);
  } catch (err) {
    console.error('[oauth] token exchange failed:', err.message);
    res.status(500).send(`<h2>Token exchange failed</h2><pre>${err.message}</pre>`);
  }
});

module.exports = router;
