/**
 * Wave 1A fail-closed feature-flag shell — Express + Cloudflare Worker parity.
 */
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import request from 'supertest';
import { createApp } from '../../src/api/app';
import { getDb, resetDb } from '../../src/db';
import { isFeatureEnabled } from '../../src/features/flags/core';

const TOKEN = 'express-feature-admin-token';
const SEED_KEYS = ['dropin_saved_presets', 'pro_billing', 'webhook_replay_inspector'];
const ENV_KEYS = ['FEATURE_ADMIN_TOKEN', 'SUPPORT_ADMIN_TOKEN', 'ALLOW_TIER1_FLAGS', 'ALLOW_TIER2_FLAGS'];
const savedEnv: Record<string, string | undefined> = {};

let app: ReturnType<typeof createApp>;

beforeAll(() => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
});

beforeEach(() => {
  process.env['NODE_ENV'] = 'test';
  resetDb();
  for (const k of ENV_KEYS) delete process.env[k];
  process.env['FEATURE_ADMIN_TOKEN'] = TOKEN;
  app = createApp();
});

afterAll(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  resetDb();
});

describe('Wave 1A feature flags — seeds & schema', () => {
  it('seeds exactly the three PegPay Wave 1 flags, all enabled = 0, with zero Tier 2 rows', async () => {
    await request(app).get('/api/features').expect(200);
    const rows = getDb()
      .prepare('SELECT key, enabled, compliance_tier, requires_legal_signoff FROM feature_flags ORDER BY key')
      .all() as Array<{ key: string; enabled: number; compliance_tier: number; requires_legal_signoff: number }>;
    expect(rows.map((r) => r.key)).toEqual(SEED_KEYS);
    for (const r of rows) expect(r.enabled).toBe(0);
    expect(rows.filter((r) => r.compliance_tier === 2 || r.requires_legal_signoff === 1)).toHaveLength(0);
    expect(rows.find((r) => r.key === 'pro_billing')?.compliance_tier).toBe(1);
    expect(rows.filter((r) => r.enabled === 0).length).toBeLessThanOrEqual(3);
  });

  it('migration 005 is idempotent and matches the canonical schema', () => {
    const sql = fs.readFileSync(path.resolve(__dirname, '../../cloudflare/migrations/005_feature_flags.sql'), 'utf8');
    const db = getDb();
    db.exec(sql);
    db.exec(sql);
    const n = db.prepare('SELECT COUNT(*) AS n FROM feature_flags').get() as { n: number };
    expect(n.n).toBe(3);
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS feature_flags/);
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS feature_flag_audit/);
    expect(sql).toMatch(/INSERT OR IGNORE/);
    const seedBlock = sql.slice(sql.indexOf('INSERT OR IGNORE'));
    expect(seedBlock).not.toMatch(/,\s*2\s*,/);
    expect(seedBlock).not.toMatch(/dare|escrow|custod/i);
  });

  it('re-running the seed never re-enables or resets an owner flip', async () => {
    await request(app).patch('/api/admin/features/webhook_replay_inspector').set('X-Admin-Token', TOKEN).send({ enabled: true }).expect(200);
    const sql = fs.readFileSync(path.resolve(__dirname, '../../cloudflare/migrations/005_feature_flags.sql'), 'utf8');
    getDb().exec(sql);
    expect(isFeatureEnabled('webhook_replay_inspector')).toBe(true);
  });
});

describe('Wave 1A feature flags — public read & fail-closed gates (Express)', () => {
  it('GET /api/features returns all seeded flags false with no-store', async () => {
    const res = await request(app).get('/api/features').expect(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.degraded).toBe(false);
    expect(res.body.flags).toEqual({ dropin_saved_presets: false, webhook_replay_inspector: false, pro_billing: false });
    expect(typeof res.body.updatedAt).toBe('string');
    expect(JSON.stringify(res.body)).not.toMatch(/updated_by|legal_signoff_ref/);
  });

  it('disabled seeded flag gate returns 503 FEATURE_DISABLED', async () => {
    const res = await request(app).get('/api/features/dropin_saved_presets/gate').expect(503);
    expect(res.body).toEqual({ error: 'FEATURE_DISABLED', flag: 'dropin_saved_presets' });
  });

  it('unknown flag is fail-closed (false + 503)', async () => {
    expect(isFeatureEnabled('nonexistent')).toBe(false);
    expect(isFeatureEnabled('')).toBe(false);
    expect(isFeatureEnabled(undefined)).toBe(false);
    const res = await request(app).get('/api/features/nonexistent/gate').expect(503);
    expect(res.body).toEqual({ error: 'FEATURE_DISABLED', flag: 'nonexistent' });
  });

  it('enabled Tier 0 flag returns true publicly and 200 on its gate; flipping off closes it again', async () => {
    await request(app).patch('/api/admin/features/dropin_saved_presets').set('X-Admin-Token', TOKEN).send({ enabled: true }).expect(200);
    expect(isFeatureEnabled('dropin_saved_presets')).toBe(true);
    const pub = await request(app).get('/api/features').expect(200);
    expect(pub.body.flags.dropin_saved_presets).toBe(true);
    const gate = await request(app).get('/api/features/dropin_saved_presets/gate').expect(200);
    expect(gate.body).toEqual({ flag: 'dropin_saved_presets', enabled: true });
    await request(app).patch('/api/admin/features/dropin_saved_presets').set('X-Admin-Token', TOKEN).send({ enabled: false }).expect(200);
    await request(app).get('/api/features/dropin_saved_presets/gate').expect(503);
  });

  it('ignores client-side overrides (?flag=, cookies)', async () => {
    const res = await request(app)
      .get('/api/features?flag=dropin_saved_presets&dropin_saved_presets=true')
      .set('Cookie', 'dropin_saved_presets=1; flag=dropin_saved_presets')
      .expect(200);
    expect(res.body.flags.dropin_saved_presets).toBe(false);
    await request(app).get('/api/features/dropin_saved_presets/gate?flag=true').expect(503);
  });

  it('DB error fails closed: public degraded empty map, gate 503, isFeatureEnabled false', async () => {
    await request(app).get('/api/features').expect(200);
    getDb().exec('DROP TABLE feature_flag_audit; DROP TABLE feature_flags;');
    // Make table creation fail too, simulating a broken DB.
    const db = getDb();
    const orig = db.exec.bind(db);
    const origPrepare = db.prepare.bind(db);
    (db as unknown as { exec: unknown }).exec = () => { throw new Error('db down'); };
    (db as unknown as { prepare: unknown }).prepare = () => { throw new Error('db down'); };
    try {
      expect(isFeatureEnabled('dropin_saved_presets')).toBe(false);
      const pub = await request(app).get('/api/features').expect(200);
      expect(pub.body).toMatchObject({ flags: {}, degraded: true });
      const gate = await request(app).get('/api/features/dropin_saved_presets/gate').expect(503);
      expect(gate.body.error).toBe('FEATURE_DISABLED');
      const admin = await request(app).get('/api/admin/features').set('X-Admin-Token', TOKEN).expect(503);
      expect(admin.body.error).toBe('FLAGS_UNAVAILABLE');
    } finally {
      (db as unknown as { exec: unknown }).exec = orig;
      (db as unknown as { prepare: unknown }).prepare = origPrepare;
    }
  });

  it('Tier 1 monetization flag forced ON in DB still resolves false while paused', async () => {
    await request(app).get('/api/features').expect(200);
    getDb().prepare("UPDATE feature_flags SET enabled = 1 WHERE key = 'pro_billing'").run();
    expect(isFeatureEnabled('pro_billing')).toBe(false);
    const pub = await request(app).get('/api/features').expect(200);
    expect(pub.body.flags.pro_billing).toBe(false);
    await request(app).get('/api/features/pro_billing/gate').expect(503);
  });

  it('Tier 2 row forced ON in DB resolves false without legal signoff + ALLOW_TIER2_FLAGS', async () => {
    await request(app).get('/api/features').expect(200);
    getDb().prepare("INSERT INTO feature_flags (key, enabled, compliance_tier, requires_legal_signoff) VALUES ('tier2_probe', 1, 2, 1)").run();
    expect(isFeatureEnabled('tier2_probe')).toBe(false);
    await request(app).get('/api/features/tier2_probe/gate').expect(503);
    const pub = await request(app).get('/api/features').expect(200);
    expect(pub.body.flags.tier2_probe).toBeUndefined();
  });
});

describe('Wave 1A feature flags — admin auth & mutation (Express)', () => {
  it('503 ADMIN_UNAVAILABLE when no admin token is configured', async () => {
    delete process.env['FEATURE_ADMIN_TOKEN'];
    const a = await request(app).get('/api/admin/features').set('X-Admin-Token', TOKEN).expect(503);
    expect(a.body).toEqual({ error: 'ADMIN_UNAVAILABLE' });
    await request(app).patch('/api/admin/features/dropin_saved_presets').set('X-Admin-Token', TOKEN).send({ enabled: true }).expect(503);
  });

  it('503 ADMIN_UNAVAILABLE when configured token is shorter than 16 chars', async () => {
    process.env['FEATURE_ADMIN_TOKEN'] = 'short-token';
    await request(app).get('/api/admin/features').set('X-Admin-Token', 'short-token').expect(503);
  });

  it('falls back to SUPPORT_ADMIN_TOKEN when FEATURE_ADMIN_TOKEN is unset', async () => {
    delete process.env['FEATURE_ADMIN_TOKEN'];
    process.env['SUPPORT_ADMIN_TOKEN'] = 'support-admin-fallback-token';
    await request(app).get('/api/admin/features').set('X-Admin-Token', 'support-admin-fallback-token').expect(200);
  });

  it('401 on missing or invalid admin token (header and bearer)', async () => {
    const missing = await request(app).get('/api/admin/features').expect(401);
    expect(missing.body).toEqual({ error: 'UNAUTHORIZED' });
    await request(app).get('/api/admin/features').set('X-Admin-Token', 'express-feature-admin-tokeX').expect(401);
    await request(app).get('/api/admin/features').set('Authorization', 'Bearer nope').expect(401);
    await request(app).patch('/api/admin/features/dropin_saved_presets').send({ enabled: true }).expect(401);
    await request(app).get('/api/admin/features').set('Authorization', 'Bearer ' + TOKEN).expect(200);
  });

  it('admin list returns full rows ordered by tier then key, plus audit', async () => {
    const res = await request(app).get('/api/admin/features').set('X-Admin-Token', TOKEN).expect(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.flags.map((f: { key: string }) => f.key)).toEqual(['dropin_saved_presets', 'webhook_replay_inspector', 'pro_billing']);
    expect(res.body.flags.every((f: { enabled: boolean }) => f.enabled === false)).toBe(true);
    expect(res.body.audit).toEqual([]);
  });

  it('authorized toggle persists and writes an audit row', async () => {
    const on = await request(app)
      .patch('/api/admin/features/webhook_replay_inspector')
      .set('X-Admin-Token', TOKEN)
      .send({ enabled: true, reason: 'ship gate check' })
      .expect(200);
    expect(on.body.flag).toMatchObject({ key: 'webhook_replay_inspector', enabled: true, updated_by: 'admin' });
    expect(on.body.audit).toMatchObject({ flag_key: 'webhook_replay_inspector', previous_enabled: false, new_enabled: true, actor: 'admin', reason: 'ship gate check' });
    const row = getDb().prepare("SELECT enabled FROM feature_flags WHERE key = 'webhook_replay_inspector'").get() as { enabled: number };
    expect(row.enabled).toBe(1);
    await request(app).patch('/api/admin/features/webhook_replay_inspector').set('X-Admin-Token', TOKEN).send({ enabled: false }).expect(200);
    const audit = getDb().prepare("SELECT previous_enabled, new_enabled FROM feature_flag_audit WHERE flag_key = 'webhook_replay_inspector' ORDER BY id").all();
    expect(audit).toEqual([{ previous_enabled: 0, new_enabled: 1 }, { previous_enabled: 1, new_enabled: 0 }]);
    const list = await request(app).get('/api/admin/features').set('X-Admin-Token', TOKEN).expect(200);
    expect(list.body.audit).toHaveLength(2);
  });

  it('rejects invalid key (400), non-boolean enabled (400), and unknown key (404, never auto-creates)', async () => {
    await request(app).patch('/api/admin/features/BAD-KEY').set('X-Admin-Token', TOKEN).send({ enabled: true }).expect(400);
    await request(app).patch('/api/admin/features/dropin_saved_presets').set('X-Admin-Token', TOKEN).send({ enabled: 'yes' }).expect(400);
    await request(app).patch('/api/admin/features/dropin_saved_presets').set('X-Admin-Token', TOKEN).send({}).expect(400);
    const nf = await request(app).patch('/api/admin/features/not_a_flag').set('X-Admin-Token', TOKEN).send({ enabled: true }).expect(404);
    expect(nf.body).toMatchObject({ error: 'FLAG_NOT_FOUND', flag: 'not_a_flag' });
    const n = getDb().prepare('SELECT COUNT(*) AS n FROM feature_flags').get() as { n: number };
    expect(n.n).toBe(3);
  });

  it('Tier 1 monetization cannot be switched on while paused (403 MONETIZATION_PAUSED)', async () => {
    const res = await request(app).patch('/api/admin/features/pro_billing').set('X-Admin-Token', TOKEN).send({ enabled: true }).expect(403);
    expect(res.body).toMatchObject({ error: 'MONETIZATION_PAUSED', flag: 'pro_billing' });
    const row = getDb().prepare("SELECT enabled FROM feature_flags WHERE key = 'pro_billing'").get() as { enabled: number };
    expect(row.enabled).toBe(0);
  });

  it('Tier 2 flag enable attempt is rejected with 403 COMPLIANCE_LOCKED', async () => {
    await request(app).get('/api/features').expect(200);
    getDb().prepare("INSERT INTO feature_flags (key, enabled, compliance_tier, requires_legal_signoff) VALUES ('tier2_probe', 0, 2, 1)").run();
    const res = await request(app).patch('/api/admin/features/tier2_probe').set('X-Admin-Token', TOKEN).send({ enabled: true }).expect(403);
    expect(res.body).toMatchObject({ error: 'COMPLIANCE_LOCKED', flag: 'tier2_probe' });
    process.env['ALLOW_TIER2_FLAGS'] = 'true';
    // Still locked: legal_signoff_ref is empty.
    await request(app).patch('/api/admin/features/tier2_probe').set('X-Admin-Token', TOKEN).send({ enabled: true }).expect(403);
  });

  it('serves the /admin/features SPA shell', async () => {
    const res = await request(app).get('/admin/features').expect(200);
    expect(res.headers['content-type']).toMatch(/html/);
  });
});

describe('Wave 1A feature flags — Cloudflare Worker parity', () => {
  const out = JSON.parse(
    execFileSync(process.execPath, [path.resolve(__dirname, '../helpers/worker-feature-flags-harness.mjs')], {
      cwd: path.resolve(__dirname, '../..'),
      encoding: 'utf8',
      env: { ...process.env, NODE_ENV: 'test' },
    }),
  ) as Record<string, { status: number; data: any; cache?: string | null; type?: string | null }> & { seed: any[]; audit: any[] };

  it('seeds the same three flags OFF with zero Tier 2 rows', () => {
    expect(out.seed.map((r) => r.key).sort()).toEqual(SEED_KEYS);
    for (const r of out.seed) expect(r.enabled).toBe(0);
    expect(out.seed.some((r) => r.compliance_tier === 2)).toBe(false);
  });

  it('public read matches Express shape, all false, no-store', () => {
    expect(out.public.status).toBe(200);
    expect(out.public.cache).toBe('no-store');
    expect(out.public.data.flags).toEqual({ dropin_saved_presets: false, webhook_replay_inspector: false, pro_billing: false });
    expect(out.public.data.degraded).toBe(false);
  });

  it('gates fail closed for disabled and unknown flags', () => {
    expect(out.gateOff.status).toBe(503);
    expect(out.gateOff.data).toEqual({ error: 'FEATURE_DISABLED', flag: 'dropin_saved_presets' });
    expect(out.gateUnknown.status).toBe(503);
    expect(out.gateUnknown.data).toEqual({ error: 'FEATURE_DISABLED', flag: 'nonexistent' });
  });

  it('admin auth fails closed: unconfigured 503, short token 503, missing/bad 401, support fallback works', () => {
    expect(out.adminUnconfigured.status).toBe(503);
    expect(out.adminUnconfigured.data).toEqual({ error: 'ADMIN_UNAVAILABLE' });
    expect(out.patchUnconfigured.status).toBe(503);
    expect(out.adminShortToken.status).toBe(503);
    expect(out.adminNoToken.status).toBe(401);
    expect(out.adminBadToken.status).toBe(401);
    expect(out.adminPatchNoAuth.status).toBe(401);
    expect(out.adminSupportFallback.status).toBe(200);
    expect(out.adminList.status).toBe(200);
    expect(out.adminListBearer.status).toBe(200);
    expect(out.adminList.data.flags.map((f: { key: string }) => f.key)).toEqual(['dropin_saved_presets', 'webhook_replay_inspector', 'pro_billing']);
  });

  it('authorized toggle on and off persists, updates public map and gate, and writes audit rows', () => {
    expect(out.patchOn.status).toBe(200);
    expect(out.patchOn.data.flag.enabled).toBe(true);
    expect(out.patchOn.data.audit).toMatchObject({ previous_enabled: false, new_enabled: true, actor: 'admin', reason: 'test' });
    expect(out.publicAfterOn.data.flags.dropin_saved_presets).toBe(true);
    expect(out.gateOn.status).toBe(200);
    expect(out.patchOff.status).toBe(200);
    expect(out.gateOffAgain.status).toBe(503);
    expect(out.audit).toEqual([
      { flag_key: 'dropin_saved_presets', previous_enabled: 0, new_enabled: 1, actor: 'admin', reason: 'test' },
      { flag_key: 'dropin_saved_presets', previous_enabled: 1, new_enabled: 0, actor: 'admin', reason: '' },
    ]);
  });

  it('rejects unknown (404), bad key (400), bad body (400), Tier 1 paused (403), Tier 2 locked (403)', () => {
    expect(out.patchUnknown.status).toBe(404);
    expect(out.patchBadKey.status).toBe(400);
    expect(out.patchBadBody.status).toBe(400);
    expect(out.patchTier1.status).toBe(403);
    expect(out.patchTier1.data.error).toBe('MONETIZATION_PAUSED');
    expect(out.patchTier2.status).toBe(403);
    expect(out.patchTier2.data.error).toBe('COMPLIANCE_LOCKED');
    expect(out.gateTier2Forced.status).toBe(503);
    expect(out.publicTier2Hidden.data.flags.tier2_probe).toBeUndefined();
  });

  it('DB error / missing DB binding fail closed', () => {
    expect(out.publicDbError.status).toBe(200);
    expect(out.publicDbError.data).toMatchObject({ flags: {}, degraded: true });
    expect(out.gateDbError.status).toBe(503);
    expect(out.adminDbError.status).toBe(503);
    expect(out.publicNoDb.data).toMatchObject({ flags: {}, degraded: true });
    expect(out.gateNoDb.status).toBe(503);
  });

  it('fresh D1 without migration 005: every route fails closed and no table is created', () => {
    const o = out as unknown as Record<string, any>;
    expect(o.freshTablesBefore).toEqual([]);
    expect(o.freshPublic.status).toBe(200);
    expect(o.freshPublic.cache).toBe('no-store');
    expect(o.freshPublic.data).toMatchObject({ flags: {}, degraded: true });
    expect(typeof o.freshPublic.data.updatedAt).toBe('string');
    expect(o.freshGate.status).toBe(503);
    expect(o.freshGate.data).toEqual({ error: 'FEATURE_DISABLED', flag: 'dropin_saved_presets' });
    expect(o.freshAdminGet.status).toBe(503);
    expect(o.freshAdminGet.data).toEqual({ error: 'FLAGS_UNAVAILABLE' });
    expect(o.freshAdminPatch.status).toBe(503);
    expect(o.freshAdminPatch.data).toEqual({ error: 'FLAGS_UNAVAILABLE' });
    expect(o.freshTablesAfter).toEqual([]);
    expect(o.freshDdlStatements).toEqual([]);
  });

  it('missing feature_flag_audit: admin routes return 503 FLAGS_UNAVAILABLE without DDL', () => {
    const o = out as unknown as Record<string, any>;
    expect(o.noAuditAdminGet.status).toBe(503);
    expect(o.noAuditAdminGet.data).toEqual({ error: 'FLAGS_UNAVAILABLE' });
    expect(o.noAuditAdminPatch.status).toBe(503);
    expect(o.noAuditAdminPatch.data).toEqual({ error: 'FLAGS_UNAVAILABLE' });
    expect(o.noAuditTablesAfter).not.toContain('feature_flag_audit');
    expect(o.noAuditDdlStatements).toEqual([]);
    expect(o.normalDdlStatements).toEqual([]);
  });

  it('admin list reports tier1_paused from ALLOW_TIER1_FLAGS', () => {
    const o = out as unknown as Record<string, any>;
    expect(o.adminTier1PausedDefault.data.tier1_paused).toBe(true);
    expect(o.adminTier1Unpaused.data.tier1_paused).toBe(false);
  });

  it('serves the /admin/features SPA shell', () => {
    expect(out.adminPage.status).toBe(200);
    expect(String(out.adminPage.type)).toMatch(/html/);
  });
});

function flagTablesExpress(): string[] {
  return (getDb()
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('feature_flags', 'feature_flag_audit') ORDER BY name")
    .all() as Array<{ name: string }>).map((r) => r.name);
}

/** Records any DDL executed through better-sqlite3 prepare()/exec() while installed. */
function installDdlSpy(): { seen: string[]; restore: () => void } {
  const db = getDb() as unknown as { prepare: (sql: string) => unknown; exec: (sql: string) => unknown };
  const seen: string[] = [];
  const isDdl = (sql: string) => /\b(CREATE\s+(TABLE|INDEX|UNIQUE)|ALTER\s+TABLE|DROP\s+(TABLE|INDEX)|INSERT\s+OR\s+IGNORE\s+INTO\s+feature_flags)\b/i.test(String(sql));
  const op = db.prepare.bind(db);
  const oe = db.exec.bind(db);
  db.prepare = (sql: string) => { if (isDdl(sql)) seen.push(String(sql)); return op(sql); };
  db.exec = (sql: string) => { if (isDdl(sql)) seen.push(String(sql)); return oe(sql); };
  return { seen, restore: () => { db.prepare = op; db.exec = oe; } };
}

describe('Wave 1A feature flags — missing-table fail-closed, zero runtime DDL (Express)', () => {
  it('fails closed on every route when feature_flags/feature_flag_audit do not exist, and creates nothing', async () => {
    getDb();
    getDb().exec('DROP TABLE IF EXISTS feature_flag_audit; DROP TABLE IF EXISTS feature_flags;');
    expect(flagTablesExpress()).toEqual([]);
    const spy = installDdlSpy();
    try {
      const pub = await request(app).get('/api/features').expect(200);
      expect(pub.headers['cache-control']).toBe('no-store');
      expect(pub.body).toMatchObject({ flags: {}, degraded: true });
      expect(typeof pub.body.updatedAt).toBe('string');
      expect(isFeatureEnabled('dropin_saved_presets')).toBe(false);
      const gate = await request(app).get('/api/features/dropin_saved_presets/gate').expect(503);
      expect(gate.body).toEqual({ error: 'FEATURE_DISABLED', flag: 'dropin_saved_presets' });
      const list = await request(app).get('/api/admin/features').set('X-Admin-Token', TOKEN).expect(503);
      expect(list.body).toEqual({ error: 'FLAGS_UNAVAILABLE' });
      const patch = await request(app).patch('/api/admin/features/dropin_saved_presets').set('X-Admin-Token', TOKEN).send({ enabled: true }).expect(503);
      expect(patch.body).toEqual({ error: 'FLAGS_UNAVAILABLE' });
      expect(spy.seen).toEqual([]);
    } finally {
      spy.restore();
    }
    expect(flagTablesExpress()).toEqual([]);
  });

  it('admin routes return 503 FLAGS_UNAVAILABLE when feature_flag_audit is missing, without recreating it', async () => {
    await request(app).get('/api/features').expect(200);
    getDb().exec('DROP TABLE feature_flag_audit;');
    const spy = installDdlSpy();
    try {
      const list = await request(app).get('/api/admin/features').set('X-Admin-Token', TOKEN).expect(503);
      expect(list.body).toEqual({ error: 'FLAGS_UNAVAILABLE' });
      const patch = await request(app).patch('/api/admin/features/dropin_saved_presets').set('X-Admin-Token', TOKEN).send({ enabled: true }).expect(503);
      expect(patch.body).toEqual({ error: 'FLAGS_UNAVAILABLE' });
      expect(spy.seen).toEqual([]);
    } finally {
      spy.restore();
    }
    expect(flagTablesExpress()).toEqual(['feature_flags']);
    const row = getDb().prepare("SELECT enabled FROM feature_flags WHERE key = 'dropin_saved_presets'").get() as { enabled: number };
    expect(row.enabled).toBe(0);
  });

  it('normal request paths execute no DDL', async () => {
    await request(app).get('/api/features').expect(200);
    const spy = installDdlSpy();
    try {
      await request(app).get('/api/features').expect(200);
      await request(app).get('/api/features/dropin_saved_presets/gate').expect(503);
      await request(app).get('/api/admin/features').set('X-Admin-Token', TOKEN).expect(200);
      await request(app).patch('/api/admin/features/dropin_saved_presets').set('X-Admin-Token', TOKEN).send({ enabled: true }).expect(200);
      expect(spy.seen).toEqual([]);
    } finally {
      spy.restore();
    }
  });

  it('runtime modules contain no DDL statements', () => {
    for (const f of ['src/features/flags/core.ts', 'cloudflare/feature-flags.js']) {
      const src = fs.readFileSync(path.resolve(__dirname, '../..', f), 'utf8');
      expect(src).not.toMatch(/CREATE\s+TABLE|CREATE\s+INDEX|INSERT\s+OR\s+IGNORE|ensureFeatureFlagTables/i);
    }
  });
});

describe('Wave 1A feature flags — tier1_paused on admin list (Express)', () => {
  it('reports tier1_paused true by default and false only when ALLOW_TIER1_FLAGS === "true"', async () => {
    const a = await request(app).get('/api/admin/features').set('X-Admin-Token', TOKEN).expect(200);
    expect(a.body.tier1_paused).toBe(true);
    process.env['ALLOW_TIER1_FLAGS'] = 'true';
    const b = await request(app).get('/api/admin/features').set('X-Admin-Token', TOKEN).expect(200);
    expect(b.body.tier1_paused).toBe(false);
  });
});
