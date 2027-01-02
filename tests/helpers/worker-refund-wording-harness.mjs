// Local D1 emulation for refund and price error wording tests.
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
const results = {};
db.prepare("INSERT INTO quotes (id, merchant_id, usd_amount, pi_amount, pi_usd_rate, buffer, source, expires_at, created_at) VALUES ('rq','m1',25,40,0.625,0,'test',?,?)").run(now+3600000,now);
for (const [id,status] of [['charge_refund','completed'],['charge_pending','pending']]) {
 db.prepare("INSERT INTO charges (id, quote_id, merchant_id, usd_amount, pi_amount_quoted, pi_amount_paid, pi_usd_rate, status, idempotency_key, created_at) VALUES (?,'rq','m1',25,40,37.1234567,0.625,?,?,?)").run(id,status,id,now);
}
const steps = [
 ['initial over-refund','charge_refund',{usdAmount:25.01}],
 ['partial refund','charge_refund',{usdAmount:10}],
 ['over-refund after partial','charge_refund',{usdAmount:15.01}],
 ['invalid refund','charge_refund',{usdAmount:0}],
 ['exact remaining refund','charge_refund',{usdAmount:15}],
 ['refund after full refund','charge_refund',{fullRefund:true}],
 ['pending charge refund','charge_pending',{usdAmount:1}],
];
const refunds=[];
for(const [name,id,body] of steps){
 const res=await call('POST','/v1/dashboard/charges/'+id+'/refund',body,'tok_owner');
 const sum=db.prepare("SELECT COALESCE(SUM(usd_amount),0) AS total, COUNT(*) AS count FROM refunds WHERE charge_id='charge_refund'").get();
 const charge=db.prepare("SELECT status FROM charges WHERE id='charge_refund'").get();
 refunds.push({name,status:res.status,code:res.data?.error?.code??null,message:res.data?.error?.message??null,total:Number(sum.total),count:Number(sum.count),chargeStatus:charge.status});
}
results.refunds=refunds;

const price=[];
async function probe(name,method,path,body){
 const res=await call(method,path,body,'tok_owner');
 price.push({name,status:res.status,code:res.data?.error?.code??null,message:res.data?.error?.message??null});
}
await probe('valid quote preview','GET','/v1/dashboard/quote-preview?usd=10');
await probe('invalid quote preview','GET','/v1/dashboard/quote-preview?usd=0');
await probe('live price upgrade quote','POST','/v1/dashboard/upgrade',{plan:'pro'});
db.prepare("DELETE FROM price_snapshots").run();
await probe('missing price upgrade quote','POST','/v1/dashboard/upgrade',{plan:'pro'});
await probe('missing price dashboard charge','POST','/v1/dashboard/charges',{usdAmount:5,title:'Test'});
db.prepare("INSERT INTO charges (id, quote_id, merchant_id, usd_amount, pi_amount_quoted, pi_amount_paid, pi_usd_rate, status, idempotency_key, created_at) VALUES ('charge_fallback','rq','m1',25,12.5,NULL,0.625,'completed','charge_fallback',?)").run(now);
const fallback = [];
async function fallbackProbe() {
 const res = await call('POST','/v1/dashboard/charges/charge_fallback/refund',{usdAmount:26},'tok_owner');
 fallback.push({status:res.status,code:res.data?.error?.code??null,message:res.data?.error?.message??null});
}
await fallbackProbe();
db.prepare("INSERT INTO refunds (id, charge_id, merchant_id, usd_amount, pi_amount, status, created_at) VALUES ('failed_refund','charge_fallback','m1',1,0.5,'failed',?)").run(now);
db.prepare("INSERT INTO refunds (id, charge_id, merchant_id, usd_amount, pi_amount, status, created_at) VALUES ('stored_refund','charge_fallback','m1',1,0.1234567,'completed',?)").run(now);
await fallbackProbe();
const retryCases = JSON.parse(fs.readFileSync(path.join(repo, 'tests/helpers/refund-retry-cases.json'), 'utf8'));
const retries = [];
for (const [i, c] of retryCases.entries()) {
 const id = 'retry_' + i;
 db.prepare("INSERT INTO charges (id, quote_id, merchant_id, usd_amount, pi_amount_quoted, pi_amount_paid, pi_usd_rate, status, idempotency_key, created_at) VALUES (?,'rq','m1',?,?,?,0.625,'completed',?,?)")
   .run(id,c.usd,c.quoted,c.paid,id,now);
 const refund = (usdAmount) => call('POST','/v1/dashboard/charges/' + id + '/refund',{usdAmount},'tok_owner');
 if (c.partial !== null) {
   const partial = await refund(c.partial);
   if (partial.status !== 201) throw new Error('Partial refund failed: ' + JSON.stringify(partial));
 }
 const first = await refund(c.usd + 1);
 const message = String(first.data?.error?.message ?? '');
 const match = message.match(/balance of ([0-9.]+) Pi\./);
 if (!match) throw new Error('Missing Pi amount: ' + message);
 const requestUsd = Math.round(Number(match[1]) / (c.paid ?? c.quoted) * c.usd * 100) / 100;
 const retry = await refund(requestUsd);
 const charge = db.prepare('SELECT status, usd_amount FROM charges WHERE id=?').get(id);
 const sum = db.prepare("SELECT COALESCE(SUM(usd_amount),0) AS total FROM refunds WHERE charge_id=? AND status IN ('recorded','completed')").get(id);
 const after = await refund(0.01);
 retries.push({
   name:c.name, firstStatus:first.status, firstCode:first.data?.error?.code, message,
   retryStatus:retry.status, refundPi:retry.data?.refund?.piAmount ?? null,
   chargeStatus:charge.status,
   remainingUsd:(Math.round(charge.usd_amount*100)-Math.round(sum.total*100))/100,
   afterStatus:after.status,
 });
}
const thirds = { amounts: [], statuses: [] };
db.prepare("INSERT INTO charges (id, quote_id, merchant_id, usd_amount, pi_amount_quoted, pi_amount_paid, pi_usd_rate, status, idempotency_key, created_at) VALUES ('charge_thirds','rq','m1',3,12,10.000001,0.625,'completed','charge_thirds',?)").run(now);
db.prepare("INSERT INTO refunds (id, charge_id, merchant_id, usd_amount, pi_amount, status, created_at) VALUES ('failed_thirds','charge_thirds','m1',1,9,'failed',?)").run(now);
const thirdsRefund = (usdAmount) => call('POST','/v1/dashboard/charges/charge_thirds/refund',{usdAmount},'tok_owner');
for (let i = 0; i < 3; i++) {
  if (i === 2) {
    const over = await thirdsRefund(2);
    thirds.overStatus = over.status;
    thirds.overMessage = over.data?.error?.message ?? null;
  }
  const res = await thirdsRefund(1);
  thirds.statuses.push(res.status);
  thirds.amounts.push(res.data?.refund?.piAmount ?? null);
}
const fourthThirds = await thirdsRefund(0.01);
thirds.fourthStatus = fourthThirds.status;
thirds.fourthCode = fourthThirds.data?.error?.code ?? null;
thirds.fourthMessage = fourthThirds.data?.error?.message ?? null;
thirds.stored = db.prepare("SELECT pi_amount FROM refunds WHERE charge_id='charge_thirds' AND status IN ('recorded','completed') ORDER BY rowid").all().map((r) => r.pi_amount);

console.log(JSON.stringify({...results,price,fallback,retries,thirds}));
