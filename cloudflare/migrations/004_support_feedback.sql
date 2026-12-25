-- PegPay Cycle 3 Phase 1: Portable Support & Feedback Hub + Paid-Tier Expiry & Branding
-- Safe additive migration for Cloudflare D1 and SQLite.

-- Additive merchant columns for 30-day paid-tier expiry and Pro+ checkout/receipt branding
ALTER TABLE merchants ADD COLUMN tier_expires_at INTEGER;
ALTER TABLE merchants ADD COLUMN brand_logo_url TEXT;
ALTER TABLE merchants ADD COLUMN brand_accent_color TEXT;
ALTER TABLE merchants ADD COLUMN brand_thank_you TEXT;

-- Portable In-App Support & Feedback Hub (reusable across DevWright apps via app column)
CREATE TABLE IF NOT EXISTS support_tickets (
  id                TEXT PRIMARY KEY,
  app               TEXT NOT NULL DEFAULT 'pegpay',
  merchant_id       TEXT,
  pi_uid            TEXT,
  pi_username       TEXT,
  category          TEXT NOT NULL,
  subject           TEXT NOT NULL,
  body              TEXT NOT NULL,
  linked_charge_id  TEXT,
  context_json      TEXT,
  status            TEXT NOT NULL DEFAULT 'open',
  priority          TEXT NOT NULL DEFAULT 'normal',
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_support_tickets_app_status ON support_tickets(app, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_support_tickets_merchant ON support_tickets(merchant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_support_tickets_pi_uid ON support_tickets(pi_uid, created_at DESC);

CREATE TABLE IF NOT EXISTS ticket_messages (
  id               TEXT PRIMARY KEY,
  ticket_id        TEXT NOT NULL REFERENCES support_tickets(id) ON DELETE CASCADE,
  author_role      TEXT NOT NULL,
  body             TEXT NOT NULL,
  attachment_data  TEXT,
  created_at       INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ticket_messages_ticket ON ticket_messages(ticket_id, created_at ASC);

CREATE TABLE IF NOT EXISTS feedback_posts (
  id           TEXT PRIMARY KEY,
  app          TEXT NOT NULL DEFAULT 'pegpay',
  title        TEXT NOT NULL,
  description  TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'planned',
  created_by   TEXT,
  created_at   INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_feedback_posts_app ON feedback_posts(app, created_at DESC);

CREATE TABLE IF NOT EXISTS feedback_votes (
  post_id     TEXT NOT NULL REFERENCES feedback_posts(id) ON DELETE CASCADE,
  voter_key   TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  UNIQUE(post_id, voter_key)
);

CREATE INDEX IF NOT EXISTS idx_feedback_votes_post ON feedback_votes(post_id);
