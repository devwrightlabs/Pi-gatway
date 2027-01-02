import path from 'path';
import { execFileSync } from 'child_process';
import request from 'supertest';
import { createApp } from '../../src/api/app';
import { getDb, resetDb } from '../../src/db';
import { createSession } from '../../src/auth/session-store';
import { createMerchant } from '../../src/merchants/service';
import { setPriceService, resetPriceService, PriceService } from '../../src/price/service';
import { MockPriceProvider } from '../../src/price/mock';

interface Preview {
  basePi: number;
  bufferPercent: number;
  bufferPi: number;
  networkFeePi: number;
  totalPi: number;
}
interface PublicPos {
  status: number;
  data: { pos: { piAmount: number; quotePreview?: Preview } };
}

const stroops = (n: number) => Math.round(n * 10_000_000);

function expectReconciled(res: PublicPos) {
  expect(res.status).toBe(200);
  const qp = res.data.pos.quotePreview;
  expect(qp).toBeDefined();
  const p = qp as Preview;
  expect(Object.keys(p).sort()).toEqual(['basePi', 'bufferPercent', 'bufferPi', 'networkFeePi', 'totalPi']);
  expect(p.networkFeePi).toBe(0.01);
  expect(p.bufferPercent).toBeGreaterThan(0);
  expect(p.basePi).toBeGreaterThan(0);
  expect(p.bufferPi).toBeGreaterThan(0);
  // Display-only fields add up to the charged (stored) total exactly, and totalPi is that charged amount.
  expect(p.totalPi).toBe(res.data.pos.piAmount);
  expect(stroops(p.basePi) + stroops(p.bufferPi)).toBe(stroops(res.data.pos.piAmount));
}

describe('QA Jan 2 #3: public POS fee breakdown on the Worker', () => {
  let w: { created: { status: number; piAmount: number }; posBranch: PublicPos; chargeBranch: PublicPos; storedPi: number };
  beforeAll(() => {
    const root = path.resolve(__dirname, '../..');
    const raw = execFileSync(process.execPath, [path.join(root, 'tests/helpers/worker-pos-breakdown-harness.mjs')], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    w = JSON.parse(raw.trim().split('\n').pop() as string);
  });

  test('Worker POS branch returns basePi, bufferPi and networkFeePi that add up to the charged amount', () => {
    expect(w.created.status).toBe(201);
    expectReconciled(w.posBranch);
    expect(w.posBranch.data.pos.piAmount).toBe(w.storedPi);
    expect(w.created.piAmount).toBe(w.storedPi);
  });

  test('Worker charge fallback branch returns the same breakdown that adds up to the charged amount', () => {
    expectReconciled(w.chargeBranch);
    expect(w.chargeBranch.data.pos.quotePreview).toEqual(w.posBranch.data.pos.quotePreview);
  });
});

describe('QA Jan 2 #3: public POS fee breakdown on Express', () => {
  const app = createApp();
  let token = '';
  beforeEach(() => {
    resetDb();
    resetPriceService();
    setPriceService(new PriceService(new MockPriceProvider()));
    const created = createMerchant({ name: 'POS Shop', piPayeeUsername: 'posshop' });
    token = createSession('pi-uid-pos', 'posshop', created.merchant.id, 'free').id;
  });

  async function createPos() {
    const pos = await request(app)
      .post('/v1/dashboard/pos/charges')
      .set('Authorization', 'Bearer ' + token)
      .send({ usdAmount: 12.37, note: 'Latte', mode: 'test' });
    expect(pos.status).toBe(201);
    return pos.body.posCharge as { id: string; chargeId: string; piAmount: number };
  }

  test('Express POS branch returns the breakdown and does not change the charged amount', async () => {
    const pos = await createPos();
    const res = await request(app).get('/v1/public/pos/' + pos.id);
    expectReconciled({ status: res.status, data: res.body });
    expect(res.body.pos.piAmount).toBe(pos.piAmount);
    const stored = getDb().prepare('SELECT pi_amount FROM pos_charges WHERE id = ?').get(pos.id) as { pi_amount: number };
    expect(stored.pi_amount).toBe(pos.piAmount);
  });

  test('Express charge fallback branch returns the breakdown that adds up to the charged amount', async () => {
    const pos = await createPos();
    getDb().prepare('DELETE FROM pos_charges WHERE id = ?').run(pos.id);
    const res = await request(app).get('/v1/public/pos/' + pos.chargeId);
    expectReconciled({ status: res.status, data: res.body });
    expect(res.body.pos.piAmount).toBe(pos.piAmount);
  });
});

describe('CTO follow-up: POS receipt item titles', () => {
  test('Worker returns the merchant note, or Counter order when the POS charge has no note', () => {
    const root = path.resolve(__dirname, '../..');
    const raw = execFileSync(process.execPath, [path.join(root, 'tests/helpers/worker-pos-breakdown-harness.mjs')], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const result = JSON.parse(raw.trim().split('\n').pop() as string) as { receiptTitles: Record<string, unknown> };
    expect(result.receiptTitles).toEqual({
      withNote: { status: 200, itemTitle: 'Latte', productRef: 'pos' },
      withoutNote: { status: 200, itemTitle: 'Counter order', productRef: 'pos' },
      blankNote: { status: 200, itemTitle: 'Counter order', productRef: 'pos' },
      nonPos: { status: 200, itemTitle: 'Tea', productRef: 'Tea' },
    });
  });

  test('Express returns the merchant note, or Counter order when the POS charge has no note', async () => {
    const app = createApp();
    resetDb();
    resetPriceService();
    setPriceService(new PriceService(new MockPriceProvider()));
    const created = createMerchant({ name: 'POS Shop', piPayeeUsername: 'posshop' });
    const token = createSession('pi-uid-pos', 'posshop', created.merchant.id, 'free').id;
    for (const [note, expected] of [['Latte', 'Latte'], [undefined, 'Counter order'], ['   ', 'Counter order']] as const) {
      const pos = await request(app)
        .post('/v1/dashboard/pos/charges')
        .set('Authorization', 'Bearer ' + token)
        .send({ usdAmount: 3.2, note, mode: 'test' });
      expect(pos.status).toBe(201);
      const id = pos.body.posCharge.chargeId as string;
      if (note === '   ') {
        getDb().prepare('UPDATE charges SET metadata = ? WHERE id = ?').run(JSON.stringify({ note }), id);
      }
      const res = await request(app).get('/v1/public/receipts/' + id);
      expect(res.status).toBe(200);
      expect(res.body.receipt.itemTitle).toBe(expected);
      expect(res.body.receipt.productRef).toBe('pos');
    }
  });
});
