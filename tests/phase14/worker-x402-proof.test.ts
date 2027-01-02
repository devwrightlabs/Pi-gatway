import path from 'path';
import { getDb } from '../../src/db';
import { execFileSync } from 'child_process';
import request from 'supertest';
import { setupTestDb, teardownTestDb } from '../helpers/setup';
import { createTestMerchant, createMockPriceProvider } from '../helpers/factories';
import { createApp } from '../../src/api/app';
import { pipegX402 } from '../../packages/pipeg-x402/src/index';

function expectPiOnly(value: unknown): void {
  if (Array.isArray(value)) {
    value.forEach(expectPiOnly);
  } else if (value !== null && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      expect(key).not.toMatch(/usd|dollar|currency/i);
      expectPiOnly(child);
    }
  } else if (typeof value === 'string') {
    expect(value).not.toMatch(/usd|\$/i);
  }
}

interface Result {
  status: number;
  data: {
    ok?: boolean;
    protocol?: string;
    chargeId?: string;
    error?: { code: string };
    paymentRequired?: { chargeId: string; amountPi?: number };
  };
  settled: string | null;
  headers: Record<string, string>;
  lookups: string[];
}

interface WorkerResults {
  none: Result;
  chargeId: string;
  pending: Result;
  unknown: Result;
  beforeSettledCount: number;
  valid: Result;
  afterSettledCount: number;
  otherMerchant: Result;
  noEntitlement: Result;
}

let w: WorkerResults;

beforeAll(() => {
  const root = path.resolve(__dirname, '../..');
  const raw = execFileSync(process.execPath, [path.join(root, 'tests/helpers/worker-x402-harness.mjs')], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  w = JSON.parse(raw.trim().split('\n').pop() as string) as WorkerResults;
});

describe('Worker GET /v1/x402/demo', () => {
  test('returns 402 and a payment challenge when no proof is sent', () => {
    expect(w.none.status).toBe(402);
    expect(w.none.data.error?.code).toBe('PAYMENT_REQUIRED');
    expect(w.chargeId).toBeTruthy();
    expect(w.none.settled).toBeNull();
    expect(w.none.lookups).toEqual([]);
  });

  test('unlocks the resource when X-Payment-Proof identifies a settled charge', () => {
    expect(w.valid.status).toBe(200);
    expect(w.valid.settled).toBe('true');
    expect(w.valid.data).toMatchObject({ ok: true, protocol: 'PiPeg-x402', chargeId: w.chargeId });
    expect(w.valid.lookups).toEqual([w.chargeId]);
    expect(w.afterSettledCount).toBe(w.beforeSettledCount);
  });

  test('checks and rejects pending, unknown, unentitled, and other merchants\' proofs', () => {
    const cases: Array<[Result, string]> = [
      [w.pending, w.chargeId],
      [w.unknown, 'unknown-proof'],
      [w.noEntitlement, w.chargeId],
      [w.otherMerchant, w.chargeId],
    ];
    for (const [result, proof] of cases) {
      expect(result.status).toBe(402);
      expect(result.data.error?.code).toBe('PAYMENT_REQUIRED');
      expect(result.settled).toBeNull();
      expect(result.lookups).toEqual([proof]);
    }
  });

  test('200 and 402 responses contain only Pi pricing in bodies and headers', () => {
    const cases = [
      [w.valid, 200],
      [w.none, 402],
      [w.pending, 402],
      [w.unknown, 402],
      [w.noEntitlement, 402],
      [w.otherMerchant, 402],
    ] as const;
    for (const [result, status] of cases) {
      expect(result.status).toBe(status);
      expectPiOnly(result.data);
      if (status === 402) {
        const header: unknown = JSON.parse(result.headers['x-payment-required'] ?? 'null');
        expect(header).toEqual(result.data.paymentRequired);
        expectPiOnly(header);
        expect(result.data.paymentRequired?.amountPi).toBeGreaterThan(0);
      }
      for (const [name, value] of Object.entries(result.headers)) {
        expect(name).not.toMatch(/usd/i);
        // CORS response policies list supported request fields; payment payloads are checked above.
        if (!name.startsWith('access-control-')) expectPiOnly(value === result.headers['x-payment-required'] ? JSON.parse(value) : value);
      }
    }
    expect(Object.keys(w.valid.data).sort()).toEqual(['chargeId', 'message', 'ok', 'protocol']);
  });
});

function simplify(headers: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() === 'x-payment-required' && typeof value === 'string') {
      out[name] = JSON.parse(value) as unknown;
    } else if (!name.toLowerCase().startsWith('access-control-')) {
      out[name] = value;
    }
  }
  return out;
}

describe('Node x402 responses', () => {
  beforeEach(() => {
    setupTestDb();
    createMockPriceProvider(1.5);
  });
  afterEach(() => {
    jest.restoreAllMocks();
    teardownTestDb();
  });

  test('Express returns Pi-only 402 challenges and 200 settlement responses', async () => {
    const app = createApp();
    const { keys } = createTestMerchant();
    const authorization = 'Bearer ' + keys.secretKey;

    const none = await request(app).get('/v1/x402/demo').set('Authorization', authorization);
    expect(none.status).toBe(402);
    const chargeId = none.body.paymentRequired.chargeId as string;
    expect(none.body.paymentRequired.amountPi).toBeGreaterThan(0);

    const pending = await request(app).get('/v1/x402/demo').set('Authorization', authorization).set('X-Payment-Proof', chargeId);
    expect(pending.status).toBe(402);

    getDb().prepare("UPDATE charges SET status='completed', entitlement_granted=1, pi_amount_paid=pi_amount_quoted WHERE id=?").run(chargeId);
    const settled = await request(app).get('/v1/x402/demo').set('Authorization', authorization).set('X-Payment-Proof', chargeId);
    expect(settled.status).toBe(200);

    for (const res of [none, pending, settled]) {
      expectPiOnly(res.body);
      expectPiOnly(simplify(res.headers));
    }
  });

  test('standalone x402 middleware keeps its deprecated priceUsd input and returns a Pi-only challenge', async () => {
    const fetchMock = jest.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ quoteId: 'q1', piAmount: 0.5, expiresAt: 123 }), { status: 201 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'c1' }), { status: 201 }));
    const headers: Record<string, string> = {};
    let statusCode = 0;
    let body: unknown;
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const middleware = pipegX402({ secretKey: 'sk_test_example', priceUsd: 0.25 });
    await middleware(
      { headers: {} },
      {
        setHeader(name, value) { headers[name] = value; },
        status(code) {
          statusCode = code;
          return { json(value: unknown) { body = value; } };
        },
      },
      () => { throw new Error('Unexpected success without payment'); },
    );
    expect(statusCode).toBe(402);
    expect(warn).toHaveBeenCalledWith('[PegPay x402] priceUsd is deprecated; use pricePi instead.');
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({ usdAmount: 0.25 });
    expect(body).toMatchObject({ paymentRequired: { amountPi: 0.5, chargeId: 'c1' } });
    expectPiOnly(body);
    expectPiOnly(simplify(headers));
  });
});
