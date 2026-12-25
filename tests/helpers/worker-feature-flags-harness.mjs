// Wave 1A feature-flag parity harness: directly exercises cloudflare/worker.js feature-flag routes
// against local in-memory D1 emulation (no network). Prints a JSON result for the Jest suite.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(path.resolve('package.json'));
const Database = require('better-sqlite3');
const repo = process.cwd();
const worker = (await import(path.join(repo, 'cloudflare/worker.js'))).default;
const TOKEN = 'worker-feature-admin-token';

function norm(v) { if (v === undefined) return null; if (typeof v === 'boolean') return v ? 1 : 0; return v; }
function makeEnv(extra = {}, opts = {}) {
  const db = new Database(':memory:');
  db.exec(fs.readFileSync(path.join(repo, 'src/db/schema.sql'), 'utf8'));
  if (opts.freshD1) {
    // Fresh D1 without migration 005: drop the feature-flag tables that schema.sql bootstraps for local tests.
    db.exec('DROP TABLE IF EXISTS feature_flag_audit; DROP TABLE IF EXISTS feature_flags;');
  }
  if (opts.noAuditTable) db.exec('DROP TABLE IF EXISTS feature_flag_audit;');
  function stmt(sql, args = []) {
    return {
      bind(...a) { return stmt(sql, a.map(norm)); },
      async first(col) { const r = db.prepare(sql).get(...args); if (r === undefined) return null; return col ? r[col] : r; },
      async all() { return { results: db.prepare(sql).all(...args), success: true, meta: {} }; },
      async run() { const r = db.prepare(sql).run(...args); return { success: true, meta: { changes: r.changes, last_row_id: Number(r.lastInsertRowid) } }; },
    };
  }
  let DB = { prepare: (sql) => stmt(sql), async batch(list) { const out = []; db.transaction(() => { for (const s of list) { const r = db.prepare(sqlOf(s)).run(...argsOf(s)); out.push({ success: true }); } })(); return out; }, async exec(sql) { db.exec(sql); return {}; } };
  // Track bound args so batch can execute statements synchronously inside a transaction.
  const bound = new WeakMap();
  function sqlOf(s) { return bound.get(s).sql; }
  function argsOf(s) { return bound.get(s).args; }
  const origPrepare = DB.prepare;
  DB.prepare = (sql) => {
    const wrap = (st, args) => { bound.set(st, { sql, args }); return st; };
    const base = origPrepare(sql);
    const st = { ...base, bind(...a) { return wrap(base.bind(...a), a.map(norm)); } };
    return wrap(st, []);
  };
  if (opts.throwing) {
    DB = { prepare() { throw new Error('D1 down'); }, async batch() { throw new Error('D1 down'); }, async exec() { throw new Error('D1 down'); } };
  }
  const env = { PI_API_KEY: 'test_pi_key', ...extra };
  if (!opts.noDb) env.DB = DB;
  return { db, env };
}

function ddlSpy(db) {
  const seen = [];
  const isDdl = (sql) => /\b(CREATE\s+(TABLE|INDEX|UNIQUE)|ALTER\s+TABLE|DROP\s+(TABLE|INDEX)|INSERT\s+OR\s+IGNORE\s+INTO\s+feature_flags)\b/i.test(String(sql));
  const op = db.prepare.bind(db);
  db.prepare = (sql) => { if (isDdl(sql)) seen.push(String(sql)); return op(sql); };
  const oe = db.exec.bind(db);
  db.exec = (sql) => { if (isDdl(sql)) seen.push(String(sql)); return oe(sql); };
  return seen;
}
function flagTables(db) {
  return db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','index') AND name LIKE '%feature_flag%' ORDER BY name").all().map((r) => r.name);
}

async function call(env, method, p, { body, headers = {} } = {}) {
  const init = { method, headers: { Accept: 'application/json', ...headers } };
  if (body !== undefined) { init.body = typeof body === 'string' ? body : JSON.stringify(body); init.headers['Content-Type'] = 'application/json'; }
  const res = await worker.fetch(new Request('https://pegpay.test' + p, init), env, { waitUntil() {}, passThroughOnException() {} });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data, cache: res.headers.get('cache-control'), type: res.headers.get('content-type') };
}

const admin = { 'X-Admin-Token': TOKEN };
const out = {};

{
  const { db, env } = makeEnv({ FEATURE_ADMIN_TOKEN: TOKEN });
  out.public = await call(env, 'GET', '/api/features');
  out.seed = db.prepare('SELECT key, enabled, compliance_tier FROM feature_flags ORDER BY compliance_tier, key').all();
  out.gateOff = await call(env, 'GET', '/api/features/dropin_saved_presets/gate');
  out.gateUnknown = await call(env, 'GET', '/api/features/nonexistent/gate');
  out.adminNoToken = await call(env, 'GET', '/api/admin/features');
  out.adminBadToken = await call(env, 'GET', '/api/admin/features', { headers: { 'X-Admin-Token': 'wrong-token-value-123' } });
  out.adminList = await call(env, 'GET', '/api/admin/features', { headers: admin });
  out.adminListBearer = await call(env, 'GET', '/api/admin/features', { headers: { Authorization: 'Bearer ' + TOKEN } });
  out.patchOn = await call(env, 'PATCH', '/api/admin/features/dropin_saved_presets', { headers: admin, body: { enabled: true, reason: 'test' } });
  out.publicAfterOn = await call(env, 'GET', '/api/features');
  out.gateOn = await call(env, 'GET', '/api/features/dropin_saved_presets/gate');
  out.patchOff = await call(env, 'PATCH', '/api/admin/features/dropin_saved_presets', { headers: admin, body: { enabled: false } });
  out.gateOffAgain = await call(env, 'GET', '/api/features/dropin_saved_presets/gate');
  out.audit = db.prepare('SELECT flag_key, previous_enabled, new_enabled, actor, reason FROM feature_flag_audit ORDER BY id').all();
  out.patchUnknown = await call(env, 'PATCH', '/api/admin/features/not_a_flag', { headers: admin, body: { enabled: true } });
  out.patchBadKey = await call(env, 'PATCH', '/api/admin/features/BAD-KEY', { headers: admin, body: { enabled: true } });
  out.patchBadBody = await call(env, 'PATCH', '/api/admin/features/dropin_saved_presets', { headers: admin, body: { enabled: 'yes' } });
  out.patchTier1 = await call(env, 'PATCH', '/api/admin/features/pro_billing', { headers: admin, body: { enabled: true } });
  db.prepare("INSERT INTO feature_flags (key, enabled, compliance_tier, requires_legal_signoff) VALUES ('tier2_probe', 0, 2, 1)").run();
  out.patchTier2 = await call(env, 'PATCH', '/api/admin/features/tier2_probe', { headers: admin, body: { enabled: true } });
  db.prepare("UPDATE feature_flags SET enabled = 1 WHERE key = 'tier2_probe'").run();
  out.gateTier2Forced = await call(env, 'GET', '/api/features/tier2_probe/gate');
  out.publicTier2Hidden = await call(env, 'GET', '/api/features');
  out.adminPage = await call(env, 'GET', '/admin/features', { headers: { Accept: 'text/html' } });
  out.adminPatchNoAuth = await call(env, 'PATCH', '/api/admin/features/dropin_saved_presets', { body: { enabled: true } });
}
{
  const { env } = makeEnv({});
  out.adminUnconfigured = await call(env, 'GET', '/api/admin/features', { headers: admin });
  out.patchUnconfigured = await call(env, 'PATCH', '/api/admin/features/dropin_saved_presets', { headers: admin, body: { enabled: true } });
}
{
  const { env } = makeEnv({ FEATURE_ADMIN_TOKEN: 'short' });
  out.adminShortToken = await call(env, 'GET', '/api/admin/features', { headers: { 'X-Admin-Token': 'short' } });
}
{
  const { env } = makeEnv({ SUPPORT_ADMIN_TOKEN: TOKEN });
  out.adminSupportFallback = await call(env, 'GET', '/api/admin/features', { headers: admin });
}
{
  const { env } = makeEnv({ FEATURE_ADMIN_TOKEN: TOKEN }, { throwing: true });
  out.publicDbError = await call(env, 'GET', '/api/features');
  out.gateDbError = await call(env, 'GET', '/api/features/dropin_saved_presets/gate');
  out.adminDbError = await call(env, 'GET', '/api/admin/features', { headers: admin });
}
{
  const { env } = makeEnv({ FEATURE_ADMIN_TOKEN: TOKEN }, { noDb: true });
  out.publicNoDb = await call(env, 'GET', '/api/features');
  out.gateNoDb = await call(env, 'GET', '/api/features/dropin_saved_presets/gate');
}


// Missing-table fail-closed on a fresh D1 mock where migration 005 was never applied.
{
  const { db, env } = makeEnv({ FEATURE_ADMIN_TOKEN: TOKEN }, { freshD1: true });
  out.freshTablesBefore = flagTables(db);
  const ddl = ddlSpy(db);
  out.freshPublic = await call(env, 'GET', '/api/features');
  out.freshGate = await call(env, 'GET', '/api/features/dropin_saved_presets/gate');
  out.freshAdminGet = await call(env, 'GET', '/api/admin/features', { headers: admin });
  out.freshAdminPatch = await call(env, 'PATCH', '/api/admin/features/dropin_saved_presets', { headers: admin, body: { enabled: true } });
  out.freshTablesAfter = flagTables(db);
  out.freshDdlStatements = ddl;
}
// feature_flags present but feature_flag_audit missing -> admin paths fail closed, no DDL.
{
  const { db, env } = makeEnv({ FEATURE_ADMIN_TOKEN: TOKEN }, { noAuditTable: true });
  const ddl = ddlSpy(db);
  out.noAuditAdminGet = await call(env, 'GET', '/api/admin/features', { headers: admin });
  out.noAuditAdminPatch = await call(env, 'PATCH', '/api/admin/features/dropin_saved_presets', { headers: admin, body: { enabled: true } });
  out.noAuditTablesAfter = flagTables(db);
  out.noAuditDdlStatements = ddl;
}
// No DDL on normal request paths either.
{
  const { db, env } = makeEnv({ FEATURE_ADMIN_TOKEN: TOKEN });
  const ddl = ddlSpy(db);
  await call(env, 'GET', '/api/features');
  await call(env, 'GET', '/api/features/dropin_saved_presets/gate');
  await call(env, 'GET', '/api/admin/features', { headers: admin });
  await call(env, 'PATCH', '/api/admin/features/dropin_saved_presets', { headers: admin, body: { enabled: true } });
  out.normalDdlStatements = ddl;
}
// tier1_paused reporting
{
  const { env } = makeEnv({ FEATURE_ADMIN_TOKEN: TOKEN });
  out.adminTier1PausedDefault = await call(env, 'GET', '/api/admin/features', { headers: admin });
  const { env: env2 } = makeEnv({ FEATURE_ADMIN_TOKEN: TOKEN, ALLOW_TIER1_FLAGS: 'true' });
  out.adminTier1Unpaused = await call(env2, 'GET', '/api/admin/features', { headers: admin });
}
process.stdout.write(JSON.stringify(out));
