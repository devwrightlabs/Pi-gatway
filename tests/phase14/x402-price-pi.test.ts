import express from 'express';
import request from 'supertest';
import path from 'path';
import { execFileSync } from 'child_process';
import { getDb } from '../../src/db';
import { setupTestDb, teardownTestDb } from '../helpers/setup';
import { createTestMerchant, createMockPriceProvider } from '../helpers/factories';
import { createApp } from '../../src/api/app';
import type { Express } from 'express';
import type { PipegX402Config } from '../../packages/pipeg-x402/src/index';
import type { PipegX402Options } from '../../src/middleware/x402';

type Standalone = typeof import('../../packages/pipeg-x402/src/index').pipegX402;
type Internal = typeof import('../../src/middleware/x402').pipegX402;

let app: Express;
let merchantId: string;
let secretKey: string;
let warn: jest.SpyInstance;
let standalone: Standalone;
let internal: Internal;
let quoteRequests: unknown[];

beforeEach(() => {
  setupTestDb();
  createMockPriceProvider(1.5);
  app = createApp();
  const created = createTestMerchant();
  merchantId = created.merchant.id;
  secretKey = created.keys.secretKey;
  warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.isolateModules(() => {
    standalone = (require('../../packages/pipeg-x402/src/index') as typeof import('../../packages/pipeg-x402/src/index')).pipegX402;
  });
  // Load the internal middleware directly so it uses the same database module.
  internal = (require('../../src/middleware/x402') as typeof import('../../src/middleware/x402')).pipegX402;
  quoteRequests = [];
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as unknown : {};
    if (url.pathname === '/v1/quotes') quoteRequests.push(body);
    const headers = init?.headers as Record<string, string>;
    const res = await request(app).post(url.pathname).set(headers).send(body as object);
    return new Response(JSON.stringify(res.body), { status: res.status });
  });
});

afterEach(() => {
  jest.restoreAllMocks();
  teardownTestDb();
});

async function callStandalone(config: Omit<PipegX402Config, 'secretKey'>, middleware?: ReturnType<Standalone>) {
  const mw = middleware ?? standalone({ secretKey, ...config });
  let status = 0;
  let body: unknown;
  const headers: Record<string, string> = {};
  await mw(
    { headers: {} },
    {
      setHeader(name, value) { headers[name] = value; },
      status(code) {
        status = code;
        return { json(value: unknown) { body = value; } };
      },
    },
    () => { throw new Error('Unexpected next call'); },
  );
  return { status, body: body as { paymentRequired?: { amountPi: number; chargeId: string } }, headers };
}

async function callInternal(config: Omit<PipegX402Options, 'merchantId'>) {
  const local = express();
  local.get('/paid', internal({ merchantId, ...config }), (_req, res) => { res.json({ ok: true }); });
  return request(local).get('/paid');
}

function warnings(): unknown[][] {
  return warn.mock.calls.filter((args) => String(args[0]).includes('priceUsd is deprecated'));
}

describe('standalone x402 SDK pricing', () => {
  test('pricePi creates a quote and charge for the exact Pi amount', async () => {
    const res = await callStandalone({ pricePi: 3.25 });
    expect(res.status).toBe(402);
    expect(quoteRequests).toEqual([{ piAmount: 3.25 }]);
    expect(res.body.paymentRequired?.amountPi).toBe(3.25);
    expect(JSON.parse(res.headers['X-Payment-Required'] ?? '{}')).toMatchObject({ amountPi: 3.25 });
    const charge = getDb().prepare('SELECT pi_amount_quoted FROM charges WHERE id=?')
      .get(res.body.paymentRequired?.chargeId) as { pi_amount_quoted: number };
    expect(charge.pi_amount_quoted).toBe(3.25);
    expect(warnings()).toHaveLength(0);
  });

  test('priceUsd alias still works and warns once per process', async () => {
    const first = standalone({ secretKey, priceUsd: 0.25 });
    const res = await callStandalone({ priceUsd: 0.25 }, first);
    expect(res.status).toBe(402);
    expect(quoteRequests).toEqual([{ usdAmount: 0.25 }]);
    expect(res.body.paymentRequired?.amountPi).toBeGreaterThan(0);
    await callStandalone({ priceUsd: 0.25 }, first);
    await callStandalone({ priceUsd: 0.5 });
    expect(warnings()).toHaveLength(1);
  });

  test('pricePi wins when both prices are given', async () => {
    const res = await callStandalone({ pricePi: 2, priceUsd: 10 });
    expect(res.status).toBe(402);
    expect(quoteRequests).toEqual([{ piAmount: 2 }]);
    expect(res.body.paymentRequired?.amountPi).toBe(2);
    expect(warnings()).toHaveLength(0);
  });

  test('rejects invalid or missing prices', () => {
    expect(() => standalone({ secretKey })).toThrow('pricePi is required');
    for (const pricePi of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 0.00000001]) {
      expect(() => standalone({ secretKey, pricePi })).toThrow('pricePi must be');
    }
  });

  test('does not create a charge if the gateway returns a different Pi amount', async () => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ quoteId: 'q1', piAmount: 4, expiresAt: 123 }), { status: 201 }),
    );
    const res = await callStandalone({ pricePi: 3 });
    expect(res.status).toBe(503);
  });
});

describe('Node x402 middleware pricing', () => {
  test('pricePi creates an exact Pi charge', async () => {
    const res = await callInternal({ pricePi: 1.2345678 });
    expect(res.status).toBe(402);
    expect(res.body.paymentRequired.amountPi).toBe(1.2345678);
    const charge = getDb().prepare('SELECT pi_amount_quoted FROM charges WHERE id=?')
      .get(res.body.paymentRequired.chargeId) as { pi_amount_quoted: number };
    expect(charge.pi_amount_quoted).toBe(1.2345678);
    expect(warnings()).toHaveLength(0);
  });

  test('legacy alias warning is emitted once across middleware instances', async () => {
    let fresh: Internal | undefined;
    jest.isolateModules(() => {
      const dbModule = require('../../src/db') as typeof import('../../src/db');
      dbModule.injectDb(getDb());
      fresh = (require('../../src/middleware/x402') as typeof import('../../src/middleware/x402')).pipegX402;
    });
    if (!fresh) throw new Error('Middleware did not load');
    internal = fresh;
    const first = await callInternal({ priceUsd: 0.25 });
    const second = await callInternal({ priceUsd: 0.5 });
    expect(first.status).toBe(402);
    expect(second.status).toBe(402);
    expect(first.body.paymentRequired.amountPi).toBeGreaterThan(0);
    expect(warnings()).toHaveLength(1);
  });

  test('pricePi wins when both prices are given', async () => {
    const res = await callInternal({ pricePi: 4.5, priceUsd: 10 });
    expect(res.status).toBe(402);
    expect(res.body.paymentRequired.amountPi).toBe(4.5);
    expect(warnings()).toHaveLength(0);
  });
});


describe('native Pi quotes', () => {
  test('Node rejects invalid and combined quote inputs', async () => {
    for (const body of [
      { piAmount: 0 }, { piAmount: -1 }, { piAmount: '1' },
      { piAmount: 1000001 }, { piAmount: 0.00000001 },
      { piAmount: 1, usdAmount: 1 },
    ]) {
      const res = await request(app).post('/v1/quotes').set('Authorization', 'Bearer ' + secretKey).send(body);
      expect([400, 422]).toContain(res.status);
    }
    const count = getDb().prepare('SELECT COUNT(*) AS c FROM quotes').get() as { c: number };
    expect(count.c).toBe(0);
  });

  test('Worker creates an exact Pi quote and charge and preserves legacy quotes', () => {
    const root = path.resolve(__dirname, '../..');
    const raw = execFileSync(process.execPath, [path.join(root, 'tests/helpers/worker-price-pi-harness.mjs')], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const w = JSON.parse(raw.trim().split('\n').pop() as string) as {
      quote: { status: number; data: { piAmount: number; buffer: number } };
      charge: { status: number; data: { piAmountQuoted: number } };
      stored: { pi_amount: number; buffer: number };
      invalid: number[];
      conflict: number;
      legacy: { status: number; data: { piAmount: number } };
    };
    expect(w.quote.status).toBe(201);
    expect(w.quote.data).toMatchObject({ piAmount: 3.25, buffer: 0 });
    expect(w.stored).toEqual({ pi_amount: 3.25, buffer: 0 });
    expect(w.charge.status).toBe(201);
    expect(w.charge.data.piAmountQuoted).toBe(3.25);
    expect(w.invalid).toEqual([422, 422, 422, 422, 422, 422]);
    expect(w.conflict).toBe(422);
    expect(w.legacy.status).toBe(201);
    expect(w.legacy.data.piAmount).toBeGreaterThan(0);
  });
});
