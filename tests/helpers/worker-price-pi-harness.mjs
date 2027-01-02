// Worker GET /v1/x402/demo payment proof regression (in-memory D1 emulation, no network).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
const require = createRequire(path.resolve('package.json'));
const Database = require('better-sqlite3');
const repo = process.cwd();
const worker = (await import(path.join(repo, 'cloudflare/worker.js'))).default;

function norm(v) { if (v === undefined) return null; if (typeof v === 'boolean') return v ? 1 : 0; return v; }
const db = new Database(':memory:');
db.exec(fs.readFileSync(path.join(repo, 'src/db/schema.sql'), 'utf8'));
function stmt(sql, args = []) {
  return {
    bind(...a) { return stmt(sql, a.map(norm)); },
    async first(col) { const r = db.prepare(sql).get(...args); if (r === undefined) return null; return col ? r[col] : r; },
    async all() { return { results: db.prepare(sql).all(...args), success: true, meta: {} }; },
    async run() { const r = db.prepare(sql).run(...args); return { success: true, meta: { changes: r.changes, last_row_id: Number(r.lastInsertRowid) } }; },
  };
}
const DB = {
  prepare: (sql) => stmt(sql),
  async batch(list) { const out = []; for (const s of list) out.push(await s.run()); return out; },
  async exec(sql) { db.exec(sql); return {}; },
};
const env = { DB };
globalThis.fetch = async () => new Response('unavailable', { status: 503 });

const now = Date.now();
const keys = { m1: 'sk_test_idempotency_merchant_one', m2: 'sk_test_idempotency_merchant_two' };
for (const [merchant, key] of Object.entries(keys)) {
  db.prepare("INSERT INTO merchants (id, name, pi_payee_username, created_at, updated_at) VALUES (?,?,?,?,?)")
    .run(merchant, 'Worker Test Shop ' + merchant, 'shop' + merchant, now, now);
  db.prepare("INSERT INTO api_keys (id, merchant_id, key_hash, key_prefix, key_type, env, status, created_at) VALUES (?,?,?,?,'secret','test','active',?)")
    .run('key_' + merchant, merchant, crypto.createHash('sha256').update(key).digest('hex'), key.slice(0, 12), now);
}
db.prepare("INSERT INTO price_snapshots (id, provider, pi_usd_rate, fetched_at) VALUES ('p1','median-test',0.5,?)").run(now);

async function post(route, body, headers = {}) {
  const res = await worker.fetch(new Request('https://pegpay.test' + route, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + keys.m1, 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  }), env, { waitUntil() {}, passThroughOnException() {} });
  return { status: res.status, data: await res.json() };
}
const out = {};
out.quote = await post('/v1/quotes', { piAmount: 3.25 });
out.charge = await post('/v1/charges', { quoteId: out.quote.data.quoteId }, { 'Idempotency-Key': 'native-pi' });
out.stored = db.prepare('SELECT pi_amount, buffer FROM quotes WHERE id=?').get(out.quote.data.quoteId ?? '');
out.invalid = [];
for (const piAmount of [0, -1, '1', null, 1000001, 0.00000001]) {
  out.invalid.push((await post('/v1/quotes', { piAmount })).status);
}
out.conflict = (await post('/v1/quotes', { piAmount: 1, usdAmount: 1 })).status;
out.legacy = await post('/v1/quotes', { usdAmount: 1 });
db.close();
process.stdout.write(JSON.stringify(out) + '\n');
