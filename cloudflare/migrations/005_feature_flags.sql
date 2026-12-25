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
