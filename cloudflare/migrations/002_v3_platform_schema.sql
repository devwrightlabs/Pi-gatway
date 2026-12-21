-- PiPeg v3 platform schema migration for Cloudflare D1 (pi-gateway-db)
-- File: cloudflare/migrations/002_v3_platform_schema.sql
--
-- Diff basis: READ-ONLY snapshot of live D1 sqlite_master taken 2026-12-19.
-- Live D1 currently has: api_keys, audit_log, charges, merchant_accounts, merchants,
--   pi_sessions, price_snapshots, products, quotes, refunds, usage_records.
-- This migration adds exactly what cloudflare/worker.js and src/db/schema.sql need
-- that live D1 is missing. It is purely additive: no DROP, no data rewrite.
--
-- Idempotency notes:
--   * Every CREATE TABLE / CREATE INDEX uses IF NOT EXISTS, so re-running is safe.
--   * SQLite/D1 has no "ALTER TABLE ... ADD COLUMN IF NOT EXISTS". The six ADD COLUMN
--     statements below match the exact diff against the live snapshot. If one of those
--     columns already exists when this runs (e.g. because the Worker's lazy
--     ensureV2Tables/ensureV3WorkerTables already added it), that single statement
--     fails with "duplicate column name" and should be skipped; every other statement
--     still applies cleanly.
--   * Apply with: wrangler d1 execute pi-gateway-db --remote --file=cloudflare/migrations/002_v3_platform_schema.sql
--     ONLY after Brenden's explicit approval (production DB migration).

-- ── Missing columns on existing tables ───────────────────────────────────────
ALTER TABLE merchants ADD COLUMN webhook_secret TEXT;
ALTER TABLE api_keys ADD COLUMN label TEXT;
ALTER TABLE api_keys ADD COLUMN env TEXT NOT NULL DEFAULT 'test';
ALTER TABLE api_keys ADD COLUMN last_used_at INTEGER;
ALTER TABLE charges ADD COLUMN mode TEXT NOT NULL DEFAULT 'live';
ALTER TABLE charges ADD COLUMN client_token TEXT;

-- ── Pi App Studio identity -> merchant mapping ───────────────────────────────
CREATE TABLE IF NOT EXISTS pi_identities (
  pi_uid      TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL,
  pi_username TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);

-- ── Signed webhook deliveries (whsec_ HMAC) ──────────────────────────────────
CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id              TEXT PRIMARY KEY,
  merchant_id     TEXT NOT NULL REFERENCES merchants(id),
  charge_id       TEXT NOT NULL REFERENCES charges(id),
  event_type      TEXT NOT NULL,
  payload         TEXT NOT NULL,
  signature       TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'pending',
  attempt_count   INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER,
  last_attempt_at INTEGER,
  last_error      TEXT,
  created_at      INTEGER NOT NULL,
  delivered_at    INTEGER
);
CREATE INDEX IF NOT EXISTS idx_webhooks_status ON webhook_deliveries(status, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_webhooks_merchant ON webhook_deliveries(merchant_id);

-- ── Idempotency store (src/ Node service) ────────────────────────────────────
CREATE TABLE IF NOT EXISTS idempotency_records (
  id              TEXT PRIMARY KEY,
  merchant_id     TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  endpoint        TEXT NOT NULL,
  response_status INTEGER NOT NULL,
  response_body   TEXT NOT NULL,
  created_at      INTEGER NOT NULL,
  UNIQUE(merchant_id, idempotency_key, endpoint)
);

-- ── Rate limit tracking (src/ Node service) ──────────────────────────────────
CREATE TABLE IF NOT EXISTS rate_limit_hits (
  id       TEXT PRIMARY KEY,
  key      TEXT NOT NULL,
  endpoint TEXT,
  hit_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rate_limit_key ON rate_limit_hits(key, hit_at);

-- ── Hosted checkout links ────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS checkout_links (
  id           TEXT PRIMARY KEY,
  merchant_id  TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  slug         TEXT NOT NULL UNIQUE,
  title        TEXT NOT NULL,
  description  TEXT,
  display_name TEXT NOT NULL,
  brand_color  TEXT NOT NULL DEFAULT '#0F6B70',
  product_id   TEXT REFERENCES products(id) ON DELETE SET NULL,
  usd_amount   REAL NOT NULL,
  mode         TEXT NOT NULL DEFAULT 'test',
  active       INTEGER NOT NULL DEFAULT 1,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_checkout_links_merchant ON checkout_links(merchant_id);
CREATE INDEX IF NOT EXISTS idx_checkout_links_slug ON checkout_links(slug);

-- ── Invoices ─────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS invoices (
  id               TEXT PRIMARY KEY,
  merchant_id      TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  customer_handle  TEXT NOT NULL,
  title            TEXT NOT NULL,
  description      TEXT,
  usd_amount       REAL NOT NULL,
  interval         TEXT NOT NULL DEFAULT 'monthly',
  due_date         INTEGER NOT NULL,
  status           TEXT NOT NULL DEFAULT 'open',
  charge_id        TEXT REFERENCES charges(id) ON DELETE SET NULL,
  reminder_sent_at INTEGER,
  reminder_count   INTEGER NOT NULL DEFAULT 0,
  mode             TEXT NOT NULL DEFAULT 'test',
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_invoices_merchant ON invoices(merchant_id);
CREATE INDEX IF NOT EXISTS idx_invoices_status ON invoices(status);

-- ── POS counter / QR terminal charges ───────────────────────────────────────
CREATE TABLE IF NOT EXISTS pos_charges (
  id          TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  charge_id   TEXT NOT NULL REFERENCES charges(id) ON DELETE CASCADE,
  quote_id    TEXT NOT NULL REFERENCES quotes(id) ON DELETE CASCADE,
  usd_amount  REAL NOT NULL,
  pi_amount   REAL NOT NULL,
  pi_usd_rate REAL NOT NULL,
  note        TEXT,
  mode        TEXT NOT NULL DEFAULT 'test',
  status      TEXT NOT NULL DEFAULT 'pending',
  created_at  INTEGER NOT NULL,
  paid_at     INTEGER
);
CREATE INDEX IF NOT EXISTS idx_pos_charges_merchant ON pos_charges(merchant_id);
CREATE INDEX IF NOT EXISTS idx_pos_charges_charge ON pos_charges(charge_id);

-- ── Payment alert channels & events ─────────────────────────────────────────
CREATE TABLE IF NOT EXISTS alert_channels (
  id          TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  type        TEXT NOT NULL,
  label       TEXT NOT NULL,
  target      TEXT NOT NULL,
  enabled     INTEGER NOT NULL DEFAULT 1,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_alert_channels_merchant ON alert_channels(merchant_id);

CREATE TABLE IF NOT EXISTS alert_events (
  id              TEXT PRIMARY KEY,
  merchant_id     TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  channel_id      TEXT REFERENCES alert_channels(id) ON DELETE SET NULL,
  channel_type    TEXT NOT NULL,
  event_type      TEXT NOT NULL,
  title           TEXT NOT NULL,
  message         TEXT NOT NULL,
  payload         TEXT,
  delivery_status TEXT NOT NULL DEFAULT 'in_app',
  last_error      TEXT,
  created_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_alert_events_merchant ON alert_events(merchant_id, created_at DESC);

-- ── Recurring subscriptions & renewals ──────────────────────────────────────
CREATE TABLE IF NOT EXISTS subscriptions (
  id              TEXT PRIMARY KEY,
  merchant_id     TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  customer_handle TEXT NOT NULL,
  plan_name       TEXT NOT NULL,
  usd_amount      REAL NOT NULL,
  interval        TEXT NOT NULL DEFAULT 'monthly',
  status          TEXT NOT NULL DEFAULT 'active',
  adapter         TEXT NOT NULL DEFAULT 'simulated_pirc2',
  mode            TEXT NOT NULL DEFAULT 'test',
  next_billing_at INTEGER NOT NULL,
  last_billed_at  INTEGER,
  renewal_count   INTEGER NOT NULL DEFAULT 0,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_subscriptions_merchant ON subscriptions(merchant_id);
CREATE INDEX IF NOT EXISTS idx_subscriptions_due ON subscriptions(status, next_billing_at);

CREATE TABLE IF NOT EXISTS subscription_renewals (
  id              TEXT PRIMARY KEY,
  subscription_id TEXT NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
  merchant_id     TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  charge_id       TEXT REFERENCES charges(id) ON DELETE SET NULL,
  invoice_id      TEXT REFERENCES invoices(id) ON DELETE SET NULL,
  usd_amount      REAL NOT NULL,
  pi_amount       REAL NOT NULL,
  adapter         TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'succeeded',
  tx_ref          TEXT,
  error_message   TEXT,
  created_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sub_renewals_sub ON subscription_renewals(subscription_id, created_at DESC);

-- ── Indexes present in src/db/schema.sql but missing on live D1 ──────────────
CREATE INDEX IF NOT EXISTS idx_price_snapshots_time ON price_snapshots(fetched_at DESC);
CREATE INDEX IF NOT EXISTS idx_quotes_status ON quotes(status);
CREATE INDEX IF NOT EXISTS idx_charges_status ON charges(status);
CREATE INDEX IF NOT EXISTS idx_charges_pi_payment ON charges(pi_payment_id);
CREATE INDEX IF NOT EXISTS idx_usage_merchant ON usage_records(merchant_id);
CREATE INDEX IF NOT EXISTS idx_audit_entity ON audit_log(entity_type, entity_id);
CREATE INDEX IF NOT EXISTS idx_audit_merchant ON audit_log(merchant_id);
CREATE INDEX IF NOT EXISTS idx_audit_time ON audit_log(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_merchant_accounts_merchant ON merchant_accounts(merchant_id);

-- ── PegPay M1 Paid Receipt (offline merchant verification) ───────────────────
CREATE TABLE IF NOT EXISTS paid_receipts (
  payment_id      TEXT PRIMARY KEY,
  merchant_id     TEXT NOT NULL,
  amount_pi       TEXT NOT NULL,
  txid            TEXT,
  kid             TEXT NOT NULL,
  payload         TEXT NOT NULL,
  signed_at       INTEGER NOT NULL,
  verified_at     INTEGER,
  reconciled_at   INTEGER,
  reconcile_count INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_paid_receipts_merchant ON paid_receipts(merchant_id);
