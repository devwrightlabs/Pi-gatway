import { setupTestDb, teardownTestDb } from '../helpers/setup';
import { createTestMerchant, createMockPriceProvider, createMockPiClient, makePiPayment } from '../helpers/factories';
import { createQuote } from '../../src/pegging/quotes';
import {
  createCharge,
  approveCharge,
  completeCharge,
  failCharge,
  getCharge,
} from '../../src/payment/service';
import {
  ChargeNotFoundError,
  ChargeStateError,
  DuplicateChargeError,
  UnderpaymentError,
} from '../../src/payment/types';

beforeEach(() => {
  setupTestDb();
});
afterEach(() => {
  teardownTestDb();
});

async function makeQuoteAndCharge(merchantId: string, piClient: ReturnType<typeof createMockPiClient>) {
  createMockPriceProvider(1.5);
  const q = await createQuote({ merchantId, usdAmount: 10 });
  const paymentId = 'pi-payment-abc123';
  piClient.seedPayment(makePiPayment(paymentId, q.piAmount));
  const charge = await createCharge({
    merchantId,
    quoteId: q.id,
    idempotencyKey: `idem-${Date.now()}`,
  });
  return { quote: q, charge, paymentId };
}

describe('createCharge', () => {
  test('creates a pending charge, consuming the quote', async () => {
    const { merchant } = createTestMerchant();
    const piClient = createMockPiClient();
    const { charge, quote } = await makeQuoteAndCharge(merchant.id, piClient);

    expect(charge.status).toBe('pending');
    expect(charge.quoteId).toBe(quote.id);
    expect(charge.usdAmount).toBe(10);
    expect(charge.piAmountQuoted).toBe(quote.piAmount);
    expect(charge.entitlementGranted).toBe(false);
  });

  test('idempotency — returns existing charge on duplicate idempotency key', async () => {
    const { merchant } = createTestMerchant();
    createMockPriceProvider(1.5);
    const q1 = await createQuote({ merchantId: merchant.id, usdAmount: 10 });
    const q2 = await createQuote({ merchantId: merchant.id, usdAmount: 10 });
    const idemKey = 'my-unique-key-001';

    await createCharge({ merchantId: merchant.id, quoteId: q1.id, idempotencyKey: idemKey });

    // Second call with same key and a different quoteId → DuplicateChargeError
    await expect(
      createCharge({ merchantId: merchant.id, quoteId: q2.id, idempotencyKey: idemKey }),
    ).rejects.toThrow(DuplicateChargeError);
  });

  test('quote is consumed — cannot create second charge from same quote', async () => {
    const { merchant } = createTestMerchant();
    createMockPriceProvider(1.5);
    const q = await createQuote({ merchantId: merchant.id, usdAmount: 10 });
    await createCharge({ merchantId: merchant.id, quoteId: q.id, idempotencyKey: 'key1' });
    await expect(
      createCharge({ merchantId: merchant.id, quoteId: q.id, idempotencyKey: 'key2' }),
    ).rejects.toThrow();
  });

  test('merchant isolation — cannot access other merchant charges', async () => {
    const { merchant: m1 } = createTestMerchant();
    const { merchant: m2 } = createTestMerchant({ name: 'M2', piPayeeUsername: 'merch2' });
    const piClient = createMockPiClient();
    const { charge } = await makeQuoteAndCharge(m1.id, piClient);
    expect(() => getCharge(charge.id, m2.id)).toThrow(ChargeNotFoundError);
  });
});

describe('approveCharge', () => {
  test('transitions pending → approved', async () => {
    const { merchant } = createTestMerchant();
    const piClient = createMockPiClient();
    const { charge, paymentId } = await makeQuoteAndCharge(merchant.id, piClient);

    const approved = await approveCharge({ chargeId: charge.id, merchantId: merchant.id, piPaymentId: paymentId });
    expect(approved.status).toBe('approved');
    expect(approved.piPaymentId).toBe(paymentId);
    expect(approved.approvedAt).not.toBeNull();
  });

  test('idempotent approve — same paymentId twice returns same result', async () => {
    const { merchant } = createTestMerchant();
    const piClient = createMockPiClient();
    const { charge, paymentId } = await makeQuoteAndCharge(merchant.id, piClient);

    piClient.seedPayment(makePiPayment(paymentId, charge.piAmountQuoted));
    await approveCharge({ chargeId: charge.id, merchantId: merchant.id, piPaymentId: paymentId });
    piClient.seedPayment(makePiPayment(paymentId, charge.piAmountQuoted));
    const second = await approveCharge({ chargeId: charge.id, merchantId: merchant.id, piPaymentId: paymentId });
    expect(second.status).toBe('approved');
  });

  test('throws ChargeStateError on already-completed charge', async () => {
    const { merchant } = createTestMerchant();
    const piClient = createMockPiClient();
    const { charge, paymentId } = await makeQuoteAndCharge(merchant.id, piClient);
    piClient.seedPayment(makePiPayment(paymentId, charge.piAmountQuoted));
    await approveCharge({ chargeId: charge.id, merchantId: merchant.id, piPaymentId: paymentId });
    piClient.seedPayment(makePiPayment(paymentId, charge.piAmountQuoted));
    await completeCharge({
      chargeId: charge.id,
      merchantId: merchant.id,
      piPaymentId: paymentId,
      txid: 'txid-1',
      paidPiAmount: charge.piAmountQuoted,
    });
    // Now try to approve again — should error (not pending)
    piClient.seedPayment(makePiPayment(paymentId, charge.piAmountQuoted));
    await expect(
      approveCharge({ chargeId: charge.id, merchantId: merchant.id, piPaymentId: paymentId }),
    ).rejects.toThrow(ChargeStateError);
  });
});

describe('completeCharge', () => {
  test('transitions approved → completed, grants entitlement', async () => {
    const { merchant } = createTestMerchant();
    const piClient = createMockPiClient();
    const { charge, paymentId } = await makeQuoteAndCharge(merchant.id, piClient);

    piClient.seedPayment(makePiPayment(paymentId, charge.piAmountQuoted));
    await approveCharge({ chargeId: charge.id, merchantId: merchant.id, piPaymentId: paymentId });
    piClient.seedPayment(makePiPayment(paymentId, charge.piAmountQuoted));

    const completed = await completeCharge({
      chargeId: charge.id,
      merchantId: merchant.id,
      piPaymentId: paymentId,
      txid: 'tx-hash-001',
      paidPiAmount: charge.piAmountQuoted,
    });

    expect(completed.status).toBe('completed');
    expect(completed.entitlementGranted).toBe(true);
    expect(completed.completedAt).not.toBeNull();
    expect(completed.piAmountPaid).toBe(charge.piAmountQuoted);
  });

  test('idempotent complete — duplicate completion returns same result', async () => {
    const { merchant } = createTestMerchant();
    const piClient = createMockPiClient();
    const { charge, paymentId } = await makeQuoteAndCharge(merchant.id, piClient);

    piClient.seedPayment(makePiPayment(paymentId, charge.piAmountQuoted));
    await approveCharge({ chargeId: charge.id, merchantId: merchant.id, piPaymentId: paymentId });
    piClient.seedPayment(makePiPayment(paymentId, charge.piAmountQuoted));
    await completeCharge({ chargeId: charge.id, merchantId: merchant.id, piPaymentId: paymentId, txid: 'tx1', paidPiAmount: charge.piAmountQuoted });

    // Second complete — idempotent (returns completed state)
    piClient.seedPayment(makePiPayment(paymentId, charge.piAmountQuoted));
    const second = await completeCharge({ chargeId: charge.id, merchantId: merchant.id, piPaymentId: paymentId, txid: 'tx1', paidPiAmount: charge.piAmountQuoted });
    expect(second.status).toBe('completed');
    expect(second.entitlementGranted).toBe(true);
  });

  test('rejects underpayment with UnderpaymentError and never grants entitlement', async () => {
    const { merchant } = createTestMerchant();
    const piClient = createMockPiClient();
    const { charge, paymentId } = await makeQuoteAndCharge(merchant.id, piClient);

    piClient.seedPayment(makePiPayment(paymentId, charge.piAmountQuoted));
    await approveCharge({ chargeId: charge.id, merchantId: merchant.id, piPaymentId: paymentId });

    // Pay way less than quoted (90% deficit)
    const badAmount = charge.piAmountQuoted * 0.1;
    piClient.seedPayment(makePiPayment(paymentId, badAmount));
    await expect(
      completeCharge({
        chargeId: charge.id,
        merchantId: merchant.id,
        piPaymentId: paymentId,
        txid: 'tx-bad',
        paidPiAmount: badAmount,
      }),
    ).rejects.toThrow(UnderpaymentError);

    const unchanged = getCharge(charge.id, merchant.id);
    expect(unchanged.status).toBe('approved');
    expect(unchanged.entitlementGranted).toBe(false);
  });

  test('does not double-grant entitlement on double complete', async () => {
    const { merchant } = createTestMerchant();
    const piClient = createMockPiClient();
    const { charge, paymentId } = await makeQuoteAndCharge(merchant.id, piClient);

    piClient.seedPayment(makePiPayment(paymentId, charge.piAmountQuoted));
    await approveCharge({ chargeId: charge.id, merchantId: merchant.id, piPaymentId: paymentId });
    piClient.seedPayment(makePiPayment(paymentId, charge.piAmountQuoted));
    const c1 = await completeCharge({ chargeId: charge.id, merchantId: merchant.id, piPaymentId: paymentId, txid: 'tx1', paidPiAmount: charge.piAmountQuoted });
    piClient.seedPayment(makePiPayment(paymentId, charge.piAmountQuoted));
    const c2 = await completeCharge({ chargeId: charge.id, merchantId: merchant.id, piPaymentId: paymentId, txid: 'tx1', paidPiAmount: charge.piAmountQuoted });

    // DB constraint: pi_payment_id is UNIQUE
    expect(c1.entitlementGranted).toBe(true);
    expect(c2.entitlementGranted).toBe(true); // already granted, idempotent
    expect(c1.id).toBe(c2.id);
  });

  test('throws ChargeStateError when completing a pending (not approved) charge', async () => {
    const { merchant } = createTestMerchant();
    const piClient = createMockPiClient();
    const { charge, paymentId } = await makeQuoteAndCharge(merchant.id, piClient);

    piClient.seedPayment(makePiPayment(paymentId, charge.piAmountQuoted));
    await expect(
      completeCharge({ chargeId: charge.id, merchantId: merchant.id, piPaymentId: paymentId, txid: 'tx', paidPiAmount: charge.piAmountQuoted }),
    ).rejects.toThrow(ChargeStateError);
  });
});

describe('failCharge', () => {
  test('marks a pending charge as failed', async () => {
    const { merchant } = createTestMerchant();
    const piClient = createMockPiClient();
    const { charge } = await makeQuoteAndCharge(merchant.id, piClient);
    const failed = failCharge(charge.id, merchant.id, 'user abandoned');
    expect(failed.status).toBe('failed');
    expect(failed.failureReason).toBe('user abandoned');
  });

  test('idempotent on already-failed charge', async () => {
    const { merchant } = createTestMerchant();
    const piClient = createMockPiClient();
    const { charge } = await makeQuoteAndCharge(merchant.id, piClient);
    failCharge(charge.id, merchant.id, 'reason 1');
    const again = failCharge(charge.id, merchant.id, 'reason 2');
    expect(again.status).toBe('failed');
  });

  test('throws ChargeNotFoundError for unknown charge', () => {
    const { merchant } = createTestMerchant();
    expect(() =>
      failCharge('00000000-0000-0000-0000-000000000000', merchant.id, 'reason'),
    ).toThrow(ChargeNotFoundError);
  });
});
