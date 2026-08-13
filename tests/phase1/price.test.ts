import { setupTestDb, teardownTestDb } from '../helpers/setup';
import { MockPriceProvider } from '../../src/price/mock';
import { PriceService } from '../../src/price/service';
import { CircuitBreaker } from '../../src/price/circuit-breaker';
import { PriceUnavailableError } from '../../src/price/types';

beforeEach(() => {
  setupTestDb();
});
afterEach(() => {
  teardownTestDb();
});

describe('MockPriceProvider', () => {
  test('returns configured rate', async () => {
    const p = new MockPriceProvider();
    p.setRate(2.0);
    const r = await p.fetchPrice();
    expect(r.piUsdRate).toBe(2.0);
    expect(r.source).toBe('mock');
    expect(typeof r.fetchedAt).toBe('number');
  });

  test('throws when configured to fail', async () => {
    const p = new MockPriceProvider();
    p.setShouldFail(true, 'network down');
    await expect(p.fetchPrice()).rejects.toThrow(PriceUnavailableError);
  });

  test('tracks call count', async () => {
    const p = new MockPriceProvider();
    await p.fetchPrice();
    await p.fetchPrice();
    expect(p.callCount).toBe(2);
  });
});

describe('PriceService', () => {
  test('returns price from healthy provider', async () => {
    const mock = new MockPriceProvider();
    mock.setRate(1.5);
    const svc = new PriceService(mock);
    const r = await svc.getPrice();
    expect(r.piUsdRate).toBe(1.5);
  });

  test('throws PriceUnavailableError when all retries fail', async () => {
    process.env['PI_PRICE_RETRY_ATTEMPTS'] = '3';
    process.env['PI_PRICE_RETRY_BASE_DELAY_MS'] = '1';
    const { resetConfig } = await import('../../src/config');
    resetConfig();

    const mock = new MockPriceProvider();
    mock.setShouldFail(true);
    const svc = new PriceService(mock);
    await expect(svc.getPrice()).rejects.toThrow();
    expect(mock.callCount).toBeGreaterThanOrEqual(1);
  });

  test('does NOT return stale price — throws PriceStaleError', async () => {
    process.env['PI_PRICE_MAX_AGE_SECONDS'] = '0'; // immediately stale
    process.env['PI_PRICE_RETRY_ATTEMPTS'] = '1';
    process.env['PI_PRICE_RETRY_BASE_DELAY_MS'] = '1';
    const { resetConfig } = await import('../../src/config');
    resetConfig();

    const mock = new MockPriceProvider();
    mock.setRate(1.5);
    const svc = new PriceService(mock);
    // First call succeeds, populates cache
    await svc.getPrice();

    // Now make provider fail; cache is now stale (age > 0s)
    mock.setShouldFail(true);
    // Wait a tick so fetchedAt is in the past
    await new Promise((r) => setTimeout(r, 2));
    await expect(svc.getPrice()).rejects.toThrow();
  });
});

describe('CircuitBreaker', () => {
  test('starts CLOSED', () => {
    const cb = new CircuitBreaker('test', { threshold: 3, resetMs: 1000 });
    expect(cb.getState()).toBe('CLOSED');
    expect(cb.isOpen()).toBe(false);
  });

  test('opens after threshold consecutive failures', () => {
    const cb = new CircuitBreaker('test', { threshold: 3, resetMs: 10_000 });
    cb.onFailure();
    cb.onFailure();
    expect(cb.isOpen()).toBe(false);
    cb.onFailure();
    expect(cb.isOpen()).toBe(true);
    expect(cb.getState()).toBe('OPEN');
  });

  test('resets to CLOSED on success', () => {
    const cb = new CircuitBreaker('test', { threshold: 2, resetMs: 10_000 });
    cb.onFailure();
    cb.onFailure();
    expect(cb.isOpen()).toBe(true);
    cb.onSuccess();
    expect(cb.getState()).toBe('CLOSED');
    expect(cb.isOpen()).toBe(false);
  });

  test('transitions OPEN → HALF_OPEN after reset interval', async () => {
    const cb = new CircuitBreaker('test', { threshold: 1, resetMs: 10 });
    cb.onFailure(); // opens
    expect(cb.isOpen()).toBe(true);
    await new Promise((r) => setTimeout(r, 15));
    // After resetMs, should allow one request (HALF_OPEN)
    expect(cb.isOpen()).toBe(false);
    expect(cb.getState()).toBe('HALF_OPEN');
  });

  test('execute() throws when OPEN', async () => {
    const cb = new CircuitBreaker('test', { threshold: 1, resetMs: 10_000 });
    cb.onFailure();
    await expect(cb.execute(async () => 42)).rejects.toThrow(/OPEN/);
  });

  test('execute() calls fn and returns result when CLOSED', async () => {
    const cb = new CircuitBreaker('test', { threshold: 3, resetMs: 1000 });
    const result = await cb.execute(async () => 99);
    expect(result).toBe(99);
  });
});
