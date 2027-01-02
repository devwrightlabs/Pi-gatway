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

const bodies = JSON.parse(fs.readFileSync(0, 'utf8'));
const ctx = { waitUntil() {}, passThroughOnException() {} };
async function post(body, i, route = '/v1/quotes') {
  const res = await worker.fetch(new Request('https://pegpay.test' + route, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + keys.m1,
      'Content-Type': 'application/json',
      Origin: 'https://merchant.example.com',
      'Idempotency-Key': 'deprecation-' + i,
    },
    body: JSON.stringify(body),
  }), env, ctx);
  return { status: res.status, data: await res.json(), headers: Object.fromEntries(res.headers.entries()) };
}
const initial = [];
const repeated = [];
for (let i = 0; i < bodies.length; i++) {
  initial.push(await post(bodies[i], i));
  repeated.push(await post(bodies[i], i, '/api/v1/quotes'));
}
const preflightRes = await worker.fetch(new Request('https://pegpay.test/v1/quotes', {
  method: 'OPTIONS',
  headers: { Origin: 'https://merchant.example.com', 'Access-Control-Request-Method': 'POST' },
}), env, ctx);
const docs = await worker.fetch(new Request('https://pegpay.test/docs'), env, ctx);
db.close();
process.stdout.write(JSON.stringify({
  initial, repeated,
  preflight: Object.fromEntries(preflightRes.headers.entries()),
  docs: await docs.text(),
}) + String.fromCharCode(10));
