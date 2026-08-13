import { setupTestDb, teardownTestDb } from '../helpers/setup';
import { createTestMerchant, createMockPriceProvider } from '../helpers/factories';
import { createQuote, consumeQuote, getQuote, expireStaleQuotes } from '../../src/pegging/quotes';
import { QuoteExpiredError, QuoteConsumedError, QuoteNotFoundError } from '../../src/pegging/types';
import { getDb } from '../../src/db';

beforeEach(() => {
  setupTestDb();
});
afterEach(() => {
  teardownTestDb();
});

describe('createQuote', () => {
  test('creates a valid quote from live price', async () => {
    const { merchant } = createTestMerchant();
    createMockPriceProvider(1.5);
    const q = await createQuote({ merchantId: merchant.id, usdAmount: 10 });
    expect(q.id).toBeTruthy();
    expect(q.usdAmount).toBe(10);
    expect(q.piUsdRate).toBe(1.5);
    expect(q.piAmount).toBeGreaterThan(0);
    expect(q.status).toBe('pending');
    expect(q.expiresAt).toBeGreaterThan(Date.now());
    expect(q.source).toBe('mock');
  });

  test('throws PriceUnavailableError when price source is down', async () => {
    const { merchant } = createTestMerchant();
    const provider = createMockPriceProvider(1.5);
    provider.setShouldFail(true, 'coingecko down');
    await expect(createQuote({ merchantId: merchant.id, usdAmount: 10 })).rejects.toThrow();
  });

  test('uses bufferOverride when provided', async () => {
    const { merchant } = createTestMerchant();
    createMockPriceProvider(1.5);
    const q = await createQuote({ merchantId: merchant.id, usdAmount: 10, bufferOverride: 0.1 });
    expect(q.buffer).toBe(0.1);
    // (10/1.5)*1.1 = 7.333... → ceil6 = 7.333334
    expect(q.piAmount).toBe(7.333334);
  });

  test('persists quote to DB', async () => {
    const { merchant } = createTestMerchant();
    createMockPriceProvider(1.5);
    const q = await createQuote({ merchantId: merchant.id, usdAmount: 5 });
    const fetched = getQuote(q.id, merchant.id);
    expect(fetched.id).toBe(q.id);
    expect(fetched.usdAmount).toBe(5);
  });
});

describe('consumeQuote', () => {
  test('consumes a pending quote atomically', async () => {
    const { merchant } = createTestMerchant();
    createMockPriceProvider(1.5);
    const q = await createQuote({ merchantId: merchant.id, usdAmount: 10 });
    const consumed = consumeQuote(q.id, merchant.id);
    expect(consumed.status).toBe('consumed');
    expect(consumed.consumedAt).not.toBeNull();
  });

  test('throws QuoteConsumedError on second consume', async () => {
    const { merchant } = createTestMerchant();
    createMockPriceProvider(1.5);
    const q = await createQuote({ merchantId: merchant.id, usdAmount: 10 });
    consumeQuote(q.id, merchant.id);
    expect(() => consumeQuote(q.id, merchant.id)).toThrow(QuoteConsumedError);
  });

  test('throws QuoteExpiredError when quote is expired', async () => {
    const { merchant } = createTestMerchant();
    createMockPriceProvider(1.5);
    const q = await createQuote({ merchantId: merchant.id, usdAmount: 10 });
    // Force expiry by updating the DB directly
    getDb()
      .prepare(`UPDATE quotes SET expires_at=? WHERE id=?`)
      .run(Date.now() - 1000, q.id);
    expect(() => consumeQuote(q.id, merchant.id)).toThrow(QuoteExpiredError);
  });

  test('throws QuoteNotFoundError for unknown quote', () => {
    const { merchant } = createTestMerchant();
    expect(() => consumeQuote('00000000-0000-0000-0000-000000000000', merchant.id)).toThrow(QuoteNotFoundError);
  });

  test('merchant isolation — cannot consume another merchant quote', async () => {
    const { merchant: m1 } = createTestMerchant();
    const { merchant: m2 } = createTestMerchant({ name: 'Merchant 2', piPayeeUsername: 'merch2' });
    createMockPriceProvider(1.5);
    const q = await createQuote({ merchantId: m1.id, usdAmount: 10 });
    // m2 tries to consume m1's quote
    expect(() => consumeQuote(q.id, m2.id)).toThrow(QuoteNotFoundError);
  });
});

describe('expireStaleQuotes', () => {
  test('marks expired pending quotes', async () => {
    const { merchant } = createTestMerchant();
    createMockPriceProvider(1.5);
    const q = await createQuote({ merchantId: merchant.id, usdAmount: 10 });
    getDb().prepare(`UPDATE quotes SET expires_at=? WHERE id=?`).run(Date.now() - 1000, q.id);
    const expired = expireStaleQuotes();
    expect(expired).toBeGreaterThanOrEqual(1);
    const fetched = getQuote(q.id, merchant.id);
    expect(fetched.status).toBe('expired');
  });

  test('does not expire future quotes', async () => {
    const { merchant } = createTestMerchant();
    createMockPriceProvider(1.5);
    await createQuote({ merchantId: merchant.id, usdAmount: 10 });
    const expired = expireStaleQuotes();
    expect(expired).toBe(0);
  });
});

describe('Quote single-consumption under concurrency', () => {
  test('only one concurrent consumeQuote wins', async () => {
    const { merchant } = createTestMerchant();
    createMockPriceProvider(1.5);
    const q = await createQuote({ merchantId: merchant.id, usdAmount: 10 });

    // Fire 5 concurrent attempts to consume the same quote
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () =>
        Promise.resolve().then(() => consumeQuote(q.id, merchant.id)),
      ),
    );

    const successes = results.filter((r) => r.status === 'fulfilled');
    const failures = results.filter((r) => r.status === 'rejected');

    expect(successes).toHaveLength(1);
    expect(failures).toHaveLength(4);
    // All failures should be QuoteConsumedError
    failures.forEach((f) => {
      expect((f as PromiseRejectedResult).reason).toBeInstanceOf(QuoteConsumedError);
    });
  });
});
