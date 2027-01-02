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


// Make the in-memory D1 batch transactional, as Cloudflare D1 batches are.
DB.batch = async (list) => db.transaction(() => list.map((s) => s.runSync()))();
const originalPrepare = DB.prepare;
DB.prepare = (sql) => {
  const bind = (args) => {
    const st = originalPrepare(sql).bind(...args);
    return { ...st, bind, runSync() { const r = db.prepare(sql).run(...args.map(norm)); return { success: true, meta: { changes: r.changes } }; } };
  };
  const plain = originalPrepare(sql);
  return {
    ...plain,
    bind(...args) { return bind(args); },
    runSync() { const r = db.prepare(sql).run(); return { success: true, meta: { changes: r.changes } }; },
  };
};

const scenarios = JSON.parse(fs.readFileSync(0, 'utf8'));
async function call(step) {
  const headers = { Authorization: 'Bearer ' + keys[step.merchant === 2 ? 'm2' : 'm1'], 'Content-Type': 'application/json' };
  if (step.key !== undefined && step.key !== null) headers['Idempotency-Key'] = step.key;
  const res = await worker.fetch(new Request('https://pegpay.test/v1/quotes', {
    method: 'POST', headers, body: JSON.stringify(step.body),
  }), env, { waitUntil() {}, passThroughOnException() {} });
  return { status: res.status, data: await res.json(), headers: Object.fromEntries(res.headers.entries()) };
}
const count = (table) => db.prepare('SELECT COUNT(*) AS c FROM ' + table).get().c;
const out = {};
for (const [name, steps] of Object.entries(scenarios)) {
  db.prepare('DELETE FROM idempotency_records').run();
  db.prepare('DELETE FROM quotes').run();
  let results;
  if (name.startsWith('concurrent')) {
    results = await Promise.all(steps.map(call));
  } else {
    results = [];
    for (const step of steps) {
      if (step.age) db.prepare('UPDATE idempotency_records SET created_at = 1').run();
      results.push(await call(step));
    }
  }
  out[name] = { results, quotes: count('quotes'), records: count('idempotency_records') };
}
db.close();
process.stdout.write(JSON.stringify(out) + String.fromCharCode(10));
