// Local Worker stale-reservation tests (in-memory D1 emulation, no network).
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


const realSetTimeout = globalThis.setTimeout;
let clock = now;
Date.now = () => clock;
const body = { piAmount: 2 };
const fingerprint = crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex');
const state = { reads: 0, delays: [], cas: [], scenario: '', barrier: 0, releaseBarrier: null, onPrice: null };

const instrumented = DB.prepare;
DB.prepare = (sql) => {
  const wrap = (args) => {
    const s = instrumented(sql).bind(...args);
    const isCas = /^UPDATE idempotency_records SET created_at/.test(sql);
    return {
      ...s,
      bind(...a) { return wrap(a); },
      async first(col) {
        if (/^SELECT .* FROM idempotency_records/.test(sql)) state.reads++;
        if (sql.includes('FROM price_snapshots') && state.onPrice) {
          const hook = state.onPrice;
          await hook();
        }
        return s.first(col);
      },
      async run() {
        if (isCas && state.scenario === 'race' && state.barrier < 2) {
          state.barrier++;
          if (state.barrier === 2) state.releaseBarrier();
          else await new Promise((resolve) => { state.releaseBarrier = resolve; });
        }
        const r = await s.run();
        if (isCas) state.cas.push(r.meta.changes);
        return r;
      },
    };
  };
  return wrap([]);
};

globalThis.setTimeout = (fn, ms, ...args) => {
  if (ms === 250 || ms === 500 || ms === 1000) {
    state.delays.push(ms);
    if (state.scenario !== 'race' && state.scenario !== 'late') clock += ms;
    return realSetTimeout(fn, 0, ...args);
  }
  return realSetTimeout(fn, ms, ...args);
};

async function call() {
  const res = await worker.fetch(new Request('https://pegpay.test/v1/quotes', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + keys.m1, 'Content-Type': 'application/json', 'Idempotency-Key': 'reclaim' },
    body: JSON.stringify(body),
  }), env, { waitUntil() {}, passThroughOnException() {} });
  return { status: res.status, data: await res.json(), replay: res.headers.get('x-idempotent-replay') };
}
const record = () => db.prepare('SELECT * FROM idempotency_records').get();
function reset(scenario, age) {
  db.prepare('DELETE FROM idempotency_records').run();
  db.prepare('DELETE FROM quotes').run();
  clock = now;
  db.prepare('UPDATE price_snapshots SET fetched_at = ?').run(clock);
  state.scenario = scenario;
  state.reads = 0;
  state.delays = [];
  state.cas = [];
  state.barrier = 0;
  state.onPrice = null;
  if (age !== null) {
    db.prepare("INSERT INTO idempotency_records (id, merchant_id, idempotency_key, endpoint, response_status, response_body, created_at) VALUES (?, 'm1', 'reclaim', 'POST:/v1/quotes', 0, '', ?)")
      .run('abandoned:' + fingerprint, clock - age);
  }
}
const quotes = () => db.prepare('SELECT COUNT(*) AS c FROM quotes').get().c;
const snapshot = (extra) => ({
  ...extra, reads: state.reads, delays: [...state.delays], cas: [...state.cas],
  quotes: quotes(), record: record(), clock,
});
const out = {};

reset('stale', 30001);
{
  const first = await call();
  const casAfterFirst = [...state.cas];
  const recordAfterFirst = record();
  const replay = await call();
  out.stale = snapshot({ first, replay, casAfterFirst, recordAfterFirst });
}

reset('race', 30001);
{
  let releasePrice;
  const priceGate = new Promise((r) => { releasePrice = r; });
  state.onPrice = () => priceGate;
  // Release the winner's price lookup as soon as the other request waits.
  const timer = setInterval(() => {
    if (state.cas.length === 2) releasePrice();
  }, 1);
  const responses = await Promise.all([call(), call()]);
  clearInterval(timer);
  out.race = snapshot({ responses });
}

for (const [name, age] of [['fresh', 1000], ['boundary', 30000]]) {
  reset(name, age);
  const before = record();
  const response = await call();
  out[name] = snapshot({ before, response });
}

reset('late', null);
{
  let releaseOld;
  const oldGate = new Promise((r) => { releaseOld = r; });
  let entered;
  const started = new Promise((r) => { entered = r; });
  let calls = 0;
  state.onPrice = async () => {
    calls++;
    if (calls === 1) { entered(); await oldGate; }
  };
  const old = call();
  await started;
  clock += 30001;
  db.prepare('UPDATE price_snapshots SET fetched_at = ?').run(clock);
  const replacement = await call();
  releaseOld();
  const original = await old;
  out.late = snapshot({ replacement, original });

}
reset('lateFailure', null);
{
  let releaseOld;
  const oldGate = new Promise((r) => { releaseOld = r; });
  let entered;
  const started = new Promise((r) => { entered = r; });
  let releaseNew;
  const newGate = new Promise((r) => { releaseNew = r; });
  let enteredNew;
  const startedNew = new Promise((r) => { enteredNew = r; });
  let calls = 0;
  state.onPrice = async () => {
    calls++;
    if (calls === 1) { entered(); await oldGate; throw new Error('old request failed'); }
    if (calls === 2) { enteredNew(); await newGate; }
  };
  const old = call().catch((e) => ({ error: e.message }));
  await started;
  clock += 30001;
  db.prepare('UPDATE price_snapshots SET fetched_at = ?').run(clock);
  const replacement = call();
  await startedNew;
  const owned = record();
  releaseOld();
  const original = await old;
  const afterFailure = record();
  releaseNew();
  const replaced = await replacement;
  out.lateFailure = snapshot({ owned, afterFailure, original, replaced });
}

db.close();
process.stdout.write(JSON.stringify(out) + String.fromCharCode(10));
