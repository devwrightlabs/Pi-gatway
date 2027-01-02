import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import request from 'supertest';
import { createApp } from '../../src/api/app';
import { setupTestDb, teardownTestDb } from '../helpers/setup';
import { createMockPiClient, createMockPriceProvider, createTestMerchant, makePiPayment } from '../helpers/factories';
import type { MockPiClient } from '../../src/payment/pi-client';
import { resetConfig } from '../../src/config';
import type { Db } from '../../src/db';

interface Case {
  name: string;
  plan: 'pro' | 'studio';
  quote: 'missing' | 'none' | 'own' | 'fallback' | 'other';
  usd: number | null;
  paid: number;
  status: number;
  code: string | null;
  tier: 'pro' | 'studio' | null;
}
interface Result {
  status: number;
  code: string | null;
  message: string | null;
  newTier: string | null;
  merchantTier: string;
  completed: boolean;
}
const root = path.resolve(__dirname, '../..');
const cases = JSON.parse(fs.readFileSync(path.join(root, 'tests/helpers/tier-verification-cases.json'), 'utf8')) as Case[];

function assertResult(c: Case, r: Result): void {
  expect({ status: r.status, code: r.code, newTier: r.newTier, merchantTier: r.merchantTier, completed: r.completed })
    .toEqual({ status: c.status, code: c.code, newTier: c.tier, merchantTier: c.tier ?? 'free', completed: c.status === 200 });
  if (c.status !== 200) {
    expect(typeof r.message).toBe('string');
    expect((r.message ?? '').length).toBeGreaterThan(0);
    expect(r.message).not.toMatch(/[$π]/);
    expect(r.message).not.toContain('USD');
  }
}

describe('Express tier upgrade verification', () => {
  let db: Db;
  let app: ReturnType<typeof createApp>;
  let piClient: MockPiClient;

  beforeEach(() => {
    db = setupTestDb();
    createMockPriceProvider(1.5);
    piClient = createMockPiClient();
    app = createApp();
  });
  afterEach(() => {
    process.env['NODE_ENV'] = 'test';
    resetConfig();
    teardownTestDb();
  });

  it.each(cases)('$name', async (c) => {
    const signup = await request(app).post('/v1/auth/signin').send({ accessToken: 'mock_tier_wording_shop' }).expect(200);
    const session = db.prepare('SELECT merchant_id, pi_uid FROM pi_sessions ORDER BY created_at DESC LIMIT 1').get() as { merchant_id: string; pi_uid: string };
    expect(session.merchant_id).toBeTruthy();
    const now = Date.now();
    const quoteId = 'tier-wording-quote';
    if (c.usd !== null) {
      let merchantId = session.merchant_id;
      if (c.quote === 'other') {
        merchantId = createTestMerchant({ name: 'Other Shop' }).merchant.id;
      }
      db.prepare('INSERT INTO quotes (id, merchant_id, usd_amount, pi_amount, pi_usd_rate, buffer, source, expires_at, created_at) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(quoteId, merchantId, c.usd, 30, 1.5, 0, 'test', now + 3600000, now);
    }
    const metadata: Record<string, unknown> = {
      type: c.plan === 'studio' ? 'pipeg_studio_upgrade' : 'pipeg_pro_upgrade',
      plan: c.plan,
      currency: 'PI',
    };
    if (c.quote === 'missing') metadata['quoteId'] = 'missing';
    else if (c.quote === 'own' || c.quote === 'other') metadata['quoteId'] = quoteId;
    const id = 'tier_wording_payment';
    piClient.seedPayment(makePiPayment(id, c.paid, { user_uid: session.pi_uid, metadata }));

    process.env['NODE_ENV'] = 'production';
    resetConfig();
    let res: request.Response;
    try {
      res = await request(app).post('/v1/dashboard/upgrade/confirm')
        .set('Authorization', 'Bearer ' + signup.body.sessionToken)
        .send({ piPaymentId: id, txid: 'tx_' + id, plan: c.plan });
    } finally {
      process.env['NODE_ENV'] = 'test';
      resetConfig();
    }
    const merchant = db.prepare('SELECT subscription_tier FROM merchants WHERE id = ?').get(session.merchant_id) as { subscription_tier: string | null };
    const payment = await piClient.getPayment(id);
    assertResult(c, {
      status: res.status,
      code: res.body?.error?.code ?? null,
      message: res.body?.error?.message ?? null,
      newTier: res.body?.newTier ?? null,
      merchantTier: merchant.subscription_tier ?? 'free',
      completed: payment.status.developer_completed,
    });
  });
});

describe('Worker tier upgrade verification', () => {
  let results: Result[] = [];
  beforeAll(() => {
    const raw = execFileSync(process.execPath, ['--no-warnings', path.join(root, 'tests/helpers/worker-tier-verification-harness.mjs')], {
      cwd: root, encoding: 'utf8',
    });
    results = JSON.parse(raw.trim().split('\n').pop() as string) as Result[];
    expect(results).toHaveLength(cases.length);
  });
  it.each(cases.map((c, i) => ({ ...c, index: i })))('$name', (c) => {
    assertResult(c, results[c.index]);
  });
});
