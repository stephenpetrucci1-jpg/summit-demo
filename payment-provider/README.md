# HighLevel Custom Payment Provider — Wallid Pay (Cloudflare Workers)

Cloudflare Worker that registers a custom payment provider on a HighLevel
(GoHighLevel) account so **Wallid Pay** handles card payments across order
forms, invoices and payment links. Built with Hono + D1 (Cloudflare's
SQLite), so all state — OAuth tokens, credentials, charge records — survives
deploys and restarts.

Wallid (Payment Gateway API v0.2) is a **hosted-checkout** gateway: we create
a payment session, the customer pays on Wallid's own page, and the result
comes back via Wallid's webhook (with status polling as fallback). No card
data ever touches this worker — good news for PCI scope.

All Wallid-facing calls live in one adapter, [`src/processor.js`](src/processor.js).

## Capabilities (dictated by Wallid API v0.2)

| HighLevel feature                  | Status | Why                                        |
| ---------------------------------- | ------ | ------------------------------------------ |
| One-time payments (order forms, invoices, payment links) | ✅ | Hosted checkout via `POST /create` |
| Payment verification (`verify`)    | ✅     | Recorded state + live `GET /status` poll   |
| Refunds from inside HighLevel      | ❌     | No refund endpoint in Wallid v0.2 — HighLevel is told the refund failed; process refunds with Wallid directly |
| Saved cards / card-on-file         | ❌     | No vaulting API — `list_payment_methods` returns `[]`, `addCardOnFileSupported:false` |
| Subscriptions / recurring          | ❌     | No subscription API and no vaulting to bill cycles ourselves |

The unsupported ops still answer HighLevel truthfully (failure + clear
message) — nothing is simulated. When Wallid ships those APIs, implement the
matching `TODO(WallidPay)` stubs in `src/processor.js` and the wiring
activates automatically. **Until then, only sell one-time products through
this provider.**

## Layout

```
wrangler.toml       Workers config: vars, D1 binding, secret list
schema.sql          D1 schema (installations, credentials, keys, charges)
src/
  index.js          Hono app: routes, iframe pages, /payment/return
  config.js         env -> config (vars + `wrangler secret` values)
  store.js          D1 store (persistent)
  highlevel.js      HL API client: OAuth tokens, provider registration,
                    outbound payment webhooks to HighLevel
  processor.js      ★ Wallid adapter (create/status implemented; refund,
                    vaulting, subscriptions stubbed pending Wallid support)
  chargeSync.js     single place charge status changes; relays to HighLevel
  routes/
    oauth.js         GET  /oauth/callback
    query.js         POST /query           (HighLevel's queryUrl)
    api.js           /api/*                (iframe backends, SSO decrypt)
    wallidWebhook.js POST /webhooks/wallid (inbound from Wallid, HMAC-verified)
public/
  payment.html      paymentsUrl iframe — launches Wallid hosted checkout,
                    polls status, speaks HL's postMessage contract
  custom-page.html  Custom Page iframe — Wallid Key ID/Secret + webhook
                    secret, test/live toggle
```

## Payment flow

```
HighLevel order form
  └─ loads /payment iframe ──> custom_provider_ready
       HighLevel ──> payment_initiate_props (amount, currency, transactionId…)
  └─ customer clicks "Pay with Wallid"
       iframe ──> POST /api/payments/session
         worker ──> Wallid POST /create ──> payment_link (charge recorded 'pending')
       iframe opens payment_link in a new tab; customer pays on Wallid's page
  └─ result arrives two ways (first one wins):
       Wallid ──> POST /webhooks/wallid  (signature-verified)
       iframe polls GET /api/payments/status (which polls Wallid GET /status)
  └─ on success: iframe ──> custom_element_success_response {chargeId}
       HighLevel ──> POST /query {type:'verify', chargeId} ──> answered from
       recorded state (+ one live status poll if still pending)
  └─ worker also notifies HighLevel via payment.captured / payment.failed
```

## Deploy to Cloudflare

```bash
cd payment-provider
npm install
npx wrangler login                                   # once

# 1. Create the D1 database and apply the schema
npx wrangler d1 create payment-provider              # copy database_id into wrangler.toml
npx wrangler d1 execute payment-provider --remote --file=./schema.sql

# 2. Set secrets (values from the HighLevel marketplace app)
npx wrangler secret put GHL_CLIENT_ID
npx wrangler secret put GHL_CLIENT_SECRET
npx wrangler secret put GHL_SSO_KEY                  # optional (custom-page SSO)
npx wrangler secret put KEY_DERIVATION_SECRET        # REQUIRED, see below
npx wrangler secret put ADMIN_KEY                    # REQUIRED for /admin/*

# 3. Set BASE_URL + GHL_REDIRECT_URI in wrangler.toml, then deploy
npx wrangler deploy
```

The first deploy prints your `*.workers.dev` URL — you can use that as
`BASE_URL` (update wrangler.toml and redeploy), or attach a custom domain in
the Cloudflare dashboard (Workers → your worker → Settings → Domains &
Routes) and use that instead.

## Local development

```bash
cp .dev.vars.example .dev.vars   # fill in local secrets
npx wrangler d1 execute payment-provider --local --file=./schema.sql
npm run dev                      # http://localhost:8787, local D1
```

To test against real HighLevel/Wallid from local, tunnel with
`cloudflared tunnel --url http://localhost:8787` and set the tunnel URL as
`BASE_URL` in `.dev.vars`.

## URLs to paste into the HighLevel app config

With `BASE_URL=https://pay.yourdomain.com` (or your workers.dev URL):

| Setting                          | URL                                         |
| -------------------------------- | ------------------------------------------- |
| OAuth Redirect URI               | `https://pay.yourdomain.com/oauth/callback` |
| Payment provider **queryUrl**    | `https://pay.yourdomain.com/query`          |
| Payment provider **paymentsUrl** | `https://pay.yourdomain.com/payment`        |
| Custom Page URL                  | `https://pay.yourdomain.com/custom-page`    |

**URL to give Wallid** (they configure webhooks per merchant — ask them to
point webhooks at this, and agree a webhook secret):

| Setting            | URL                                          |
| ------------------ | -------------------------------------------- |
| Wallid webhook URL | `https://pay.yourdomain.com/webhooks/wallid` |

Marketplace app checklist (app.gohighlevel.com → Developer / Marketplace):

1. Create a **private** app, distribution type Sub-account (Location).
2. Add OAuth scopes: `payments/orders.readonly`, `payments/orders.write`,
   `payments/integration.readonly`, `payments/integration.write`,
   `payments/transactions.readonly` (plus any others your account requires).
3. Set the Redirect URI from the table above; put the Client ID/Secret into
   secrets (`wrangler secret put ...`).
4. Enable the **Payments Provider** module and enter queryUrl/paymentsUrl —
   this worker also (re-)registers them programmatically after install, so
   `BASE_URL` is the source of truth.
5. Add a **Custom Page** pointing at the URL above. If you enable SSO on the
   app, set the shared secret (`wrangler secret put GHL_SSO_KEY`) so the page
   auto-detects the location; otherwise paste the location ID manually.

## Install / configure flow

1. Install the app on your location. HighLevel redirects to
   `/oauth/callback`, which exchanges the code for access+refresh tokens
   (auto-refreshed 60s before expiry) and registers the provider.
2. Open the app's Custom Page and enter your **Wallid API Key ID, Key
   Secret**, and (recommended) the **webhook secret** you agreed with Wallid,
   per mode (test/live). Saving:
   - validates the keys against Wallid (`authenticate()` probes `GET /status`
     — a 404 proves auth works, a 401 rejects the save),
   - generates per-location `apiKey`/`publishableKey` pairs for HighLevel and
     pushes them via `POST /payments/custom-provider/connect`.
   Those generated keys authenticate traffic *from* HighLevel: `apiKey` comes
   back on every queryUrl call, `publishableKey` on every iframe payment.
3. In HighLevel go to **Payments → Integrations**, select the provider, and
   switch test/live mode as needed. Wallid v0.2 has one API host — "test
   mode" means using whatever test keys Wallid gives you.

## When checkout says "No valid payment method found"

HighLevel shows that message whenever the provider fails to answer, and it
never says why. Work it in this order.

```bash
# 1. What does the worker think is connected?
curl -H "x-admin-key: $ADMIN_KEY" https://pay.yourdomain.com/admin/status

# 2. Repair: re-push the current URLs and integration keys to HighLevel
curl -X POST -H "x-admin-key: $ADMIN_KEY" https://pay.yourdomain.com/admin/reconnect

# 3. Watch a real checkout attempt
npx wrangler tail
```

What each symptom means:

| Signal | Cause | Fix |
| --- | --- | --- |
| `[query] REJECTED: unknown apiKey` in `wrangler tail` | HighLevel is sending keys this worker no longer has, usually after D1 was rebuilt or re-bound | `POST /admin/reconnect`, then set `KEY_DERIVATION_SECRET` so it cannot recur |
| Nothing at all in `wrangler tail` during checkout | HighLevel is calling a stale URL, so `BASE_URL` moved after registration | Fix `BASE_URL`, redeploy, `POST /admin/reconnect` |
| `/admin/status` shows `highlevelInstall: MISSING` | The app is not installed on that location | Reinstall the app, then re-save credentials |
| `/admin/status` shows `wallidCredentials: rejected` | Wallid keys rotated or the merchant account is closed | New keys from Wallid, re-save on the settings page |
| `/admin/status` shows `activeMode: live` with no live credentials | Live mode was switched on but only test keys were entered | Enter live keys on the settings page in Live mode |
| HighLevel 401s in the log | The OAuth refresh token is dead | Reinstall the app on the location |

`KEY_DERIVATION_SECRET` is what stops the first row happening again. The keys
HighLevel stores at connect time must never change behind its back. With the
secret set they are derived from it, so a wiped or rebuilt D1 regenerates
byte-identical keys. Existing rows always win, so setting it on a live install
rotates nothing.

The cron in `wrangler.toml` re-pushes provider config every 6 hours, so a
moved `BASE_URL` or a rebuilt database repairs itself within one tick rather
than sitting there costing sales.

## Implementation notes

- **Amounts**: HighLevel sends decimal major units (`49.99`); Wallid wants
  minor units (`4999`). `processor.toMinorUnits()` converts, including
  zero-decimal currencies (JPY etc.).
- **Line items**: Wallid requires ≥1 item with name/category/price/image/
  product URL — all mandatory. HighLevel's `productDetails` don't reliably
  carry images/URLs, so we send one aggregate line item for the order total
  (names joined from productDetails when present).
- **`order_id` uniqueness**: Wallid requires it per merchant, and a customer
  can retry a failed HL transaction — so each session gets
  `<transactionId>-<random>` and webhooks are matched by `api_payment_id`.
- **Webhook security** (`routes/wallidWebhook.js`): HMAC-SHA256 over
  `"{timestamp}.{raw body bytes}"`, constant-time compare, ±5 min timestamp
  window (replay protection), 400 on failure (Wallid treats 4xx as permanent).
  If no secret is configured anywhere, unsigned webhooks are accepted with a
  loud warning — set one.
- **Status transitions** (`chargeSync.js`): all changes funnel through one
  function; `succeeded`/`failed` are final, so replayed webhooks or late
  polls can't flip an outcome, and HighLevel is notified exactly once per
  transition (`payment.captured` / `payment.failed`). Outbound notifications
  run under `waitUntil` so the Workers runtime doesn't cancel them.
- **Integration keys** (`store.getOrCreateIntegrationKeys`): derived by
  HMAC-SHA256 from `KEY_DERIVATION_SECRET` when a row is missing, so they
  survive losing D1. Random (with a loud warning) if the secret is unset.
- **Token refresh races**: HighLevel rotates the refresh token on every use
  and Workers hold no lock, so `getAccessToken` re-reads the installation
  after a failed refresh in case a concurrent request already stored a fresh
  pair, before falling back to re-minting from the agency install.
- **`verify` logging**: every queryUrl payload and the decision taken is
  logged per the debugging requirement — view live with
  `npx wrangler tail`.

## Where the remaining Wallid work lives

Everything is in **`src/processor.js`**:

| Function               | Status                                            |
| ---------------------- | ------------------------------------------------- |
| `authenticate()`       | ✅ implemented (auth probe via `GET /status`)      |
| `charge()`             | ✅ implemented (`POST /create` hosted session)     |
| `getPaymentStatus()`   | ✅ implemented (`GET /status`)                     |
| `refund()`             | 🔲 `TODO(WallidPay)` — no API yet                  |
| `listPaymentMethods()` | 🔲 `TODO(WallidPay)` — no vaulting API yet         |
| `createSubscription()` | 🔲 `TODO(WallidPay)` — no subscription API yet     |
| `cancelSubscription()` | 🔲 `TODO(WallidPay)` — no subscription API yet     |

## Notes / remaining gaps

- HighLevel payload field names follow the current public docs; if HighLevel
  ships a new API version, re-check the shapes in `routes/query.js` and the
  webhook event names in `highlevel.js`.
- The old Express/in-memory version lives in git history (pre-Workers
  commits) if you ever need to run it on a traditional host.
