import request from 'supertest';
import { createApp } from '../../src/api/app';
import { createMerchant } from '../../src/merchants/service';
import { setupTestDb, teardownTestDb } from '../helpers/setup';
import { createSession, ensureSessionSchema, ensurePiIdentitySchema } from '../../src/auth/session-store';
import { getDb, nowMs } from '../../src/db';
import {
  encryptPiApiKey,
  decryptPiApiKey,
  resolveMerchantPiApiKey,
  saveMerchantPiAppConfig,

  checkMerchantAllowedOrigin,
} from '../../src/merchants/pi-vault';
import { extractSignatureHeader, SIGNATURE_HEADERS, DELIVERY_HEADERS } from '../../src/webhooks/verify';
import { createQuote } from '../../src/pegging/quotes';
import { createCharge, approveCharge, completeCharge } from '../../src/payment/service';
import { setPiClient, MockPiClient } from '../../src/payment/pi-client';
import { v4 as uuidv4 } from 'uuid';

describe('Phase 9: PegPay Cycle 2 PaaS, Encrypted Key Vault, 90s TTL & Gap Scanner Fixes', () => {
  let app: ReturnType<typeof createApp>;
  let merchantId: string;
  let sessionToken: string;
  let pubKey: string;
  let mockPi: MockPiClient;

  beforeEach(() => {
    setupTestDb();
    mockPi = new MockPiClient();
    setPiClient(mockPi);
    ensureSessionSchema();
    ensurePiIdentitySchema();
    app = createApp();
    const created = createMerchant({
      name: 'Cycle2 Studio',
      piPayeeUsername: 'cycle2studio',
      rateLimitTier: 'standard',
      keyEnv: 'test',
    });
    merchantId = created.merchant.id;
    pubKey = created.keys.publicKey;
    const sess = createSession('uid_cycle2', 'cycle2studio', merchantId, 'free');
    sessionToken = `ppsg_${sess.id}`;
  });

  afterEach(() => {
    teardownTestDb();
  });

  describe('1. Per-Merchant AES-256-GCM Pi API Key Vault', () => {
    test('encrypts and decrypts round-trip and detects tampering', () => {
      const secret = 'pi_dev_secret_key_abcdef1234567890';
      const enc = encryptPiApiKey(secret, 'vault-master-test-key');
      expect(enc.startsWith('v1:')).toBe(true);
      expect(enc).not.toContain(secret);
      expect(decryptPiApiKey(enc, 'vault-master-test-key')).toBe(secret);

      // Tamper ciphertext -> must throw
      const parts = enc.split(':');
      const tampered = `${parts[0]}:${parts[1]}:${parts[2].slice(0, -4)}AAAA`;
      expect(() => decryptPiApiKey(tampered, 'vault-master-test-key')).toThrow();
      // Wrong key -> must throw
      expect(() => decryptPiApiKey(enc, 'wrong-master-key')).toThrow();
    });

    test('isolates test vs live keys, falls back to platform env.PI_API_KEY, and never leaks plaintext via API', async () => {
      const db = getDb();
      const testSecret = 'pi_sandbox_key_9988776655443322';
      const liveSecret = 'pi_mainnet_key_1122334455667788';

      // Initially falls back to platform env (or none)
      const initial = await request(app)
        .get('/v1/dashboard/pi-app')
        .set('Authorization', `Bearer ${sessionToken}`);
      expect(initial.status).toBe(200);
      expect(initial.body.piApp.testKeyConfigured).toBe(false);
      expect(initial.body.piApp.liveKeyConfigured).toBe(false);
      expect(initial.body.piApp.usingPlatformFallback).toBe(true);

      // Save test key via PUT /v1/dashboard/pi-app
      const putTest = await request(app)
        .put('/v1/dashboard/pi-app')
        .set('Authorization', `Bearer ${sessionToken}`)
        .send({
          piAppId: 'cherri-hosting',
          allowedOrigins: ['https://cherri.devwrightlabs.io'],
          mode: 'test',
          piApiKey: testSecret,
        });
      expect(putTest.status).toBe(200);
      expect(putTest.body.piApp.testKeyConfigured).toBe(true);
      expect(putTest.body.piApp.testKeyMasked).toBe('••••3322');
      expect(putTest.body.piApp.liveKeyConfigured).toBe(false);
      expect(JSON.stringify(putTest.body)).not.toContain(testSecret);

      // Save live key
      const putLive = await request(app)
        .put('/v1/dashboard/pi-app')
        .set('Authorization', `Bearer ${sessionToken}`)
        .send({ mode: 'live', piApiKey: liveSecret });
      expect(putLive.status).toBe(200);
      expect(putLive.body.piApp.liveKeyConfigured).toBe(true);
      expect(putLive.body.piApp.liveKeyMasked).toBe('••••7788');
      expect(JSON.stringify(putLive.body)).not.toContain(liveSecret);

      // Resolution isolates test vs live
      const resTest = resolveMerchantPiApiKey(db, merchantId, 'test');
      const resLive = resolveMerchantPiApiKey(db, merchantId, 'live');
      expect(resTest.apiKey).toBe(testSecret);
      expect(resTest.source).toBe('merchant_vault');
      expect(resLive.apiKey).toBe(liveSecret);
      expect(resLive.source).toBe('merchant_vault');

      // Verify endpoint never leaks plaintext
      const verify = await request(app)
        .post('/v1/dashboard/pi-app/verify')
        .set('Authorization', `Bearer ${sessionToken}`)
        .send({ mode: 'live' });
      expect(verify.status).toBe(200);
      expect(verify.body.verified).toBe(true);
      expect(verify.body.source).toBe('merchant_vault');
      expect(JSON.stringify(verify.body)).not.toContain(liveSecret);

      // Approve & complete charge passes merchant's decrypted live key to Pi client
      const quote = await createQuote({ merchantId, usdAmount: 10 });
      const charge = await createCharge({ merchantId, quoteId: quote.id, idempotencyKey: uuidv4(), mode: 'live' });
      const piPaymentId = `pi_pay_${uuidv4().slice(0, 8)}`;
      mockPi.seedPayment({
        identifier: piPaymentId,
        user_uid: 'uid_buyer',
        amount: charge.piAmountQuoted,
        memo: 'Vault test',
        metadata: { chargeId: charge.id },
        status: { developer_approved: false, transaction_verified: false, developer_completed: false, cancelled: false, user_cancelled: false },
        transaction: null,
      });
      await approveCharge({ chargeId: charge.id, merchantId, piPaymentId });
      expect(mockPi.lastApiKeyUsed).toBe(liveSecret);
      await completeCharge({ chargeId: charge.id, merchantId, piPaymentId, txid: 'tx_abc123', paidPiAmount: charge.piAmountQuoted });
      expect(mockPi.lastApiKeyUsed).toBe(liveSecret);

      // Delete live key -> falls back cleanly
      const delLive = await request(app)
        .delete('/v1/dashboard/pi-app?mode=live')
        .set('Authorization', `Bearer ${sessionToken}`);
      expect(delLive.status).toBe(200);
      expect(delLive.body.piApp.liveKeyConfigured).toBe(false);
      expect(delLive.body.piApp.testKeyConfigured).toBe(true);
    });
  });

  describe('2. Clean /sdk/v1/pegpay.js, Per-Merchant CORS & Dual Webhook Headers', () => {
    test('serves executable JS with PegPay and PiPeg aliases at /sdk/v1/pegpay.js and legacy aliases', async () => {
      for (const path of ['/sdk/v1/pegpay.js', '/sdk/pegpay.js', '/sdk/v1/pipeg.js', '/pipeg-embed.js']) {
        const res = await request(app).get(path);
        expect(res.status).toBe(200);
        expect(res.headers['content-type']).toContain('application/javascript');
        expect(res.text).toContain('root.PegPay = sdk');
        expect(res.text).toContain('root.PiPeg = sdk');
      }
    });

    test('enforces per-merchant allowed_origins CORS on /v1/public/sdk/checkout', async () => {
      saveMerchantPiAppConfig(getDb(), merchantId, {
        allowedOrigins: ['https://shop.devwrightlabs.io'],
      });

      // Allowed origin -> 201 + ACAO header
      const okRes = await request(app)
        .post('/v1/public/sdk/checkout')
        .set('Authorization', `Bearer ${pubKey}`)
        .set('Origin', 'https://shop.devwrightlabs.io')
        .send({ usdAmount: 10 });
      expect(okRes.status).toBe(201);
      expect(okRes.headers['access-control-allow-origin']).toBe('https://shop.devwrightlabs.io');

      // sandbox.minepi.com always allowed in test mode
      const sbRes = await request(app)
        .post('/v1/public/sdk/checkout')
        .set('Authorization', `Bearer ${pubKey}`)
        .set('Origin', 'https://sandbox.minepi.com')
        .send({ usdAmount: 10 });
      expect(sbRes.status).toBe(201);

      // Disallowed origin -> 403 ORIGIN_NOT_ALLOWED
      const badRes = await request(app)
        .post('/v1/public/sdk/checkout')
        .set('Authorization', `Bearer ${pubKey}`)
        .set('Origin', 'https://evil-phishing.example')
        .send({ usdAmount: 10 });
      expect(badRes.status).toBe(403);
      expect(badRes.body.error.code).toBe('ORIGIN_NOT_ALLOWED');

      // Unit helper check
      expect(checkMerchantAllowedOrigin(null, 'https://any.example', 'live').allowed).toBe(true);
    });

    test('supports dual X-PegPay-Signature and X-PiPeg-Signature headers', () => {
      expect(SIGNATURE_HEADERS).toContain('x-pegpay-signature');
      expect(SIGNATURE_HEADERS).toContain('x-pipeg-signature');
      expect(DELIVERY_HEADERS).toContain('x-pegpay-delivery');
      expect(DELIVERY_HEADERS).toContain('x-pipeg-delivery');
      expect(extractSignatureHeader({ 'X-PegPay-Signature': 't=1,v1=abc' })).toBe('t=1,v1=abc');
      expect(extractSignatureHeader({ 'X-PiPeg-Signature': 't=2,v1=def' })).toBe('t=2,v1=def');
    });
  });

  describe('3. Pure SaaS Pricing, 90s TTL Alignment & Gap Scanner Fixes', () => {
    test('returns 0% transaction fee and Pure SaaS tiers + 90s quoteLockSeconds on /v1/pricing and /pricing', async () => {
      const apiRes = await request(app).get('/v1/pricing');
      expect(apiRes.status).toBe(200);
      expect(apiRes.body.platformFeePercent).toBe(0);
      expect(apiRes.body.quoteLockSeconds).toBe(90);
      expect(apiRes.body.tiers.map((t: { id: string }) => t.id)).toEqual(['starter', 'pro', 'studio']);

      const htmlRes = await request(app).get('/pricing');
      expect(htmlRes.status).toBe(200);
      expect(htmlRes.text).toContain('0% PegPay transaction fee');
      expect(htmlRes.text).toContain('Starter');
      expect(htmlRes.text).toContain('$49/mo');
    });

    test('aligns /v1/dashboard/quote-preview to lockSeconds: 90 and does not add networkFeePi to totalPi', async () => {
      const res = await request(app).get('/v1/dashboard/quote-preview?usd=12.50');
      expect(res.status).toBe(200);
      expect(res.body.lockSeconds).toBe(90);
      expect(res.body.totalPi).toBeCloseTo(res.body.basePi + res.body.protectionPi, 4);
    });

    test('marks pending charges past 90s TTL as expired in ledger & receipt, shows human itemTitle, and isolates test checkout', async () => {
      // Create a test checkout link
      const linkRes = await request(app)
        .post('/v1/dashboard/checkout-links')
        .set('Authorization', `Bearer ${sessionToken}`)
        .send({ title: 'Artisan Coffee Box', usdAmount: 24, mode: 'test' });
      expect(linkRes.status).toBe(201);
      const slug = linkRes.body.checkoutLink.slug as string;

      // Public checkout reports merchantPiKeyConnected: false before vault key, true after
      const pub1 = await request(app).get(`/v1/public/checkout/${slug}`);
      expect(pub1.status).toBe(200);
      expect(pub1.body.checkout.merchantPiKeyConnected).toBe(false);
      expect(pub1.body.quotePreview.lockSeconds).toBe(90);

      saveMerchantPiAppConfig(getDb(), merchantId, { mode: 'test', piApiKey: 'pi_sandbox_key_1234567890abcdef' });
      const pub2 = await request(app).get(`/v1/public/checkout/${slug}`);
      expect(pub2.body.checkout.merchantPiKeyConnected).toBe(true);

      // Isolated test simulation succeeds for test link
      const sim = await request(app).post(`/v1/public/checkout/${slug}/simulate-test`);
      expect(sim.status).toBe(201);
      expect(sim.body.simulated).toBe(true);
      expect(sim.body.charge.status).toBe('completed');

      // Live link rejects simulate-test with 403
      const liveLink = await request(app)
        .post('/v1/dashboard/checkout-links')
        .set('Authorization', `Bearer ${sessionToken}`)
        .send({ title: 'Live Pack', usdAmount: 15, mode: 'live' });
      const liveSim = await request(app).post(`/v1/public/checkout/${liveLink.body.checkoutLink.slug}/simulate-test`);
      expect(liveSim.status).toBe(403);

      // Insert a pending charge whose quote expired 5 minutes ago -> ledger & receipt must show 'expired' (not 'pending' or 'completed')
      const db = getDb();
      const q = await createQuote({ merchantId, usdAmount: 12.5 });
      const expiredCharge = await createCharge({
        merchantId,
        quoteId: q.id,
        idempotencyKey: uuidv4(),
        productRef: `checkout:${slug}`,
      });
      const past = nowMs() - 300_000;
      db.prepare('UPDATE quotes SET expires_at=? WHERE id=?').run(past, q.id);
      db.prepare("UPDATE charges SET mode='test', created_at=? WHERE id=?").run(past - 90_000, expiredCharge.id);

      const led = await request(app)
        .get('/v1/dashboard/ledger?mode=test')
        .set('Authorization', `Bearer ${sessionToken}`);
      expect(led.status).toBe(200);
      const foundExpired = led.body.entries.find((e: { id: string }) => e.id === expiredCharge.id);
      expect(foundExpired).toBeDefined();
      expect(foundExpired.status).toBe('expired');
      expect(foundExpired.itemTitle).toBe('Artisan Coffee Box');

      // Unpaid/expired receipt never reports completed
      const rec = await request(app).get(`/v1/public/receipts/${expiredCharge.id}`);
      expect(rec.status).toBe(200);
      expect(rec.body.receipt.status).toBe('expired');
      expect(rec.body.receipt.itemTitle).toBe('Artisan Coffee Box');
    });
  });
});
