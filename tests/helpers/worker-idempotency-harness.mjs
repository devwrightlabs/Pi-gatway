// Worker POST /v1/charges idempotency regression (in-memory D1 emulation, no network).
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

async function call(method, p, rawBody, headers = {}, merchant = 'm1') {
  const res = await worker.fetch(new Request('https://pegpay.test' + p, {
    method,
    headers: { Authorization: 'Bearer ' + keys[merchant], 'Content-Type': 'application/json', ...headers },
    body: rawBody,
  }), env, { waitUntil() {}, passThroughOnException() {} });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data };
}

const quoteIds = [];
async function quote(merchant = 'm1') {
  const res = await call('POST', '/v1/quotes', JSON.stringify({ usdAmount: 10 }), {}, merchant);
  if (res.status !== 201) throw new Error('Quote creation failed: ' + JSON.stringify(res));
  quoteIds.push(res.data.quoteId);
  return res.data.quoteId;
}
const charge = (key, quoteId, merchant = 'm1') =>
  call('POST', '/v1/charges', JSON.stringify({ quoteId }), { 'Idempotency-Key': key }, merchant);

const out = {};
out.quotes = {};
for (const name of ['first', 'second', 'third']) out.quotes[name] = await quote();
out.quotes.otherMerchant = await quote('m2');

out.created = await charge('key-1', out.quotes.first);
out.retry = await charge('key-1', out.quotes.first);
out.conflict = await charge('key-1', out.quotes.second);
out.unknownQuoteConflict = await charge('key-1', crypto.randomUUID());
out.secondQuoteStatusAfterConflict = db.prepare('SELECT status FROM quotes WHERE id = ?').get(out.quotes.second).status;
out.chargesAfterConflict = db.prepare('SELECT COUNT(*) AS c FROM charges').get().c;

const invalid = {
  emptyBody: undefined,
  emptyObject: '{}',
  nullQuote: JSON.stringify({ quoteId: null }),
  emptyQuote: JSON.stringify({ quoteId: '' }),
  nullBody: 'null',
  malformed: '{',
};
out.invalid = {};
for (const [name, raw] of Object.entries(invalid)) {
  out.invalid[name] = await call('POST', '/v1/charges', raw, { 'Idempotency-Key': 'key-1' });
}
out.invalidNewKey = await call('POST', '/v1/charges', '{}', { 'Idempotency-Key': 'key-invalid' });

out.nonStringConflict = await charge('key-1', 12345);

db.prepare("UPDATE quotes SET expires_at = ? WHERE id = ?").run(Date.now() - 1000, out.quotes.first);
out.retryAfterExpiry = await charge('key-1', out.quotes.first);

out.newKey = await charge('key-2', out.quotes.second);
out.otherMerchant = await charge('key-1', out.quotes.otherMerchant, 'm2');
out.charges = db.prepare('SELECT id, merchant_id, quote_id, idempotency_key FROM charges ORDER BY rowid').all();
// Worker lookup converts quoteId to a string, so a numeric ID can create a charge.
for (const id of ['12345', '67890']) {
  db.prepare("INSERT INTO quotes (id, merchant_id, usd_amount, pi_amount, pi_usd_rate, buffer, source, status, expires_at, created_at) VALUES (?, 'm1', 10, 20.4, 0.5, 0.02, 'median-test', 'pending', ?, ?)")
    .run(id, Date.now() + 60000, Date.now());
}
out.numericCreated = await charge('numeric-key', 12345);
out.numericRetry = await charge('numeric-key', 12345);
out.numericStringRetry = await charge('numeric-key', '12345');
out.numericConflict = await charge('numeric-key', 67890);
out.numericConflictQuoteStatus = db.prepare("SELECT status FROM quotes WHERE id = '67890'").get().status;

db.close();
process.stdout.write(JSON.stringify(out) + '\n');
