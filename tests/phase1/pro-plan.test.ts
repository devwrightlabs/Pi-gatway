import request from 'supertest';
import { computePiDenomination } from '../../src/pegging/compute';
import { quoteProPlan, PRO_PLAN_USD_VALUE, PRO_PLAN_FALLBACK_LABEL, PRO_PLAN_SUBTITLE } from '../../src/billing/pro-plan';
import { createApp } from '../../src/api/app';
import { setupTestDb, teardownTestDb } from '../helpers/setup';

describe('Pro plan Pi denomination', () => {
  test('converts $14.99 to Pi with integer stroops and no float division', () => {
    const denom = computePiDenomination(PRO_PLAN_USD_VALUE, 1.5, 0);
    // 14.99 / 1.5 = 9.99333… → ceil to 6dp = 9.993334 → 99933340 stroops
    expect(denom.piAmount).toBe(9.993334);
    expect(denom.stroops).toBe(99933340n);
    const plan = quoteProPlan(1.5, 'mock');
    expect(plan.currency).toBe('PI');
    expect(plan.paidIn).toBe('PI');
    expect(plan.usdValue).toBe(14.99);
    expect(plan.buffer).toBe(0);
    expect(plan.piAmount).toBe(9.993334);
    expect(plan.stroops).toBe('99933340');
    expect(plan.display).toBe('~9.99 Pi / mo');
    expect(plan.subtitle).toBe(PRO_PLAN_SUBTITLE);
  });

  test('keeps the loading fallback when the median feed is unavailable', () => {
    const plan = quoteProPlan(null, null);
    expect(plan.piAmount).toBeNull();
    expect(plan.stroops).toBeNull();
    expect(plan.display).toBe(PRO_PLAN_FALLBACK_LABEL);
    expect(plan.display).not.toContain('/mo USD');
  });
});

describe('POST /v1/dashboard/upgrade bills Pro in Pi', () => {
  beforeAll(() => {
    setupTestDb();
  });
  afterAll(() => {
    teardownTestDb();
  });

  test('creates a Pi quote and payment descriptor using stroops, not a USD charge', async () => {
    const app = createApp();
    const signup = await request(app)
      .post('/v1/auth/signin')
      .send({ accessToken: 'mock_pro_plan_merchant' })
      .expect(200);
    const sessionToken = signup.body.sessionToken as string;
    const res = await request(app)
      .post('/v1/dashboard/upgrade')
      .set('Authorization', `Bearer ${sessionToken}`)
      .expect(200);

    expect(res.body.currency).toBe('PI');
    expect(res.body.usdValue).toBe(14.99);
    expect(res.body.piAmount).toBe(9.993334);
    expect(res.body.stroops).toBe('99933340');
    expect(res.body.quote.buffer).toBe(0);
    expect(res.body.quote.currency).toBe('PI');
    expect(res.body.quote.id).toEqual(expect.any(String));
    expect(res.body.paymentDescriptor.amount).toBe(9.993334);
    expect(res.body.paymentDescriptor.metadata.currency).toBe('PI');
    expect(JSON.stringify(res.body)).not.toContain('$9.99');
    expect(JSON.stringify(res.body)).not.toContain('9.99/mo');

    const pricing = await request(app).get('/v1/pricing').expect(200);
    expect(pricing.body.proPlan.display).toBe('~9.99 Pi / mo');
    expect(pricing.body.proPlan.subtitle).toBe('$14.99 USD value · paid in Pi');
    expect(pricing.body.proPlan.stroops).toBe('99933340');
  });
});
