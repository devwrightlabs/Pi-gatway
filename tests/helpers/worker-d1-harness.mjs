
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(path.resolve('package.json'));
const Database = require('better-sqlite3');
const repo = process.cwd();
const worker = (await import(path.join(repo, 'cloudflare/worker.js'))).default;

const db = new Database(':memory:');
// Base schema = src/db/schema.sql (repo-local, CI-safe); charges.client_token is added the same way the Worker adds it lazily.
db.exec(fs.readFileSync(path.join(repo, 'src/db/schema.sql'), 'utf8'));
try { db.exec('ALTER TABLE charges ADD COLUMN client_token TEXT'); } catch {}
// pi_sessions is created at runtime by src/auth/session-store.ts (not in schema.sql); mirror it here.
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

// Seed merchant, session, cached live price
const now = Date.now();
db.prepare("INSERT INTO merchants (id, name, pi_payee_username, created_at, updated_at) VALUES ('m1','Worker Test Shop','workershop',?,?)").run(now, now);
db.prepare("INSERT INTO pi_sessions (id, token, pi_uid, pi_username, merchant_id, created_at, expires_at) VALUES ('s1','tok_worker_test','uid1','workershop','m1',?,?)").run(now, now + 3600_000);
db.prepare("INSERT INTO price_snapshots (id, provider, pi_usd_rate, fetched_at) VALUES ('p1','median-test',0.5,?)").run(now);

async function call(method, p, body) {
  const res = await worker.fetch(new Request('https://pi-gateway-app.pages.dev' + p, {
    method,
    headers: { Authorization: 'Bearer tok_worker_test', 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), env);
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data };
}
const out = {};
const count = (sql, ...a) => db.prepare(sql).get(...a).c;

// alert channel (discord pointing at private IP must be SSRF-blocked but still recorded)
out.channel = (await call('POST', '/v1/dashboard/alerts/channels', { type: 'discord', label: 'Ops', target: 'https://discord.com/api/webhooks/1/abc' })).status;
db.prepare("INSERT INTO alert_channels (id, merchant_id, type, label, target, enabled, created_at, updated_at) VALUES ('ch_ssrf','m1','discord','bad','https://127.0.0.1/hook',1,?,?)").run(now, now);

// subscriptions
const c1 = await call('POST', '/v1/dashboard/subscriptions', { customerHandle: '@alice', planName: 'Pro Monthly', usdAmount: 9.99, interval: 'monthly' });
out.create = c1.status;
const subId = c1.data.subscription.id;
const before = c1.data.subscription.next_billing_at;
const rn = await call('POST', '/v1/dashboard/subscriptions/' + subId + '/renew');
out.renew = { status: rn.status, renewal: rn.data.renewal, sub: rn.data.subscription && { renewal_count: rn.data.subscription.renewal_count, next_billing_at: rn.data.subscription.next_billing_at, last_billed_at: rn.data.subscription.last_billed_at }, before };
out.renewRows = count('SELECT COUNT(*) c FROM subscription_renewals WHERE subscription_id = ?', subId);
out.renewCharge = db.prepare('SELECT status, mode, entitlement_granted FROM charges WHERE id = ?').get(rn.data.renewal?.chargeId);
out.renewInvoice = db.prepare('SELECT status, charge_id FROM invoices WHERE id = ?').get(rn.data.renewal?.invoiceId);
out.renewAlerts = count("SELECT COUNT(*) c FROM alert_events WHERE event_type = 'subscription.renewed' AND channel_type = 'in_app'");
out.ssrfChannelEvents = db.prepare("SELECT delivery_status, last_error FROM alert_events WHERE channel_id = 'ch_ssrf'").all();

const list = await call('GET', '/v1/dashboard/subscriptions');
out.list = { status: list.status, renewalsLen: list.data.subscriptions?.[0]?.renewals?.length, mainnetHook: list.data.mainnetHook };

out.pause = (await call('POST', '/v1/dashboard/subscriptions/' + subId + '/pause')).data.subscription?.status;
const pausedRenew = await call('POST', '/v1/dashboard/subscriptions/' + subId + '/renew');
out.pausedRenew = { status: pausedRenew.status, code: pausedRenew.data.error?.code };
out.resume = (await call('POST', '/v1/dashboard/subscriptions/' + subId + '/resume')).data.subscription?.status;
out.cancel = (await call('POST', '/v1/dashboard/subscriptions/' + subId + '/cancel')).data.subscription?.status;
const resumeCancelled = await call('POST', '/v1/dashboard/subscriptions/' + subId + '/resume');
out.resumeCancelled = { status: resumeCancelled.status, code: resumeCancelled.data.error?.code };
out.missing = (await call('POST', '/v1/dashboard/subscriptions/nope/pause')).status;

// run-due
const c2 = await call('POST', '/v1/dashboard/subscriptions', { customerHandle: '@bob', planName: 'Weekly Box', usdAmount: 4.5, interval: 'weekly' });
const c3 = await call('POST', '/v1/dashboard/subscriptions', { customerHandle: '@carol', planName: 'Paused Plan', usdAmount: 3, interval: 'weekly' });
db.prepare('UPDATE subscriptions SET next_billing_at = ? WHERE id IN (?, ?)').run(now - 1000, c2.data.subscription.id, c3.data.subscription.id);
await call('POST', '/v1/dashboard/subscriptions/' + c3.data.subscription.id + '/pause');
const rd = await call('POST', '/v1/dashboard/subscriptions/run-due');
out.runDue = { status: rd.status, processed: rd.data.processed, results: rd.data.results?.map(r => ({ id: r.subscriptionId, status: r.status })) , expected: c2.data.subscription.id };

// sandbox completion + refund alerts
const sb = await call('POST', '/v1/dashboard/sandbox/simulate', { outcome: 'success', usdAmount: 12, customerHandle: '@sbx' });
out.sandbox = sb.status;
const rf = await call('POST', '/v1/dashboard/charges/' + sb.data.charge.id + '/refund', { usdAmount: 2 });
out.refund = rf.status;

// POS
const pos = await call('POST', '/v1/dashboard/pos/charges', { usdAmount: 7.25, note: 'Latte', mode: 'test' });
out.posCreate = { status: pos.status, err: pos.data?.error };
if (pos.data?.posCharge) {
  const sim = await call('POST', '/v1/dashboard/pos/charges/' + pos.data.posCharge.id + '/simulate');
  out.posSim = sim.status;
  const pub = await worker.fetch(new Request('https://pi-gateway-app.pages.dev/v1/public/pos/' + pos.data.posCharge.id), env);
  out.publicPos = { status: pub.status, body: await pub.json() };
}

// alerts test
const at = await call('POST', '/v1/dashboard/alerts/test');
out.alertTest = { status: at.status, sent: at.data.sent, channels: at.data.channelResults };

const feed = await call('GET', '/v1/dashboard/alerts/feed');
out.feed = { status: feed.status, events: (feed.data.events || []).filter(e => e.channel_type === 'in_app').map(e => e.event_type + ':' + e.title) };

// public checkout: quote creates charge + clientToken; approve fails closed without PI_API_KEY; bad token 403
db.prepare("INSERT INTO checkout_links (id, merchant_id, slug, title, display_name, usd_amount, mode, active, created_at, updated_at) VALUES ('cl1','m1','shop-link','Shop Link','Shop',5,'test',1,?,?)").run(now, now);
const q = await worker.fetch(new Request('https://pi-gateway-app.pages.dev/v1/public/checkout/shop-link/quote', { method: 'POST' }), env);
const qb = await q.json();
out.checkoutQuote = { status: q.status, hasCharge: !!qb.charge?.id, hasToken: !!qb.clientToken };
if (qb.charge) {
  const bad = await worker.fetch(new Request('https://pi-gateway-app.pages.dev/v1/public/checkout/shop-link/charges/' + qb.charge.id + '/approve', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ piPaymentId: 'x', clientToken: 'wrong' }) }), env);
  const good = await worker.fetch(new Request('https://pi-gateway-app.pages.dev/v1/public/checkout/shop-link/charges/' + qb.charge.id + '/approve', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ piPaymentId: 'x', clientToken: qb.clientToken }) }), env);
  out.checkoutApprove = { badToken: bad.status, goodTokenNoPiKey: good.status, goodCode: (await good.json()).error?.code };
}
const iq = await worker.fetch(new Request('https://pi-gateway-app.pages.dev/v1/public/invoices/none/quote', { method: 'POST' }), env);
out.invoiceQuoteMissing = iq.status;
const sdkNoKey = await worker.fetch(new Request('https://pi-gateway-app.pages.dev/v1/public/sdk/checkout', { method: 'POST' }), env);
out.sdkNoKey = sdkNoKey.status;
console.log(JSON.stringify(out));
