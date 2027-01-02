// Local D1 emulation for merchant-facing wording tests.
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

db.prepare("INSERT INTO quotes (id, merchant_id, usd_amount, pi_amount, pi_usd_rate, buffer, source, expires_at, created_at) VALUES ('mq','m1',25,40,0.625,0,'test',?,?)").run(now+3600000,now);
db.prepare("INSERT INTO charges (id, quote_id, merchant_id, usd_amount, pi_amount_quoted, pi_amount_paid, pi_usd_rate, status, idempotency_key, created_at) VALUES ('mc','mq','m1',25,40,31.2345678,0.625,'completed','mc',?)").run(now);
const refund=await call('POST','/v1/dashboard/charges/mc/refund',{fullRefund:true},'tok_owner');
async function dispatchAlerts(){
 await new Promise(r=>setTimeout(r,100));
 return db.prepare("SELECT payload FROM alert_events WHERE channel_type='in_app' ORDER BY created_at").all().map(r=>{
   const p=JSON.parse(r.payload);return {eventType:p.eventType,telegram:p.telegramPreview,discord:p.discordPreview};
 });
}
const alerts=await dispatchAlerts();
const testAlert=await call('POST','/v1/dashboard/alerts/test',{},'tok_owner');

// Load a read-only evaluation of the Worker's private formatters to cover missing Pi amounts.
const source=fs.readFileSync(path.join(repo,'cloudflare/worker.js'),'utf8');
const start=source.indexOf('function formatWorkerTelegramAlert(');
const end=source.indexOf('async function postWorkerAlertJson(');
if(start<0||end<0) throw new Error('Worker alert formatters not found');
const formatterPath=path.join(repo,'cloudflare/pi-format.js');
const {formatExactPi}=await import(formatterPath);
const vm=await import('node:vm');
const formatters=vm.runInNewContext(source.slice(start,end)+'\n({telegram:formatWorkerTelegramAlert,discord:formatWorkerDiscordAlert})',{formatExactPi});
const missing={eventType:'charge.completed',title:'Paid',message:'Order',usdAmount:20,mode:'test'};
const missingPi={telegram:formatters.telegram(missing),discord:formatters.discord(missing)};

const due=Date.UTC(2030,0,15,12);
const invoice=await call('POST','/v1/dashboard/invoices',{customerHandle:'@alex_pi',title:'Design Retainer',usdAmount:24,interval:'monthly',dueDate:due,mode:'test'},'tok_owner');
const reminder=await call('POST','/v1/dashboard/invoices/'+invoice.data.invoice.id+'/remind',{},'tok_owner');
await call('PATCH','/v1/dashboard/invoices/'+invoice.data.invoice.id,{status:'cancelled'},'tok_owner');
const closed=await call('POST','/v1/dashboard/invoices/'+invoice.data.invoice.id+'/remind',{},'tok_owner');
const prices={};
for(const p of ['/v1/dashboard/price','/v1/rate']) prices[p]=await call('GET',p);
db.prepare('DELETE FROM price_snapshots').run();
prices.unavailable=await call('GET','/v1/rate');
console.log(JSON.stringify({refundStatus:refund.status,alerts,testAlert,missingPi,reminder,closed,prices}));
