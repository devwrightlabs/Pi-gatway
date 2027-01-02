import path from 'path';
import { execFileSync } from 'child_process';
import request from 'supertest';
import { setupTestDb, teardownTestDb } from '../helpers/setup';
import { createTestMerchant, createMockPriceProvider } from '../helpers/factories';
import { createApp } from '../../src/api/app';
import { createCharge, type CreateChargeInput } from '../../src/payment/service';
import { DuplicateChargeError } from '../../src/payment/types';
import { getDb } from '../../src/db';

interface Result {
  status: number;
  data: {
    id: string;
    quoteId: string;
    error?: { code: string; message: string; details?: { existingChargeId: string } };
  };
}

interface WorkerResults {
  quotes: Record<string, string>;
  created: Result;
  retry: Result;
  conflict: Result;
  unknownQuoteConflict: Result;
  secondQuoteStatusAfterConflict: string;
  chargesAfterConflict: number;
  invalid: Record<string, Result>;
  invalidNewKey: Result;
  nonStringConflict: Result;
  numericCreated: Result;
  numericRetry: Result;
  numericStringRetry: Result;
  numericConflict: Result;
  numericConflictQuoteStatus: string;
  retryAfterExpiry: Result;
  newKey: Result;
  otherMerchant: Result;
  charges: Array<{ id: string; merchant_id: string; quote_id: string; idempotency_key: string }>;
}

let w: WorkerResults;

beforeAll(() => {
  const root = path.resolve(__dirname, '../..');
  const raw = execFileSync(process.execPath, [path.join(root, 'tests/helpers/worker-idempotency-harness.mjs')], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  w = JSON.parse(raw.trim().split('\n').pop() as string) as WorkerResults;
});

describe('Worker POST /v1/charges idempotency', () => {
  test('same key and same quote returns 200 with the same charge', () => {
    expect(w.created.status).toBe(201);
    expect(w.retry).toEqual({ status: 200, data: w.created.data });
    expect(w.retryAfterExpiry).toEqual({ status: 200, data: w.created.data });
  });

  test('same key and different quote returns 409 IDEMPOTENCY_CONFLICT with existingChargeId', () => {
    const expected = {
      status: 409,
      data: {
        error: {
          code: 'IDEMPOTENCY_CONFLICT',
          message: `Charge already exists: ${w.created.data.id}`,
          details: { existingChargeId: w.created.data.id },
        },
      },
    };
    expect(w.conflict).toEqual(expected);
    expect(w.unknownQuoteConflict).toEqual(expected);
    expect(w.nonStringConflict).toEqual(expected);
    expect(w.secondQuoteStatusAfterConflict).toBe('pending');
    expect(w.chargesAfterConflict).toBe(1);
  });

  test('existing key with a missing quoteId returns 422 VALIDATION_ERROR', () => {
    expect(Object.keys(w.invalid)).toHaveLength(6);
    for (const result of Object.values(w.invalid)) {
      expect(result).toEqual(w.invalidNewKey);
    }
    expect(w.invalidNewKey).toEqual({
      status: 422,
      data: { error: { code: 'VALIDATION_ERROR', message: 'quoteId is required' } },
    });
  });

  test('numeric quoteId retries return the existing charge and a different numeric quoteId conflicts', () => {
    expect(w.numericCreated.status).toBe(201);
    expect(w.numericCreated.data.quoteId).toBe('12345');
    expect(w.numericRetry).toEqual({ status: 200, data: w.numericCreated.data });
    expect(w.numericStringRetry).toEqual({ status: 200, data: w.numericCreated.data });
    expect(w.numericConflict).toEqual({
      status: 409,
      data: {
        error: {
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'Charge already exists: ' + w.numericCreated.data.id,
          details: { existingChargeId: w.numericCreated.data.id },
        },
      },
    });
    expect(w.numericConflictQuoteStatus).toBe('pending');
  });

  test('a new key creates a charge', () => {
    expect(w.newKey.status).toBe(201);
    expect(w.newKey.data.quoteId).toBe(w.quotes['second']);
    expect(w.newKey.data.id).not.toBe(w.created.data.id);
    expect(w.charges).toContainEqual({
      id: w.newKey.data.id,
      merchant_id: 'm1',
      quote_id: w.quotes['second'],
      idempotency_key: 'key-2',
    });
  });

  test('another merchant can use the same key independently', () => {
    expect(w.otherMerchant.status).toBe(201);
    expect(w.otherMerchant.data.quoteId).toBe(w.quotes['otherMerchant']);
    expect(w.charges).toHaveLength(3);
  });
});

describe('POST /v1/charges idempotency parity with Node', () => {
  beforeEach(() => {
    setupTestDb();
  });
  afterEach(() => {
    teardownTestDb();
  });

  test('Node returns the same conflict envelope and rejects a missing quoteId', async () => {
    const app = createApp();
    const { keys } = createTestMerchant();
    createMockPriceProvider(1.5);
    const authorization = `Bearer ${keys.secretKey}`;

    const quote = async () => {
      const res = await request(app).post('/v1/quotes').set('Authorization', authorization).send({ usdAmount: 10 });
      expect(res.status).toBe(201);
      return res.body.quoteId as string;
    };
    const charge = (key: string, body: Record<string, unknown>) =>
      request(app).post('/v1/charges').set('Authorization', authorization).set('Idempotency-Key', key).send(body);

    const q1 = await quote();
    const q2 = await quote();
    const created = await charge('parity-1', { quoteId: q1 });
    expect(created.status).toBe(201);

    const retry = await charge('parity-1', { quoteId: q1 });
    expect(retry.body.id).toBe(created.body.id);

    const conflict = await charge('parity-1', { quoteId: q2 });
    expect(conflict.status).toBe(w.conflict.status);
    expect(conflict.body).toEqual({
      error: {
        code: w.conflict.data.error?.code,
        message: `Charge already exists: ${created.body.id}`,
        details: { existingChargeId: created.body.id },
      },
    });

    const missing = await charge('parity-1', {});
    expect(missing.status).toBe(422);
    expect(missing.body.error.code).toBe(w.invalid['emptyObject']?.data.error?.code);

    const newKey = await charge('parity-2', { quoteId: q2 });
    expect(newKey.status).toBe(201);
    expect(newKey.body.quoteId).toBe(q2);
  });
  test('Node service treats an equivalent numeric quoteId as a retry', async () => {
    const db = getDb();
    const { merchant } = createTestMerchant();
    const now = Date.now();
    db.prepare("INSERT INTO quotes (id, merchant_id, usd_amount, pi_amount, pi_usd_rate, buffer, source, status, expires_at, created_at) VALUES ('12345', ?, 10, 20.4, 0.5, 0.02, 'median-test', 'pending', ?, ?)")
      .run(merchant.id, now + 60000, now);

    const created = await createCharge({ merchantId: merchant.id, quoteId: '12345', idempotencyKey: 'node-numeric' });
    const retry: CreateChargeInput = { merchantId: merchant.id, quoteId: '12345', idempotencyKey: 'node-numeric' };
    Object.assign(retry, { quoteId: 12345 });
    const repeated = await createCharge(retry);
    expect(repeated.id).toBe(created.id);

    const conflict: CreateChargeInput = { ...retry };
    Object.assign(conflict, { quoteId: 67890 });
    await expect(createCharge(conflict)).rejects.toBeInstanceOf(DuplicateChargeError);
  });
});
