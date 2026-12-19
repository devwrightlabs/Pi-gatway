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
