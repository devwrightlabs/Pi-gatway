/**
 * Lightweight session store backed by SQLite (same zero-infra philosophy as the rest of PegPay).
 * Sessions are JWTs validated against a DB record so we can invalidate them on logout/upgrade.
 */

import { v4 as uuidv4 } from 'uuid';
import { getDb, nowMs } from '../db';
import { Session } from './types';

const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

// ── Schema (additive — applied via schema.sql migration) ──────────────────────
export function ensureSessionSchema(): void {
  const db = getDb();
  db.exec(`
    CREATE TABLE IF NOT EXISTS pi_sessions (
      id          TEXT PRIMARY KEY,
      merchant_id TEXT,
      pi_uid      TEXT NOT NULL,
      pi_username TEXT NOT NULL,
      tier        TEXT NOT NULL DEFAULT 'free',
      created_at  INTEGER NOT NULL,
      expires_at  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_pi_sessions_uid ON pi_sessions(pi_uid);
    CREATE INDEX IF NOT EXISTS idx_pi_sessions_expires ON pi_sessions(expires_at);
  `);
}

// ── CRUD ──────────────────────────────────────────────────────────────────────

export function createSession(piUid: string, piUsername: string, merchantId: string | null, tier: 'free' | 'pro' | 'studio' = 'free'): Session {
  ensureSessionSchema();
  const db = getDb();
  const id = uuidv4();
  const now = nowMs();
  const expiresAt = now + SESSION_TTL_MS;

  db.prepare(
    `INSERT INTO pi_sessions (id, merchant_id, pi_uid, pi_username, tier, created_at, expires_at)
     VALUES (?,?,?,?,?,?,?)`,
  ).run(id, merchantId, piUid, piUsername, tier, now, expiresAt);

  return { id, merchantId, piUid, piUsername, tier, createdAt: now, expiresAt };
}

export function getSession(sessionId: string): Session | null {
  ensureSessionSchema();
  const db = getDb();
  const row = db
    .prepare(`SELECT * FROM pi_sessions WHERE id=? AND expires_at > ?`)
    .get(sessionId, nowMs()) as DbSession | undefined;
  return row ? rowToSession(row) : null;
}

export function getSessionByPiUid(piUid: string): Session | null {
  ensureSessionSchema();
  const db = getDb();
  const row = db
    .prepare(`SELECT * FROM pi_sessions WHERE pi_uid=? AND expires_at > ? ORDER BY created_at DESC LIMIT 1`)
    .get(piUid, nowMs()) as DbSession | undefined;
  return row ? rowToSession(row) : null;
}

export function updateSessionTier(sessionId: string, tier: 'free' | 'pro' | 'studio'): Session | null {
  ensureSessionSchema();
  const db = getDb();
  db.prepare(`UPDATE pi_sessions SET tier=? WHERE id=?`).run(tier, sessionId);
  return getSession(sessionId);
}

/** Link a session to a merchant account (after auto-create or sign-in). */
export function linkSessionToMerchant(sessionId: string, merchantId: string): void {
  ensureSessionSchema();
  const db = getDb();
  db.prepare(`UPDATE pi_sessions SET merchant_id=? WHERE id=?`).run(merchantId, sessionId);
}

/** Upgrade all live sessions for a Pi UID to pro tier. */
export function upgradeSessionsForUid(piUid: string, tier: 'pro' | 'studio' = 'pro'): void {
  ensureSessionSchema();
  const db = getDb();
  db.prepare(`UPDATE pi_sessions SET tier=? WHERE pi_uid=? AND expires_at > ?`).run(tier, piUid, nowMs());
}

export function deleteSession(sessionId: string): void {
  ensureSessionSchema();
  const db = getDb();
  db.prepare(`DELETE FROM pi_sessions WHERE id=?`).run(sessionId);
}

// ── Helpers ───────────────────────────────────────────────────────────────────

interface DbSession {
  id: string;
  merchant_id: string | null;
  pi_uid: string;
  pi_username: string;
  tier: string;
  created_at: number;
  expires_at: number;
}

function rowToSession(row: DbSession): Session {
  return {
    id: row.id,
    merchantId: row.merchant_id,
    piUid: row.pi_uid,
    piUsername: row.pi_username,
    tier: (row.tier === 'studio' ? 'studio' : row.tier === 'pro' ? 'pro' : 'free') as 'free' | 'pro' | 'studio',
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
}

/**
 * Mapping of verified Pi App Studio uid -> merchant. Lets returning Pi users
 * be matched on the stable uid even if their Pi username changes.
 */
export function ensurePiIdentitySchema(): void {
  const db = getDb();
  db.exec(`
    CREATE TABLE IF NOT EXISTS pi_identities (
      pi_uid      TEXT PRIMARY KEY,
      merchant_id TEXT NOT NULL,
      pi_username TEXT NOT NULL,
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_pi_identities_merchant ON pi_identities(merchant_id);
  `);
}
