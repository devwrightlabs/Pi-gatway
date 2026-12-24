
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
const out = {};

// ── (a) support ownership ──
const owned = await call('POST', '/v1/support/tickets', { category: 'payment_issue', subject: 'Owner private ticket', body: 'Private merchant details here' }, 'tok_owner');
const anon = await call('POST', '/v1/support/tickets', { category: 'bug_report', subject: 'Anonymous ticket', body: 'Public anonymous report' });
const ownedId = owned.data?.ticket?.id;
const anonId = anon.data?.ticket?.id;
out.support = {
  ownedCreate: owned.status, ownedMerchant: owned.data?.ticket?.merchant_id, anonCreate: anon.status, anonMerchant: anon.data?.ticket?.merchant_id ?? null,
  unauthGetOwned: (await call('GET', '/v1/support/tickets/' + ownedId)).status,
  unauthReplyOwned: (await call('POST', '/v1/support/tickets/' + ownedId + '/messages', { body: 'intruder reply' })).status,
  otherGetOwned: (await call('GET', '/v1/support/tickets/' + ownedId, undefined, 'tok_other')).status,
  otherReplyOwned: (await call('POST', '/v1/support/tickets/' + ownedId + '/messages', { body: 'other merchant reply' }, 'tok_other')).status,
  unauthIdsOwned: await call('GET', '/v1/support/tickets?ids=' + ownedId),
  unauthIdsMixed: await call('GET', '/v1/support/tickets?ids=' + ownedId + ',' + anonId),
  otherIdsOwned: await call('GET', '/v1/support/tickets?ids=' + ownedId, undefined, 'tok_other'),
  unauthGetAnon: (await call('GET', '/v1/support/tickets/' + anonId)).status,
  unauthReplyAnon: (await call('POST', '/v1/support/tickets/' + anonId + '/messages', { body: 'anon follow up' })).status,
  ownerGetOwned: (await call('GET', '/v1/support/tickets/' + ownedId, undefined, 'tok_owner')).status,
  ownerReplyOwned: (await call('POST', '/v1/support/tickets/' + ownedId + '/messages', { body: 'owner follow up' }, 'tok_owner')).status,
};
out.support.unauthIdsOwned = { status: out.support.unauthIdsOwned.status, ids: (out.support.unauthIdsOwned.data.tickets || []).map((t) => t.id) };
out.support.unauthIdsMixed = { status: out.support.unauthIdsMixed.status, ids: (out.support.unauthIdsMixed.data.tickets || []).map((t) => t.id), anonId };
out.support.otherIdsOwned = { status: out.support.otherIdsOwned.status, ids: (out.support.otherIdsOwned.data.tickets || []).map((t) => t.id) };

// ── (b) Studio upgrade ──
// Server-locked quotes as created by POST /v1/dashboard/upgrade
const proQuote = await call('POST', '/v1/dashboard/upgrade', { plan: 'pro' }, 'tok_owner');
const studioQuote = await call('POST', '/v1/dashboard/upgrade', { plan: 'studio' }, 'tok_owner');
const proPi = Number(proQuote.data?.quote?.piAmount ?? proQuote.data?.piAmount);
const studioPi = Number(studioQuote.data?.quote?.piAmount ?? studioQuote.data?.piAmount);
const mkPay = (id, amount, meta) => { piPayments[id] = { identifier: id, user_uid: 'uid_owner', amount, memo: 'PegPay', metadata: meta, status: { developer_approved: false, transaction_verified: true, developer_completed: false, cancelled: false, user_cancelled: false }, transaction: { txid: 'tx_' + id, verified: true } }; };
// Client metadata mirrors ProUpgradeCard: type pipeg_pro_upgrade + plan, no quoteId.
mkPay('pay_pro_claim_studio', proPi, { type: 'pipeg_pro_upgrade', plan: 'studio', currency: 'PI' });
mkPay('pay_studio_ok', studioPi, { type: 'pipeg_pro_upgrade', plan: 'studio', currency: 'PI' });
mkPay('pay_studio_underpaid', studioPi / 2, { type: 'pipeg_studio_upgrade', plan: 'studio', currency: 'PI' });

const before = Date.now();
const claim = await call('POST', '/v1/dashboard/upgrade/confirm', { piPaymentId: 'pay_pro_claim_studio', txid: 'tx_pay_pro_claim_studio', plan: 'studio' }, 'tok_owner');
const tierAfterClaim = db.prepare("SELECT subscription_tier FROM merchants WHERE id='m1'").get();
const under = await call('POST', '/v1/dashboard/upgrade/confirm', { piPaymentId: 'pay_studio_underpaid', txid: 'tx_pay_studio_underpaid', plan: 'studio' }, 'tok_owner');
const ok = await call('POST', '/v1/dashboard/upgrade/confirm', { piPaymentId: 'pay_studio_ok', txid: 'tx_pay_studio_ok', plan: 'studio' }, 'tok_owner');
const m = db.prepare("SELECT subscription_tier, tier_expires_at FROM merchants WHERE id='m1'").get();
out.upgrade = {
  proQuoteStatus: proQuote.status, studioQuoteStatus: studioQuote.status, proPi, studioPi,
  proPaymentClaimingStudio: { status: claim.status, code: claim.data?.error?.code, message: claim.data?.error?.message },
  tierAfterClaim: tierAfterClaim.subscription_tier,
  studioUnderpaid: { status: under.status, code: under.data?.error?.code },
  studioOk: { status: ok.status, body: ok.data },
  merchant: m,
  expiryDaysFromNow: m.tier_expires_at ? (Number(m.tier_expires_at) - before) / 86400_000 : null,
};
console.log(JSON.stringify(out));
