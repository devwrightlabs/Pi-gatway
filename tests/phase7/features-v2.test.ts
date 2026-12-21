import request from 'supertest';
import { createApp } from '../../src/api/app';
import { openDb, injectDb, resetDb } from '../../src/db';
import { setPriceService, resetPriceService, PriceService } from '../../src/price/service';
import { computeMedian, MedianPriceProvider } from '../../src/price/median';
import { PriceUnavailableError } from '../../src/price/types';
import { piToStroops, stroopsToPi, sumPiExact, sumUsdExact } from '../../src/pegging/compute';
import { createQuote, consumeQuote } from '../../src/pegging/quotes';
import { QuoteConsumedError } from '../../src/pegging/types';
import { resetConfig } from '../../src/config';
import { createMerchant } from '../../src/merchants/service';
import { createSession, ensureSessionSchema, ensurePiIdentitySchema } from '../../src/auth/session-store';
import { escapeCsvCell } from '../../src/api/routes/features';

describe('Pi Gateway v2 Features & Payment Engineering', () => {
  let app: ReturnType<typeof createApp>;
  let sessionToken: string;
  let merchantId: string;
  let publicKey: string;
  let secretKey: string;

  beforeEach(() => {
    process.env['NODE_ENV'] = 'test';
    process.env['PI_PRICE_SOURCE'] = 'mock';
    process.env['DEFAULT_BUFFER'] = '0.02';
    resetConfig();
    resetDb();
    resetPriceService();

    const db = openDb(':memory:');
    injectDb(db);
    ensureSessionSchema();
    ensurePiIdentitySchema();

    setPriceService(new PriceService({ name: 'mock', fetchPrice: async () => ({ piUsdRate: 0.5, fetchedAt: Date.now(), source: 'mock' }) }));

    const created = createMerchant({
      name: 'Nassau Coffee Roasters',
      piPayeeUsername: 'nassau_roasters',
      rateLimitTier: 'standard',
      keyEnv: 'live',
    });
    merchantId = created.merchant.id;
    publicKey = created.keys.publicKey;
    secretKey = created.keys.secretKey;

    const session = createSession('pi-uid-v2-test', 'nassau_roasters', merchantId, 'free');
    sessionToken = session.id;
    app = createApp();
  });

  afterEach(() => {
    resetDb();
    resetPriceService();
  });

  // ── 1. Integer Stroops & Cents Precision ──────────────────────────────────

  test('integer stroops and cents avoid floating-point drift', () => {
    expect(piToStroops(1)).toBe(10_000_000n);
    expect(stroopsToPi(12_345_678n)).toBe(1.2345678);
    expect(sumPiExact([0.1, 0.2, 0.3])).toBe(0.6);
    expect(sumUsdExact([0.1, 0.2, 9.99])).toBe(10.29);
  });

  // ── 2. Median Pi Price Feed (Gate.io / OKX / Bitget + CoinGecko fallback) ─

  test('MedianPriceProvider computes median of Gate.io, OKX, Bitget and falls back to CoinGecko', async () => {
    expect(computeMedian([0.058, 0.052, 0.055])).toBe(0.055);
    expect(computeMedian([0.050, 0.060])).toBe(0.055);

    const provider = new MedianPriceProvider(
      [
        { name: 'gateio', fetchRate: async () => 0.058 },
        { name: 'okx', fetchRate: async () => 0.052 },
        { name: 'bitget', fetchRate: async () => 0.055 },
      ],
      { name: 'coingecko', fetchPrice: async () => ({ piUsdRate: 0.099, fetchedAt: Date.now(), source: 'coingecko' }) },
    );
    const res = await provider.fetchPrice();
    expect(res.piUsdRate).toBe(0.055);
    expect(res.source).toBe('median(gateio,okx,bitget)');

    // Falls back to CoinGecko when all 3 exchange feeds fail
    const fallbackProvider = new MedianPriceProvider(
      [
        { name: 'gateio', fetchRate: async () => { throw new Error('down'); } },
        { name: 'okx', fetchRate: async () => { throw new Error('down'); } },
        { name: 'bitget', fetchRate: async () => { throw new Error('down'); } },
      ],
      { name: 'coingecko', fetchPrice: async () => ({ piUsdRate: 0.054, fetchedAt: Date.now(), source: 'coingecko' }) },
    );
    const fbRes = await fallbackProvider.fetchPrice();
    expect(fbRes.piUsdRate).toBe(0.054);
    expect(fbRes.source).toBe('coingecko-fallback');

    // Fails closed when all feeds fail
    const failingProvider = new MedianPriceProvider(
      [{ name: 'gateio', fetchRate: async () => { throw new Error('down'); } }],
      { name: 'coingecko', fetchPrice: async () => { throw new Error('down'); } },
    );
    await expect(failingProvider.fetchPrice()).rejects.toThrow(PriceUnavailableError);
  });

  // ── 3. Single-Use Quote Conditional UPDATE ────────────────────────────────

  test('quotes are strictly single-use via conditional UPDATE', async () => {
    const q = await createQuote({ merchantId, usdAmount: 10 });
    const consumed = consumeQuote(q.id, merchantId);
    expect(consumed.status).toBe('consumed');
    expect(() => consumeQuote(q.id, merchantId)).toThrow(QuoteConsumedError);
  });

  // ── 4. Feature 1 & 2: Hosted Checkout Links + Public /pay/:slug ───────────

  test('create, list, update, preview, quote, and delete hosted checkout links', async () => {
    const createRes = await request(app)
      .post('/v1/dashboard/checkout-links')
      .set('Authorization', `Bearer ${sessionToken}`)
      .send({
        title: 'Conch Shell Espresso Bag',
        description: 'Single-origin 12oz roast',
        displayName: 'Nassau Coffee Roasters',
        brandColor: '#0F6B70',
        slug: 'espresso-bag',
        usdAmount: 15,
        mode: 'test',
      });
    expect(createRes.status).toBe(201);
    expect(createRes.body.sharePath).toBe('/pay/espresso-bag');
    const linkId = createRes.body.checkoutLink.id;

    // Duplicate slug rejected
    const dupRes = await request(app)
      .post('/v1/dashboard/checkout-links')
      .set('Authorization', `Bearer ${sessionToken}`)
      .send({ title: 'Dup', slug: 'espresso-bag', usdAmount: 5 });
    expect(dupRes.status).toBe(409);

    // Public preview (no auth required) returns itemized 2% buffer quote
    const pubRes = await request(app).get('/v1/public/checkout/espresso-bag');
    expect(pubRes.status).toBe(200);
    expect(pubRes.body.checkout.displayName).toBe('Nassau Coffee Roasters');
    expect(pubRes.body.quotePreview.bufferPercent).toBe(2);
    // $15 / $0.50 * 1.02 = 30.6 Pi
    expect(pubRes.body.quotePreview.totalPi).toBe(30.6);

    // Public quote lock
    const qRes = await request(app).post('/v1/public/checkout/espresso-bag/quote');
    expect(qRes.status).toBe(201);
    expect(qRes.body.quote.piAmount).toBe(30.6);

    // Delete link
    const delRes = await request(app)
      .delete(`/v1/dashboard/checkout-links/${linkId}`)
      .set('Authorization', `Bearer ${sessionToken}`);
    expect(delRes.status).toBe(200);
    expect(delRes.body.deleted).toBe(true);
  });

  // ── 5. Feature 3: Recurring Subscriptions & Invoices ──────────────────────

  test('create invoices, auto-detect overdue, record reminders, and serve public invoice page', async () => {
    const pastDue = Date.now() - 86_400_000;
    const createRes = await request(app)
      .post('/v1/dashboard/invoices')
      .set('Authorization', `Bearer ${sessionToken}`)
      .send({
        customerHandle: '@keisha_pi',
        title: 'Monthly Coffee Club',
        usdAmount: 24,
        interval: 'monthly',
        dueDate: pastDue,
        mode: 'test',
      });
    expect(createRes.status).toBe(201);
    expect(createRes.body.invoice.status).toBe('overdue');
    const invoiceId = createRes.body.invoice.id;

    // Trigger reminder
    const remRes = await request(app)
      .post(`/v1/dashboard/invoices/${invoiceId}/remind`)
      .set('Authorization', `Bearer ${sessionToken}`);
    expect(remRes.status).toBe(200);
    expect(remRes.body.invoice.reminder_count).toBe(1);
    expect(remRes.body.invoice.reminder_sent_at).toBeTruthy();

    // Public invoice view
    const pubRes = await request(app).get(`/v1/public/invoices/${invoiceId}`);
    expect(pubRes.status).toBe(200);
    expect(pubRes.body.invoice.interval).toBe('monthly');
    expect(pubRes.body.quotePreview.totalPi).toBe(48.96);
  });

  // ── 6. Feature 4: Webhook Delivery Log, Retry & Signature Verifier ────────

  test('webhook signature verification checks HMAC-SHA256 and replay window', async () => {
    const now = Date.now();
    const payload = JSON.stringify({ event: 'charge.completed', chargeId: 'chg_1', timestamp: now });
    const secret = 'whsec_test_secret_123';

    const signRes = await request(app)
      .post('/v1/dashboard/webhooks/verify-signature')
      .set('Authorization', `Bearer ${sessionToken}`)
      .send({ mode: 'sign', payload, secret, timestampMs: now });
    expect(signRes.status).toBe(200);
    const sig = signRes.body.signature;
    expect(sig).toMatch(/^sha256=[0-9a-f]{64}$/);

    // Valid signature + fresh timestamp
    const okRes = await request(app)
      .post('/v1/dashboard/webhooks/verify-signature')
      .set('Authorization', `Bearer ${sessionToken}`)
      .send({ mode: 'verify', payload, signature: sig, secret, timestampMs: now });
    expect(okRes.status).toBe(200);
    expect(okRes.body.valid).toBe(true);

    // Tampered payload rejected
    const badSigRes = await request(app)
      .post('/v1/dashboard/webhooks/verify-signature')
      .set('Authorization', `Bearer ${sessionToken}`)
      .send({ mode: 'verify', payload: payload + ' ', signature: sig, secret, timestampMs: now });
    expect(badSigRes.body.valid).toBe(false);
    expect(badSigRes.body.signatureValid).toBe(false);

    // Replay attack (10 minutes old) rejected
    const staleRes = await request(app)
      .post('/v1/dashboard/webhooks/verify-signature')
      .set('Authorization', `Bearer ${sessionToken}`)
      .send({ mode: 'verify', payload, signature: sig, secret, timestampMs: now - 600_000, maxSkewSeconds: 300 });
    expect(staleRes.body.valid).toBe(false);
    expect(staleRes.body.signatureValid).toBe(true);
    expect(staleRes.body.timestampValid).toBe(false);
  });

  // ── 7. Feature 5, 6, 7, 8: Sandbox Isolation, Ledger/CSV, Receipts, Analytics

  test('sandbox simulator is strictly isolated to Test Mode and never runs in Live Mode', async () => {
    // Live mode blocked with 403
    const liveBlock = await request(app)
      .post('/v1/dashboard/sandbox/simulate')
      .set('Authorization', `Bearer ${sessionToken}`)
      .send({ mode: 'live', usdAmount: 20 });
    expect(liveBlock.status).toBe(403);
    expect(liveBlock.body.error.code).toBe('SANDBOX_TEST_MODE_ONLY');

    // Publishable key blocked (requires session)
    const pkBlock = await request(app)
      .post('/v1/dashboard/sandbox/simulate')
      .set('Authorization', `Bearer ${publicKey}`)
      .send({ mode: 'test', usdAmount: 20 });
    expect(pkBlock.status).toBe(401);

    // Secret live key blocked (requires session)
    const skBlock = await request(app)
      .post('/v1/dashboard/sandbox/simulate')
      .set('Authorization', `Bearer ${secretKey}`)
      .send({ mode: 'test', usdAmount: 20 });
    expect(skBlock.status).toBe(401);

    // Test mode succeeds end-to-end
    const sim1 = await request(app)
      .post('/v1/dashboard/sandbox/simulate')
      .set('Authorization', `Bearer ${sessionToken}`)
      .send({ mode: 'test', usdAmount: 20, productRef: 'coffee-pack', customerHandle: '@devon_pi', outcome: 'completed' });
    expect(sim1.status).toBe(201);
    expect(sim1.body.charge.mode).toBe('test');
    expect(sim1.body.charge.status).toBe('completed');
    expect(sim1.body.webhookDeliveryId).toBeTruthy();

    // Simulate a full refund
    const sim2 = await request(app)
      .post('/v1/dashboard/sandbox/simulate')
      .set('Authorization', `Bearer ${sessionToken}`)
      .send({ mode: 'test', usdAmount: 10, productRef: 'mug', customerHandle: '@maria_pi', outcome: 'full_refund' });
    expect(sim2.status).toBe(201);
    expect(sim2.body.charge.status).toBe('refunded');
    expect(sim2.body.charge.entitlement_granted).toBe(0);
    expect(sim2.body.refund.status).toBe('recorded');

    // Simulate a failed charge
    const sim3 = await request(app)
      .post('/v1/dashboard/sandbox/simulate')
      .set('Authorization', `Bearer ${sessionToken}`)
      .send({ mode: 'test', usdAmount: 5, productRef: 'coffee-pack', customerHandle: '@alex_pi', outcome: 'failed' });
    expect(sim3.status).toBe(201);
    expect(sim3.body.charge.status).toBe('failed');

    // Public receipt page shows itemized refund & payout note
    const rcptRes = await request(app).get(`/v1/public/receipts/${sim2.body.charge.id}`);
    expect(rcptRes.status).toBe(200);
    expect(rcptRes.body.receipt.entitlementGranted).toBe(false);
    expect(rcptRes.body.receipt.refunds).toHaveLength(1);
    expect(rcptRes.body.receipt.refunds[0].status).toBe('recorded');
    expect(rcptRes.body.receipt.refunds[0].payoutNote).toContain('manual Pi payout required');

    // Ledger search & CSV export
    const ledgerRes = await request(app)
      .get('/v1/dashboard/ledger?q=devon_pi&mode=test')
      .set('Authorization', `Bearer ${sessionToken}`);
    expect(ledgerRes.status).toBe(200);
    expect(ledgerRes.body.entries).toHaveLength(1);
    expect(ledgerRes.body.entries[0].customerHandle).toBe('@devon_pi');

    const csvRes = await request(app)
      .get('/v1/dashboard/ledger/export.csv?mode=test')
      .set('Authorization', `Bearer ${sessionToken}`);
    expect(csvRes.status).toBe(200);
    expect(csvRes.headers['content-type']).toContain('text/csv');
    expect(csvRes.text).toContain('charge_id,created_at_iso,mode,status');
    expect(csvRes.text).toContain('coffee-pack');

    // RFC-4180 CSV escaping + formula neutralization
    expect(escapeCsvCell('hello, "world"')).toBe('"hello, ""world"""');
    expect(escapeCsvCell('=SUM(A1:A2)')).toBe("'=SUM(A1:A2)");

    // Analytics dashboard computes real DB metrics
    const analyticsTest = await request(app)
      .get('/v1/dashboard/analytics?mode=test')
      .set('Authorization', `Bearer ${sessionToken}`);
    expect(analyticsTest.status).toBe(200);
    expect(analyticsTest.body.metrics.totalCharges).toBe(3);
    expect(analyticsTest.body.metrics.completedCharges).toBe(2);
    expect(analyticsTest.body.metrics.failedCharges).toBe(1);
    expect(analyticsTest.body.metrics.grossUsdVolume).toBe(30);
    expect(analyticsTest.body.metrics.conversionRate).toBe(66.7);
    expect(analyticsTest.body.metrics.refundRate).toBe(50);
    expect(analyticsTest.body.topProducts[0].productRef).toBe('coffee-pack');

    // Live analytics stays completely isolated (0 charges)
    const analyticsLive = await request(app)
      .get('/v1/dashboard/analytics?mode=live')
      .set('Authorization', `Bearer ${sessionToken}`);
    expect(analyticsLive.status).toBe(200);
    expect(analyticsLive.body.metrics.totalCharges).toBe(0);
    expect(analyticsLive.body.metrics.grossUsdVolume).toBe(0);

    // Webhook log lists the 3 simulated deliveries
    const whRes = await request(app)
      .get('/v1/dashboard/webhooks')
      .set('Authorization', `Bearer ${sessionToken}`);
    expect(whRes.status).toBe(200);
    expect(whRes.body.deliveries).toHaveLength(3);
  });
});
