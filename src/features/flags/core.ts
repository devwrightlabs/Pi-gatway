/**
 * PegPay Wave 1A fail-closed feature flags — Express implementation.
 * Mirrors cloudflare/feature-flags.js (Cloudflare Worker). Keep both in sync.
 *
 * Fail-closed rules:
 *  - unknown flag, missing table, or any DB error => disabled (false)
 *  - Tier 2 / requires_legal_signoff rows stay disabled at runtime unless ALLOW_TIER2_FLAGS === "true"
 *    AND legal_signoff_ref is non-empty
 *  - Tier 1 (monetization) rows stay disabled at runtime unless ALLOW_TIER1_FLAGS === "true" (paused)
 *  - NO DDL in request paths: tables come only from schema bootstrap (src/db/schema.sql) or
 *    cloudflare/migrations/005_feature_flags.sql. A missing table fails closed.
 *  - admin routes: 503 ADMIN_UNAVAILABLE when no admin token (>= 16 chars) is configured; 401 on bad/missing token
 */

import crypto from 'crypto';
import { Router, type Request, type Response } from 'express';
import { getDb } from '../../db';

export const FLAG_KEY_RE = /^[a-z0-9_]{2,64}$/;

export interface FeatureFlagRow {
  key: string;
  enabled: number;
  stage: string;
  compliance_tier: number;
  requires_legal_signoff: number;
  legal_signoff_ref: string | null;
  description: string;
  updated_by: string;
  updated_at: string;
}

type EnvLike = Record<string, string | undefined>;

function rowIsOn(row: { enabled: unknown } | null | undefined): boolean {
  return Boolean(row) && (row!.enabled === 1 || row!.enabled === true);
}

function runtimeLocked(env: EnvLike, row: FeatureFlagRow): boolean {
  const tier = Number(row.compliance_tier || 0);
  const needsSignoff = Number(row.requires_legal_signoff) === 1;
  if (tier === 2 || needsSignoff) {
    const signed = Boolean(row.legal_signoff_ref && String(row.legal_signoff_ref).trim());
    if (!(signed && env['ALLOW_TIER2_FLAGS'] === 'true')) return true;
  }
  if (tier === 1 && env['ALLOW_TIER1_FLAGS'] !== 'true') return true;
  return false;
}

export function isFeatureEnabled(key: unknown, env: EnvLike = process.env): boolean {
  if (!key || typeof key !== 'string') return false;
  try {
    const row = getDb().prepare('SELECT * FROM feature_flags WHERE key = ?').get(key) as FeatureFlagRow | undefined;
    if (!row) return false;
    if (!rowIsOn(row)) return false;
    if (runtimeLocked(env, row)) return false;
    return true;
  } catch {
    return false;
  }
}

function constantTimeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) {
    // Still run a comparison so the fast path does not leak via an early branch alone.
    crypto.timingSafeEqual(ba, ba);
    return false;
  }
  return crypto.timingSafeEqual(ba, bb);
}

export function configuredAdminToken(env: EnvLike = process.env): string {
  const primary = (env['FEATURE_ADMIN_TOKEN'] ?? '').trim();
  if (primary) return primary;
  return (env['SUPPORT_ADMIN_TOKEN'] ?? '').trim();
}

function adminDenied(req: Request, res: Response): boolean {
  const configured = configuredAdminToken();
  if (!configured || configured.length < 16) {
    res.status(503).json({ error: 'ADMIN_UNAVAILABLE' });
    return true;
  }
  const auth = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  const headerTok = typeof req.headers['x-admin-token'] === 'string' ? req.headers['x-admin-token'].trim() : '';
  const supplied = headerTok || bearer;
  if (!supplied || !constantTimeEqual(supplied, configured)) {
    res.status(401).json({ error: 'UNAUTHORIZED' });
    return true;
  }
  return false;
}

function noStore(res: Response): void {
  res.setHeader('Cache-Control', 'no-store');
}

function serializeRow(row: FeatureFlagRow) {
  return {
    key: row.key,
    enabled: rowIsOn(row),
    stage: row.stage,
    compliance_tier: Number(row.compliance_tier || 0),
    requires_legal_signoff: Number(row.requires_legal_signoff) === 1,
    legal_signoff_ref: row.legal_signoff_ref ?? null,
    description: row.description || '',
    updated_by: row.updated_by,
    updated_at: row.updated_at,
  };
}

interface AuditRow {
  id: number;
  flag_key: string;
  previous_enabled: number;
  new_enabled: number;
  actor: string;
  reason: string;
  created_at: string;
}

function serializeAudit(a: AuditRow | undefined | null) {
  if (!a) return null;
  return {
    id: a.id,
    flag_key: a.flag_key,
    previous_enabled: a.previous_enabled === 1,
    new_enabled: a.new_enabled === 1,
    actor: a.actor,
    reason: a.reason || '',
    created_at: a.created_at,
  };
}

export const featureFlagsRouter = Router();

featureFlagsRouter.get(['/api/features', '/api/features/'], (_req, res) => {
  noStore(res);
  try {
    const rows = getDb()
      .prepare('SELECT * FROM feature_flags ORDER BY compliance_tier ASC, key ASC')
      .all() as FeatureFlagRow[];
    const flags: Record<string, boolean> = {};
    let updatedAt = '';
    for (const row of rows) {
      if (Number(row.compliance_tier) === 2) continue;
      flags[row.key] = rowIsOn(row) && !runtimeLocked(process.env, row);
      if (row.updated_at && String(row.updated_at) > updatedAt) updatedAt = String(row.updated_at);
    }
    res.status(200).json({ flags, degraded: false, updatedAt: updatedAt || new Date().toISOString() });
  } catch {
    res.status(200).json({ flags: {}, degraded: true, updatedAt: new Date().toISOString() });
  }
});

featureFlagsRouter.get('/api/features/:key/gate', (req, res) => {
  noStore(res);
  const key = String(req.params['key'] ?? '');
  if (!isFeatureEnabled(key)) {
    res.status(503).json({ error: 'FEATURE_DISABLED', flag: key });
    return;
  }
  res.status(200).json({ flag: key, enabled: true });
});

featureFlagsRouter.get(['/api/admin/features', '/api/admin/features/'], (req, res) => {
  noStore(res);
  if (adminDenied(req, res)) return;
  try {
    const db = getDb();
    const rows = db.prepare('SELECT * FROM feature_flags ORDER BY compliance_tier ASC, key ASC').all() as FeatureFlagRow[];
    const audit = db.prepare('SELECT * FROM feature_flag_audit ORDER BY id DESC LIMIT 25').all() as AuditRow[];
    res.status(200).json({
      tier1_paused: process.env['ALLOW_TIER1_FLAGS'] !== 'true',
      flags: rows.map(serializeRow),
      audit: audit.map(serializeAudit),
    });
  } catch {
    res.status(503).json({ error: 'FLAGS_UNAVAILABLE' });
  }
});

featureFlagsRouter.patch('/api/admin/features/:key', (req, res) => {
  noStore(res);
  if (adminDenied(req, res)) return;
  const key = String(req.params['key'] ?? '');
  if (!FLAG_KEY_RE.test(key)) {
    res.status(400).json({ error: 'INVALID_FLAG_KEY' });
    return;
  }
  const body = (req.body ?? {}) as { enabled?: unknown; reason?: unknown };
  if (typeof body !== 'object' || typeof body.enabled !== 'boolean') {
    res.status(400).json({ error: 'INVALID_BODY', message: 'enabled must be a boolean' });
    return;
  }
  if (body.reason !== undefined && typeof body.reason !== 'string') {
    res.status(400).json({ error: 'INVALID_BODY', message: 'reason must be a string' });
    return;
  }
  const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 280) : '';
  const wantOn = body.enabled;

  let row: FeatureFlagRow | undefined;
  try {
    row = getDb().prepare('SELECT * FROM feature_flags WHERE key = ?').get(key) as FeatureFlagRow | undefined;
  } catch {
    res.status(503).json({ error: 'FLAGS_UNAVAILABLE' });
    return;
  }
  if (!row) {
    res.status(404).json({ error: 'FLAG_NOT_FOUND', flag: key });
    return;
  }

  const tier = Number(row.compliance_tier || 0);
  const needsSignoff = Number(row.requires_legal_signoff) === 1;
  if (wantOn && (tier === 2 || needsSignoff)) {
    const signed = Boolean(row.legal_signoff_ref && String(row.legal_signoff_ref).trim());
    if (!(signed && process.env['ALLOW_TIER2_FLAGS'] === 'true')) {
      res.status(403).json({
        error: 'COMPLIANCE_LOCKED',
        flag: key,
        message: 'Tier 2 flag requires legal_signoff_ref and server unlock.',
      });
      return;
    }
  }
  if (wantOn && tier === 1 && process.env['ALLOW_TIER1_FLAGS'] !== 'true') {
    res.status(403).json({ error: 'MONETIZATION_PAUSED', flag: key, message: 'Monetization flags are paused.' });
    return;
  }

  const previous = rowIsOn(row) ? 1 : 0;
  const next = wantOn ? 1 : 0;
  const ts = new Date().toISOString();
  try {
    const db = getDb();
    db.transaction(() => {
      db.prepare('UPDATE feature_flags SET enabled = ?, updated_by = ?, updated_at = ? WHERE key = ?').run(next, 'admin', ts, key);
      db.prepare(
        'INSERT INTO feature_flag_audit (flag_key, previous_enabled, new_enabled, actor, reason, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(key, previous, next, 'admin', reason, ts);
    })();
    const updated = db.prepare('SELECT * FROM feature_flags WHERE key = ?').get(key) as FeatureFlagRow;
    const audit = db
      .prepare('SELECT * FROM feature_flag_audit WHERE flag_key = ? ORDER BY id DESC LIMIT 1')
      .get(key) as AuditRow | undefined;
    res.status(200).json({ flag: serializeRow(updated), audit: serializeAudit(audit) });
  } catch {
    res.status(503).json({ error: 'FLAGS_UNAVAILABLE' });
  }
});
