-- D1 schema. Apply with:
--   npx wrangler d1 execute payment-provider --remote --file=./schema.sql
-- (use --local instead of --remote for the wrangler dev database)

CREATE TABLE IF NOT EXISTS installations (
  location_id   TEXT PRIMARY KEY,
  access_token  TEXT NOT NULL,
  refresh_token TEXT NOT NULL,
  expires_at    INTEGER NOT NULL, -- ms epoch
  company_id    TEXT,
  user_type     TEXT
);

-- Wallid credentials entered on the custom page (one row per location).
CREATE TABLE IF NOT EXISTS processor_credentials (
  location_id         TEXT PRIMARY KEY,
  active_mode         TEXT NOT NULL DEFAULT 'test', -- 'test' | 'live'
  test_key_id         TEXT,
  test_key_secret     TEXT,
  test_webhook_secret TEXT,
  live_key_id         TEXT,
  live_key_secret     TEXT,
  live_webhook_secret TEXT
);

-- Keys WE generate and hand to HighLevel via /connect. HighLevel echoes
-- api_key on queryUrl calls and gives publishable_key to the iframe.
CREATE TABLE IF NOT EXISTS integration_keys (
  location_id     TEXT NOT NULL,
  mode            TEXT NOT NULL, -- 'test' | 'live'
  api_key         TEXT NOT NULL,
  publishable_key TEXT NOT NULL,
  PRIMARY KEY (location_id, mode)
);
CREATE INDEX IF NOT EXISTS idx_intkeys_api  ON integration_keys (api_key);
CREATE INDEX IF NOT EXISTS idx_intkeys_pub  ON integration_keys (publishable_key);

CREATE TABLE IF NOT EXISTS charges (
  charge_id      TEXT PRIMARY KEY, -- Wallid api_payment_id
  order_id       TEXT,             -- Wallid order_id we generated
  transaction_id TEXT,             -- HighLevel transaction id
  subscription_id TEXT,
  location_id    TEXT NOT NULL,
  mode           TEXT NOT NULL,
  amount         REAL NOT NULL,    -- decimal major units, as HighLevel sends
  currency       TEXT NOT NULL,
  status         TEXT NOT NULL,    -- 'pending' | 'succeeded' | 'failed'
  charged_at     INTEGER NOT NULL, -- unix seconds
  payment_link   TEXT,
  failure_reason TEXT,
  refunds_json   TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS idx_charges_txn   ON charges (transaction_id);
CREATE INDEX IF NOT EXISTS idx_charges_order ON charges (order_id);

-- Unused until Wallid ships a subscription API, but the wiring exists.
CREATE TABLE IF NOT EXISTS subscriptions (
  ghl_subscription_id       TEXT PRIMARY KEY,
  processor_subscription_id TEXT,
  location_id  TEXT NOT NULL,
  mode         TEXT NOT NULL,
  status       TEXT NOT NULL,
  created_at   INTEGER,
  trial_end    INTEGER,
  next_charge  INTEGER,
  first_charge_id TEXT,
  amount       REAL,
  currency     TEXT
);
