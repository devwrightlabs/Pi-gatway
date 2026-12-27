import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(path.resolve('package.json'));
const Database = require('better-sqlite3');
const repo = process.cwd();
const worker = (await import(path.join(repo, 'cloudflare/worker.js'))).default;

const db = new Database(':memory:');
db.exec(fs.readFileSync(path.join(repo, 'src/db/schema.sql'), 'utf8'));
try { db.exec('ALTER TABLE charges ADD COLUMN client_token TEXT'); } catch {}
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

let failNextBatch = false;
let batchCalls = 0;

function norm(v) {
  if (v === undefined) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  return v;
}
function stmt(sql, args = []) {
  return {
    bind(...a) { return stmt(sql, a.map(norm)); },
    async first(col) {
      const r = db.prepare(sql).get(...args);
      if (r === undefined) return null;
      return col ? r[col] : r;
    },
    async all() {
      return { results: db.prepare(sql).all(...args), success: true, meta: {} };
    },
    async run() {
      const r = db.prepare(sql).run(...args);
      return { success: true, meta: { changes: r.changes, last_row_id: Number(r.lastInsertRowid) } };
    },
    _exec() {
      const r = db.prepare(sql).run(...args);
      return { success: true, meta: { changes: r.changes } };
    },
  };
}
const DB = {
  prepare: (sql) => stmt(sql),
  async batch(list) {
    batchCalls++;
    if (failNextBatch) {
      failNextBatch = false;
      throw new Error('SIMULATED_D1_BATCH_FAILURE');
    }
    const out = [];
    db.transaction(() => {
      for (const s of list) out.push(s._exec());
    })();
    return out;
  },
  async exec(sql) { db.exec(sql); return {}; },
};

const env = { DB, PI_API_KEY: 'test_pi_platform_key', PI_API_BASE_URL: 'https://api.minepi.com' };

// Mock Pi Network API
const piPayments = new Map();
const piApiCalls = [];
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  const method = String(opts.method || 'GET').toUpperCase();
  piApiCalls.push({ method, url: u });
  const m = u.match(/\/v2\/payments\/([^/]+)(?:\/(approve|complete))?$/);
  if (!m) {
    return new Response(JSON.stringify({ error: 'unexpected fetch: ' + u }), { status: 404 });
  }
  const id = decodeURIComponent(m[1]);
  const action = m[2] || 'get';
  const rec = piPayments.get(id);
  if (!rec) {
    return new Response(JSON.stringify({ error: 'payment not found' }), { status: 404 });
  }
  if (action === 'approve') {
    rec.status.developer_approved = true;
  } else if (action === 'complete') {
    rec.status.developer_completed = true;
  }
  return new Response(JSON.stringify(rec), { status: 200, headers: { 'Content-Type': 'application/json' } });
};

function registerPiPayment(id, amount, { txid = null, developer_approved = false, metadata = {} } = {}) {
  piPayments.set(id, {
    identifier: id,
    amount,
    metadata,
    transaction: txid ? { txid, verified: true } : null,
    status: { developer_approved, developer_completed: false, transaction_verified: Boolean(txid) },
  });
}

// Seed merchant, session, API key (sk_test_...), cached live price
const now = Date.now();
db.prepare("INSERT INTO merchants (id, name, pi_payee_username, created_at, updated_at) VALUES ('m1','Worker TopUp Shop','topupshop',?,?)").run(now, now);
db.prepare("INSERT INTO pi_sessions (id, token, pi_uid, pi_username, merchant_id, created_at, expires_at) VALUES ('s1','tok_worker_topup','uid1','topupshop','m1',?,?)").run(now, now + 3600_000);
db.prepare("INSERT INTO price_snapshots (id, provider, pi_usd_rate, fetched_at) VALUES ('p1','median-test',0.5,?)").run(now);

const rawSecretKey = 'sk_test_worker_topup_secret_123456';
const secretKeyHash = crypto.createHash('sha256').update(rawSecretKey).digest('hex');
db.prepare("INSERT INTO api_keys (id, merchant_id, key_hash, key_prefix, key_type, label, env, status, created_at) VALUES ('k1','m1',?,'sk_test_work','secret','Test Key','test','active',?)").run(secretKeyHash, now);

async function call(method, p, body, headers = {}) {
  const res = await worker.fetch(new Request('https://pi-gateway-app.pages.dev' + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), env);
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data };
}

const dashHeaders = { Authorization: 'Bearer tok_worker_topup' };
const apiKeyHeaders = { 'x-api-key': rawSecretKey };

function seedShortPaidCharge(id, quotedPi, paidPi, extraMeta = {}) {
  const qid = 'q-' + id;
  db.prepare("INSERT INTO quotes (id, merchant_id, usd_amount, pi_usd_rate, buffer, pi_amount, source, expires_at, created_at) VALUES (?,?,?,?,?,?,?,?,?)")
    .run(qid, 'm1', 5, 0.5, 0, quotedPi, 'test', now + 600_000, now);
  db.prepare("INSERT INTO charges (id, merchant_id, quote_id, idempotency_key, usd_amount, pi_amount_quoted, pi_amount_paid, pi_usd_rate, status, mode, entitlement_granted, metadata, created_at, completed_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(id, 'm1', qid, 'idem-' + id, 5, quotedPi, paidPi, 0.5, 'completed', 'test', 0, JSON.stringify(extraMeta), now, now);
}

const out = {};

// 1. Normal checkout approve + complete (no ReferenceError!)
{
  const linkRes = await call('POST', '/v1/dashboard/checkout-links', { title: 'Espresso', usdAmount: 2.5, mode: 'test' }, dashHeaders);
  const slug = linkRes.data.checkoutLink.slug;
  const quoteRes = await call('POST', '/v1/public/checkout/' + slug + '/quote', {});
  const chargeId = quoteRes.data.charge.id;
  const clientToken = quoteRes.data.clientToken;
  const quotedPi = quoteRes.data.charge.piAmountQuoted;
  const piId = 'pi_normal_1';
  registerPiPayment(piId, quotedPi, { txid: 'tx_normal_1' });

  const ap = await call('POST', '/v1/public/checkout/' + slug + '/charges/' + chargeId + '/approve', { clientToken, piPaymentId: piId });
  const comp = await call('POST', '/v1/public/checkout/' + slug + '/charges/' + chargeId + '/complete', { clientToken, piPaymentId: piId, txid: 'tx_normal_1', paidPi: quotedPi });
  out.normalCheckout = {
    quoteStatus: quoteRes.status,
    approveStatus: ap.status,
    approvedState: ap.data?.charge?.status,
    completeStatus: comp.status,
    completedState: comp.data?.charge?.status,
  };
}

// 2. Exact fixed-Pi top-up approve + complete via public checkout + json_set metadata preservation + atomic link deactivation
{
  seedShortPaidCharge('orig-pub-1', 10, 9.8765432, { customerHandle: '@alice', customNote: 'preserve-me' });
  const topUpLinkRes = await call('POST', '/v1/dashboard/charges/orig-pub-1/top-up-link', {}, dashHeaders);
  const slug = topUpLinkRes.data.checkoutLink.slug;
  const getRes = await call('GET', '/v1/public/checkout/' + slug);
  const qRes = await call('POST', '/v1/public/checkout/' + slug + '/quote', {});
  const topUpChargeId = qRes.data.charge.id;
  const clientToken = qRes.data.clientToken;
  const piId = 'pi_topup_pub_1';
  registerPiPayment(piId, 0.1234568, { txid: 'tx_topup_pub_1' });

  const ap = await call('POST', '/v1/public/checkout/' + slug + '/charges/' + topUpChargeId + '/approve', { clientToken, piPaymentId: piId });
  const origAfterApprove = db.prepare('SELECT pi_amount_paid, metadata FROM charges WHERE id = ?').get('orig-pub-1');
  const linkAfterApprove = db.prepare('SELECT active FROM checkout_links WHERE slug = ?').get(slug);

  const comp = await call('POST', '/v1/public/checkout/' + slug + '/charges/' + topUpChargeId + '/complete', { clientToken, piPaymentId: piId, txid: 'tx_topup_pub_1', paidPi: 0.1234568 });
  const origAfterComplete = db.prepare('SELECT status, pi_amount_paid, entitlement_granted, metadata FROM charges WHERE id = ?').get('orig-pub-1');
  const linkAfterComplete = db.prepare('SELECT active FROM checkout_links WHERE slug = ?').get(slug);
  const topUpAfterComplete = db.prepare('SELECT status, metadata FROM charges WHERE id = ?').get(topUpChargeId);

  out.publicTopUp = {
    createLinkStatus: topUpLinkRes.status,
    getExactPi: getRes.data?.quotePreview?.exactPi,
    quotePi: qRes.data?.charge?.piAmountQuoted,
    approveStatus: ap.status,
    origPaidAfterApprove: origAfterApprove.pi_amount_paid,
    linkActiveAfterApprove: linkAfterApprove.active,
    completeStatus: comp.status,
    origStatusAfterComplete: origAfterComplete.status,
    origPaidAfterComplete: origAfterComplete.pi_amount_paid,
    origEntitlementAfterComplete: origAfterComplete.entitlement_granted,
    origMetaAfterComplete: JSON.parse(origAfterComplete.metadata),
    linkActiveAfterComplete: linkAfterComplete.active,
    topUpMetaAfterComplete: JSON.parse(topUpAfterComplete.metadata),
  };
}

// 3. Block approval of second top-up charge once original is settled
{
  seedShortPaidCharge('orig-block-2', 10, 9.5, { customerHandle: '@bob' });
  const tl = await call('POST', '/v1/dashboard/charges/orig-block-2/top-up-link', {}, dashHeaders);
  const slug = tl.data.checkoutLink.slug;
  const q1 = await call('POST', '/v1/public/checkout/' + slug + '/quote', {});
  const q2 = await call('POST', '/v1/public/checkout/' + slug + '/quote', {});
  registerPiPayment('pi_blk_1', 0.5, { txid: 'tx_blk_1' });
  registerPiPayment('pi_blk_2', 0.5, { txid: 'tx_blk_2' });

  await call('POST', '/v1/public/checkout/' + slug + '/charges/' + q1.data.charge.id + '/approve', { clientToken: q1.data.clientToken, piPaymentId: 'pi_blk_1' });
  await call('POST', '/v1/public/checkout/' + slug + '/charges/' + q1.data.charge.id + '/complete', { clientToken: q1.data.clientToken, piPaymentId: 'pi_blk_1', txid: 'tx_blk_1', paidPi: 0.5 });

  // Try approving q2 via /v1/charges/:id/approve (merchant API) AND via /v1/public/pi/incomplete-payment (approveWorkerChargeCore)
  const callsBefore = piApiCalls.filter((c) => c.url.includes('pi_blk_2')).length;
  const blockedApi = await call('POST', '/v1/charges/' + q2.data.charge.id + '/approve', { piPaymentId: 'pi_blk_2' }, apiKeyHeaders);
  const blockedPublic = await call('POST', '/v1/public/pi/incomplete-payment', { paymentId: 'pi_blk_2', chargeId: q2.data.charge.id });
  const callsAfter = piApiCalls.filter((c) => c.url.includes('pi_blk_2')).length;

  out.blockSecondApproval = {
    blockedApiStatus: blockedApi.status,
    blockedApiCode: blockedApi.data?.error?.code,
    blockedPublicStatus: blockedPublic.status,
    blockedPublicCode: blockedPublic.data?.error?.code,
    piApproveCallsForBlocked: callsAfter - callsBefore,
  };
}

// 4. Flag duplicate completed top-up payment for merchant (two concurrently approved top-ups both complete)
{
  seedShortPaidCharge('orig-dup-1', 10, 9.25, { customerHandle: '@carol' });
  const tl = await call('POST', '/v1/dashboard/charges/orig-dup-1/top-up-link', {}, dashHeaders);
  const slug = tl.data.checkoutLink.slug;
  const q1 = await call('POST', '/v1/public/checkout/' + slug + '/quote', {});
  const q2 = await call('POST', '/v1/public/checkout/' + slug + '/quote', {});
  registerPiPayment('pi_dup_1', 0.75, { txid: 'tx_dup_1' });
  registerPiPayment('pi_dup_2', 0.75, { txid: 'tx_dup_2' });

  // Both approved before either completes
  const ap1 = await call('POST', '/v1/public/checkout/' + slug + '/charges/' + q1.data.charge.id + '/approve', { clientToken: q1.data.clientToken, piPaymentId: 'pi_dup_1' });
  const ap2 = await call('POST', '/v1/public/checkout/' + slug + '/charges/' + q2.data.charge.id + '/approve', { clientToken: q2.data.clientToken, piPaymentId: 'pi_dup_2' });
  // Both complete
  const c1 = await call('POST', '/v1/public/checkout/' + slug + '/charges/' + q1.data.charge.id + '/complete', { clientToken: q1.data.clientToken, piPaymentId: 'pi_dup_1', txid: 'tx_dup_1', paidPi: 0.75 });
  const c2 = await call('POST', '/v1/public/checkout/' + slug + '/charges/' + q2.data.charge.id + '/complete', { clientToken: q2.data.clientToken, piPaymentId: 'pi_dup_2', txid: 'tx_dup_2', paidPi: 0.75 });

  const origRow = db.prepare('SELECT pi_amount_paid, metadata FROM charges WHERE id = ?').get('orig-dup-1');
  const dupRow = db.prepare('SELECT status, metadata FROM charges WHERE id = ?').get(q2.data.charge.id);
  const dupAlerts = db.prepare("SELECT event_type, title, payload FROM alert_events WHERE event_type = 'charge.topup_duplicate'").all().filter((a) => String(a.payload || '').includes(q2.data.charge.id)).map(({ event_type, title }) => ({ event_type, title }));

  out.duplicateCompleted = {
    ap1Status: ap1.status,
    ap2Status: ap2.status,
    c1Status: c1.status,
    c2Status: c2.status,
    origPaid: origRow.pi_amount_paid,
    origMeta: JSON.parse(origRow.metadata),
    dupStatus: dupRow.status,
    dupMeta: JSON.parse(dupRow.metadata),
    dupAlerts,
  };
}

// 5. Retry after failed reconciliation
{
  seedShortPaidCharge('orig-retry-1', 10, 9.75, { customerHandle: '@dave' });
  const tl = await call('POST', '/v1/dashboard/charges/orig-retry-1/top-up-link', {}, dashHeaders);
  const slug = tl.data.checkoutLink.slug;
  const q = await call('POST', '/v1/public/checkout/' + slug + '/quote', {});
  registerPiPayment('pi_retry_1', 0.25, { txid: 'tx_retry_1' });
  await call('POST', '/v1/public/checkout/' + slug + '/charges/' + q.data.charge.id + '/approve', { clientToken: q.data.clientToken, piPaymentId: 'pi_retry_1' });

  // Inject failure on DB.batch during reconciliation
  failNextBatch = true;
  let firstAttemptThrew = false;
  let firstAttemptStatus = null;
  try {
    const r = await call('POST', '/v1/public/checkout/' + slug + '/charges/' + q.data.charge.id + '/complete', { clientToken: q.data.clientToken, piPaymentId: 'pi_retry_1', txid: 'tx_retry_1', paidPi: 0.25 });
    firstAttemptStatus = r.status;
  } catch {
    firstAttemptThrew = true;
  }
  const chargeAfterFail = db.prepare('SELECT status, metadata FROM charges WHERE id = ?').get(q.data.charge.id);
  const origAfterFail = db.prepare('SELECT pi_amount_paid, metadata FROM charges WHERE id = ?').get('orig-retry-1');
  const linkAfterFail = db.prepare('SELECT active FROM checkout_links WHERE slug = ?').get(slug);

  const piCompleteBeforeRetry = piApiCalls.filter((c) => c.url.includes('pi_retry_1/complete')).length;
  const retryRes = await call('POST', '/v1/public/checkout/' + slug + '/charges/' + q.data.charge.id + '/complete', { clientToken: q.data.clientToken, piPaymentId: 'pi_retry_1', txid: 'tx_retry_1', paidPi: 0.25 });
  const piCompleteAfterRetry = piApiCalls.filter((c) => c.url.includes('pi_retry_1/complete')).length;

  const origAfterRetry = db.prepare('SELECT status, pi_amount_paid, metadata FROM charges WHERE id = ?').get('orig-retry-1');
  const linkAfterRetry = db.prepare('SELECT active FROM checkout_links WHERE slug = ?').get(slug);
  const chargeAfterRetry = db.prepare('SELECT metadata FROM charges WHERE id = ?').get(q.data.charge.id);

  out.retryReconciliation = {
    firstAttemptThrew,
    firstAttemptStatus,
    chargeStatusAfterFail: chargeAfterFail.status,
    reconciledAtAfterFail: JSON.parse(chargeAfterFail.metadata).topUpReconciledAt ?? null,
    origPaidAfterFail: origAfterFail.pi_amount_paid,
    linkActiveAfterFail: linkAfterFail.active,
    retryStatus: retryRes.status,
    extraPiCompleteCallsOnRetry: piCompleteAfterRetry - piCompleteBeforeRetry,
    origPaidAfterRetry: origAfterRetry.pi_amount_paid,
    origTopUpStatusAfterRetry: JSON.parse(origAfterRetry.metadata).topUp?.status,
    linkActiveAfterRetry: linkAfterRetry.active,
    reconciledAtAfterRetry: typeof JSON.parse(chargeAfterRetry.metadata).topUpReconciledAt === 'number',
  };
}

// 6. Other completion paths: /v1/payments/incomplete, /v1/charges/:id/complete, simulate-test
{
  // 6a. /v1/payments/incomplete
  seedShortPaidCharge('orig-inc-1', 10, 9.6, {});
  const tlInc = await call('POST', '/v1/dashboard/charges/orig-inc-1/top-up-link', {}, dashHeaders);
  const qInc = await call('POST', '/v1/public/checkout/' + tlInc.data.checkoutLink.slug + '/quote', {});
  registerPiPayment('pi_inc_1', 0.4, { txid: 'tx_inc_1', developer_approved: true, metadata: { chargeId: qInc.data.charge.id } });
  const incRes = await call('POST', '/v1/payments/incomplete', { payment: { identifier: 'pi_inc_1' } });
  const origInc = db.prepare('SELECT pi_amount_paid, metadata FROM charges WHERE id = ?').get('orig-inc-1');
  const linkInc = db.prepare('SELECT active FROM checkout_links WHERE slug = ?').get(tlInc.data.checkoutLink.slug);

  // 6b. /v1/charges/:id/complete (merchant API / dashboard completion)
  seedShortPaidCharge('orig-dash-1', 10, 9.4, {});
  const tlDash = await call('POST', '/v1/dashboard/charges/orig-dash-1/top-up-link', {}, dashHeaders);
  const qDash = await call('POST', '/v1/public/checkout/' + tlDash.data.checkoutLink.slug + '/quote', {});
  registerPiPayment('pi_dash_1', 0.6, { txid: 'tx_dash_1' });
  const dashAp = await call('POST', '/v1/charges/' + qDash.data.charge.id + '/approve', { piPaymentId: 'pi_dash_1' }, apiKeyHeaders);
  const dashComp = await call('POST', '/v1/charges/' + qDash.data.charge.id + '/complete', { piPaymentId: 'pi_dash_1', txid: 'tx_dash_1', paidPiAmount: 0.6 }, apiKeyHeaders);
  const origDash = db.prepare('SELECT pi_amount_paid, metadata FROM charges WHERE id = ?').get('orig-dash-1');
  const linkDash = db.prepare('SELECT active FROM checkout_links WHERE slug = ?').get(tlDash.data.checkoutLink.slug);

  // 6c. simulate-test
  seedShortPaidCharge('orig-sim-1', 10, 9.1234567, {});
  const tlSim = await call('POST', '/v1/dashboard/charges/orig-sim-1/top-up-link', {}, dashHeaders);
  const simRes = await call('POST', '/v1/public/checkout/' + tlSim.data.checkoutLink.slug + '/simulate-test', {});
  const origSim = db.prepare('SELECT pi_amount_paid, metadata FROM charges WHERE id = ?').get('orig-sim-1');
  const linkSim = db.prepare('SELECT active FROM checkout_links WHERE slug = ?').get(tlSim.data.checkoutLink.slug);

  out.otherCompletionPaths = {
    incompleteStatus: incRes.status,
    incompleteOrigPaid: origInc.pi_amount_paid,
    incompleteOrigSettled: JSON.parse(origInc.metadata).topUp?.status,
    incompleteLinkActive: linkInc.active,
    dashApproveStatus: dashAp.status,
    dashCompleteStatus: dashComp.status,
    dashOrigPaid: origDash.pi_amount_paid,
    dashOrigSettled: JSON.parse(origDash.metadata).topUp?.status,
    dashLinkActive: linkDash.active,
    simStatus: simRes.status,
    simPiPaid: simRes.data?.charge?.piAmountPaid,
    simOrigPaid: origSim.pi_amount_paid,
    simOrigSettled: JSON.parse(origSim.metadata).topUp?.status,
    simLinkActive: linkSim.active,
  };
}

// 7. Unmatched top-up link returns error (never falls back to rounded USD pricing)
{
  db.prepare("INSERT INTO checkout_links (id, merchant_id, slug, title, description, display_name, brand_color, product_id, usd_amount, mode, active, created_at, updated_at) VALUES ('cl_orphan','m1','topup-nonexistent-charge','Orphan TopUp','Orphan','Shop','#0F6B70',NULL,5.00,'test',1,?,?)").run(now, now);
  const g = await call('GET', '/v1/public/checkout/topup-nonexistent-charge');
  const q = await call('POST', '/v1/public/checkout/topup-nonexistent-charge/quote', {});
  const s = await call('POST', '/v1/public/checkout/topup-nonexistent-charge/simulate-test', {});
  const sdk = await call('POST', '/v1/public/sdk/checkout', { productSlug: 'topup-nonexistent-charge' }, apiKeyHeaders);

  out.unmatchedTopUp = {
    getStatus: g.status,
    getCode: g.data?.error?.code,
    quoteStatus: q.status,
    quoteCode: q.data?.error?.code,
    simStatus: s.status,
    simCode: s.data?.error?.code,
    sdkStatus: sdk.status,
    sdkCode: sdk.data?.error?.code,
  };
}

console.log(JSON.stringify(out));
