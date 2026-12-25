import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { getConfig } from '../config';

export type Db = Database.Database;

let _db: Db | null = null;

export function getDb(): Db {
  if (_db) return _db;
  const cfg = getConfig();
  const dbPath = cfg.NODE_ENV === 'test' ? ':memory:' : cfg.DATABASE_PATH;
  _db = openDb(dbPath);
  return _db;
}

export function openDb(dbPath: string): Db {
  if (dbPath !== ':memory:') {
    const dir = path.dirname(path.resolve(dbPath));
    fs.mkdirSync(dir, { recursive: true });
  }
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('synchronous = NORMAL');
  db.pragma('busy_timeout = 5000');
  applySchema(db);
  return db;
}

function applySchema(db: Db): void {
  const schemaPath = path.join(__dirname, 'schema.sql');
  const sql = fs.readFileSync(schemaPath, 'utf-8');
  // Strip PRAGMA lines — already applied via db.pragma() in openDb()
  // Then exec the remainder; better-sqlite3 exec() handles multi-statement DDL correctly
  const ddlOnly = sql
    .split('\n')
    .filter((line) => !line.trim().toUpperCase().startsWith('PRAGMA'))
    .join('\n');
  db.exec(ddlOnly);
  // Safe additive migration for existing DBs created before charges.mode existed
  const cols = db.prepare("PRAGMA table_info(charges)").all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === 'mode')) {
    db.exec("ALTER TABLE charges ADD COLUMN mode TEXT NOT NULL DEFAULT 'live'");
  }
  const keyCols = db.prepare("PRAGMA table_info(api_keys)").all() as Array<{ name: string }>;
  if (!keyCols.some((c) => c.name === 'label')) {
    db.exec("ALTER TABLE api_keys ADD COLUMN label TEXT");
  }
  if (!keyCols.some((c) => c.name === 'env')) {
    db.exec("ALTER TABLE api_keys ADD COLUMN env TEXT NOT NULL DEFAULT 'test'");
  }
  if (!keyCols.some((c) => c.name === 'last_used_at')) {
    db.exec("ALTER TABLE api_keys ADD COLUMN last_used_at INTEGER");
  }
  const mCols = db.prepare("PRAGMA table_info(merchants)").all() as Array<{ name: string }>;
  if (!mCols.some((c) => c.name === 'webhook_secret')) {
    db.exec("ALTER TABLE merchants ADD COLUMN webhook_secret TEXT");
  }
  const merchantVaultCols: Array<[string, string]> = [
    ['pi_app_id', 'TEXT'],
    ['pi_api_key_test_enc', 'TEXT'],
    ['pi_api_key_live_enc', 'TEXT'],
    ['pi_api_key_test_last4', 'TEXT'],
    ['pi_api_key_live_last4', 'TEXT'],
    ['pi_api_key_updated_at', 'INTEGER'],
    ['allowed_origins', 'TEXT'],
    ['tier_expires_at', 'INTEGER'],
    ['brand_logo_url', 'TEXT'],
    ['brand_accent_color', 'TEXT'],
    ['brand_thank_you', 'TEXT'],
  ];
  for (const [colName, colType] of merchantVaultCols) {
    if (!mCols.some((c) => c.name === colName)) {
      db.exec(`ALTER TABLE merchants ADD COLUMN ${colName} ${colType}`);
    }
  }
  if (!cols.some((c) => c.name === 'client_token')) {
    db.exec("ALTER TABLE charges ADD COLUMN client_token TEXT");
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS support_tickets (
      id TEXT PRIMARY KEY,
      app TEXT NOT NULL DEFAULT 'pegpay',
      merchant_id TEXT,
      pi_uid TEXT,
      pi_username TEXT,
      category TEXT NOT NULL,
      subject TEXT NOT NULL,
      body TEXT NOT NULL,
      linked_charge_id TEXT,
      context_json TEXT,
      status TEXT NOT NULL DEFAULT 'open',
      priority TEXT NOT NULL DEFAULT 'normal',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_support_tickets_app_status ON support_tickets(app, status, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_support_tickets_merchant ON support_tickets(merchant_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_support_tickets_pi_uid ON support_tickets(pi_uid, created_at DESC);
    CREATE TABLE IF NOT EXISTS ticket_messages (
      id TEXT PRIMARY KEY,
      ticket_id TEXT NOT NULL REFERENCES support_tickets(id) ON DELETE CASCADE,
      author_role TEXT NOT NULL,
      body TEXT NOT NULL,
      attachment_data TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ticket_messages_ticket ON ticket_messages(ticket_id, created_at ASC);
    CREATE TABLE IF NOT EXISTS feedback_posts (
      id TEXT PRIMARY KEY,
      app TEXT NOT NULL DEFAULT 'pegpay',
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'planned',
      created_by TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_feedback_posts_app ON feedback_posts(app, created_at DESC);
    CREATE TABLE IF NOT EXISTS feedback_votes (
      post_id TEXT NOT NULL REFERENCES feedback_posts(id) ON DELETE CASCADE,
      voter_key TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE(post_id, voter_key)
    );
    CREATE INDEX IF NOT EXISTS idx_feedback_votes_post ON feedback_votes(post_id);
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
    CREATE INDEX IF NOT EXISTS idx_pirc2_plans_merchant ON pirc2_plans(merchant_id, active, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_pirc2_plans_slug ON pirc2_plans(slug);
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
    CREATE INDEX IF NOT EXISTS idx_pirc2_subs_plan ON pirc2_subscriptions(plan_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_pirc2_subs_merchant ON pirc2_subscriptions(merchant_id, status);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_pirc2_subs_plan_onchain
      ON pirc2_subscriptions(plan_id, onchain_subscription_id)
      WHERE onchain_subscription_id IS NOT NULL AND onchain_subscription_id <> '';
  `);
}

export function resetDb(): void {
  if (_db) {
    _db.close();
    _db = null;
  }
}

export function injectDb(db: Db): void {
  _db = db;
}

// Typed wrapper for a one-row fetch
export function fetchOne<T>(
  db: Db,
  sql: string,
  params: readonly unknown[] = [],
): T | undefined {
  return db.prepare(sql).get(...(params as unknown[])) as T | undefined;
}

// Typed wrapper for multi-row fetch
export function fetchAll<T>(
  db: Db,
  sql: string,
  params: readonly unknown[] = [],
): T[] {
  return db.prepare(sql).all(...(params as unknown[])) as T[];
}

export function nowMs(): number {
  return Date.now();
}
