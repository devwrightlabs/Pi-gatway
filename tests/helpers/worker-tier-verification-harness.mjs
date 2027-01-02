// Local D1 emulation for tier verification wording tests.
// Cycle 3 CTO follow-up: Worker support ownership + Studio upgrade proof harness (local D1 emulation only).
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(path.resolve('package.json'));
const Database = require('better-sqlite3');
const repo = process.cwd();
const worker = (await import(path.join(repo, 'cloudflare/worker.js'))).default;

const db = new Database(':memory:');
db.exec(fs.readFileSync(path.join(repo, 'src/db/schema.sql'), 'utf8'));
try { db.exec('ALTER TABLE charges ADD COLUMN client_token TEXT'); } catch {}
db.exec(`CREATE TABLE IF NOT EXISTS pi_sessions (
  id TEXT PRIMARY KEY, token TEXT NOT NULL UNIQUE, pi_uid TEXT NOT NULL, pi_username TEXT NOT NULL,
  merchant_id TEXT, tier TEXT NOT NULL DEFAULT 'free', created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)`);

function norm(v) { if (v === undefined) return null; if (typeof v === 'boolean') return v ? 1 : 0; return v; }
function stmt(sql, args = []) {
  return {
    bind(...a) { return stmt(sql, a.map(norm)); },
    async first(col) { const r = db.prepare(sql).get(...args); if (r === undefined) return null; return col ? r[col] : r; },
    async all() { return { results: db.prepare(sql).all(...args), success: true, meta: {} }; },
    async run() { const r = db.prepare(sql).run(...args); return { success: true, meta: { changes: r.changes, last_row_id: Number(r.lastInsertRowid) } }; },
    _exec() { const r = db.prepare(sql).run(...args); return { success: true, meta: { changes: r.changes } }; },
  };
}
const DB = { prepare: (sql) => stmt(sql), async batch(list) { const out = []; db.transaction(() => { for (const s of list) out.push(s._exec()); })(); return out; }, async exec(sql) { db.exec(sql); return {}; } };

// Mock Pi Network API
const piPayments = {};
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  const m = u.match(/\/v2\/payments\/([^/?]+)(\/(approve|complete))?$/);
  if (m && piPayments[m[1]]) {
    const p = piPayments[m[1]];
    if (m[3] === 'approve') p.status.developer_approved = true;
    if (m[3] === 'complete') p.status.developer_completed = true;
    return new Response(JSON.stringify(p), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  return new Response('not found', { status: 404 });
};

const env = { DB, PI_API_KEY: 'test_pi_key', PI_API_BASE_URL: 'https://pi.test' };
const now = Date.now();
db.prepare("INSERT INTO merchants (id, name, pi_payee_username, created_at, updated_at) VALUES ('m1','Owner Shop','ownershop',?,?)").run(now, now);
db.prepare("INSERT INTO merchants (id, name, pi_payee_username, created_at, updated_at) VALUES ('m2','Other Shop','othershop',?,?)").run(now, now);
db.prepare("INSERT INTO pi_sessions (id, token, pi_uid, pi_username, merchant_id, created_at, expires_at) VALUES ('s1','tok_owner','uid_owner','ownershop','m1',?,?)").run(now, now + 3600_000);
db.prepare("INSERT INTO pi_sessions (id, token, pi_uid, pi_username, merchant_id, created_at, expires_at) VALUES ('s2','tok_other','uid_other','othershop','m2',?,?)").run(now, now + 3600_000);
db.prepare("INSERT INTO price_snapshots (id, provider, pi_usd_rate, fetched_at) VALUES ('p1','median-test',1.5,?)").run(now);

async function call(method, p, body, token) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  const res = await worker.fetch(new Request('https://pegpay.test' + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env);
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data };
}
const cases = JSON.parse(fs.readFileSync(path.join(repo, 'tests/helpers/tier-verification-cases.json'), 'utf8'));
const out = [];
for (const [i, c] of cases.entries()) {
  db.prepare("DELETE FROM quotes").run();
  db.prepare("UPDATE merchants SET subscription_tier = 'free'").run();
  const now = Date.now();
  const id = 'pay_' + i;
  const quoteId = 'q_' + i;
  if (c.usd !== null) {
    db.prepare("INSERT INTO quotes (id, merchant_id, usd_amount, pi_amount, pi_usd_rate, buffer, source, expires_at, created_at) VALUES (?,?,?,?,?,?,?,?,?)")
      .run(quoteId, c.quote === 'other' ? 'm2' : 'm1', c.usd, 30, 1.5, 0, 'test', now + 3600000, now);
  }
  const metadata = { type: c.plan === 'studio' ? 'pipeg_studio_upgrade' : 'pipeg_pro_upgrade', plan: c.plan, currency: 'PI' };
  if (c.quote === 'missing') metadata.quoteId = 'missing';
  else if (c.quote === 'own' || c.quote === 'other') metadata.quoteId = quoteId;
  piPayments[id] = {
    identifier: id, user_uid: 'uid_owner', amount: c.paid, memo: 'PegPay', metadata,
    status: { developer_approved: false, transaction_verified: true, developer_completed: false, cancelled: false, user_cancelled: false },
    transaction: { txid: 'tx_' + id, verified: true },
  };
  const res = await call('POST', '/v1/dashboard/upgrade/confirm', { piPaymentId: id, txid: 'tx_' + id, plan: c.plan }, 'tok_owner');
  const merchant = db.prepare("SELECT subscription_tier FROM merchants WHERE id = 'm1'").get();
  out.push({
    name: c.name, status: res.status, code: res.data?.error?.code ?? null,
    message: res.data?.error?.message ?? null, newTier: res.data?.newTier ?? null,
    merchantTier: merchant.subscription_tier,
    completed: piPayments[id].status.developer_completed,
  });
}
console.log(JSON.stringify(out));
