import fs from 'fs';
import path from 'path';
import request from 'supertest';
import { v4 as uuidv4 } from 'uuid';
import {
  buildMerchantPageHtml,
  checkTipUsername,
  escapeHtml,
  merchantPageFilename,
  safePaymentUrl,
  qrSvgMarkup,
} from '../../client/src/utils/merchantPage';
import {
  formatStroopsExactPi,
  shortPaymentTopUp,
  toStroops,
} from '../../client/src/utils/stroops';
import { unpaidLinks, buildFollowUpMessage, DAY_MS } from '../../client/src/utils/unpaidNudge';
import { createApp } from '../../src/api/app';
import { getDb, openDb, injectDb, resetDb, nowMs } from '../../src/db';
import { resetConfig } from '../../src/config';
import { setPriceService, resetPriceService, PriceService } from '../../src/price/service';
import { MockPiClient, setPiClient } from '../../src/payment/pi-client';
import { createMerchant } from '../../src/merchants/service';
import { createSession, ensureSessionSchema, ensurePiIdentitySchema } from '../../src/auth/session-store';
import { makePiPayment } from '../helpers/factories';

const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, '../../', rel), 'utf8');

describe('PegPay merchant link-in-bio page', () => {
  const baseInput = {
    merchantName: 'Demo Coffee Co.',
    links: [
      { title: 'Latte', url: 'https://pi-gateway-app.pages.dev/pay/latte', piAmount: '3.5' },
      { title: 'Beans', url: 'https://pi-gateway-app.pages.dev/pay/beans', piAmount: '12' },
    ],
    tipUsername: '@demo_coffee',
    generatedAt: new Date('2026-12-27T00:00:00Z'),
  };

  it('bundles payment links, a POS QR, and a direct tip jar to the merchant username', () => {
    const html = buildMerchantPageHtml(baseInput);
    expect(html.startsWith('<!doctype html>')).toBe(true);
    expect(html).toContain('Latte');
    expect(html).toContain('https://pi-gateway-app.pages.dev/pay/latte');
    expect(html).toContain('3.5 Pi');
    expect(html).toContain('Scan at the counter');
    expect(html).toContain('aria-label="POS QR code for Demo Coffee Co."');
    expect(html).toContain('@demo_coffee');
    expect(html).toContain('PegPay never receives, holds, or forwards tips.');
    expect((html.match(/<svg /g) || []).length).toBe(2);
    expect(html).toContain('<meta name="viewport"');
  });

  it('is self-contained, script-free, and includes a strict CSP meta tag', () => {
    const html = buildMerchantPageHtml(baseInput);
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/src=/i);
    expect(html).toContain('http-equiv="Content-Security-Policy"');
    expect(html).toContain("default-src 'none'");
    expect(html).toContain("script-src 'none'");
    expect(html).toContain("form-action 'none'");
    expect(html).toContain("base-uri 'none'");
  });

  it('escapes hostile merchant, link, and note content', () => {
    const html = buildMerchantPageHtml({
      merchantName: '<img src=x onerror=alert(1)>',
      headline: '"><script>alert(1)</script>',
      links: [{ title: '<b>Evil</b>', url: 'https://pi-gateway-app.pages.dev/pay/x', piAmount: '1', description: "it's <i>" }],
      tipUsername: 'safe_user',
      tipNote: '<svg onload=alert(2)>',
    });
    expect(html).not.toContain('<script>alert(1)');
    expect(html).not.toContain('<img src=x');
    expect(html).not.toContain('<b>Evil</b>');
    expect(html).not.toContain('<svg onload');
    expect(html).toContain('&lt;b&gt;Evil&lt;/b&gt;');
    expect(escapeHtml('&<>"\'')).toBe('&amp;&lt;&gt;&quot;&#39;');
  });

  it('drops non-http(s) payment URLs', () => {
    expect(safePaymentUrl('javascript:alert(1)')).toBeNull();
    expect(safePaymentUrl('data:text/html,hi')).toBeNull();
    expect(safePaymentUrl('https://pi-gateway-app.pages.dev/pay/ok')).toBe('https://pi-gateway-app.pages.dev/pay/ok');
    const html = buildMerchantPageHtml({ merchantName: 'M', links: [{ title: 'Bad', url: 'javascript:alert(1)', piAmount: '1' }] });
    expect(html).not.toContain('javascript:');
    expect(html).toContain('No payment links yet.');
  });

  it('never renders a tip jar for seed phrases, secret keys, or invalid usernames', () => {
    const seed = 'abandon ability able about above absent absorb abstract';
    expect(checkTipUsername(seed).ok).toBe(false);
    expect(checkTipUsername('S' + 'A'.repeat(55)).ok).toBe(false);
    expect(checkTipUsername('two words').ok).toBe(false);
    expect(checkTipUsername('@Good_User').ok).toBe(true);
    const html = buildMerchantPageHtml({ ...baseInput, tipUsername: seed });
    expect(html).not.toContain('abandon ability');
    expect(html).not.toContain('id="tip-title"');
    expect(html).toContain('Never share your wallet seed phrase');
  });

  it('shows Pi only and builds a safe filename', () => {
    const html = buildMerchantPageHtml(baseInput);
    const text = html.replace(/<style>[\s\S]*?<\/style>/, '').replace(/<[^>]+>/g, ' ');
    expect(text).not.toContain('$');
    expect(text).not.toContain('\u03c0');
    expect(merchantPageFilename('Demo Coffee Co.')).toBe('pegpay-demo-coffee-co-pay-page.html');
    expect(qrSvgMarkup('hello', 'x')).toContain('<svg');
  });

  it('wires the download entry into the Links tab and defaults tip recipient to merchant Pi username', () => {
    const appSrc = read('client/src/App.tsx');
    expect(appSrc).toContain("merchantPiUsername={me?.merchant?.piPayeeUsername || me?.piUsername || ''}");
    const checkoutSrc = read('client/src/components/CheckoutTab.tsx');
    expect(checkoutSrc).toContain('data-open-merchant-page');
    expect(checkoutSrc).toContain('<MerchantPageSheet');
    expect(checkoutSrc).toContain('defaultTipUsername={merchantPiUsername}');
    const sheet = read('client/src/components/MerchantPageSheet.tsx');
    expect(sheet).toContain('sandbox=""');
    expect(sheet).toContain('defaultTipUsername');
    expect(sheet).not.toContain('dangerouslySetInnerHTML');
  });
});

describe('PegPay exact-amount shortfall and server-derived fixed-Pi top-up (end-to-end)', () => {
  let app: ReturnType<typeof createApp>;
  let sessionToken: string;
  let merchantId: string;
  let mockPi: MockPiClient;
  const RATE = 0.057045; // Exact rate from CTO repro

  function seedShortPaidCharge(quotedPi: number, paidPi: number): string {
    const db = getDb();
    const quoteId = uuidv4();
    const chargeId = uuidv4();
    const now = nowMs();
    db.prepare(
      `INSERT INTO quotes (id, merchant_id, usd_amount, pi_amount, pi_usd_rate, buffer, source, status, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, 0.02, 'mock', 'consumed', ?, ?)`,
    ).run(quoteId, merchantId, 5.0, quotedPi, RATE, now + 90_000, now);
    db.prepare(
      `INSERT INTO charges (id, merchant_id, quote_id, idempotency_key, product_ref, usd_amount, pi_amount_quoted, pi_amount_paid, pi_usd_rate, status, metadata, mode, entitlement_granted, created_at, completed_at)
       VALUES (?, ?, ?, ?, 'checkout:coffee', 5.0, ?, ?, ?, 'completed', ?, 'test', 1, ?, ?)`,
    ).run(chargeId, merchantId, quoteId, uuidv4(), quotedPi, paidPi, RATE, JSON.stringify({ title: 'Coffee Box' }), now, now);
    return chargeId;
  }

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

    setPriceService(
      new PriceService({
        name: 'mock',
        fetchPrice: async () => ({ piUsdRate: RATE, fetchedAt: Date.now(), source: 'mock' }),
      }),
    );
    mockPi = new MockPiClient();
    setPiClient(mockPi);

    const created = createMerchant({
      name: 'Nassau Coffee Roasters',
      piPayeeUsername: 'nassau_roasters',
      rateLimitTier: 'standard',
      keyEnv: 'test',
    });
    merchantId = created.merchant.id;
    const session = createSession('pi-uid-phase14', 'nassau_roasters', merchantId, 'free');
    sessionToken = session.id;
    app = createApp();
  });

  afterEach(() => {
    resetDb();
    resetPriceService();
  });

  it('computes the exact shortfall in integer stroops without 2-decimal rounding loss', () => {
    const t = shortPaymentTopUp(10, 9.9999999);
    expect(t.status).toBe('short');
    expect(t.shortfallStroops).toBe(1);
    expect(t.shortfallPi).toBe('0.0000001');
    const t2 = shortPaymentTopUp(253.48, 253.47);
    expect(t2.shortfallPi).toBe('0.01');
    expect(shortPaymentTopUp(5, 5).shortfallPi).toBe('');
    expect(shortPaymentTopUp(5, 6).status).toBe('over');
    expect(formatStroopsExactPi(toStroops(0.1 + 0.2))).toBe('0.30');
  });

  it('quotes exact fractional, whole, and small Pi shortfalls through the server without USD rounding or buffer', async () => {
    const cases: Array<{ label: string; quoted: number; paid: number; expectedPi: number; expectedStr: string; expectedStroops: string }> = [
      { label: 'fractional 0.6234567 Pi', quoted: 10, paid: 9.3765433, expectedPi: 0.6234567, expectedStr: '0.6234567', expectedStroops: '6234567' },
      { label: 'exact 1 Pi', quoted: 10, paid: 9, expectedPi: 1, expectedStr: '1', expectedStroops: '10000000' },
      { label: 'small 0.05 Pi', quoted: 10, paid: 9.95, expectedPi: 0.05, expectedStr: '0.05', expectedStroops: '500000' },
      { label: 'tiny 0.0001 Pi', quoted: 10, paid: 9.9999, expectedPi: 0.0001, expectedStr: '0.0001', expectedStroops: '1000' },
    ];

    for (const c of cases) {
      const origChargeId = seedShortPaidCharge(c.quoted, c.paid);

      const createRes = await request(app)
        .post(`/v1/dashboard/charges/${origChargeId}/top-up-link`)
        .set('Authorization', `Bearer ${sessionToken}`);
      expect(createRes.status).toBe(201);
      expect(createRes.body.reused).toBe(false);
      expect(createRes.body.topUp.shortfallStroops).toBe(c.expectedStroops);
      expect(createRes.body.topUp.shortfallPi).toBe(c.expectedStr);

      const slug = createRes.body.checkoutLink.slug as string;

      // Public checkout preview must return the EXACT Pi shortfall with 0% buffer
      const previewRes = await request(app).get(`/v1/public/checkout/${slug}`);
      expect(previewRes.status).toBe(200);
      expect(previewRes.body.quotePreview.fixedPiTopUp).toBe(true);
      expect(previewRes.body.quotePreview.bufferPercent).toBe(0);
      expect(previewRes.body.quotePreview.bufferPi).toBe(0);
      expect(previewRes.body.quotePreview.totalPi).toBe(c.expectedPi);
      expect(previewRes.body.quotePreview.exactPi).toBe(c.expectedStr);

      // Server quote lock must lock the EXACT Pi shortfall (never rounded via USD cents or buffered)
      const quoteRes = await request(app).post(`/v1/public/checkout/${slug}/quote`);
      expect(quoteRes.status).toBe(201);
      expect(quoteRes.body.quote.piAmount).toBe(c.expectedPi);
      expect(quoteRes.body.quote.buffer).toBe(0);
      expect(quoteRes.body.charge.piAmountQuoted).toBe(c.expectedPi);
    }
  });

  it('reuses the existing top-up link on repeat taps and reloads, then settles the original charge upon verification', async () => {
    const origChargeId = seedShortPaidCharge(10, 9.3765433);

    // 1st tap creates the link
    const first = await request(app)
      .post(`/v1/dashboard/charges/${origChargeId}/top-up-link`)
      .set('Authorization', `Bearer ${sessionToken}`);
    expect(first.status).toBe(201);
    expect(first.body.reused).toBe(false);
    const linkId = first.body.checkoutLink.id;
    const slug = first.body.checkoutLink.slug as string;

    // 2nd tap (repeat tap) reuses the exact same link without creating duplicates
    const second = await request(app)
      .post(`/v1/dashboard/charges/${origChargeId}/top-up-link`)
      .set('Authorization', `Bearer ${sessionToken}`);
    expect(second.status).toBe(200);
    expect(second.body.reused).toBe(true);
    expect(second.body.checkoutLink.id).toBe(linkId);
    expect(second.body.checkoutLink.slug).toBe(slug);

    const db = getDb();
    const linkCount = (db.prepare(`SELECT COUNT(*) AS cnt FROM checkout_links WHERE merchant_id=?`).get(merchantId) as { cnt: number }).cnt;
    expect(linkCount).toBe(1);

    // Reloading ledger returns the persisted open top-up link
    const ledgerBefore = await request(app)
      .get('/v1/dashboard/ledger?mode=test')
      .set('Authorization', `Bearer ${sessionToken}`);
    expect(ledgerBefore.status).toBe(200);
    const origEntryBefore = ledgerBefore.body.entries.find((e: { id: string }) => e.id === origChargeId);
    expect(origEntryBefore.topUp.status).toBe('open');
    expect(origEntryBefore.topUp.slug).toBe(slug);
    expect(origEntryBefore.topUp.shortfallStroops).toBe('6234567');

    // Lock server quote for the top-up
    const quoteRes = await request(app).post(`/v1/public/checkout/${slug}/quote`);
    expect(quoteRes.status).toBe(201);
    const topUpChargeId = quoteRes.body.charge.id as string;
    const clientToken = quoteRes.body.clientToken as string;
    expect(quoteRes.body.charge.piAmountQuoted).toBe(0.6234567);

    // Attempting to approve an underpayment (even 1 stroop short) must fail closed
    const shortPayId = 'pi_topup_short_1';
    mockPi.seedPayment(makePiPayment(shortPayId, 0.6234566));
    const shortApprove = await request(app)
      .post(`/v1/public/checkout/${slug}/charges/${topUpChargeId}/approve`)
      .send({ piPaymentId: shortPayId, clientToken });
    expect(shortApprove.status).toBe(422);

    // Approve & complete with the exact Pi shortfall
    const exactPayId = 'pi_topup_exact_1';
    mockPi.seedPayment(makePiPayment(exactPayId, 0.6234567));
    const approveRes = await request(app)
      .post(`/v1/public/checkout/${slug}/charges/${topUpChargeId}/approve`)
      .send({ piPaymentId: exactPayId, clientToken });
    expect(approveRes.status).toBe(200);

    const completeRes = await request(app)
      .post(`/v1/public/checkout/${slug}/charges/${topUpChargeId}/complete`)
      .send({ piPaymentId: exactPayId, txid: 'tx_topup_exact_1', paidPi: 0.6234567, clientToken });
    expect(completeRes.status).toBe(200);

    // Original charge is now reconciled & settled!
    const ledgerAfter = await request(app)
      .get('/v1/dashboard/ledger?mode=test')
      .set('Authorization', `Bearer ${sessionToken}`);
    const origEntryAfter = ledgerAfter.body.entries.find((e: { id: string }) => e.id === origChargeId);
    expect(origEntryAfter.pi_amount_paid).toBe(10);
    expect(origEntryAfter.topUp.status).toBe('settled');
    expect(origEntryAfter.topUp.topUpChargeId).toBe(topUpChargeId);

    // Repeat top-up creation on the settled original charge is rejected (409)
    const afterSettled = await request(app)
      .post(`/v1/dashboard/charges/${origChargeId}/top-up-link`)
      .set('Authorization', `Bearer ${sessionToken}`);
    expect(afterSettled.status).toBe(409);

    // Top-up checkout link is deactivated so it cannot be paid twice
    const replayQuote = await request(app).post(`/v1/public/checkout/${slug}/quote`);
    expect([404, 409]).toContain(replayQuote.status);
  });

  it('allows completing an approved top-up charge on an inactive Express link while keeping approval and non-matching completions fail-closed', async () => {
    const origChargeId = seedShortPaidCharge(10, 9.5);
    const linkRes = await request(app)
      .post(`/v1/dashboard/charges/${origChargeId}/top-up-link`)
      .set('Authorization', `Bearer ${sessionToken}`);
    expect(linkRes.status).toBe(201);
    const slug = linkRes.body.checkoutLink.slug as string;

    // Create a second ordinary link to verify cross-link charges are rejected on inactive links
    const otherLinkRes = await request(app)
      .post('/v1/dashboard/checkout-links')
      .set('Authorization', `Bearer ${sessionToken}`)
      .send({ title: 'Other Link', slug: `other-link-${merchantId.slice(0, 6)}`, usdAmount: 10, mode: 'test' });
    expect(otherLinkRes.status).toBe(201);
    const otherSlug = otherLinkRes.body.checkoutLink.slug as string;

    // Quote two top-up charges (one approved, one pending) and one charge on the other link
    const qApproved = await request(app).post(`/v1/public/checkout/${slug}/quote`);
    expect(qApproved.status).toBe(201);
    const qPending = await request(app).post(`/v1/public/checkout/${slug}/quote`);
    expect(qPending.status).toBe(201);
    const qOther = await request(app).post(`/v1/public/checkout/${otherSlug}/quote`);
    expect(qOther.status).toBe(201);

    const piAppr = 'pi_inactive_appr_1';
    const piPend = 'pi_inactive_pend_1';
    const piOther = 'pi_inactive_other_1';
    mockPi.seedPayment(makePiPayment(piAppr, 0.5));
    mockPi.seedPayment(makePiPayment(piPend, 0.5));
    mockPi.seedPayment(makePiPayment(piOther, qOther.body.charge.piAmountQuoted));

    const ap1 = await request(app)
      .post(`/v1/public/checkout/${slug}/charges/${qApproved.body.charge.id}/approve`)
      .send({ piPaymentId: piAppr, clientToken: qApproved.body.clientToken });
    expect(ap1.status).toBe(200);

    const apOther = await request(app)
      .post(`/v1/public/checkout/${otherSlug}/charges/${qOther.body.charge.id}/approve`)
      .send({ piPaymentId: piOther, clientToken: qOther.body.clientToken });
    expect(apOther.status).toBe(200);

    // Deactivate the top-up link before completion
    const db = getDb();
    db.prepare(`UPDATE checkout_links SET active = 0 WHERE slug = ?`).run(slug);

    // New approval on the inactive link must still be rejected (404)
    const apInactive = await request(app)
      .post(`/v1/public/checkout/${slug}/charges/${qPending.body.charge.id}/approve`)
      .send({ piPaymentId: piPend, clientToken: qPending.body.clientToken });
    expect(apInactive.status).toBe(404);

    // Pending charge completion on the inactive link must be rejected (404)
    const pendComplete = await request(app)
      .post(`/v1/public/checkout/${slug}/charges/${qPending.body.charge.id}/complete`)
      .send({ piPaymentId: piPend, txid: 'tx_pend_1', paidPi: 0.5, clientToken: qPending.body.clientToken });
    expect(pendComplete.status).toBe(404);

    // Approved charge belonging to a different link must be rejected (404)
    const otherComplete = await request(app)
      .post(`/v1/public/checkout/${slug}/charges/${qOther.body.charge.id}/complete`)
      .send({ piPaymentId: piOther, txid: 'tx_other_1', paidPi: qOther.body.charge.piAmountQuoted, clientToken: qOther.body.clientToken });
    expect(otherComplete.status).toBe(404);

    // Approved top-up charge with bad clientToken must still fail closed (403)
    const badTokenComplete = await request(app)
      .post(`/v1/public/checkout/${slug}/charges/${qApproved.body.charge.id}/complete`)
      .send({ piPaymentId: piAppr, txid: 'tx_appr_1', paidPi: 0.5, clientToken: 'bad-token' });
    expect(badTokenComplete.status).toBe(403);

    // Approved top-up charge with valid clientToken & verified Pi payment completes and reconciles original charge
    const okComplete = await request(app)
      .post(`/v1/public/checkout/${slug}/charges/${qApproved.body.charge.id}/complete`)
      .send({ piPaymentId: piAppr, txid: 'tx_appr_1', paidPi: 0.5, clientToken: qApproved.body.clientToken });
    expect(okComplete.status).toBe(200);
    expect(okComplete.body.charge.status).toBe('completed');

    const origAfter = db.prepare(`SELECT pi_amount_paid, status, metadata FROM charges WHERE id = ?`).get(origChargeId) as {
      pi_amount_paid: number;
      status: string;
      metadata: string;
    };
    expect(origAfter.pi_amount_paid).toBeCloseTo(10, 7);
    expect(origAfter.status).toBe('completed');
    expect(JSON.parse(origAfter.metadata).topUp.status).toBe('settled');

    // Once completed and reconciled, re-hitting /complete on the inactive link returns 404
    const replayAfterReconciled = await request(app)
      .post(`/v1/public/checkout/${slug}/charges/${qApproved.body.charge.id}/complete`)
      .send({ piPaymentId: piAppr, txid: 'tx_appr_1', paidPi: 0.5, clientToken: qApproved.body.clientToken });
    expect(replayAfterReconciled.status).toBe(404);
  });

  it('rejects an unmarked link that a charge records as its top-up instead of pricing it as an ordinary link', async () => {
    const db = getDb();
    const origChargeId = seedShortPaidCharge(10, 9.5);
    const linkRes = await request(app)
      .post(`/v1/dashboard/charges/${origChargeId}/top-up-link`)
      .set('Authorization', `Bearer ${sessionToken}`);
    expect(linkRes.status).toBe(201);
    const markedId = linkRes.body.checkoutLink.id as string;
    const slug = linkRes.body.checkoutLink.slug as string;
    expect(markedId.startsWith('topup_link_')).toBe(true);

    // Simulate a legacy top-up link stored without the topup_link_ ID marker, still recorded by id.
    const legacyId = uuidv4();
    db.prepare(`UPDATE checkout_links SET id = ? WHERE id = ?`).run(legacyId, markedId);
    const meta = JSON.parse((db.prepare(`SELECT metadata FROM charges WHERE id = ?`).get(origChargeId) as { metadata: string }).metadata);
    meta.topUp.checkoutLinkId = legacyId;
    db.prepare(`UPDATE charges SET metadata = ? WHERE id = ?`).run(JSON.stringify(meta), origChargeId);

    const preview = await request(app).get(`/v1/public/checkout/${slug}`);
    expect(preview.status).toBe(404);
    expect(preview.body.error.code).toBe('TOPUP_LINK_UNMATCHED');
    const quote = await request(app).post(`/v1/public/checkout/${slug}/quote`).send({});
    expect(quote.status).toBe(404);
    expect(quote.body.error.code).toBe('TOPUP_LINK_UNMATCHED');
    const chargesForSlug = db.prepare(`SELECT COUNT(*) AS n FROM charges WHERE product_ref = ?`).get(`checkout:${slug}`) as { n: number };
    expect(chargesForSlug.n).toBe(0);

    // Legacy record that stored only the slug (no checkout link id) is rejected too.
    delete meta.topUp.checkoutLinkId;
    db.prepare(`UPDATE charges SET metadata = ? WHERE id = ?`).run(JSON.stringify(meta), origChargeId);
    const slugOnly = await request(app).get(`/v1/public/checkout/${slug}`);
    expect(slugOnly.status).toBe(404);
    expect(slugOnly.body.error.code).toBe('TOPUP_LINK_UNMATCHED');

    // An ordinary unmarked link that no charge records as a top-up still prices normally.
    const ordinary = await request(app)
      .post('/v1/dashboard/checkout-links')
      .set('Authorization', `Bearer ${sessionToken}`)
      .send({ title: 'Topup mug', slug: 'topup-mug-ordinary', usdAmount: 4, mode: 'test' });
    expect(ordinary.status).toBe(201);
    const ordinaryGet = await request(app).get('/v1/public/checkout/topup-mug-ordinary');
    expect(ordinaryGet.status).toBe(200);
    expect(ordinaryGet.body.checkout.fixedPiTopUp).toBeUndefined();
    const ordinaryQuote = await request(app).post('/v1/public/checkout/topup-mug-ordinary/quote').send({});
    expect(ordinaryQuote.status).toBe(201);
  });

  it('returns 409 SLUG_TAKEN on concurrent checkout link slug collisions instead of 500', async () => {
    const db = getDb();
    // Simulate a concurrent writer winning the UNIQUE constraint race after the SELECT pre-check
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS trg_simulate_slug_race
      BEFORE INSERT ON checkout_links
      WHEN NEW.slug LIKE 'race-collide-%'
      BEGIN
        SELECT RAISE(ABORT, 'UNIQUE constraint failed: checkout_links.slug');
      END;
    `);
    try {
      const res = await request(app)
        .post('/v1/dashboard/checkout-links')
        .set('Authorization', `Bearer ${sessionToken}`)
        .send({ title: 'Race Item', slug: `race-collide-${merchantId.slice(0, 6)}`, usdAmount: 10, mode: 'test' });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('SLUG_TAKEN');
    } finally {
      db.exec(`DROP TRIGGER IF EXISTS trg_simulate_slug_race;`);
    }
  });

  it('uses server-derived top-up API in LedgerTab and removes USD reverse conversion and Adjust in Links', () => {
    const ledger = read('client/src/components/LedgerTab.tsx');
    expect(ledger).toContain('data-copy-exact-shortfall');
    expect(ledger).toContain('createChargeTopUpLink');
    expect(ledger).not.toContain('storedAmountForExactPi');
    expect(ledger).not.toContain('data-adjust-topup-in-links');
    const stroopsSrc = read('client/src/utils/stroops.ts');
    expect(stroopsSrc).not.toContain('storedAmountForExactPi');
  });
});

describe('PegPay unpaid-link follow-up nudges', () => {
  const now = Date.UTC(2026, 11, 27);
  const links = [
    { id: 'a', title: 'New', slug: 'new', active: 1, created_at: now - DAY_MS, paidCount: 0 },
    { id: 'b', title: 'Old', slug: 'old', active: 1, created_at: now - 5 * DAY_MS, paymentStatus: 'pending' },
    { id: 'c', title: 'Paid', slug: 'paid', active: 1, created_at: now - 9 * DAY_MS, paidCount: 2 },
    { id: 'd', title: 'Done', slug: 'done', active: 1, created_at: now - 9 * DAY_MS, paymentStatus: 'completed' },
    { id: 'e', title: 'Off', slug: 'off', active: 0, created_at: now - 9 * DAY_MS },
  ];

  it('lists unpaid active links oldest first with days waiting', () => {
    const out = unpaidLinks(links, now);
    expect(out.map((l) => l.id)).toEqual(['b', 'a']);
    expect(out[0].daysWaiting).toBe(5);
  });

  it('builds a Pi-only reminder that warns about seed phrases', () => {
    const msg = buildFollowUpMessage({ title: 'Logo $ design', piAmount: '4.5', url: 'https://x/pay/logo', merchantName: 'Studio' });
    expect(msg).toContain('4.5 Pi');
    expect(msg).toContain('https://x/pay/logo');
    expect(msg).toContain('seed phrase');
    expect(msg).not.toContain('$');
  });
});
