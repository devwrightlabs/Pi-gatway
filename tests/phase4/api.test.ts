import request from 'supertest';
import { setupTestDb, teardownTestDb } from '../helpers/setup';
import { createTestMerchant, createMockPriceProvider, createMockPiClient, makePiPayment } from '../helpers/factories';
import { createApp } from '../../src/api/app';
import type { Express } from 'express';

let app: Express;

beforeEach(() => {
  setupTestDb();
  app = createApp();
});
afterEach(() => {
  teardownTestDb();
});

// ── Health ────────────────────────────────────────────────────────────────────

describe('GET /health', () => {
  test('returns 200', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
  });
});

describe('GET /health/ready', () => {
  test('returns readiness with db check', async () => {
    const res = await request(app).get('/health/ready');
    expect([200, 503]).toContain(res.status);
    expect(res.body.checks).toBeDefined();
  });
});

// ── Auth ──────────────────────────────────────────────────────────────────────

describe('Authentication', () => {
  test('returns 401 without Authorization header', async () => {
    const res = await request(app).post('/v1/quotes').send({ usdAmount: 10 });
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('UNAUTHORIZED');
  });

  test('returns 401 with invalid key', async () => {
    const res = await request(app)
      .post('/v1/quotes')
      .set('Authorization', 'Bearer sk_test_invalid')
      .send({ usdAmount: 10 });
    expect(res.status).toBe(401);
  });

  test('X-Request-Id header is returned', async () => {
    const res = await request(app).get('/health');
    expect(res.headers['x-request-id']).toBeTruthy();
  });
});

// ── Quotes ────────────────────────────────────────────────────────────────────

describe('POST /v1/quotes', () => {
  test('creates a quote with usdAmount', async () => {
    const { keys } = createTestMerchant();
    createMockPriceProvider(1.5);

    const res = await request(app)
      .post('/v1/quotes')
      .set('Authorization', `Bearer ${keys.secretKey}`)
      .send({ usdAmount: 10 });

    expect(res.status).toBe(201);
    expect(res.body.quoteId).toBeTruthy();
    expect(res.body.usdAmount).toBe(10);
    expect(res.body.piAmount).toBeGreaterThan(0);
    expect(res.body.piUsdRate).toBe(1.5);
  });

  test('creates a quote with productRef', async () => {
    const { merchant, keys } = createTestMerchant();
    createMockPriceProvider(1.5);

    const { createProduct } = await import('../../src/merchants/service');
    createProduct(merchant.id, { ref: 'basic', name: 'Basic', usdAmount: 5 });

    const res = await request(app)
      .post('/v1/quotes')
      .set('Authorization', `Bearer ${keys.secretKey}`)
      .send({ productRef: 'basic' });

    expect(res.status).toBe(201);
    expect(res.body.usdAmount).toBe(5);
  });

  test('returns 503 when price source is down', async () => {
    const { keys } = createTestMerchant();
    const provider = createMockPriceProvider(1.5);
    provider.setShouldFail(true, 'down');

    const res = await request(app)
      .post('/v1/quotes')
      .set('Authorization', `Bearer ${keys.secretKey}`)
      .send({ usdAmount: 10 });

    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('PRICE_UNAVAILABLE');
  });

  test('returns 422 for invalid usdAmount', async () => {
    const { keys } = createTestMerchant();
    const res = await request(app)
      .post('/v1/quotes')
      .set('Authorization', `Bearer ${keys.secretKey}`)
      .send({ usdAmount: -5 });
    expect(res.status).toBe(422);
  });

  test('returns 422 when neither productRef nor usdAmount provided', async () => {
    const { keys } = createTestMerchant();
    const res = await request(app)
      .post('/v1/quotes')
      .set('Authorization', `Bearer ${keys.secretKey}`)
      .send({});
    expect(res.status).toBe(422);
  });
});

// ── Charges ───────────────────────────────────────────────────────────────────

async function createQuoteViaApi(app: Express, secretKey: string, usdAmount = 10) {
  return request(app)
    .post('/v1/quotes')
    .set('Authorization', `Bearer ${secretKey}`)
    .send({ usdAmount });
}

describe('POST /v1/charges', () => {
  test('creates a charge from quote', async () => {
    const { keys } = createTestMerchant();
    createMockPriceProvider(1.5);
    const quoteRes = await createQuoteViaApi(app, keys.secretKey);

    const res = await request(app)
      .post('/v1/charges')
      .set('Authorization', `Bearer ${keys.secretKey}`)
      .set('Idempotency-Key', 'charge-idem-001')
      .send({ quoteId: quoteRes.body.quoteId });

    expect(res.status).toBe(201);
    expect(res.body.status).toBe('pending');
    expect(res.body.id).toBeTruthy();
  });

  test('requires Idempotency-Key header', async () => {
    const { keys } = createTestMerchant();
    createMockPriceProvider(1.5);
    const quoteRes = await createQuoteViaApi(app, keys.secretKey);

    const res = await request(app)
      .post('/v1/charges')
      .set('Authorization', `Bearer ${keys.secretKey}`)
      .send({ quoteId: quoteRes.body.quoteId });

    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('MISSING_IDEMPOTENCY_KEY');
  });

  test('returns 409 on duplicate idempotency key', async () => {
    const { keys } = createTestMerchant();
    createMockPriceProvider(1.5);
    const q1 = await createQuoteViaApi(app, keys.secretKey);
    const q2 = await createQuoteViaApi(app, keys.secretKey);

    await request(app)
      .post('/v1/charges')
      .set('Authorization', `Bearer ${keys.secretKey}`)
      .set('Idempotency-Key', 'same-key')
      .send({ quoteId: q1.body.quoteId });

    const res2 = await request(app)
      .post('/v1/charges')
      .set('Authorization', `Bearer ${keys.secretKey}`)
      .set('Idempotency-Key', 'same-key')
      .send({ quoteId: q2.body.quoteId });

    expect(res2.status).toBe(409);
    expect(res2.body.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });
});

describe('POST /v1/charges/:id/approve + /complete', () => {
  test('full happy path: create → approve → complete', async () => {
    const { keys } = createTestMerchant();
    const piClient = createMockPiClient();
    createMockPriceProvider(1.5);

    const quoteRes = await createQuoteViaApi(app, keys.secretKey);
    const piAmount = quoteRes.body.piAmount;
    const paymentId = 'pi-pay-xyz';
    piClient.seedPayment(makePiPayment(paymentId, piAmount));

    const chargeRes = await request(app)
      .post('/v1/charges')
      .set('Authorization', `Bearer ${keys.secretKey}`)
      .set('Idempotency-Key', 'idem-full-path')
      .send({ quoteId: quoteRes.body.quoteId });

    expect(chargeRes.status).toBe(201);
    const chargeId = chargeRes.body.id;

    piClient.seedPayment(makePiPayment(paymentId, piAmount));
    const approveRes = await request(app)
      .post(`/v1/charges/${chargeId}/approve`)
      .set('Authorization', `Bearer ${keys.secretKey}`)
      .send({ piPaymentId: paymentId });
    expect(approveRes.status).toBe(200);
    expect(approveRes.body.status).toBe('approved');

    piClient.seedPayment(makePiPayment(paymentId, piAmount));
    const completeRes = await request(app)
      .post(`/v1/charges/${chargeId}/complete`)
      .set('Authorization', `Bearer ${keys.secretKey}`)
      .send({ piPaymentId: paymentId, txid: 'txid-final', paidPiAmount: piAmount });

    expect(completeRes.status).toBe(200);
    expect(completeRes.body.status).toBe('completed');
    expect(completeRes.body.entitlementGranted).toBe(true);
  });
});

describe('GET /v1/charges/:id', () => {
  test('returns charge details', async () => {
    const { keys } = createTestMerchant();
    createMockPriceProvider(1.5);
    const quoteRes = await createQuoteViaApi(app, keys.secretKey);

    const chargeRes = await request(app)
      .post('/v1/charges')
      .set('Authorization', `Bearer ${keys.secretKey}`)
      .set('Idempotency-Key', 'get-charge-idem')
      .send({ quoteId: quoteRes.body.quoteId });

    const getRes = await request(app)
      .get(`/v1/charges/${chargeRes.body.id}`)
      .set('Authorization', `Bearer ${keys.secretKey}`);

    expect(getRes.status).toBe(200);
    expect(getRes.body.id).toBe(chargeRes.body.id);
  });

  test('returns 404 for unknown charge', async () => {
    const { keys } = createTestMerchant();
    const res = await request(app)
      .get('/v1/charges/00000000-0000-0000-0000-000000000000')
      .set('Authorization', `Bearer ${keys.secretKey}`);
    expect(res.status).toBe(404);
  });
});

// ── Catalog ───────────────────────────────────────────────────────────────────

describe('GET /v1/catalog', () => {
  test('returns products with pegged prices', async () => {
    const { merchant, keys } = createTestMerchant();
    createMockPriceProvider(2.0);

    const { createProduct } = await import('../../src/merchants/service');
    createProduct(merchant.id, { ref: 'basic', name: 'Basic', usdAmount: 10 });

    const res = await request(app)
      .get('/v1/catalog')
      .set('Authorization', `Bearer ${keys.secretKey}`);

    expect(res.status).toBe(200);
    expect(res.body.priceAvailable).toBe(true);
    expect(res.body.products).toHaveLength(1);
    expect(res.body.products[0].piAmount).toBeGreaterThan(0);
  });
});

// ── Admin ─────────────────────────────────────────────────────────────────────

describe('Admin API', () => {
  test('POST /v1/admin/merchants requires admin key', async () => {
    const res = await request(app)
      .post('/v1/admin/merchants')
      .set('Authorization', 'Bearer wrong-key')
      .send({ name: 'Test', piPayeeUsername: 'test' });
    expect(res.status).toBe(401);
  });

  test('POST /v1/admin/merchants creates merchant', async () => {
    const res = await request(app)
      .post('/v1/admin/merchants')
      .set('Authorization', 'Bearer test-admin-key')
      .send({ name: 'NewMerch', piPayeeUsername: 'newmerch' });
    expect(res.status).toBe(201);
    expect(res.body.merchant.name).toBe('NewMerch');
    expect(res.body.keys.secretKey).toMatch(/^sk_test_/);
  });

  test('GET /v1/admin/merchants lists all merchants', async () => {
    createTestMerchant();
    const res = await request(app)
      .get('/v1/admin/merchants')
      .set('Authorization', 'Bearer test-admin-key');
    expect(res.status).toBe(200);
    expect(res.body.merchants.length).toBeGreaterThan(0);
  });

  test('POST /v1/admin/merchants/:id/suspend suspends merchant', async () => {
    const { merchant } = createTestMerchant();
    const res = await request(app)
      .post(`/v1/admin/merchants/${merchant.id}/suspend`)
      .set('Authorization', 'Bearer test-admin-key');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('suspended');
  });

  test('suspended merchant API key returns 403', async () => {
    const { merchant, keys } = createTestMerchant();
    await request(app)
      .post(`/v1/admin/merchants/${merchant.id}/suspend`)
      .set('Authorization', 'Bearer test-admin-key');
    const res = await request(app)
      .post('/v1/quotes')
      .set('Authorization', `Bearer ${keys.secretKey}`)
      .send({ usdAmount: 10 });
    expect(res.status).toBe(403);
  });

  test('GET /v1/admin/usage returns usage records', async () => {
    const res = await request(app)
      .get('/v1/admin/usage')
      .set('Authorization', 'Bearer test-admin-key');
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.usage)).toBe(true);
  });
});

// ── Error envelope consistency ────────────────────────────────────────────────

describe('Error envelope format', () => {
  test('all errors have error.code and error.message', async () => {
    const res = await request(app).get('/v1/nonexistent');
    expect(res.status).toBe(404);
    expect(res.body.error).toBeDefined();
    expect(typeof res.body.error.code).toBe('string');
    expect(typeof res.body.error.message).toBe('string');
  });
});
