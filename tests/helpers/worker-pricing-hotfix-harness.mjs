// PGB-13 hotfix regression: directly exercises cloudflare/worker.js GET /v1/pricing (local D1 emulation only, no network).
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(path.resolve('package.json'));
const Database = require('better-sqlite3');
const repo = process.cwd();
const worker = (await import(path.join(repo, 'cloudflare/worker.js'))).default;

function norm(v) { if (v === undefined) return null; if (typeof v === 'boolean') return v ? 1 : 0; return v; }
function makeEnv() {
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
  const DB = { prepare: (sql) => stmt(sql), async batch(list) { const out = []; for (const s of list) out.push(await s.run()); return out; }, async exec(sql) { db.exec(sql); return {}; } };
  return { db, env: { DB, PI_API_KEY: 'test_pi_key', PI_API_BASE_URL: 'https://pi.test' } };
}

// Never hit real exchanges: price providers fail, so the Worker uses the cached snapshot (or its fallback path).
let providerCalls = 0;
globalThis.fetch = async () => { providerCalls += 1; return new Response('unavailable', { status: 503 }); };

const errors = [];
const origError = console.error;
console.error = (...a) => { errors.push(a.map(String).join(' ')); };

async function pricing(env) {
  try {
    const res = await worker.fetch(new Request('https://pegpay.test/v1/pricing', { method: 'GET', headers: { Accept: 'application/json' } }), env, { waitUntil() {}, passThroughOnException() {} });
    const text = await res.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, data };
  } catch (e) {
    return { status: 'threw', error: String(e && e.name) + ': ' + String(e && e.message) };
  }
}

const out = { errors };

// (1) Live/mocked cached rate = 1.5 USD per Pi
{
  const { db, env } = makeEnv();
  db.prepare("INSERT INTO price_snapshots (id, provider, pi_usd_rate, fetched_at) VALUES ('p1','median-test',1.5,?)").run(Date.now());
  out.live = await pricing(env);
  try { out.dashboardPrice = (await (async () => { const r = await worker.fetch(new Request('https://pegpay.test/v1/dashboard/price'), env); return { status: r.status, data: await r.json() }; })()); } catch (e) { out.dashboardPrice = { status: 'threw', error: String(e) }; }
}

// (2) No cached rate and providers unavailable -> fallback payloads, still 200
{
  const { env } = makeEnv();
  out.noRate = await pricing(env);
}

out.providerCalls = providerCalls;
console.error = origError;
console.log(JSON.stringify(out));
