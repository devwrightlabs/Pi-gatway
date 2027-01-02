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
  id TEXT PRIMARY KEY,
  token TEXT NOT NULL UNIQUE,
  pi_uid TEXT NOT NULL,
  pi_username TEXT NOT NULL,
  merchant_id TEXT,
  tier TEXT NOT NULL DEFAULT 'free',
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
)`);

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
const DB = {
  prepare: (sql) => stmt(sql),
  async batch(list) { const out = []; db.transaction(() => { for (const s of list) out.push(s._exec()); })(); return out; },
  async exec(sql) { db.exec(sql); return {}; },
};
const env = { DB };
const now = Date.now();
db.prepare("INSERT INTO merchants (id, name, pi_payee_username, created_at, updated_at) VALUES ('m1','Worker Test Shop','workershop',?,?)").run(now, now);
db.prepare("INSERT INTO pi_sessions (id, token, pi_uid, pi_username, merchant_id, created_at, expires_at) VALUES ('s1','tok_worker_test','uid1','workershop','m1',?,?)").run(now, now + 3600_000);
db.prepare("INSERT INTO price_snapshots (id, provider, pi_usd_rate, fetched_at) VALUES ('p1','median-test',0.0578,?)").run(now);

async function call(method, p, body, auth = true) {
  const headers = { 'Content-Type': 'application/json' };
  if (auth) headers.Authorization = 'Bearer tok_worker_test';
  const res = await worker.fetch(new Request('https://pi-gateway-app.pages.dev' + p, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  }), env);
  return { status: res.status, data: await res.json() };
}

const out = {};
const created = await call('POST', '/v1/dashboard/pos/charges', { usdAmount: 12.37, note: 'Latte', mode: 'test' });
out.created = { status: created.status, piAmount: created.data?.posCharge?.piAmount };
out.posBranch = await call('GET', '/v1/public/pos/' + created.data.posCharge.id, undefined, false);
// Fallback branch: a charge with no pos_charges row (x402 / SDK payUrl).
db.prepare('DELETE FROM pos_charges WHERE id = ?').run(created.data.posCharge.id);
out.chargeBranch = await call('GET', '/v1/public/pos/' + created.data.posCharge.chargeId, undefined, false);
const stored = db.prepare('SELECT pi_amount_quoted AS pi_amount FROM charges WHERE id = ?').get(created.data.posCharge.chargeId);
out.storedPi = stored.pi_amount;
// Receipt display titles for POS charges with and without a merchant note.
out.receiptTitles = {};
for (const [name, note] of [["withNote", "Latte"], ["withoutNote", undefined], ["blankNote", "   "]]) {
  const c = await call("POST", "/v1/dashboard/pos/charges", { usdAmount: 3.2, note, mode: "test" });
  const r = await call("GET", "/v1/public/receipts/" + c.data.posCharge.chargeId, undefined, false);
  out.receiptTitles[name] = { status: r.status, itemTitle: r.data?.receipt?.itemTitle, productRef: r.data?.receipt?.productRef };
}
db.prepare("UPDATE charges SET product_ref = 'Tea' WHERE id = ?").run(created.data.posCharge.chargeId);
const other = await call("GET", "/v1/public/receipts/" + created.data.posCharge.chargeId, undefined, false);
out.receiptTitles.nonPos = { status: other.status, itemTitle: other.data?.receipt?.itemTitle, productRef: other.data?.receipt?.productRef };
console.log(JSON.stringify(out));
