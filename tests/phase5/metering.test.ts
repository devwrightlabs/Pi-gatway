import { setupTestDb, teardownTestDb } from '../helpers/setup';
import { createTestMerchant, createMockPriceProvider, createMockPiClient, makePiPayment } from '../helpers/factories';
import { createQuote } from '../../src/pegging/quotes';
import { createCharge, approveCharge, completeCharge } from '../../src/payment/service';
import { getCurrentUsage, listUsageRecords, listAllUsage, closeCycle } from '../../src/metering/service';

beforeEach(() => {
  setupTestDb();
});
afterEach(() => {
  teardownTestDb();
});

async function runFullCharge(merchantId: string, usdAmount = 10) {
  const piClient = createMockPiClient();
  const q = await createQuote({ merchantId, usdAmount });
  const paymentId = `pay-${Date.now()}-${Math.random()}`;
  piClient.seedPayment(makePiPayment(paymentId, q.piAmount));
  const charge = await createCharge({
    merchantId,
    quoteId: q.id,
    idempotencyKey: `k-${Date.now()}-${Math.random()}`,
  });
  piClient.seedPayment(makePiPayment(paymentId, q.piAmount));
  await approveCharge({ chargeId: charge.id, merchantId, piPaymentId: paymentId });
  piClient.seedPayment(makePiPayment(paymentId, q.piAmount));
  return completeCharge({
    chargeId: charge.id,
    merchantId,
    piPaymentId: paymentId,
    txid: `tx-${Date.now()}`,
    paidPiAmount: q.piAmount,
  });
}

describe('Metering — charge recording', () => {
  test('records usage after completed charge', async () => {
    const { merchant } = createTestMerchant();
    createMockPriceProvider(1.5);

    await runFullCharge(merchant.id, 10);
    // Give async meter time to run
    await new Promise((r) => setTimeout(r, 50));

    const usage = getCurrentUsage(merchant.id);
    expect(usage).not.toBeNull();
    expect(usage!.chargeCount).toBe(1);
    expect(usage!.volumeUsd).toBeCloseTo(10, 5);
    expect(usage!.volumePi).toBeGreaterThan(0);
  });

  test('accumulates multiple charges', async () => {
    const { merchant } = createTestMerchant();
    createMockPriceProvider(1.5);

    await runFullCharge(merchant.id, 10);
    await runFullCharge(merchant.id, 20);
    await new Promise((r) => setTimeout(r, 100));

    const usage = getCurrentUsage(merchant.id);
    expect(usage!.chargeCount).toBe(2);
    expect(usage!.volumeUsd).toBeCloseTo(30, 5);
  });

  test('calculates percentage fee correctly (default 1%)', async () => {
    const { merchant } = createTestMerchant({ feeModel: 'percentage', feeRate: 0.01 });
    createMockPriceProvider(1.5);

    await runFullCharge(merchant.id, 100);
    await new Promise((r) => setTimeout(r, 50));

    const usage = getCurrentUsage(merchant.id);
    expect(usage!.feeUsd).toBeCloseTo(1.0, 5); // 1% of $100
  });

  test('merchant isolation — each merchant has own usage', async () => {
    const { merchant: m1 } = createTestMerchant({ name: 'M1', piPayeeUsername: 'pm1' });
    const { merchant: m2 } = createTestMerchant({ name: 'M2', piPayeeUsername: 'pm2' });
    createMockPriceProvider(1.5);

    await runFullCharge(m1.id, 50);
    await new Promise((r) => setTimeout(r, 50));

    const u1 = getCurrentUsage(m1.id);
    const u2 = getCurrentUsage(m2.id);

    expect(u1!.chargeCount).toBe(1);
    expect(u2).toBeNull(); // m2 has no charges
  });
});

describe('listUsageRecords', () => {
  test('returns all records for a merchant', async () => {
    const { merchant } = createTestMerchant();
    createMockPriceProvider(1.5);
    await runFullCharge(merchant.id, 10);
    await new Promise((r) => setTimeout(r, 50));

    const records = listUsageRecords(merchant.id);
    expect(records.length).toBeGreaterThanOrEqual(1);
  });
});

describe('listAllUsage', () => {
  test('returns current cycle for all merchants', async () => {
    const { merchant: m1 } = createTestMerchant({ name: 'AM1', piPayeeUsername: 'am1' });
    const { merchant: m2 } = createTestMerchant({ name: 'AM2', piPayeeUsername: 'am2' });
    createMockPriceProvider(1.5);

    await runFullCharge(m1.id, 25);
    await runFullCharge(m2.id, 75);
    await new Promise((r) => setTimeout(r, 100));

    const all = listAllUsage();
    const ids = all.map((u) => u.merchantId);
    expect(ids).toContain(m1.id);
    expect(ids).toContain(m2.id);
  });
});

describe('closeCycle', () => {
  test('closes open cycle and marks as invoiced', async () => {
    const { merchant } = createTestMerchant();
    createMockPriceProvider(1.5);
    await runFullCharge(merchant.id, 10);
    await new Promise((r) => setTimeout(r, 50));

    const closed = closeCycle(merchant.id);
    expect(closed?.status).toBe('invoiced');
  });
});
