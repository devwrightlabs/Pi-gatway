-- PiPeg Database Schema
-- All timestamps stored as Unix milliseconds (INTEGER)

PRAGMA journal_mode=WAL;
PRAGMA foreign_keys=ON;

-- ── Merchants ─────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS merchants (
  id              TEXT PRIMARY KEY,
  name            TEXT NOT NULL,
  pi_payee_username TEXT NOT NULL,
  webhook_url     TEXT,
  webhook_secret  TEXT,            -- dedicated whsec_* HMAC signing secret
  pi_app_id       TEXT,            -- merchant's Pi Developer Portal app slug/id
  pi_api_key_test_enc   TEXT,      -- AES-256-GCM encrypted sandbox Pi API key
  pi_api_key_live_enc   TEXT,      -- AES-256-GCM encrypted mainnet Pi API key
  pi_api_key_test_last4 TEXT,      -- last 4 chars of sandbox key for masked display
  pi_api_key_live_last4 TEXT,      -- last 4 chars of live key for masked display
  pi_api_key_updated_at INTEGER,   -- Unix ms timestamp of last key rotation
  allowed_origins TEXT,            -- JSON array of allowed SDK embed origins
  buffer_override REAL,            -- NULL = use system default
  rate_limit_tier TEXT NOT NULL DEFAULT 'standard',  -- standard | premium
  fee_model       TEXT NOT NULL DEFAULT 'percentage', -- percentage | subscription | hybrid
  fee_rate        REAL NOT NULL DEFAULT 0.01,         -- e.g. 0.01 = 1%
  subscription_tier TEXT,                             -- e.g. 'basic' | 'pro'
  status          TEXT NOT NULL DEFAULT 'active',     -- active | suspended
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);

-- ── API Keys ──────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS api_keys (
  id          TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  key_hash    TEXT NOT NULL UNIQUE,  -- SHA-256 of the full raw key
  key_prefix  TEXT NOT NULL,         -- first 12 chars for identification logs
  key_type    TEXT NOT NULL,         -- 'public' | 'secret'
  label       TEXT,                  -- merchant-defined label
  env         TEXT NOT NULL DEFAULT 'test', -- 'test' | 'live'
  status      TEXT NOT NULL DEFAULT 'active',  -- active | revoked
  created_at   INTEGER NOT NULL,
  last_used_at INTEGER,
  revoked_at   INTEGER
);
CREATE INDEX IF NOT EXISTS idx_api_keys_hash ON api_keys(key_hash);
CREATE INDEX IF NOT EXISTS idx_api_keys_merchant ON api_keys(merchant_id);

-- ── Products / Plans ──────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS products (
  id          TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  ref         TEXT NOT NULL,         -- slug, unique per merchant
  name        TEXT NOT NULL,
  description TEXT,
  usd_amount  REAL NOT NULL,
  active      INTEGER NOT NULL DEFAULT 1,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  UNIQUE(merchant_id, ref)
);
CREATE INDEX IF NOT EXISTS idx_products_merchant ON products(merchant_id);

-- ── Price Snapshots ───────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS price_snapshots (
  id          TEXT PRIMARY KEY,
  provider    TEXT NOT NULL,
  pi_usd_rate REAL NOT NULL,
  fetched_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_price_snapshots_time ON price_snapshots(fetched_at DESC);

-- ── Quotes ───────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS quotes (
  id          TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES merchants(id),
  product_id  TEXT REFERENCES products(id),
  usd_amount  REAL NOT NULL,
  pi_amount   REAL NOT NULL,
  pi_usd_rate REAL NOT NULL,
  buffer      REAL NOT NULL,
  source      TEXT NOT NULL,         -- price provider name
  status      TEXT NOT NULL DEFAULT 'pending',  -- pending | consumed | expired
  expires_at  INTEGER NOT NULL,
  created_at  INTEGER NOT NULL,
  consumed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_quotes_merchant ON quotes(merchant_id);
CREATE INDEX IF NOT EXISTS idx_quotes_status ON quotes(status);

-- ── Charges ───────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS charges (
  id                  TEXT PRIMARY KEY,
  merchant_id         TEXT NOT NULL REFERENCES merchants(id),
  quote_id            TEXT NOT NULL REFERENCES quotes(id),
  idempotency_key     TEXT NOT NULL,
  pi_payment_id       TEXT UNIQUE,
  product_id          TEXT REFERENCES products(id),
  product_ref         TEXT,
  usd_amount          REAL NOT NULL,
  pi_amount_quoted    REAL NOT NULL,
  pi_amount_paid      REAL,
  pi_usd_rate         REAL NOT NULL,
  status              TEXT NOT NULL DEFAULT 'pending',
  -- pending | approved | completed | failed | rejected
  failure_reason      TEXT,
  metadata            TEXT,          -- JSON blob
  entitlement_granted INTEGER NOT NULL DEFAULT 0,
  mode                TEXT NOT NULL DEFAULT 'live',
  created_at          INTEGER NOT NULL,
  approved_at         INTEGER,
  completed_at        INTEGER,
  failed_at           INTEGER,
  UNIQUE(merchant_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_charges_merchant ON charges(merchant_id);
CREATE INDEX IF NOT EXISTS idx_charges_status ON charges(status);
CREATE INDEX IF NOT EXISTS idx_charges_pi_payment ON charges(pi_payment_id);

-- ── Webhook Deliveries ────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id              TEXT PRIMARY KEY,
  merchant_id     TEXT NOT NULL REFERENCES merchants(id),
  charge_id       TEXT NOT NULL REFERENCES charges(id),
  event_type      TEXT NOT NULL,     -- charge.completed | charge.failed
  payload         TEXT NOT NULL,     -- JSON
  signature       TEXT NOT NULL,     -- HMAC-SHA256 hex
  status          TEXT NOT NULL DEFAULT 'pending',  -- pending | delivered | exhausted
  attempt_count   INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER,
  last_attempt_at INTEGER,
  last_error      TEXT,
  created_at      INTEGER NOT NULL,
  delivered_at    INTEGER
);
CREATE INDEX IF NOT EXISTS idx_webhooks_status ON webhook_deliveries(status, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_webhooks_merchant ON webhook_deliveries(merchant_id);

-- ── Metering / Usage Records ──────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS usage_records (
  id            TEXT PRIMARY KEY,
  merchant_id   TEXT NOT NULL REFERENCES merchants(id),
  cycle_start   INTEGER NOT NULL,
  cycle_end     INTEGER NOT NULL,
  charge_count  INTEGER NOT NULL DEFAULT 0,
  volume_usd    REAL NOT NULL DEFAULT 0,
  volume_pi     REAL NOT NULL DEFAULT 0,
  fee_usd       REAL NOT NULL DEFAULT 0,
  fee_pi        REAL,
  fee_charge_id TEXT REFERENCES charges(id),
  status        TEXT NOT NULL DEFAULT 'open',  -- open | invoiced | paid | waived
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  UNIQUE(merchant_id, cycle_start)
);
CREATE INDEX IF NOT EXISTS idx_usage_merchant ON usage_records(merchant_id);

-- ── Idempotency Store ─────────────────────────────────────────────────────────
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

-- ── Audit Log ────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS audit_log (
  id          TEXT PRIMARY KEY,
  merchant_id TEXT,
  entity_type TEXT NOT NULL,  -- quote | charge | merchant | key | webhook | metering
  entity_id   TEXT NOT NULL,
  action      TEXT NOT NULL,
  actor       TEXT,
  details     TEXT,           -- JSON
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_entity ON audit_log(entity_type, entity_id);
CREATE INDEX IF NOT EXISTS idx_audit_merchant ON audit_log(merchant_id);
CREATE INDEX IF NOT EXISTS idx_audit_time ON audit_log(created_at DESC);

-- ── Rate Limit Tracking ───────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS rate_limit_hits (
  id      TEXT PRIMARY KEY,
  key     TEXT NOT NULL,      -- merchant_id or ip:address
  endpoint TEXT,
  hit_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rate_limit_key ON rate_limit_hits(key, hit_at);

-- ── Self-Serve Merchant Accounts ─────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS merchant_accounts (
  id            TEXT PRIMARY KEY,
  merchant_id   TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  email         TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_merchant_accounts_email ON merchant_accounts(email);
CREATE INDEX IF NOT EXISTS idx_merchant_accounts_merchant ON merchant_accounts(merchant_id);

-- ── Refunds ──────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS refunds (
  id          TEXT PRIMARY KEY,
  charge_id   TEXT NOT NULL REFERENCES charges(id),
  merchant_id TEXT NOT NULL REFERENCES merchants(id),
  usd_amount  REAL NOT NULL,
  pi_amount   REAL NOT NULL,
  reason      TEXT,
  status      TEXT NOT NULL DEFAULT 'recorded', -- recorded | pending | completed | failed
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_refunds_charge ON refunds(charge_id);
CREATE INDEX IF NOT EXISTS idx_refunds_merchant ON refunds(merchant_id);

-- ── Hosted Checkout Links (Feature 1 & 2) ────────────────────────────────────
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

-- ── Recurring Subscriptions & Invoices (Feature 3) ───────────────────────────
CREATE TABLE IF NOT EXISTS invoices (
  id               TEXT PRIMARY KEY,
  merchant_id      TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  customer_handle  TEXT NOT NULL,
  title            TEXT NOT NULL,
  description      TEXT,
  usd_amount       REAL NOT NULL,
  interval         TEXT NOT NULL DEFAULT 'monthly', -- one_time | weekly | monthly | yearly
  due_date         INTEGER NOT NULL,
  status           TEXT NOT NULL DEFAULT 'open',    -- open | paid | overdue | cancelled
  charge_id        TEXT REFERENCES charges(id) ON DELETE SET NULL,
  reminder_sent_at INTEGER,
  reminder_count   INTEGER NOT NULL DEFAULT 0,
  mode             TEXT NOT NULL DEFAULT 'test',
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_invoices_merchant ON invoices(merchant_id);
CREATE INDEX IF NOT EXISTS idx_invoices_status ON invoices(status);

-- ── POS Counter / Tablet QR Terminal Charges (v3) ────────────────────────────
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
  status      TEXT NOT NULL DEFAULT 'pending', -- pending | completed | expired | cancelled
  created_at  INTEGER NOT NULL,
  paid_at     INTEGER
);
CREATE INDEX IF NOT EXISTS idx_pos_charges_merchant ON pos_charges(merchant_id);
CREATE INDEX IF NOT EXISTS idx_pos_charges_charge ON pos_charges(charge_id);

-- ── Instant Merchant Payment Alert Channels & Events (v3) ────────────────────
CREATE TABLE IF NOT EXISTS alert_channels (
  id          TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  type        TEXT NOT NULL, -- telegram | discord | push
  label       TEXT NOT NULL,
  target      TEXT NOT NULL, -- Discord webhook URL, Telegram botToken:chatId, or push endpoint
  enabled     INTEGER NOT NULL DEFAULT 1,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_alert_channels_merchant ON alert_channels(merchant_id);

CREATE TABLE IF NOT EXISTS alert_events (
  id              TEXT PRIMARY KEY,
  merchant_id     TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  channel_id      TEXT REFERENCES alert_channels(id) ON DELETE SET NULL,
  channel_type    TEXT NOT NULL, -- in_app | telegram | discord | push
  event_type      TEXT NOT NULL, -- charge.completed | subscription.renewed | refund.recorded | alert.test
  title           TEXT NOT NULL,
  message         TEXT NOT NULL,
  payload         TEXT,          -- JSON payload sent or formatted
  delivery_status TEXT NOT NULL DEFAULT 'in_app', -- in_app | delivered | failed | queued
  last_error      TEXT,
  created_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_alert_events_merchant ON alert_events(merchant_id, created_at DESC);

-- ── Recurring Subscriptions & Renewals (v3) ──────────────────────────────────
CREATE TABLE IF NOT EXISTS subscriptions (
  id              TEXT PRIMARY KEY,
  merchant_id     TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  customer_handle TEXT NOT NULL,
  plan_name       TEXT NOT NULL,
  usd_amount      REAL NOT NULL,
  interval        TEXT NOT NULL DEFAULT 'monthly', -- weekly | monthly | yearly
  status          TEXT NOT NULL DEFAULT 'active',  -- active | paused | cancelled
  adapter         TEXT NOT NULL DEFAULT 'simulated_pirc2', -- simulated_pirc2 | live_pirc2
  mode            TEXT NOT NULL DEFAULT 'test',    -- test | live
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
  adapter         TEXT NOT NULL, -- simulated_pirc2 | live_pirc2
  status          TEXT NOT NULL DEFAULT 'succeeded', -- succeeded | failed
  tx_ref          TEXT,
  error_message   TEXT,
  created_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sub_renewals_sub ON subscription_renewals(subscription_id, created_at DESC);

-- ── PegPay M1 Paid Receipt (offline merchant verification) ───────────────────
-- Non-custodial: records gateway-signed receipts for already-completed payments
-- and the merchant's offline verification log once it reconciles online.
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

-- PegPay Wave 1A: fail-closed feature-flag shell (FEATURE_FLAGS_SPEC.md §2A).
-- Safe additive migration for Cloudflare D1 and SQLite. Idempotent: re-running is safe.
-- All flags ship enabled = 0. Zero Tier 2 (regulated / legal-locked) flags are seeded.

CREATE TABLE IF NOT EXISTS feature_flags (
  key TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  stage TEXT NOT NULL DEFAULT 'wave1' CHECK (stage IN ('draft', 'wave1', 'wave2', 'ga')),
  compliance_tier INTEGER NOT NULL DEFAULT 0 CHECK (compliance_tier IN (0, 1, 2)),
  requires_legal_signoff INTEGER NOT NULL DEFAULT 0 CHECK (requires_legal_signoff IN (0, 1)),
  legal_signoff_ref TEXT,
  description TEXT NOT NULL DEFAULT '',
  updated_by TEXT NOT NULL DEFAULT 'system',
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK (compliance_tier != 2 OR requires_legal_signoff = 1)
);

CREATE TABLE IF NOT EXISTS feature_flag_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  flag_key TEXT NOT NULL,
  previous_enabled INTEGER NOT NULL CHECK (previous_enabled IN (0, 1)),
  new_enabled INTEGER NOT NULL CHECK (new_enabled IN (0, 1)),
  actor TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (flag_key) REFERENCES feature_flags(key)
);

CREATE INDEX IF NOT EXISTS idx_feature_flag_audit_key_created
  ON feature_flag_audit (flag_key, created_at DESC);

-- PegPay Wave 1 seeds (all enabled = 0):
--   dropin_saved_presets       Wave 1A  Tier 0
--   webhook_replay_inspector   Wave 1A  Tier 0
--   pro_billing                Wave 1B  Tier 1 (monetization paused; seeded OFF only)
INSERT OR IGNORE INTO feature_flags (key, enabled, stage, compliance_tier, requires_legal_signoff, description, updated_by) VALUES
  ('dropin_saved_presets', 0, 'wave1', 0, 0, 'Wave 1A Tier 0: saved merchant checkout presets for the drop-in builder.', 'system'),
  ('webhook_replay_inspector', 0, 'wave1', 0, 0, 'Wave 1A Tier 0: sandbox webhook payload and retry inspector.', 'system'),
  ('pro_billing', 0, 'wave1', 1, 0, 'Wave 1B Tier 1: Pro billing. Paused until monetization is unpaused.', 'system');
