import request from 'supertest';
import { createApp } from '../../src/api/app';
import { setupTestDb, teardownTestDb } from '../helpers/setup';
import { createMockPiClient, createMockPriceProvider, makePiPayment } from '../helpers/factories';
import type { MockPiClient } from '../../src/payment/pi-client';
import { resetConfig } from '../../src/config';
import { updateMerchant } from '../../src/merchants/service';
import type { Db } from '../../src/db';

describe('Phase 7 — Self-Serve Onboarding, Prod Auth Security, Refunds & Legal Pages', () => {
  let app: ReturnType<typeof createApp>;
  let db: Db;
  let piClient: MockPiClient;

  beforeEach(() => {
    db = setupTestDb();
    createMockPriceProvider(1.5);
    piClient = createMockPiClient();
    app = createApp();
  });

  afterEach(() => {
    process.env['NODE_ENV'] = 'test';
    teardownTestDb();
  });

  // ── 1. Self-Serve Merchant Onboarding ─────────────────────────────────────

  describe('Self-serve merchant signup & login', () => {
    it('creates a merchant, session, and initial pk_test_/sk_test_ keys on signup', async () => {
      const res = await request(app)
        .post('/v1/auth/signup')
        .send({
          businessName: 'Acme Pi Store',
          email: 'founder@acme.example',
          password: 'super-secure-password-123',
        });

      expect(res.status).toBe(201);
      expect(res.body.sessionToken).toMatch(/^ppsg_/);
      expect(res.body.merchant.name).toBe('Acme Pi Store');
      expect(res.body.merchant.email).toBe('founder@acme.example');
      expect(res.body.keys.publicKey).toMatch(/^pk_test_/);
      expect(res.body.keys.secretKey).toMatch(/^sk_test_/);

      // Immediately use returned sk_test_ key to call authenticated API
      const quoteRes = await request(app)
        .post('/v1/quotes')
        .set('Authorization', `Bearer ${res.body.keys.secretKey}`)
        .send({ usdAmount: 10 });
      expect(quoteRes.status).toBe(201);
      expect(quoteRes.body.usdAmount).toBe(10);

      // Duplicate email returns 409
      const dupRes = await request(app)
        .post('/v1/auth/signup')
        .send({
          businessName: 'Duplicate Store',
          email: 'FOUNDER@acme.example',
          password: 'another-password-123',
        });
      expect(dupRes.status).toBe(409);
      expect(dupRes.body.error.code).toBe('EMAIL_ALREADY_EXISTS');
    });

    it('logs in an existing merchant with valid password and rejects wrong password', async () => {
      await request(app)
        .post('/v1/auth/signup')
        .send({
          name: 'Beta Shop',
          email: 'owner@beta.example',
          password: 'correct-horse-battery',
        })
        .expect(201);

      const badLogin = await request(app)
        .post('/v1/auth/login')
        .send({ email: 'owner@beta.example', password: 'wrong-password' });
      expect(badLogin.status).toBe(401);
      expect(badLogin.body.error.code).toBe('INVALID_CREDENTIALS');

      const goodLogin = await request(app)
        .post('/v1/auth/login')
        .send({ email: 'owner@beta.example', password: 'correct-horse-battery' });
      expect(goodLogin.status).toBe(200);
      expect(goodLogin.body.sessionToken).toMatch(/^ppsg_/);
      expect(goodLogin.body.merchant.name).toBe('Beta Shop');

      // Session works on /v1/dashboard/me
      const meRes = await request(app)
        .get('/v1/dashboard/me')
        .set('Authorization', `Bearer ${goodLogin.body.sessionToken}`);
      expect(meRes.status).toBe(200);
      expect(meRes.body.merchant.name).toBe('Beta Shop');
    });
  });

  // ── 2. Production Auth Security ───────────────────────────────────────────

  describe('Production rejection of mock_ auth', () => {
    it('rejects mock_ tokens on POST /v1/auth/signin with 401 when NODE_ENV=production', async () => {
      process.env['NODE_ENV'] = 'production';
      resetConfig();

      const res = await request(app)
        .post('/v1/auth/signin')
        .send({ accessToken: 'mock_testattacker' });

      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('UNAUTHORIZED');
    });

    it('rejects mock_ payment IDs on POST /v1/dashboard/upgrade/confirm with 401 when NODE_ENV=production', async () => {
      const signup = await request(app)
        .post('/v1/auth/signup')
        .send({
          businessName: 'Prod Guard Shop',
          email: 'guard@example.com',
          password: 'strong-password-123',
        })
        .expect(201);

      process.env['NODE_ENV'] = 'production';
      resetConfig();

      const res = await request(app)
        .post('/v1/dashboard/upgrade/confirm')
        .set('Authorization', `Bearer ${signup.body.sessionToken}`)
        .send({ piPaymentId: 'mock_fake_upgrade_123' });

      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('UNAUTHORIZED');
    });
  });

  // ── 3. End-to-End Refund Path ─────────────────────────────────────────────

  describe('Refund endpoints (API key & Dashboard)', () => {
    async function createCompletedCharge(secretKey: string, usdAmount = 20) {
      const q = await request(app)
        .post('/v1/quotes')
        .set('Authorization', `Bearer ${secretKey}`)
        .send({ usdAmount })
        .expect(201);

      const c = await request(app)
        .post('/v1/charges')
        .set('Authorization', `Bearer ${secretKey}`)
        .set('Idempotency-Key', `idem-${Date.now()}-${Math.random()}`)
        .send({ quoteId: q.body.quoteId })
        .expect(201);

      const piPaymentId = `pi_pay_${Date.now()}_${Math.random()}`;
      piClient.seedPayment(makePiPayment(piPaymentId, c.body.piAmountQuoted));
      await request(app)
        .post(`/v1/charges/${c.body.id}/approve`)
        .set('Authorization', `Bearer ${secretKey}`)
        .send({ piPaymentId })
        .expect(200);

      const completed = await request(app)
        .post(`/v1/charges/${c.body.id}/complete`)
        .set('Authorization', `Bearer ${secretKey}`)
        .send({
          piPaymentId,
          txid: `tx_${Date.now()}`,
          paidPiAmount: c.body.piAmountQuoted,
        })
        .expect(200);

      return completed.body;
    }

    it('supports full refund, updates status to refunded, logs audit, and enqueues charge.refunded webhook', async () => {
      const signup = await request(app)
        .post('/v1/auth/signup')
        .send({
          businessName: 'Refund Full Store',
          email: 'refund-full@example.com',
          password: 'strong-password-123',
        })
        .expect(201);

      // Configure webhook URL on merchant
      updateMerchant(signup.body.merchant.id, { webhookUrl: 'http://127.0.0.1:9/webhook' });

      const sk = signup.body.keys.secretKey as string;
      const charge = await createCompletedCharge(sk, 25);

      const refundRes = await request(app)
        .post(`/v1/charges/${charge.id}/refund`)
        .set('Authorization', `Bearer ${sk}`)
        .send({ reason: 'Customer changed mind' });

      expect(refundRes.status).toBe(201);
      expect(refundRes.body.refund.usdAmount).toBe(25);
      expect(refundRes.body.refund.reason).toBe('Customer changed mind');
      expect(refundRes.body.refund.status).toBe('completed');
      expect(refundRes.body.charge.status).toBe('refunded');

      // List refunds
      const listAll = await request(app)
        .get('/v1/refunds')
        .set('Authorization', `Bearer ${sk}`)
        .expect(200);
      expect(listAll.body.refunds).toHaveLength(1);

      const listForCharge = await request(app)
        .get(`/v1/charges/${charge.id}/refunds`)
        .set('Authorization', `Bearer ${sk}`)
        .expect(200);
      expect(listForCharge.body.refunds).toHaveLength(1);

      // Audit log recorded
      const auditRow = db
        .prepare(`SELECT * FROM audit_log WHERE entity_type='refund' AND entity_id=?`)
        .get(refundRes.body.refund.id);
      expect(auditRow).toBeTruthy();

      // Webhook enqueued
      const whRow = db
        .prepare(`SELECT * FROM webhook_deliveries WHERE charge_id=? AND event_type='charge.refunded'`)
        .get(charge.id);
      expect(whRow).toBeTruthy();
    });

    it('supports partial refunds, blocks over-refunds, and blocks non-completed charges', async () => {
      const signup = await request(app)
        .post('/v1/auth/signup')
        .send({
          businessName: 'Partial Refund Store',
          email: 'refund-partial@example.com',
          password: 'strong-password-123',
        })
        .expect(201);

      const sk = signup.body.keys.secretKey as string;
      const sessionToken = signup.body.sessionToken as string;

      // Non-completed (pending) charge cannot be refunded
      const q = await request(app)
        .post('/v1/quotes')
        .set('Authorization', `Bearer ${sk}`)
        .send({ usdAmount: 15 })
        .expect(201);
      const pendingCharge = await request(app)
        .post('/v1/charges')
        .set('Authorization', `Bearer ${sk}`)
        .set('Idempotency-Key', 'idem-pending-1')
        .send({ quoteId: q.body.quoteId })
        .expect(201);

      const pendingRefund = await request(app)
        .post(`/v1/charges/${pendingCharge.body.id}/refund`)
        .set('Authorization', `Bearer ${sk}`)
        .send({});
      expect(pendingRefund.status).toBe(409);
      expect(pendingRefund.body.error.code).toBe('CHARGE_STATE_CONFLICT');

      // Completed charge: partial refund $7 of $20
      const charge = await createCompletedCharge(sk, 20);
      const p1 = await request(app)
        .post(`/v1/charges/${charge.id}/refund`)
        .set('Authorization', `Bearer ${sk}`)
        .send({ usdAmount: 7, reason: 'Partial item return' })
        .expect(201);
      expect(p1.body.charge.status).toBe('partially_refunded');

      // Attempt over-refund ($15 when only $13 remains) -> 422
      const over = await request(app)
        .post(`/v1/charges/${charge.id}/refund`)
        .set('Authorization', `Bearer ${sk}`)
        .send({ usdAmount: 15 });
      expect(over.status).toBe(422);
      expect(over.body.error.code).toBe('INVALID_REFUND_AMOUNT');

      // Refund remaining $13 via dashboard session endpoint -> transitions to refunded
      const p2 = await request(app)
        .post(`/v1/dashboard/charges/${charge.id}/refund`)
        .set('Authorization', `Bearer ${sessionToken}`)
        .send({ usdAmount: 13, reason: 'Remaining balance' })
        .expect(201);
      expect(p2.body.charge.status).toBe('refunded');

      // Dashboard refunds list returns both
      const dashRefunds = await request(app)
        .get('/v1/dashboard/refunds')
        .set('Authorization', `Bearer ${sessionToken}`)
        .expect(200);
      expect(dashRefunds.body.refunds).toHaveLength(2);

      // Dashboard charges list reflects refundedUsdAmount
      const dashCharges = await request(app)
        .get('/v1/dashboard/charges')
        .set('Authorization', `Bearer ${sessionToken}`)
        .expect(200);
      const found = dashCharges.body.charges.find((c: { id: string }) => c.id === charge.id);
      expect(found.refundedUsdAmount).toBe(20);
      expect(found.status).toBe('refunded');
    });
  });

  // ── 4. Legal Pages Routing ────────────────────────────────────────────────

  describe('Terms of Service & Privacy Policy pages', () => {
    it('serves /terms with HTTP 200 and substantive content without auth', async () => {
      const res = await request(app).get('/terms');
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toContain('text/html');
      expect(res.text).toContain('Terms of Service');
      expect(res.text).toContain('DevWright Labs');
      expect(res.text).toContain('Refunds');
    });

    it('serves /privacy with HTTP 200 and substantive content without auth', async () => {
      const res = await request(app).get('/privacy');
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toContain('text/html');
      expect(res.text).toContain('Privacy Policy');
      expect(res.text).toContain('DevWright Labs');
      expect(res.text).toContain('scrypt');
    });
  });
});
