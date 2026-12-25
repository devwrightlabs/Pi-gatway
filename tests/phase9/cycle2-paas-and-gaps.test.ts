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
import { getConfig, resetConfig } from '../../src/config';
import fs from 'fs';
import path from 'path';
import vm from 'vm';

describe('Phase 9: PegPay Cycle 2 PaaS, Encrypted Key Vault, 90s TTL & Gap Scanner Fixes', () => {
  let app: ReturnType<typeof createApp>;
  let merchantId: string;
  let sessionToken: string;
  let pubKey: string;
  let secretKey: string;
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
    secretKey = created.keys.secretKey;
    const sess = createSession('uid_cycle2', 'cycle2studio', merchantId, 'free');
    sessionToken = `ppsg_${sess.id}`;
  });

  afterEach(() => {
    teardownTestDb();
  });

  describe('1. Per-Merchant AES-256-GCM Pi API Key Vault', () => {
    test('encrypts and decrypts round-trip and detects tampering', () => {
      const secret = 'pi_dev_secret_key_abcdef1234567890';
      const enc = encryptPiApiKey(secret, 'merchant-roundtrip', undefined, 'vault-master-test-key');
      expect(enc.startsWith('v1:')).toBe(true);
      expect(enc).not.toContain(secret);
      expect(decryptPiApiKey(enc, 'merchant-roundtrip', undefined, 'vault-master-test-key')).toBe(secret);

      // Tamper ciphertext -> must throw
      const parts = enc.split(':');
      const tampered = `${parts[0]}:${parts[1]}:${parts[2].slice(0, -4)}AAAA`;
      expect(() => decryptPiApiKey(tampered, 'merchant-roundtrip', undefined, 'vault-master-test-key')).toThrow();
      // Wrong key -> must throw
      expect(() => decryptPiApiKey(enc, 'merchant-roundtrip', undefined, 'wrong-master-key')).toThrow();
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
      expect(htmlRes.text).toContain('Live Pi price / mo');
      expect(htmlRes.text).not.toContain('$49/mo');
      expect(htmlRes.text).not.toContain('14.99');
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

  describe('4. CTO/Legal one-way-door fixes: live custody fail-closed, AAD binding, rotation, vault key required', () => {
    const savedEnv: Record<string, string | undefined> = {};
    const ENV_KEYS = ['PI_API_KEY', 'PEGPAY_VAULT_KEY', 'PEGPAY_VAULT_KEY_PREV', 'PEGPAY_PLATFORM_MERCHANT_ID', 'NODE_ENV'];
    // CI (GitHub Actions) runs without PI_API_KEY. These custody tests assert the
    // platform-env fallback, so give them a dummy fixture key when none is configured.
    // Never a real key.
    const DUMMY_PLATFORM_PI_API_KEY = 'test-dummy-platform-pi-api-key';
    beforeEach(() => {
      for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
      if (!process.env['PI_API_KEY'] || !process.env['PI_API_KEY'].trim()) {
        process.env['PI_API_KEY'] = DUMMY_PLATFORM_PI_API_KEY;
        resetConfig();
      }
    });
    afterEach(() => {
      for (const k of ENV_KEYS) {
        if (savedEnv[k] === undefined) delete process.env[k];
        else process.env[k] = savedEnv[k];
      }
      resetConfig();
    });

    function seedPi(piPaymentId: string, amount: number, chargeId: string) {
      mockPi.seedPayment({
        identifier: piPaymentId,
        user_uid: 'uid_buyer',
        amount,
        memo: 'custody test',
        metadata: { chargeId },
        status: { developer_approved: false, transaction_verified: false, developer_completed: false, cancelled: false, user_cancelled: false },
        transaction: null,
      });
    }

    test('(a) third-party live charge without vaulted live key fails closed with 422 MERCHANT_PI_KEY_REQUIRED and ZERO Pi API calls, even when PI_API_KEY is set', async () => {
      const platformKey = getConfig().PI_API_KEY;
      expect(platformKey).toBeTruthy();
      delete process.env['PEGPAY_PLATFORM_MERCHANT_ID'];
      const db = getDb();
      expect(resolveMerchantPiApiKey(db, merchantId, 'live')).toEqual({ apiKey: null, source: 'none', mode: 'live' });
      // test mode still falls back to platform PI_API_KEY (Sandbox)
      expect(resolveMerchantPiApiKey(db, merchantId, 'test')).toEqual({ apiKey: platformKey, source: 'platform_env', mode: 'test' });

      const quote = await createQuote({ merchantId, usdAmount: 10 });
      const charge = await createCharge({ merchantId, quoteId: quote.id, idempotencyKey: uuidv4(), mode: 'live' });
      const piPaymentId = `pi_pay_${uuidv4().slice(0, 8)}`;
      seedPi(piPaymentId, charge.piAmountQuoted, charge.id);
      mockPi.callCount = 0;

      const approve = await request(app)
        .post(`/v1/charges/${charge.id}/approve`)
        .set('Authorization', `Bearer ${secretKey}`)
        .send({ piPaymentId });
      expect(approve.status).toBe(422);
      expect(approve.body.error.code).toBe('MERCHANT_PI_KEY_REQUIRED');
      expect(approve.body.error.message).toBe('Merchant must connect a live Pi Developer Portal API key in Developers before accepting live Pi payments.');

      await expect(approveCharge({ chargeId: charge.id, merchantId, piPaymentId })).rejects.toMatchObject({ code: 'MERCHANT_PI_KEY_REQUIRED' });

      // Recovery path also fails closed
      const rec = await request(app).post('/v1/public/pi/incomplete-payment').send({ paymentId: piPaymentId, chargeId: charge.id });
      expect(rec.status).toBe(422);
      expect(rec.body.error.code).toBe('MERCHANT_PI_KEY_REQUIRED');

      // Verify endpoint for live mode
      const verify = await request(app).post('/v1/dashboard/pi-app/verify').set('Authorization', `Bearer ${sessionToken}`).send({ mode: 'live' });
      expect(verify.status).toBe(422);
      expect(verify.body.error.code).toBe('MERCHANT_PI_KEY_REQUIRED');

      expect(mockPi.callCount).toBe(0);
      const row = db.prepare('SELECT status FROM charges WHERE id=?').get(charge.id) as { status: string };
      expect(row.status).toBe('pending');
    });

    test('(a2) live platform fallback succeeds ONLY for explicitly configured PEGPAY_PLATFORM_MERCHANT_ID; vaulted live key always works', async () => {
      const platformKey2 = getConfig().PI_API_KEY;
      const db = getDb();
      process.env['PEGPAY_PLATFORM_MERCHANT_ID'] = 'some-other-merchant';
      expect(resolveMerchantPiApiKey(db, merchantId, 'live').source).toBe('none');
      process.env['PEGPAY_PLATFORM_MERCHANT_ID'] = merchantId;
      expect(resolveMerchantPiApiKey(db, merchantId, 'live')).toEqual({ apiKey: platformKey2, source: 'platform_env', mode: 'live' });

      // Platform workspace live charge approves using platform key
      let quote = await createQuote({ merchantId, usdAmount: 10 });
      let charge = await createCharge({ merchantId, quoteId: quote.id, idempotencyKey: uuidv4(), mode: 'live' });
      let piPaymentId = `pi_pay_${uuidv4().slice(0, 8)}`;
      seedPi(piPaymentId, charge.piAmountQuoted, charge.id);
      let res = await request(app).post(`/v1/charges/${charge.id}/approve`).set('Authorization', `Bearer ${secretKey}`).send({ piPaymentId });
      expect(res.status).toBe(200);
      expect(mockPi.lastApiKeyUsed).toBe(platformKey2);

      // Third-party merchant with its own vaulted live key uses that key
      delete process.env['PEGPAY_PLATFORM_MERCHANT_ID'];
      const liveSecret = 'pi_mainnet_key_merchant_own_55667788';
      saveMerchantPiAppConfig(db, merchantId, { mode: 'live', piApiKey: liveSecret });
      expect(resolveMerchantPiApiKey(db, merchantId, 'live')).toEqual({ apiKey: liveSecret, source: 'merchant_vault', mode: 'live' });
      quote = await createQuote({ merchantId, usdAmount: 11 });
      charge = await createCharge({ merchantId, quoteId: quote.id, idempotencyKey: uuidv4(), mode: 'live' });
      piPaymentId = `pi_pay_${uuidv4().slice(0, 8)}`;
      seedPi(piPaymentId, charge.piAmountQuoted, charge.id);
      res = await request(app).post(`/v1/charges/${charge.id}/approve`).set('Authorization', `Bearer ${secretKey}`).send({ piPaymentId });
      expect(res.status).toBe(200);
      expect(mockPi.lastApiKeyUsed).toBe(liveSecret);
      const done = await request(app)
        .post(`/v1/charges/${charge.id}/complete`)
        .set('Authorization', `Bearer ${secretKey}`)
        .send({ piPaymentId, txid: 'tx_live_vault', paidPiAmount: charge.piAmountQuoted });
      expect(done.status).toBe(200);
      expect(mockPi.lastApiKeyUsed).toBe(liveSecret);
    });

    test('(b) POST /v1/charges/:id/approve and /complete use the merchant vaulted key (test mode vault key too)', async () => {
      const db = getDb();
      const testSecret = 'pi_sandbox_key_merchant_vault_1122';
      saveMerchantPiAppConfig(db, merchantId, { mode: 'test', piApiKey: testSecret });
      const quote = await createQuote({ merchantId, usdAmount: 9 });
      const charge = await createCharge({ merchantId, quoteId: quote.id, idempotencyKey: uuidv4(), mode: 'test' });
      const piPaymentId = `pi_pay_${uuidv4().slice(0, 8)}`;
      seedPi(piPaymentId, charge.piAmountQuoted, charge.id);
      const res = await request(app).post(`/v1/charges/${charge.id}/approve`).set('Authorization', `Bearer ${secretKey}`).send({ piPaymentId });
      expect(res.status).toBe(200);
      expect(mockPi.lastApiKeyUsed).toBe(testSecret);
    });

    test('(b2) cloudflare/worker.js: every merchant-charge verifyPiNetworkApi call passes an apiKeyOverride (no silent env.PI_API_KEY fallback)', () => {
      const src = fs.readFileSync(path.resolve(__dirname, '../../cloudflare/worker.js'), 'utf8');
      const lines = src.split('\n');
      const missing: string[] = [];
      lines.forEach((line, i) => {
        if (!line.includes('verifyPiNetworkApi(') || line.includes('async function verifyPiNetworkApi')) return;
        // Pro upgrade payments (PegPay's own subscription billing) legitimately use the platform key.
        const ctx = lines.slice(Math.max(0, i - 40), i + 1).join('\n');
        const isProUpgrade = /handleWorkerProUpgradeConfirm|pro_upgrade|upgrade && upgrade/.test(ctx) && !/__recKey|__resolvedKey|__routeKey/.test(line);
        const hasOverride = /__resolvedKey|__routeKey|__recKey/.test(lines.slice(i, i + 6).join('\n'));
        if (!hasOverride && !isProUpgrade) missing.push(`${i + 1}: ${line.trim()}`);
      });
      expect(missing).toEqual([]);
      expect(src).toContain('allowPlatformFallback ? env.PI_API_KEY : ""');
      // Live-mode fail closed before Pi API calls in approve/complete cores
      const coreChecks = src.match(/const __resolvedKey = await workerRequireChargePiApiKey\(env, merchantId, charge\.mode\);\n\s*if \(__resolvedKey\.error\) return \{ error: __resolvedKey\.error \};/g) || [];
      expect(coreChecks.length).toBe(2);
      expect(src).not.toContain('pegpay-dev-local-vault-key');
    });

    test('(c) cross-tenant AAD swap fails decryption (Node)', () => {
      const enc = encryptPiApiKey('pi_secret_for_merchant_a_0001', 'merchant-A', 'live');
      expect(decryptPiApiKey(enc, 'merchant-A', 'live')).toBe('pi_secret_for_merchant_a_0001');
      expect(() => decryptPiApiKey(enc, 'merchant-B', 'live')).toThrow();
      expect(() => decryptPiApiKey(enc, 'merchant-A', 'test')).toThrow();
    });

    test('(c2) key rotation: PEGPAY_VAULT_KEY=K2 + PEGPAY_VAULT_KEY_PREV=K1 still decrypts K1 ciphertext; new encryptions use K2', () => {
      process.env['PEGPAY_VAULT_KEY'] = 'rotation-key-K1';
      delete process.env['PEGPAY_VAULT_KEY_PREV'];
      const encK1 = encryptPiApiKey('pi_key_rotated_abcdef', 'merchant-R', 'test');
      process.env['PEGPAY_VAULT_KEY'] = 'rotation-key-K2';
      process.env['PEGPAY_VAULT_KEY_PREV'] = 'rotation-key-K1';
      expect(decryptPiApiKey(encK1, 'merchant-R', 'test')).toBe('pi_key_rotated_abcdef');
      const encK2 = encryptPiApiKey('pi_key_new_123456', 'merchant-R', 'test');
      // Without K2 as current or prev, K2 ciphertext cannot be read with K1 only
      process.env['PEGPAY_VAULT_KEY'] = 'rotation-key-K1';
      delete process.env['PEGPAY_VAULT_KEY_PREV'];
      expect(() => decryptPiApiKey(encK2, 'merchant-R', 'test')).toThrow();
      expect(decryptPiApiKey(encK1, 'merchant-R', 'test')).toBe('pi_key_rotated_abcdef');
      // Previous key still enforces AAD
      process.env['PEGPAY_VAULT_KEY'] = 'rotation-key-K2';
      process.env['PEGPAY_VAULT_KEY_PREV'] = 'rotation-key-K1';
      expect(() => decryptPiApiKey(encK1, 'merchant-OTHER', 'test')).toThrow();
    });

    test('(c3) missing PEGPAY_VAULT_KEY fails closed in NODE_ENV=production and development; API returns 503 VAULT_KEY_UNCONFIGURED', async () => {
      delete process.env['PEGPAY_VAULT_KEY'];
      process.env['SESSION_SECRET'] = process.env['SESSION_SECRET'] || 'some-session-secret';
      process.env['PI_API_KEY'] = 'some-pi-key';
      for (const envName of ['production', 'development']) {
        process.env['NODE_ENV'] = envName;
        expect(() => encryptPiApiKey('pi_x_1234567890', merchantId, 'test')).toThrow(/VAULT_KEY_UNCONFIGURED/);
        expect(() => decryptPiApiKey('v1:AAAAAAAAAAAAAAAA:AAAAAAAAAAAAAAAAAAAAAAAA', merchantId, 'test')).toThrow(/VAULT_KEY_UNCONFIGURED/);
      }
      process.env['NODE_ENV'] = 'production';
      const put = await request(app)
        .put('/v1/dashboard/pi-app')
        .set('Authorization', `Bearer ${sessionToken}`)
        .send({ mode: 'test', piApiKey: 'pi_sandbox_key_prod_missing_vault' });
      expect(put.status).toBe(503);
      expect(put.body.error.code).toBe('VAULT_KEY_UNCONFIGURED');
    });

    async function loadWorkerVault() {
      const src = fs.readFileSync(path.resolve(__dirname, '../../cloudflare/worker.js'), 'utf8');
      const a = src.indexOf('function workerVaultError(');
      const b = src.indexOf('let _workerVaultColsChecked = false;');
      const code = src.slice(a, b) + '\n;({ workerEncryptPiApiKey, workerDecryptPiApiKey, workerVaultKeyMaterial });';
      const context = vm.createContext({ crypto: globalThis.crypto, TextEncoder, TextDecoder, btoa, atob, Uint8Array, Error, String });
      return vm.runInContext(code, context) as {
        workerEncryptPiApiKey: (env: Record<string, string>, pt: string, merchantId: string, mode?: string) => Promise<string>;
        workerDecryptPiApiKey: (env: Record<string, string>, enc: string, merchantId: string, mode?: string) => Promise<string>;
      };
    }

    test('(c4) Worker vault: fail closed without PEGPAY_VAULT_KEY unless PEGPAY_ALLOW_DEV_VAULT=true, AAD swap rejected, rotation works', async () => {
      const w = await loadWorkerVault();
      await expect(w.workerEncryptPiApiKey({}, 'pi_abc_123456', 'm1', 'live')).rejects.toMatchObject({ vaultCode: 'VAULT_KEY_UNCONFIGURED', vaultStatus: 503 });
      await expect(w.workerEncryptPiApiKey({ SESSION_SECRET: 'ss', PI_API_KEY: 'pk' }, 'pi_abc_123456', 'm1', 'live')).rejects.toMatchObject({ vaultCode: 'VAULT_KEY_UNCONFIGURED' });
      await expect(w.workerEncryptPiApiKey({ PEGPAY_ALLOW_DEV_VAULT: 'true' }, 'pi_abc_123456', 'm1', 'live')).resolves.toMatch(/^v1:/);

      const k1 = { PEGPAY_VAULT_KEY: 'worker-K1' };
      const enc = await w.workerEncryptPiApiKey(k1, 'pi_worker_secret_0001', 'merchant-A', 'live');
      expect(await w.workerDecryptPiApiKey(k1, enc, 'merchant-A', 'live')).toBe('pi_worker_secret_0001');
      await expect(w.workerDecryptPiApiKey(k1, enc, 'merchant-B', 'live')).rejects.toBeTruthy();

      const rotated = { PEGPAY_VAULT_KEY: 'worker-K2', PEGPAY_VAULT_KEY_PREV: 'worker-K1' };
      expect(await w.workerDecryptPiApiKey(rotated, enc, 'merchant-A', 'live')).toBe('pi_worker_secret_0001');
      const enc2 = await w.workerEncryptPiApiKey(rotated, 'pi_worker_secret_0002', 'merchant-A', 'live');
      await expect(w.workerDecryptPiApiKey(k1, enc2, 'merchant-A', 'live')).rejects.toBeTruthy();
      expect(await w.workerDecryptPiApiKey({ PEGPAY_VAULT_KEY: 'worker-K2' }, enc2, 'merchant-A', 'live')).toBe('pi_worker_secret_0002');
    });
  });
});
