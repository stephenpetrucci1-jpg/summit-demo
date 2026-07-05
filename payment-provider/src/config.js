/**
 * Central config. On Workers, configuration arrives as the `env` object on
 * every request (vars from wrangler.toml + secrets from `wrangler secret`),
 * so this builds the config shape per request — nothing is hardcoded.
 */

export function getConfig(env) {
  return {
    // Public base URL of this worker (no trailing slash). All
    // HighLevel-facing URLs and the Wallid return/webhook URLs derive from it.
    baseUrl: (env.BASE_URL || 'http://localhost:8787').replace(/\/$/, ''),

    highlevel: {
      clientId: env.GHL_CLIENT_ID || '',
      clientSecret: env.GHL_CLIENT_SECRET || '',
      redirectUri: env.GHL_REDIRECT_URI || '',
      ssoKey: env.GHL_SSO_KEY || '',
      apiBase: env.GHL_API_BASE || 'https://services.leadconnectorhq.com',
      apiVersion: env.GHL_API_VERSION || '2021-07-28',
      webhookUrl:
        env.GHL_WEBHOOK_URL ||
        'https://backend.leadconnectorhq.com/payments/custom-provider/webhook',
      marketplaceAppId: env.GHL_MARKETPLACE_APP_ID || '',
    },

    provider: {
      name: env.PROVIDER_NAME || 'Wallid Pay',
      description:
        env.PROVIDER_DESCRIPTION ||
        'Accept card payments via Wallid Pay hosted checkout.',
      imageUrl: env.PROVIDER_IMAGE_URL || '',
    },

    processor: {
      defaultMode: env.PROCESSOR_DEFAULT_MODE || 'test',
      apiBaseTest:
        env.PROCESSOR_API_BASE_TEST || 'https://payment-api.wallid.co/api/payment-gw/v1',
      apiBaseLive:
        env.PROCESSOR_API_BASE_LIVE || 'https://payment-api.wallid.co/api/payment-gw/v1',
      fallbackKeyId: env.WALLID_KEY_ID || '',
      fallbackKeySecret: env.WALLID_KEY_SECRET || '',
      fallbackWebhookSecret: env.WALLID_WEBHOOK_SECRET || '',
    },
  };
}
