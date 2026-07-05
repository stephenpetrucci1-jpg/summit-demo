/**
 * Central config module. Every credential/token comes from env vars —
 * nothing is hardcoded. See .env.example for the full list.
 */
require('dotenv').config();

function required(name) {
  const value = process.env[name];
  if (!value) {
    // Don't crash at import time — the server should boot so pages/health
    // checks work — but make the misconfiguration loud.
    console.warn(`[config] WARNING: missing required env var ${name}`);
  }
  return value || '';
}

const config = {
  port: parseInt(process.env.PORT || '3000', 10),

  // Public base URL of THIS server (no trailing slash), e.g. https://pay.example.com
  // Used to build the URLs registered with HighLevel (queryUrl, paymentsUrl).
  baseUrl: (process.env.BASE_URL || 'http://localhost:3000').replace(/\/$/, ''),

  highlevel: {
    clientId: required('GHL_CLIENT_ID'),
    clientSecret: required('GHL_CLIENT_SECRET'),
    redirectUri: process.env.GHL_REDIRECT_URI || '',
    // Shared secret from the marketplace app's SSO settings. Optional —
    // only needed for the custom page to auto-detect the location.
    ssoKey: process.env.GHL_SSO_KEY || '',
    apiBase: process.env.GHL_API_BASE || 'https://services.leadconnectorhq.com',
    apiVersion: process.env.GHL_API_VERSION || '2021-07-28',
    webhookUrl:
      process.env.GHL_WEBHOOK_URL ||
      'https://backend.leadconnectorhq.com/payments/custom-provider/webhook',
    marketplaceAppId: process.env.GHL_MARKETPLACE_APP_ID || '',
  },

  // How the provider appears inside HighLevel (Payments > Integrations).
  provider: {
    name: process.env.PROVIDER_NAME || 'Wallid Pay',
    description:
      process.env.PROVIDER_DESCRIPTION ||
      'Accept card payments via Wallid Pay across order forms, invoices and payment links.',
    imageUrl: process.env.PROVIDER_IMAGE_URL || '',
  },

  processor: {
    // 'test' | 'live' — which mode new locations default to before the
    // custom page toggle is used.
    defaultMode: process.env.PROCESSOR_DEFAULT_MODE || 'test',
    // Wallid publishes a single base URL (v0.2 has no separate sandbox host);
    // test vs live is a matter of which key pair you use. Both are still
    // overridable in case Wallid provides a sandbox host later.
    apiBaseTest:
      process.env.PROCESSOR_API_BASE_TEST || 'https://payment-api.wallid.co/api/payment-gw/v1',
    apiBaseLive:
      process.env.PROCESSOR_API_BASE_LIVE || 'https://payment-api.wallid.co/api/payment-gw/v1',
    // Optional env-level fallback credentials. Normally credentials are
    // entered per-location on the custom page; these apply when a location
    // has none saved.
    fallbackKeyId: process.env.WALLID_KEY_ID || '',
    fallbackKeySecret: process.env.WALLID_KEY_SECRET || '',
    fallbackWebhookSecret: process.env.WALLID_WEBHOOK_SECRET || '',
  },
};

module.exports = config;
