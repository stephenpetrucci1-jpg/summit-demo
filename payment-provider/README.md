# HighLevel Custom Payment Provider — Wallid Pay

Node.js/Express backend that registers a custom payment provider on a
HighLevel (GoHighLevel) account so a third-party processor — "PROCESSOR",
currently **Wallid Pay** — handles card payments across order forms,
invoices and payment links.

**The HighLevel side is fully wired.** Every processor-facing call is stubbed
in a single adapter module, [`src/processor.js`](src/processor.js) — that is
the only file you touch when the Wallid Pay API docs arrive.

## Layout

```
src/
  server.js        Express app + route mounting
  config.js        env-var config (nothing hardcoded)
  store.js         in-memory store (TODO: swap for persistent storage)
  highlevel.js     HL API client: OAuth tokens, provider registration,
                   outbound payment webhooks
  processor.js     ★ PROCESSOR adapter — paste Wallid Pay calls here
  routes/
    oauth.js       GET  /oauth/callback
    query.js       POST /query          (HighLevel's queryUrl)
    api.js         POST /api/*          (backends for the two iframe pages)
public/
  payment.html     paymentsUrl iframe — card collection + HL postMessage contract
  custom-page.html Custom Page iframe — enter Wallid Pay credentials, test/live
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

| HighLevel app setting            | URL                                       |
| -------------------------------- | ----------------------------------------- |
| OAuth Redirect URI               | `https://pay.yourdomain.com/oauth/callback` |
| Payment provider **queryUrl**    | `https://pay.yourdomain.com/query`        |
| Payment provider **paymentsUrl** | `https://pay.yourdomain.com/payment`      |
| Custom Page URL                  | `https://pay.yourdomain.com/custom-page`  |

Marketplace app checklist (app.gohighlevel.com → Developer / Marketplace):

1. Create a **private** app, distribution type Sub-account (Location).
2. Add OAuth scopes: `payments/orders.readonly`, `payments/orders.write`,
   `payments/integration.readonly`, `payments/integration.write`,
   `payments/transactions.readonly`, `payments/subscriptions.readonly`
   (plus any others your account requires).
3. Set the Redirect URI from the table above; copy the Client ID/Secret into `.env`.
4. Enable the **Payments Provider** module and enter queryUrl/paymentsUrl —
   this app also (re-)registers them programmatically after install, so the
   values in `.env`/`BASE_URL` are the source of truth.
5. Add a **Custom Page** pointing at the URL above. If you enable SSO on the
   app, put the shared secret in `GHL_SSO_KEY` so the page auto-detects the
   location; otherwise you can paste the location ID into the form manually.

## Install / configure flow

1. Install the app on your location. HighLevel redirects to
   `/oauth/callback`, which exchanges the code for access+refresh tokens
   (auto-refreshed 60s before expiry) and registers the provider
   (`POST /payments/custom-provider/provider`).
2. Open the app's Custom Page and enter Wallid Pay credentials (API key,
   merchant ID) for test and/or live mode. Saving:
   - validates them via `processor.authenticate()`,
   - generates per-location `apiKey`/`publishableKey` pairs for HighLevel and
     pushes them via `POST /payments/custom-provider/connect`.
   Those generated keys are how we authenticate traffic *from* HighLevel:
   `apiKey` comes back on every queryUrl call, `publishableKey` on every
   iframe payment.
3. In HighLevel go to **Payments → Integrations**, select the provider, and
   switch test/live mode as needed.

## What each piece does

### `POST /query` (queryUrl)

Switches on the `type` HighLevel sends. Implemented ops:

- `verify` — answers **from recorded charge/subscription state**, never a
  blind `success:true`. The full payload and the decision are logged
  (`[query] verify: ...`). Returns `{success:true}` / `{failed:true}` plus a
  truthful `chargeSnapshot` / `subscriptionSnapshot`.
- `refund` — `processor.refund()`, records the refund on the charge, replies
  `{success, message, id, amount, currency}` and fires a refund webhook.
- `list_payment_methods` — `processor.listPaymentMethods()` →
  `[{id, type, title, subTitle, expiry, customerId, imageUrl}]`.
- `charge_payment` (off-session saved-card charge) — `processor.charge()`,
  records the charge, replies with `chargeId` + `chargeSnapshot`, fires
  `payment.captured` / `payment.pending` / `payment.failed`.
- `create_subscription` / `cancel_subscription` — adapter calls, recorded
  state, `subscriptionSnapshot` in the response, subscription webhooks.

Unknown types are logged loudly and answered with HTTP 400 so they surface
during testing instead of failing silently.

### `/payment` (paymentsUrl iframe)

Implements HighLevel's custom-provider iframe contract:

- posts `{type:'custom_provider_ready', loaded:true, addCardOnFileSupported:false}`
  on load (flip that flag once Wallid Pay vaulting is wired in),
- consumes `payment_initiate_props` / `setup_initiate_props`,
- charges via `POST /api/payments/charge` → `processor.charge()`,
- posts back `custom_element_success_response` (with `chargeId`),
  `custom_element_error_response` (`{error:{description}}`), or
  `custom_element_close_response`.

After the iframe reports success, HighLevel calls queryUrl `verify` with the
same `chargeId` — which we answer from the charge recorded in step 3.

### Outbound webhooks (`src/highlevel.js` → `webhooks.*`)

Sender targets `https://backend.leadconnectorhq.com/payments/custom-provider/webhook`
with the per-location `apiKey` and typed helpers per event:
`payment.captured` / `payment.failed` / `payment.pending`,
`refund.success` / `refund.failed`,
`subscription.active` / `subscription.trialing` / `subscription.charged` /
`subscription.updated` — each with the mandatory fields
(`chargeId`, `ghlTransactionId`, `ghlSubscriptionId`, snapshots) attached.
Use `webhooks.subscriptionCharged(...)` from your recurring-billing logic
when Wallid Pay bills a cycle.

## Where to drop the Wallid Pay API details

Everything goes in **`src/processor.js`** — six functions, each with a
`TODO(WallidPay)` comment, documented input/output shapes, and a `ctx`
argument carrying `{mode, apiBase, credentials:{apiKey, merchantId}}`:

| Function               | Called from                                    |
| ---------------------- | ---------------------------------------------- |
| `authenticate()`       | custom page "Save" (credential validation)     |
| `charge()`             | iframe payments and `charge_payment` op        |
| `refund()`             | queryUrl `refund` op                           |
| `listPaymentMethods()` | queryUrl `list_payment_methods` op             |
| `createSubscription()` | queryUrl `create_subscription` op              |
| `cancelSubscription()` | queryUrl `cancel_subscription` op              |

Set `PROCESSOR_API_BASE_TEST` / `PROCESSOR_API_BASE_LIVE` in `.env` from
Wallid Pay's docs. Until then the stubs **simulate** success (responses are
tagged `simulated:true`; in test mode a card number ending `0002` simulates a
decline) so the whole HighLevel flow can be exercised end-to-end.

## Known gaps / TODOs for v1

- **Storage is in-memory** (`src/store.js`): restarts lose OAuth tokens,
  credentials, HL integration keys, and charge records (breaking `verify` for
  in-flight payments). Swap the Maps in that one module for a database before
  real traffic.
- **PCI**: `payment.html` posts raw card data to this server, which then goes
  only to the adapter. If Wallid Pay offers client-side tokenization (a JS
  SDK), prefer it — tokenize in the iframe and pass only the token to
  `/api/payments/charge` — to keep card data off this server entirely.
- Card-on-file is declared unsupported (`addCardOnFileSupported:false`)
  until vaulting exists in the adapter.
- HighLevel payload field names follow the current public docs; if HighLevel
  ships a new API version, re-check the shapes in `routes/query.js` and the
  webhook event names in `highlevel.js`.
