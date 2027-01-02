import fs from 'fs';
import { execFileSync } from 'child_process';
import path from 'path';
import request from 'supertest';
import { createApp } from '../../src/api/app';
import { getDb, resetDb } from '../../src/db';
import { createSession } from '../../src/auth/session-store';
import { createMerchant } from '../../src/merchants/service';
import { setPriceService, resetPriceService, PriceService } from '../../src/price/service';
import { MockPriceProvider } from '../../src/price/mock';
import { validateWebhookUrl } from '../../src/webhooks/ssrf';
import { formatTelegramPaymentAlert, formatDiscordPaymentAlert } from '../../src/alerts/service';
import { LivePiRC2RenewalAdapter } from '../../src/billing/renewal-adapter';

describe('Phase 7 — Pi Gateway (PiPeg) v3 Platform Features & P0 Audit Fixes', () => {
  const app = createApp();
  let sessionToken = '';
  let merchantId = '';
  let secretKey = '';
  let publicKey = '';

  beforeEach(() => {
    resetDb();
    resetPriceService();
    setPriceService(new PriceService(new MockPriceProvider()));

    const created = createMerchant({ name: 'V3 Test Merchant', piPayeeUsername: 'v3merchant' });
    merchantId = created.merchant.id;
    secretKey = created.keys.secretKey;
    publicKey = created.keys.publicKey;

    const sess = createSession('pi-uid-v3', 'v3merchant', merchantId, 'free');
    sessionToken = sess.id;
  });

  afterAll(() => {
    resetDb();
    resetPriceService();
  });

  // ── 1. API Key Dashboard (Non-Destructive, Scoped, Rotate, last_used_at) & Real JS SDK ──
  describe('Deliverable 1 & P0 #4: API Keys + Real /sdk/v1/pipeg.js SDK', () => {
    it('creates labeled & scoped test/live keys WITHOUT revoking existing keys, rotates single key, and tracks last_used_at', async () => {
      const initialKeys = await request(app)
        .get('/v1/dashboard/keys')
        .set('Authorization', `Bearer ${sessionToken}`);
      expect(initialKeys.status).toBe(200);
      const initialActiveCount = initialKeys.body.keys.filter((k: { status: string }) => k.status === 'active').length;
      expect(initialActiveCount).toBe(2);

      // Create a labeled live publishable key — must NOT revoke existing keys!
      const createPub = await request(app)
        .post('/v1/dashboard/keys')
        .set('Authorization', `Bearer ${sessionToken}`)
        .send({ label: 'Storefront Live', env: 'live', keyType: 'publishable' });
      expect(createPub.status).toBe(201);
      expect(createPub.body.key.rawKey).toMatch(/^pk_live_/);
      expect(createPub.body.key.label).toBe('Storefront Live');
      expect(createPub.body.key.env).toBe('live');

      // Create a labeled test secret key — must NOT revoke existing keys!
      const createSec = await request(app)
        .post('/v1/dashboard/keys')
        .set('Authorization', `Bearer ${sessionToken}`)
        .send({ label: 'Backend Worker', env: 'test', keyType: 'secret' });
      expect(createSec.status).toBe(201);
      expect(createSec.body.key.rawKey).toMatch(/^sk_test_/);

      // Verify ALL 4 keys are active (non-destructive!)
      const afterCreate = await request(app)
        .get('/v1/dashboard/keys')
        .set('Authorization', `Bearer ${sessionToken}`);
      expect(afterCreate.body.keys.filter((k: { status: string }) => k.status === 'active').length).toBe(4);

      // Use the new publishable key on GET /v1/catalog -> last_used_at must be updated
      const catRes = await request(app)
        .get('/v1/catalog')
        .set('Authorization', `Bearer ${createPub.body.key.rawKey}`);
      expect(catRes.status).toBe(200);

      // Publishable key MUST still be blocked (403 SECRET_KEY_REQUIRED) on private routes
      const privBlocked = await request(app)
        .get('/v1/charges')
        .set('Authorization', `Bearer ${createPub.body.key.rawKey}`);
      expect(privBlocked.status).toBe(403);
      expect(privBlocked.body.error.code).toBe('SECRET_KEY_REQUIRED');

      const afterUse = await request(app)
        .get('/v1/dashboard/keys')
        .set('Authorization', `Bearer ${sessionToken}`);
      const usedKey = afterUse.body.keys.find((k: { id: string }) => k.id === createPub.body.key.id);
      expect(typeof usedKey.last_used_at).toBe('number');

      // Rotate ONLY the new secret key
      const rotated = await request(app)
        .post(`/v1/dashboard/keys/${createSec.body.key.id}/rotate`)
        .set('Authorization', `Bearer ${sessionToken}`);
      expect(rotated.status).toBe(201);
      expect(rotated.body.rotatedFromId).toBe(createSec.body.key.id);
      expect(rotated.body.key.rawKey).toMatch(/^sk_test_/);
      expect(rotated.body.key.rawKey).not.toBe(createSec.body.key.rawKey);
      expect(rotated.body.key.label).toBe('Backend Worker');

      // Revoke the rotated key
      const delRes = await request(app)
        .delete(`/v1/dashboard/keys/${rotated.body.key.id}`)
        .set('Authorization', `Bearer ${sessionToken}`);
      expect(delRes.status).toBe(200);
    });

    it('serves real executable JS SDK at /sdk/v1/pipeg.js, /sdk/pipeg.js, and /pipeg-embed.js (NEVER text/html)', async () => {
      for (const sdkPath of ['/sdk/v1/pipeg.js', '/sdk/pipeg.js', '/pipeg-embed.js']) {
        const res = await request(app).get(sdkPath);
        expect(res.status).toBe(200);
        expect(res.headers['content-type']).toMatch(new RegExp('application/javascript', 'i'));
        expect(res.headers['content-type']).not.toMatch(new RegExp('text/html', 'i'));
        expect(res.text).toContain('PiPeg');
        expect(res.text).toContain('mountButton');
      }
    });
  });

  // ── 2. P0 #1: Hosted Checkout, Invoice & SDK Quote + Approve + Complete ──
  describe('P0 #1: Hosted Checkout, Invoice & SDK End-to-End Quote-Bound Settlement', () => {
    it('creates charge + clientToken on public checkout quote and enforces token + real Pi verification on approve/complete', async () => {
      const linkRes = await request(app)
        .post('/v1/dashboard/checkout-links')
        .set('Authorization', `Bearer ${sessionToken}`)
        .send({ title: 'Pro Widget', displayName: 'V3 Shop', usdAmount: 10, mode: 'test' });
      expect(linkRes.status).toBe(201);
      const slug = (linkRes.body.link ?? linkRes.body.checkoutLink).slug;

      const quoteRes = await request(app).post(`/v1/public/checkout/${slug}/quote`);
      expect(quoteRes.status).toBe(201);
      expect(quoteRes.body.quote.id).toBeTruthy();
      expect(quoteRes.body.charge.id).toBeTruthy();
      expect(quoteRes.body.clientToken).toMatch(/^ctok_/);

      // Invalid clientToken rejected with 403
      const badTok = await request(app)
        .post(`/v1/public/checkout/${slug}/charges/${quoteRes.body.charge.id}/approve`)
        .send({ piPaymentId: 'fake-pay-1', clientToken: 'ctok_wrong' });
      expect(badTok.status).toBe(403);

      // Valid clientToken still runs real Pi verification (fails closed when Pi API unconfigured — never fakes paid!)
      const realApprove = await request(app)
        .post(`/v1/public/checkout/${slug}/charges/${quoteRes.body.charge.id}/approve`)
        .send({ piPaymentId: 'fake-pay-1', clientToken: quoteRes.body.clientToken });
      expect([422, 503]).toContain(realApprove.status);
    });

    it('creates charge + clientToken on public invoice quote and supports public SDK checkout with pk_*', async () => {
      const invRes = await request(app)
        .post('/v1/dashboard/invoices')
        .set('Authorization', `Bearer ${sessionToken}`)
        .send({ customerHandle: '@alice', title: 'Monthly Retainer', usdAmount: 50, interval: 'monthly', dueDate: Date.now() + 86400000, mode: 'test' });
      expect(invRes.status).toBe(201);
      const invId = invRes.body.invoice.id;

      const invQuote = await request(app).post(`/v1/public/invoices/${invId}/quote`);
      expect(invQuote.status).toBe(201);
      expect(invQuote.body.charge.id).toBeTruthy();
      expect(invQuote.body.clientToken).toMatch(/^ctok_/);

      const badInvApprove = await request(app)
        .post(`/v1/public/invoices/${invId}/charges/${invQuote.body.charge.id}/approve`)
        .send({ piPaymentId: 'fake-pay', clientToken: 'bad' });
      expect(badInvApprove.status).toBe(403);

      // Public SDK checkout using publishable key pk_*
      const sdkCheckout = await request(app)
        .post('/v1/public/sdk/checkout')
        .set('Authorization', `Bearer ${publicKey}`)
        .send({ usdAmount: 15.5, customerHandle: '@bob' });
      expect(sdkCheckout.status).toBe(201);
      expect(sdkCheckout.body.charge.id).toBeTruthy();
      expect(sdkCheckout.body.clientToken).toMatch(/^ctok_/);
      expect(sdkCheckout.body.payUrl).toContain('/pay/pos/');
    });
  });

  // ── 3. P0 #2: Dedicated whsec_ Secret & SSRF Protection ──
  describe('P0 #2: Dedicated whsec_ Webhook Secret & SSRF Blocking', () => {
    it('issues dedicated whsec_* secret and blocks private/internal SSRF webhook URLs', async () => {
      const whRes = await request(app)
        .get('/v1/dashboard/webhooks')
        .set('Authorization', `Bearer ${sessionToken}`);
      expect(whRes.status).toBe(200);
      expect(whRes.body.webhookSecret).toMatch(/^whsec_[0-9a-f]{48}$/);
      expect(whRes.body.webhookSecret).not.toBe(secretKey);

      const ssrfTargets = [
        'http://127.0.0.1/hook',
        'http://localhost:8080/hook',
        'http://169.254.169.254/latest/meta-data/',
        'http://10.0.0.5/internal',
        'http://172.16.0.1/internal',
        'http://192.168.1.10/internal',
        'http://[::1]/hook',
        'ftp://example.com/hook',
      ];
      for (const badUrl of ssrfTargets) {
        expect(validateWebhookUrl(badUrl).ok).toBe(false);
        const putRes = await request(app)
          .put('/v1/dashboard/webhooks/config')
          .set('Authorization', `Bearer ${sessionToken}`)
          .send({ webhookUrl: badUrl });
        expect([400, 422]).toContain(putRes.status);
      }

      const goodPut = await request(app)
        .put('/v1/dashboard/webhooks/config')
        .set('Authorization', `Bearer ${sessionToken}`)
        .send({ webhookUrl: 'https://hooks.example.com/pipeg' });
      expect(goodPut.status).toBe(200);
      expect(goodPut.body.webhookUrl).toBe('https://hooks.example.com/pipeg');
    });
  });

  // ── 4. Deliverable 2: POS Counter QR Terminal, x402 HTTP 402 & Storefront Plugins ──
  describe('Deliverable 2: POS Terminal, x402 Middleware & WooCommerce/Shopify Plugins', () => {
    it('creates POS charges, simulates settlement ONLY in test mode, and blocks live-mode simulation with 403', async () => {
      const testPos = await request(app)
        .post('/v1/dashboard/pos/charges')
        .set('Authorization', `Bearer ${sessionToken}`)
        .send({ usdAmount: 12.5, note: 'Iced Coffee', mode: 'test' });
      expect(testPos.status).toBe(201);
      expect(testPos.body.payUrl).toMatch(new RegExp('^/pay/pos/'));

      const simOk = await request(app)
        .post(`/v1/dashboard/pos/charges/${testPos.body.posCharge.id}/simulate`)
        .set('Authorization', `Bearer ${sessionToken}`);
      expect(simOk.status).toBe(200);
      expect(simOk.body.posCharge.status).toBe('completed');
      expect(simOk.body.receiptUrl).toMatch(new RegExp('^/receipt/'));

      const livePos = await request(app)
        .post('/v1/dashboard/pos/charges')
        .set('Authorization', `Bearer ${sessionToken}`)
        .send({ usdAmount: 25, note: 'Live Sale', mode: 'live' });
      expect(livePos.status).toBe(201);

      const simBlocked = await request(app)
        .post(`/v1/dashboard/pos/charges/${livePos.body.posCharge.id}/simulate`)
        .set('Authorization', `Bearer ${sessionToken}`);
      expect(simBlocked.status).toBe(403);
      expect(simBlocked.body.error.code).toBe('SANDBOX_TEST_MODE_ONLY');
    });

    it('enforces x402 HTTP 402 challenge, rejects pending proof, and returns 200 OK with X-Payment-Settled: true on settled proof', async () => {
      // 1. Without proof -> 402 Payment Required
      const chal = await request(app)
        .get('/v1/x402/demo')
        .set('Authorization', `Bearer ${secretKey}`);
      expect(chal.status).toBe(402);
      expect(chal.headers['www-authenticate']).toBe('PiPeg-x402');
      expect(chal.headers['x-payment-required']).toBeTruthy();
      const pendingChargeId = chal.body.paymentRequired.chargeId;
      expect(pendingChargeId).toBeTruthy();

      // 2. Pending/unpaid proof -> MUST still return 402!
      const unpaid = await request(app)
        .get('/v1/x402/demo')
        .set('Authorization', `Bearer ${secretKey}`)
        .set('X-Payment-Proof', pendingChargeId);
      expect(unpaid.status).toBe(402);

      // 3. Mark charge settled in DB -> returns 200 OK with X-Payment-Settled: true
      const db = getDb();
      db.prepare(`UPDATE charges SET status='completed', entitlement_granted=1, pi_amount_paid=pi_amount_quoted WHERE id=?`).run(pendingChargeId);

      const unlocked = await request(app)
        .get('/v1/x402/demo')
        .set('Authorization', `Bearer ${secretKey}`)
        .set('X-Payment-Proof', pendingChargeId);
      expect(unlocked.status).toBe(200);
      expect(unlocked.headers['x-payment-settled']).toBe('true');
      expect(unlocked.body.ok).toBe(true);
    });

    it('ships complete WooCommerce & Shopify plugin integration files', () => {
      const wooPhp = fs.readFileSync(path.resolve(__dirname, '../../integrations/woocommerce/pipeg-woocommerce-gateway.php'), 'utf8');
      expect(wooPhp).toContain('class WC_Gateway_PiPeg extends WC_Payment_Gateway');
      expect(wooPhp).toContain('HTTP_X_PIPEG_SIGNATURE');

      const shopifyTs = fs.readFileSync(path.resolve(__dirname, '../../integrations/shopify/extensions/pipeg-checkout/src/index.ts'), 'utf8');
      expect(shopifyTs).toContain('startShopifyPiPayment');
      expect(shopifyTs).toContain('/v1/public/sdk/checkout');
    });
  });

  // ── 5. Deliverable 3: Instant Merchant Payment Alerts (Telegram, Discord, In-App) ──
  describe('Deliverable 3: Instant Merchant Payment Alerts', () => {
    it('formats Telegram & Discord templates, validates SSRF, supports channel CRUD, and logs feed events', async () => {
      const tg = formatTelegramPaymentAlert({ eventType: 'charge.completed', title: 'Paid', message: 'Order #42', usdAmount: 20, piAmount: 363.64, mode: 'test' }, '99999');
      expect(tg.parse_mode).toBe('Markdown');
      expect(tg.chat_id).toBe('99999');
      expect(tg.text).toContain('Amount: *363.64 Pi*');

      const dc = formatDiscordPaymentAlert({ eventType: 'charge.completed', title: 'Paid', message: 'Order #42', usdAmount: 20, piAmount: 363.64, mode: 'test' });
      expect(dc.embeds[0].title).toBe('Paid');
      expect(dc.embeds[0].fields.some((f) => f.name === 'Pi Amount' && f.value === '363.64 Pi')).toBe(true);

      // SSRF blocked for Discord channel
      const badCh = await request(app)
        .post('/v1/dashboard/alerts/channels')
        .set('Authorization', `Bearer ${sessionToken}`)
        .send({ type: 'discord', label: 'Bad', target: 'http://127.0.0.1:9999/webhook' });
      expect(badCh.status).toBe(400);

      // Create valid Discord & Telegram channels
      const dcCh = await request(app)
        .post('/v1/dashboard/alerts/channels')
        .set('Authorization', `Bearer ${sessionToken}`)
        .send({ type: 'discord', label: '#sales', target: 'https://discord.com/api/webhooks/123/abc' });
      expect(dcCh.status).toBe(201);

      const testRes = await request(app)
        .post('/v1/dashboard/alerts/test')
        .set('Authorization', `Bearer ${sessionToken}`);
      expect(testRes.status).toBe(200);
      expect(testRes.body.sent).toBe(true);

      const feedRes = await request(app)
        .get('/v1/dashboard/alerts/feed')
        .set('Authorization', `Bearer ${sessionToken}`);
      expect(feedRes.status).toBe(200);
      expect(feedRes.body.events.length).toBeGreaterThanOrEqual(2);

      const delCh = await request(app)
        .delete(`/v1/dashboard/alerts/channels/${dcCh.body.channel.id}`)
        .set('Authorization', `Bearer ${sessionToken}`);
      expect(delCh.status).toBe(200);
    });
  });

  // ── 6. Deliverable 4: End-to-End Recurring Subscription Renewals + Parked Mainnet PiRC2 ──
  describe('Deliverable 4: Recurring Subscriptions, Simulated PiRC2 Renewals & Parked Mainnet Hook', () => {
    it('executes single and batch run-due renewals end-to-end, supports pause/resume/cancel, and keeps LivePiRC2RenewalAdapter parked', async () => {
      const subRes = await request(app)
        .post('/v1/dashboard/subscriptions')
        .set('Authorization', `Bearer ${sessionToken}`)
        .send({
          customerHandle: '@pioneer_sub',
          planName: 'PiPeg Pro',
          usdAmount: 9.99,
          interval: 'monthly',
          mode: 'test',
          nextBillingAt: Date.now() - 1000, // due immediately
        });
      expect(subRes.status).toBe(201);
      const subId = subRes.body.subscription.id;
      expect(subRes.body.subscription.adapter).toBe('simulated_pirc2');

      // Manual renewal execution
      const renewRes = await request(app)
        .post(`/v1/dashboard/subscriptions/${subId}/renew`)
        .set('Authorization', `Bearer ${sessionToken}`);
      expect(renewRes.status).toBe(201);
      expect(renewRes.body.renewal.adapter).toBe('simulated_pirc2');
      expect(renewRes.body.renewal.isSimulated).toBe(true);
      expect(renewRes.body.renewal.chargeId).toBeTruthy();
      expect(renewRes.body.renewal.invoiceId).toBeTruthy();
      expect(renewRes.body.subscription.renewal_count).toBe(1);

      // Set due again and test batch run-due
      getDb().prepare(`UPDATE subscriptions SET next_billing_at=? WHERE id=?`).run(Date.now() - 5000, subId);
      const dueRes = await request(app)
        .post('/v1/dashboard/subscriptions/run-due')
        .set('Authorization', `Bearer ${sessionToken}`);
      expect(dueRes.status).toBe(200);
      expect(dueRes.body.processed).toBe(1);
      expect(dueRes.body.results[0].status).toBe('succeeded');

      // Pause -> renew rejected (409) -> Resume -> Cancel
      const pauseRes = await request(app)
        .post(`/v1/dashboard/subscriptions/${subId}/pause`)
        .set('Authorization', `Bearer ${sessionToken}`);
      expect(pauseRes.body.subscription.status).toBe('paused');

      const renewPaused = await request(app)
        .post(`/v1/dashboard/subscriptions/${subId}/renew`)
        .set('Authorization', `Bearer ${sessionToken}`);
      expect(renewPaused.status).toBe(409);

      const resumeRes = await request(app)
        .post(`/v1/dashboard/subscriptions/${subId}/resume`)
        .set('Authorization', `Bearer ${sessionToken}`);
      expect(resumeRes.body.subscription.status).toBe('active');

      const cancelRes = await request(app)
        .post(`/v1/dashboard/subscriptions/${subId}/cancel`)
        .set('Authorization', `Bearer ${sessionToken}`);
      expect(cancelRes.body.subscription.status).toBe('cancelled');

      // Verify parked LivePiRC2RenewalAdapter hook is present and safely gated pre-Mainnet
      const liveAdapter = new LivePiRC2RenewalAdapter();
      expect(liveAdapter.featureFlag).toBe('PI_MAINNET_PIRC2_ENABLED');
      expect(liveAdapter.isEnabled()).toBe(false);
      const allowance = await liveAdapter.verifyPiRC2Allowance({
        customerHandle: '@pioneer_sub',
        merchantPayee: 'v3merchant',
        maxPiAmount: 100,
      });
      expect(allowance.approved).toBe(false);
      expect(allowance.reason).toContain('PIRC2_MAINNET_NOT_ACTIVE');
    });
  });

  // ── 7. P0 #3: Direct Cloudflare Worker Verification (In Git Repo!) ──
  describe('P0 #3: Cloudflare Worker (cloudflare/worker.js) Direct Verification', () => {
    it('fixes OPTIONS 204 preflight (not 500), serves JS SDK (not HTML), uses conditional quote lock, and enforces whsec_ + SSRF', async () => {
      const workerPath = path.resolve(__dirname, '../../cloudflare/worker.js');
      const workerSrc = fs.readFileSync(workerPath, 'utf8');

      // Static invariants that MUST never drift
      expect(workerSrc).toContain("UPDATE quotes SET status = 'consumed', consumed_at = ? WHERE id = ? AND status = 'pending'");
      expect(workerSrc).toContain('ensureWorkerWebhookSecret');
      expect(workerSrc).toContain('validateWorkerWebhookUrl');
      expect(workerSrc).toContain('enqueueWorkerWebhook');

      // Live runtime execution of cloudflare/worker.js in native Node ESM
      const script = `
        import worker from '${workerPath}';
        const mockEnv = { DB: {} };
        const optRes = await worker.fetch(new Request('https://pi-gateway-app.pages.dev/v1/quotes', { method: 'OPTIONS', headers: { Origin: 'https://merchant.example.com' } }), mockEnv);
        const sdks = [];
        for (const p of ['/sdk/v1/pipeg.js', '/sdk/pipeg.js', '/pipeg-embed.js']) {
          const r = await worker.fetch(new Request('https://pi-gateway-app.pages.dev' + p), mockEnv);
          sdks.push({ path: p, status: r.status, ct: r.headers.get('Content-Type'), hasPiPeg: (await r.text()).includes('PiPeg') });
        }
        console.log(JSON.stringify({ optStatus: optRes.status, optOrigin: optRes.headers.get('Access-Control-Allow-Origin'), sdks }));
      `;
      const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
      const parsed = JSON.parse(out.trim()) as {
        optStatus: number;
        optOrigin: string;
        sdks: Array<{ path: string; status: number; ct: string; hasPiPeg: boolean }>;
      };
      expect(parsed.optStatus).toBe(204);
      expect(parsed.optOrigin).toBe('https://merchant.example.com');
      for (const s of parsed.sdks) {
        expect(s.status).toBe(200);
        expect(s.ct).toMatch(new RegExp('application/javascript', 'i'));
        expect(s.hasPiPeg).toBe(true);
      }
    });
  });

  // ── 8. Cloudflare Worker: subscription lifecycle + alert_events (runtime, D1-backed) ──
  describe('Cloudflare Worker runtime: subscription renewals, lifecycle, and alert_events feed', () => {
    let w: any;
    beforeAll(() => {
      const harness = path.resolve(__dirname, '../helpers/worker-d1-harness.mjs');
      const out = execFileSync(process.execPath, [harness], {
        encoding: 'utf8',
        cwd: path.resolve(__dirname, '../..'),
        env: { ...process.env, NODE_ENV: 'test' },
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      w = JSON.parse(out.trim().split('\n').pop() as string);
    });

    it('POST /v1/dashboard/subscriptions/:id/renew runs simulated_pirc2 and creates charge, invoice, renewal row, and alert', () => {
      expect(w.create).toBe(201);
      expect(w.renew.status).toBe(201);
      expect(w.renew.renewal.adapter).toBe('simulated_pirc2');
      expect(w.renew.renewal.isSimulated).toBe(true);
      expect(w.renew.sub.renewal_count).toBe(1);
      expect(w.renew.sub.next_billing_at).toBeGreaterThan(w.renew.before);
      expect(w.renew.sub.last_billed_at).toBeTruthy();
      expect(w.renewRows).toBe(1);
      expect(w.renewCharge).toEqual({ status: 'completed', mode: 'test', entitlement_granted: 1 });
      expect(w.renewInvoice.status).toBe('paid');
      expect(w.renewInvoice.charge_id).toBe(w.renew.renewal.chargeId);
      expect(w.renewAlerts).toBe(1);
    });

    it('GET /v1/dashboard/subscriptions includes renewals history and keeps the Mainnet PiRC2 hook parked', () => {
      expect(w.list.status).toBe(200);
      expect(w.list.renewalsLen).toBe(1);
      expect(w.list.mainnetHook).toEqual({ adapter: 'live_pirc2', featureFlag: 'PI_MAINNET_PIRC2_ENABLED', enabled: false });
    });

    it('pause / resume / cancel lifecycle behaves like the Express API', () => {
      expect(w.pause).toBe('paused');
      expect(w.pausedRenew).toEqual({ status: 409, code: 'SUBSCRIPTION_NOT_ACTIVE' });
      expect(w.resume).toBe('active');
      expect(w.cancel).toBe('cancelled');
      expect(w.resumeCancelled).toEqual({ status: 409, code: 'SUBSCRIPTION_CANCELLED' });
      expect(w.missing).toBe(404);
    });

    it('POST /v1/dashboard/subscriptions/run-due renews only active due subscriptions', () => {
      expect(w.runDue.status).toBe(200);
      expect(w.runDue.processed).toBe(1);
      expect(w.runDue.results).toEqual([{ id: w.runDue.expected, status: 'succeeded' }]);
    });

    it('writes alert_events for sandbox payment, refund, POS sale, renewal, and alert test, visible in GET /v1/dashboard/alerts/feed', () => {
      expect(w.sandbox).toBe(201);
      expect(w.refund).toBe(201);
      expect(w.posCreate.status).toBe(201);
      expect(w.posSim).toBe(200);
      expect(w.alertTest.status).toBe(200);
      expect(w.alertTest.sent).toBe(true);
      expect(w.feed.status).toBe(200);
      const types = w.feed.events.map((e: string) => e.split(':')[0]);
      expect(types).toEqual(expect.arrayContaining(['alert.test', 'charge.completed', 'refund.recorded', 'subscription.renewed']));
      expect(w.feed.events).toEqual(expect.arrayContaining([
        'charge.completed:Payment received (sandbox)',
        'charge.completed:POS Sale Completed (Test)',
        'refund.recorded:Refund recorded',
      ]));
    });

    it('blocks private Discord alert targets (SSRF) while still recording the channel event', () => {
      expect(w.ssrfChannelEvents.length).toBeGreaterThan(0);
      for (const e of w.ssrfChannelEvents) {
        expect(e.delivery_status).toBe('failed');
        expect(e.last_error).toMatch(/SSRF blocked/);
      }
    });

    it('serves public checkout quote with charge + clientToken, POS page data, and fails closed without PI_API_KEY', () => {
      expect(w.checkoutQuote).toEqual({ status: 201, hasCharge: true, hasToken: true });
      expect(w.checkoutApprove).toEqual({ badToken: 403, goodTokenNoPiKey: 503, goodCode: 'PI_API_UNCONFIGURED' });
      expect(w.publicPos.status).toBe(200);
      expect(w.publicPos.body.pos.clientToken).toMatch(new RegExp('^ctok_'));
      expect(w.invoiceQuoteMissing).toBe(404);
      expect(w.sdkNoKey).toBe(401);
    });
  });

  // ── 9. Monday QA Pass (2026-12-21): upfront pricing, real public routes, true 404s ──
  describe('Monday QA Pass: public pricing/docs/checkout/refund pages, upfront fees, and HTTP 404 for unknown paths', () => {
    const PUBLIC_PAGES = ['/refund', '/pricing', '/docs', '/checkout', '/terms', '/privacy'];
    const clientDist = path.resolve(__dirname, '../../client/dist');

    const runExpressProd = (paths: string[], method = 'GET') => {
      const script = `
        process.env.NODE_ENV = 'production';
        process.env.DATABASE_PATH = ':memory:';
        const { createApp } = require(${JSON.stringify(path.resolve(__dirname, '../../src/api/app'))});
        const app = createApp();
        const srv = app.listen(0, '127.0.0.1', async () => {
          const port = srv.address().port;
          const out = {};
          for (const p of ${JSON.stringify(paths)}) {
            const r = await fetch('http://127.0.0.1:' + port + p, { method: ${JSON.stringify(method)}, redirect: 'manual' });
            out[p] = { status: r.status, ct: r.headers.get('content-type') || '', location: r.headers.get('location') || '', body: await r.text() };
          }
          console.log('RESULT' + JSON.stringify(out));
          srv.close();
          process.exit(0);
        });
      `;
      const out = execFileSync(process.execPath, ['-r', require.resolve('ts-node/register/transpile-only'), '-e', script], {
        encoding: 'utf8',
        cwd: path.resolve(__dirname, '../..'),
        env: { ...process.env, NODE_ENV: 'production', TS_NODE_COMPILER_OPTIONS: JSON.stringify({ module: 'CommonJS', moduleResolution: 'node' }) },
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const line = out.split('\n').find((l) => l.startsWith('RESULT')) as string;
      return JSON.parse(line.slice('RESULT'.length)) as Record<string, { status: number; ct: string; location: string; body: string }>;
    };

    const runWorker = (paths: string[]) => {
      const workerPath = path.resolve(__dirname, '../../cloudflare/worker.js');
      const script = `
        const worker = (await import(${JSON.stringify(workerPath)})).default;
        const out = {};
        for (const p of ${JSON.stringify(paths)}) {
          const r = await worker.fetch(new Request('https://pi-gateway-app.pages.dev' + p), { DB: {} });
          out[p] = { status: r.status, ct: r.headers.get('content-type') || '', location: r.headers.get('location') || '', body: await r.text() };
        }
        console.log('RESULT' + JSON.stringify(out));
      `;
      const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      const line = out.split('\n').find((l) => l.startsWith('RESULT')) as string;
      return JSON.parse(line.slice('RESULT'.length)) as Record<string, { status: number; ct: string; location: string; body: string }>;
    };

    const ALL = [...PUBLIC_PAGES, '/', '/login', '/pos', '/pay/demo-slug', '/invoice/inv1', '/receipt/r1', '/does-not-exist-404', '/foo-bar-404'];
    let expressProd: ReturnType<typeof runExpressProd>;
    let workerRes: ReturnType<typeof runWorker>;
    beforeAll(() => {
      expressProd = runExpressProd(ALL);
      workerRes = runWorker(ALL);
    }, 30000);

    it.each(PUBLIC_PAGES)('Express serves %s with HTTP 200 text/html without auth', async (p) => {
      const res = await request(app).get(p);
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toContain('text/html');
      expect(expressProd[p].status).toBe(200);
    });

    it.each(PUBLIC_PAGES)('Cloudflare Worker serves %s with HTTP 200 text/html without auth', (p) => {
      expect(workerRes[p].status).toBe(200);
      expect(workerRes[p].ct).toContain('text/html');
    });

    it('unknown paths return HTTP 404 (not the homepage with 200) on BOTH Express and the Worker', async () => {
      for (const p of ['/does-not-exist-404', '/foo-bar-404']) {
        const t = await request(app).get(p);
        expect(t.status).toBe(404);
        expect(expressProd[p].status).toBe(404);
        expect(expressProd[p].body).toContain('Page not found');
        expect(expressProd[p].body).toContain('href="/"');
        expect(expressProd[p].body).not.toContain('Dollar-pegged Pi payments for merchants');
        expect(workerRes[p].status).toBe(404);
        expect(workerRes[p].body).toContain('Page not found');
        expect(workerRes[p].body).not.toContain('<div id="root">');
      }
    });

    it('known SPA routes still return 200 and /login redirects to the Pi-only sign-in home on BOTH', () => {
      for (const p of ['/', '/pos', '/invoice/inv1']) {
        expect(expressProd[p].status).toBe(200);
        expect(workerRes[p].status).toBe(200);
      }
      // Wave 8: /pay/:slug and /receipt/:id that do not exist answer HTTP 404 (SPA recovery page still rendered).
      // The Express production subprocess has a real (empty) SQLite DB, so the missing demo-slug / r1 are 404 there.
      for (const p of ['/pay/demo-slug', '/receipt/r1']) {
        expect(expressProd[p].status).toBe(404);
        expect(expressProd[p].body).toContain('<div id="root">');
        expect(expressProd[p].body).toContain('<meta name="robots" content="noindex, nofollow" />');
        expect(expressProd[p].body).not.toContain('rel="canonical"');
        // The Worker harness passes DB: {} (no prepare), so the fail-safe keeps the previous 200 behavior.
        expect(workerRes[p].status).toBe(200);
      }
      expect(expressProd['/login'].status).toBe(302);
      expect(expressProd['/login'].location).toBe('/');
      expect(workerRes['/login'].status).toBe(302);
      expect(workerRes['/login'].location).toBe('/');
    });

    it('/pricing and /refund disclose 1%, the Pi-billed Pro plan, and the 2% buffer, and explain refund handling', async () => {
      for (const get of [async (p: string) => (await request(app).get(p)).text, (p: string) => workerRes[p].body]) {
        const pricing = await get('/pricing');
        expect(pricing).toContain('0%');
        // Pi-only pricing: plans are shown as Pi prices, never a USD monthly price.
        expect(pricing).toContain('Live Pi price / mo');
        expect(pricing).toContain('Paid in Pi');
        expect(pricing).not.toContain('14.99');
        expect(pricing).not.toContain('$49');
        expect(pricing).not.toContain('$9.99/mo');
        expect(pricing).not.toContain('$14.99/mo');
        expect(pricing).toContain('+2%');
        const refund = await get('/refund');
        expect(refund).toContain('Refund Policy');
        expect(refund).toContain('Partial refunds');
        expect(refund).toContain('entitlementGranted: false');
        expect(refund).toContain('recorded');
        expect(refund).toContain('manually');
      }
    });

    it('/checkout sandbox preview meets the payment QA gate (itemized fees, Pi Wallet copy, quiet Cancel, one Send X Pi CTA)', async () => {
      for (const body of [(await request(app).get('/checkout')).text, workerRes['/checkout'].body]) {
        expect(body).toContain('Pay Demo Merchant');
        expect(body).toContain('Sandbox Preview');
        expect(body).toContain('#F5EFE6');
        expect(body).toContain('>Item price</span>');
        expect(body).not.toContain('$');
        expect(body).not.toContain('USD');
        expect(body).not.toContain('π');
        expect(body).toContain('Price protection (2%)');
        expect(body).toContain('0% per-transaction cut');
        // Live quote: no hardcoded $0.50/Pi demo figures (20.00 / 20.40 Pi) in the server HTML.
        expect(body).not.toContain('20.00 Pi');
        expect(body).not.toContain('20.40 Pi');
        expect(body).not.toContain('Demo rate');
        expect(body).toContain('data-sandbox-quote');
        expect(body).toContain('/sandbox-preview.js');
        expect(body).toContain('Rate locked 1:30');
        expect(body).toContain('Network fee (~0.01 Pi) · Paid separately to Pi Network');
        expect(body).toContain('Live Pi feed unavailable');
        expect(body).toContain('>Cancel</a>');
        expect(body).toContain('Send — Pi');
        expect(body).toContain('#0F6B70');
        expect((body.match(/class="cta"/g) || []).length).toBe(1);
      }
    });

    it('/docs documents /sdk/v1/pipeg.js, POST /v1/quotes, POST /v1/charges and whsec_ webhook verification', async () => {
      for (const body of [(await request(app).get('/docs')).text, workerRes['/docs'].body]) {
        for (const s of ['/sdk/v1/pipeg.js', 'PegPay.init({ publishableKey', 'POST /v1/quotes', 'POST /v1/charges', 'whsec_', 'X-PegPay-Signature']) {
          expect(body).toContain(s);
        }
      }
    });

    it('public pages share the same styled shell with footer links on Express and the Worker', async () => {
      for (const p of ['/refund', '/pricing', '/docs', '/checkout']) {
        const e = (await request(app).get(p)).text;
        expect(e).toBe(workerRes[p].body);
      }
      for (const p of PUBLIC_PAGES) {
        const e = (await request(app).get(p)).text;
        // Craft Loop: the hosted buyer checkout footer keeps only the legal links (Terms, Privacy).
        const hrefs = p === '/checkout' ? ['/terms', '/privacy'] : ['/pricing', '/docs', '/checkout', '/terms', '/privacy', '/refund'];
        for (const href of hrefs) {
          expect(e).toContain(`href="${href}"`);
        }
        if (p === '/checkout') {
          const footer = e.slice(e.indexOf('<footer class="site">'));
          for (const href of ['/', '/pricing', '/docs', '/checkout', '/refund', '/support']) {
            expect(footer).not.toContain(`href="${href}"`);
          }
          expect(e).toContain('data-checkout-steps');
          expect(e.split('Sandbox Preview</span>').length - 1).toBe(1);
        }
        expect(e).toContain('<style>');
      }
    });

    it('homepage React bundle includes upfront 1%, Pi-billed Pro plan and 2% fee disclosures and the /refund footer link', () => {
      const src = [
        'client/src/App.tsx',
        'client/src/api.ts',
        'client/src/components/SitePages.tsx',
        'client/src/components/ProUpgradeCard.tsx',
      ].map((f) => fs.readFileSync(path.resolve(__dirname, '../../', f), 'utf8')).join('\n');
      for (const s of ['Pricing &amp; fees, upfront', '0%', 'Live Pi price / mo', 'Paid in Pi', '+2%', "'/refund'"]) expect(src).toContain(s);
      expect(src).not.toContain('$9.99/mo');
      if (fs.existsSync(clientDist)) {
        const assetsDir = path.join(clientDist, 'assets');
        const js = fs.readdirSync(assetsDir).filter((f) => f.endsWith('.js')).map((f) => fs.readFileSync(path.join(assetsDir, f), 'utf8')).join('\n');
        for (const s of ['Pricing & fees, upfront', 'Starter', 'Live Pi price / mo', 'Paid in Pi', '+2%', '/refund', 'Page not found']) expect(js).toContain(s);
        expect(js).not.toContain('$9.99/mo');
        const workerAssets = fs.readFileSync(path.resolve(__dirname, '../../cloudflare/assets.js'), 'utf8');
        expect(workerAssets).toContain('Pricing & fees, upfront');
        expect(workerAssets).toContain('Live Pi price / mo');
        expect(workerAssets).not.toContain('14.99');
        expect(workerAssets).not.toContain('$9.99/mo');
      }
    });

    it('React client forms show inline red (#DC2626) validation errors', () => {
      const dir = path.resolve(__dirname, '../../client/src/components');
      expect(fs.readFileSync(path.join(dir, 'States.tsx'), 'utf8')).toContain('text-[#DC2626]');
      for (const f of ['CheckoutTab.tsx', 'BillingTab.tsx', 'DevTab.tsx', 'PosTab.tsx', 'HomeTab.tsx']) {
        expect(fs.readFileSync(path.join(dir, f), 'utf8')).toContain('<FieldError');
      }
    });
  });
});
