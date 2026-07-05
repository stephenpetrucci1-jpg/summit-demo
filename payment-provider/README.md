# HighLevel Custom Payment Provider — Wallid Pay

Node.js/Express backend that registers a custom payment provider on a
HighLevel (GoHighLevel) account so **Wallid Pay** handles card payments
across order forms, invoices and payment links.

Wallid (Payment Gateway API v0.2) is a **hosted-checkout** gateway: we create
a payment session, the customer pays on Wallid's own page, and the result
comes back via Wallid's webhook (with status polling as fallback). No card
data ever touches this server — good news for PCI scope.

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
activates automatically.

## Layout

```
src/
  server.js         Express app, /payment/return page, raw-body capture
  config.js         env-var config (nothing hardcoded)
  store.js          in-memory store (TODO: swap for persistent storage)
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
         server ──> Wallid POST /create  ──> payment_link (charge recorded 'pending')
       iframe opens payment_link in a new tab; customer pays on Wallid's page
  └─ result arrives two ways (first one wins):
       Wallid ──> POST /webhooks/wallid  (signature-verified)
       iframe polls GET /api/payments/status (which polls Wallid GET /status)
  └─ on success: iframe ──> custom_element_success_response {chargeId}
       HighLevel ──> POST /query {type:'verify', chargeId} ──> answered from
       recorded state (+ one live status poll if still pending)
  └─ server also notifies HighLevel via payment.captured / payment.failed
```

## Run locally

```bash
cd payment-provider
npm install
cp .env.example .env      # fill in GHL_CLIENT_ID, GHL_CLIENT_SECRET, BASE_URL, ...
npm run dev               # or: npm start
```

Plain HTTP is fine locally; deploy behind an HTTPS proxy (HighLevel requires
HTTPS for all registered URLs). For local end-to-end testing, tunnel with
something like `ngrok http 3000` and use the tunnel URL as `BASE_URL`.

## URLs to paste into the HighLevel app config

With `BASE_URL=https://pay.yourdomain.com`:

| Setting                          | URL                                         |
| -------------------------------- | ------------------------------------------- |
| OAuth Redirect URI               | `https://pay.yourdomain.com/oauth/callback` |
| Payment provider **queryUrl**    | `https://pay.yourdomain.com/query`          |
| Payment provider **paymentsUrl** | `https://pay.yourdomain.com/payment`        |
| Custom Page URL                  | `https://pay.yourdomain.com/custom-page`    |

**URL to give Wallid** (they configure webhooks per merchant — ask them to
point webhooks at this, and agree a webhook secret):

| Setting            | URL                                         |
| ------------------ | ------------------------------------------- |
| Wallid webhook URL | `https://pay.yourdomain.com/webhooks/wallid` |

Marketplace app checklist (app.gohighlevel.com → Developer / Marketplace):

1. Create a **private** app, distribution type Sub-account (Location).
2. Add OAuth scopes: `payments/orders.readonly`, `payments/orders.write`,
   `payments/integration.readonly`, `payments/integration.write`,
   `payments/transactions.readonly` (plus any others your account requires).
3. Set the Redirect URI from the table above; copy the Client ID/Secret into `.env`.
4. Enable the **Payments Provider** module and enter queryUrl/paymentsUrl —
   this app also (re-)registers them programmatically after install, so the
   values in `.env`/`BASE_URL` are the source of truth.
5. Add a **Custom Page** pointing at the URL above. If you enable SSO on the
   app, put the shared secret in `GHL_SSO_KEY` so the page auto-detects the
   location; otherwise paste the location ID into the form manually.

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
4. **Products must be one-time payments** — Wallid v0.2 cannot bill
   subscriptions (see capabilities table).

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
  The raw body is captured in `server.js` *before* JSON parsing, as required.
  If no secret is configured anywhere, unsigned webhooks are accepted with a
  loud warning — set one.
- **Status transitions** (`chargeSync.js`): all changes funnel through one
  function; `succeeded`/`failed` are final, so replayed webhooks or late
  polls can't flip an outcome, and HighLevel is notified exactly once per
  transition (`payment.captured` / `payment.failed`).
- **`verify` logging**: every queryUrl payload and the decision taken is
  logged (`[query] ...`) per the debugging requirement.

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

## Known gaps / TODOs for v1

- **Storage is in-memory** (`src/store.js`): restarts lose OAuth tokens,
  credentials, HL integration keys, and charge records (breaking `verify` for
  in-flight payments). Swap the Maps in that one module for a database before
  real traffic.
- Wallid batches webhook events and retries on 5xx — the handler is
  idempotent, but with in-memory storage a restart between payment and
  webhook loses the charge record (the poll fallback in `verify` still
  resolves it while the Wallid session is queryable).
- HighLevel payload field names follow the current public docs; if HighLevel
  ships a new API version, re-check the shapes in `routes/query.js` and the
  webhook event names in `highlevel.js`.
