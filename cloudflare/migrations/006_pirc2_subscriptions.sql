-- 006_pirc2_subscriptions.sql
-- PegPay PiRC2 Smart-Contract Subscriptions (100% non-custodial, Testnet v1 safe)
-- DO NOT apply to live D1 without explicit owner approval.
-- Idempotent DDL for local SQLite / test DBs and approved D1 migrations.

CREATE TABLE IF NOT EXISTS pirc2_plans (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  pi_amount REAL NOT NULL,
  billing_period TEXT NOT NULL CHECK (billing_period IN ('daily', 'weekly', 'monthly')),
  trial_days INTEGER NOT NULL DEFAULT 0,
  approve_periods INTEGER NOT NULL,
  contract_address TEXT NOT NULL,
  network_passphrase TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pirc2_plans_merchant
  ON pirc2_plans(merchant_id, active, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_pirc2_plans_slug
  ON pirc2_plans(slug);

CREATE TABLE IF NOT EXISTS pirc2_subscriptions (
  id TEXT PRIMARY KEY,
  plan_id TEXT NOT NULL REFERENCES pirc2_plans(id) ON DELETE CASCADE,
  merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  subscriber_pi_uid TEXT NOT NULL,
  subscriber_username TEXT NOT NULL DEFAULT '',
  onchain_subscription_id TEXT NOT NULL,
  tx_id TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK (status IN ('active', 'cancelled', 'expired')),
  approved_periods INTEGER NOT NULL,
  contract_address TEXT NOT NULL,
  network_passphrase TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  cancelled_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_pirc2_subs_plan
  ON pirc2_subscriptions(plan_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_pirc2_subs_merchant
  ON pirc2_subscriptions(merchant_id, status);

CREATE UNIQUE INDEX IF NOT EXISTS idx_pirc2_subs_plan_onchain
  ON pirc2_subscriptions(plan_id, onchain_subscription_id)
  WHERE onchain_subscription_id IS NOT NULL AND onchain_subscription_id <> '';
