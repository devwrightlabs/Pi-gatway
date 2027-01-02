import path from 'path';
import { execFileSync } from 'child_process';
import request from 'supertest';
import { createApp } from '../../src/api/app';
import { setupTestDb, teardownTestDb } from '../helpers/setup';
import { createMockPiClient, createMockPriceProvider } from '../helpers/factories';
import { PriceService, setPriceService } from '../../src/price/service';
import { MedianPriceProvider } from '../../src/price/median';
import type { Db } from '../../src/db';

const root = path.resolve(__dirname, '../..');
interface Result {
  name?: string; status: number; code: string | null; message: string | null;
  total?: number; count?: number; chargeStatus?: string;
}
type Step = {
  name: string; pending?: boolean; body: Record<string, unknown>;
  status: number; expressCode: string | null; workerCode: string | null;
  total: number; count: number; chargeStatus: string;
};
const steps: Step[] = [
  { name: 'initial over-refund', body: { usdAmount: 25.01 }, status: 422, expressCode: 'INVALID_REFUND_AMOUNT', workerCode: 'REFUND_EXCEEDS_REMAINING', total: 0, count: 0, chargeStatus: 'completed' },
  { name: 'partial refund', body: { usdAmount: 10 }, status: 201, expressCode: null, workerCode: null, total: 10, count: 1, chargeStatus: 'partially_refunded' },
  { name: 'over-refund after partial', body: { usdAmount: 15.01 }, status: 422, expressCode: 'INVALID_REFUND_AMOUNT', workerCode: 'REFUND_EXCEEDS_REMAINING', total: 10, count: 1, chargeStatus: 'partially_refunded' },
  { name: 'invalid refund', body: { usdAmount: 0 }, status: 422, expressCode: 'VALIDATION_ERROR', workerCode: 'INVALID_REFUND_AMOUNT', total: 10, count: 1, chargeStatus: 'partially_refunded' },
  { name: 'exact remaining refund', body: { usdAmount: 15 }, status: 201, expressCode: null, workerCode: null, total: 25, count: 2, chargeStatus: 'refunded' },
  { name: 'refund after full refund', body: { fullRefund: true }, status: 409, expressCode: 'CHARGE_STATE_CONFLICT', workerCode: 'CHARGE_NOT_REFUNDABLE', total: 25, count: 2, chargeStatus: 'refunded' },
  { name: 'pending charge refund', pending: true, body: { usdAmount: 1 }, status: 409, expressCode: 'CHARGE_STATE_CONFLICT', workerCode: 'CHARGE_NOT_REFUNDABLE', total: 25, count: 2, chargeStatus: 'refunded' },
];
function assertMessage(r: Result): void {
  if (r.code !== null) {
    expect(typeof r.message).toBe('string');
    expect((r.message ?? '').length).toBeGreaterThan(0);
    expect(r.message).not.toMatch(/[$π]/);
    expect(r.message).not.toContain('USD');
  } else {
    expect(r.message).toBeNull();
  }
}
function assertRefund(s: Step, r: Result, backend: 'express' | 'worker'): void {
  expect({ status: r.status, code: r.code, total: r.total, count: r.count, chargeStatus: r.chargeStatus }).toEqual({
    status: s.status, code: backend === 'express' ? s.expressCode : s.workerCode,
    total: s.total, count: s.count, chargeStatus: s.chargeStatus,
  });
  if (isOverRefund(s)) {
    expect(r.message).toBe('Refund exceeds the remaining refundable balance of ' + (s.count === 0 ? '37.1234567' : '22.2740737') + ' Pi.');
  }
  assertMessage(r);
}
function isOverRefund(s: Step): boolean {
  return s.name === 'initial over-refund' || s.name === 'over-refund after partial';
}

describe('Express refund and price error wording', () => {
  let db: Db;
  let app: ReturnType<typeof createApp>;
  let secret: string;
  beforeEach(async () => {
    db = setupTestDb();
    createMockPriceProvider(0.5);
    createMockPiClient();
    app = createApp();
    const signup = await request(app).post('/v1/auth/signin').send({ accessToken: 'mock_refund_wording_shop' }).expect(200);
    secret = signup.body.keys.secretKey as string;
    const merchant = signup.body.merchant.id as string;
    const now = Date.now();
    db.prepare('INSERT INTO quotes (id, merchant_id, usd_amount, pi_amount, pi_usd_rate, buffer, source, expires_at, created_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run('rq', merchant, 25, 40, 0.625, 0, 'test', now + 3600000, now);
    for (const [id, status] of [['charge_refund', 'completed'], ['charge_pending', 'pending']]) {
      db.prepare('INSERT INTO charges (id, quote_id, merchant_id, usd_amount, pi_amount_quoted, pi_amount_paid, pi_usd_rate, status, idempotency_key, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
        .run(id, 'rq', merchant, 25, 40, 37.1234567, 0.625, status, id, now);
    }
  });
  afterEach(() => teardownTestDb());
  function result(res: request.Response): Result {
    const sum = db.prepare("SELECT COALESCE(SUM(usd_amount), 0) AS total, COUNT(*) AS count FROM refunds WHERE charge_id='charge_refund'").get() as { total: number; count: number };
    const charge = db.prepare("SELECT status FROM charges WHERE id='charge_refund'").get() as { status: string };
    return {
      status: res.status, code: res.body?.error?.code ?? null, message: res.body?.error?.message ?? null,
      total: Number(sum.total), count: Number(sum.count), chargeStatus: charge.status,
    };
  }
  for (const api of ['secret key', 'dashboard'] as const) {
    it.each(steps.map((s, i) => ({ ...s, index: i })))(api + ': $name', async (s) => {
      let auth = secret;
      let prefix = '/v1/charges/';
      if (api === 'dashboard') {
        const signup = await request(app).post('/v1/auth/signin').send({ accessToken: 'mock_refund_wording_shop' }).expect(200);
        auth = signup.body.sessionToken as string;
        prefix = '/v1/dashboard/charges/';
      }
      let r: Result | undefined;
      for (let i = 0; i <= s.index; i++) {
        const step = steps[i];
        const res = await request(app).post(prefix + (step.pending ? 'charge_pending' : 'charge_refund') + '/refund')
          .set('Authorization', 'Bearer ' + auth).send(step.body);
        r = result(res);
      }
      assertRefund(s, r as Result, 'express');
      if (s.status === 201) {
        const refunds = db.prepare("SELECT usd_amount, pi_amount FROM refunds WHERE charge_id='charge_refund' ORDER BY usd_amount").all();
        expect(refunds).toEqual(s.count === 1 ? [{ usd_amount: 10, pi_amount: 14.849383 }] : [{ usd_amount: 10, pi_amount: 14.849383 }, { usd_amount: 15, pi_amount: 22.274074 }]);
      }
    });
  }
  it('uses the stored quoted Pi when no paid Pi is recorded and ignores failed refunds', async () => {
    db.prepare("UPDATE charges SET pi_amount_paid=NULL, pi_amount_quoted=12.5000000 WHERE id='charge_refund'").run();
    const call = () => request(app).post('/v1/charges/charge_refund/refund')
      .set('Authorization', 'Bearer ' + secret).send({ usdAmount: 26 });
    const first = await call();
    expect(first.status).toBe(422);
    expect(first.body.error).toEqual({ code: 'INVALID_REFUND_AMOUNT', message: 'Refund exceeds the remaining refundable balance of 12.5 Pi.' });

    const charge = db.prepare("SELECT merchant_id FROM charges WHERE id='charge_refund'").get() as { merchant_id: string };
    db.prepare("INSERT INTO refunds (id, charge_id, merchant_id, usd_amount, pi_amount, status, created_at) VALUES ('failed_refund','charge_refund',?,1,0.5,'failed',?)")
      .run(charge.merchant_id, Date.now());
    db.prepare("INSERT INTO refunds (id, charge_id, merchant_id, usd_amount, pi_amount, status, created_at) VALUES ('stored_refund','charge_refund',?,1,0.1234567,'completed',?)")
      .run(charge.merchant_id, Date.now());
    const second = await call();
    expect(second.status).toBe(422);
    expect(second.body.error).toEqual({ code: 'INVALID_REFUND_AMOUNT', message: 'Refund exceeds the remaining refundable balance of 12.3765433 Pi.' });
  });

  it('preserves quote creation and rejection when all price feeds fail', async () => {
    const ok = await request(app).post('/v1/quotes').set('Authorization', 'Bearer ' + secret).send({ usdAmount: 10 });
    expect(ok.status).toBe(201);
    const fail = async (): Promise<never> => { throw new Error('offline'); };
    setPriceService(new PriceService(new MedianPriceProvider([{ name: 'test', fetchRate: fail }], { name: 'fallback', fetchPrice: fail })));
    const before = db.prepare('SELECT COUNT(*) AS count FROM quotes').get();
    const res = await request(app).post('/v1/quotes').set('Authorization', 'Bearer ' + secret).send({ usdAmount: 10 });
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('PRICE_UNAVAILABLE');
    assertMessage({ status: res.status, code: res.body.error.code, message: res.body.error.message });
    expect(db.prepare('SELECT COUNT(*) AS count FROM quotes').get()).toEqual(before);
  });
  it('preserves quote preview validation', async () => {
    const signup = await request(app).post('/v1/auth/signin').send({ accessToken: 'mock_refund_wording_shop' }).expect(200);
    const auth = 'Bearer ' + signup.body.sessionToken;
    const ok = await request(app).get('/v1/dashboard/quote-preview?usd=10').set('Authorization', auth);
    expect(ok.status).toBe(200);
    const res = await request(app).get('/v1/dashboard/quote-preview?usd=0').set('Authorization', auth);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_AMOUNT');
    assertMessage({ status: res.status, code: res.body.error.code, message: res.body.error.message });
  });
});

describe('Worker refund and price error wording', () => {
  let data: { refunds: Result[]; price: Result[]; fallback: Result[] };
  beforeAll(() => {
    const raw = execFileSync(process.execPath, ['--no-warnings', path.join(root, 'tests/helpers/worker-refund-wording-harness.mjs')], { cwd: root, encoding: 'utf8' });
    data = JSON.parse(raw.trim().split('\n').pop() as string);
    expect(data.refunds).toHaveLength(steps.length);
  });
  it.each(steps.map((s, i) => ({ ...s, index: i })))('$name', (s) => {
    expect(data.refunds[s.index].name).toBe(s.name);
    assertRefund(s, data.refunds[s.index], 'worker');
  });
  it('uses the stored quoted Pi when no paid Pi is recorded and ignores failed refunds', () => {
    expect(data.fallback.map(({ status, code, message }) => ({ status, code, message }))).toEqual([
      { status: 422, code: 'REFUND_EXCEEDS_REMAINING', message: 'Refund exceeds the remaining refundable balance of 12.5 Pi.' },
      { status: 422, code: 'REFUND_EXCEEDS_REMAINING', message: 'Refund exceeds the remaining refundable balance of 12.3765433 Pi.' },
    ]);
    data.fallback.forEach(assertMessage);
  });

  const prices: Array<[string, number, string | null]> = [
    ['valid quote preview', 200, null],
    ['invalid quote preview', 400, 'INVALID_AMOUNT'],
    ['live price upgrade quote', 200, null],
    ['missing price upgrade quote', 503, 'PRICE_FEED_UNAVAILABLE'],
    ['missing price dashboard charge', 503, 'PRICE_FEED_UNAVAILABLE'],
  ];
  it.each(prices)('%s', (name, status, code) => {
    const r = data.price.find((p) => p.name === name) as Result;
    expect({ status: r.status, code: r.code }).toEqual({ status, code });
    assertMessage(r);
  });
});
