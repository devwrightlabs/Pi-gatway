import { v4 as uuidv4 } from 'uuid';
import { PriceProvider, PriceResult, PriceUnavailableError, PriceStaleError } from './types';
import { CircuitBreaker } from './circuit-breaker';
import { MedianPriceProvider } from './median';
import { getConfig } from '../config';
import { getDb, nowMs } from '../db';
import { logger } from '../logger';

export class PriceService {
  private cache: PriceResult | null = null;
  private readonly breaker: CircuitBreaker;

  constructor(private readonly provider: PriceProvider) {
    const cfg = getConfig();
    this.breaker = new CircuitBreaker(provider.name, {
      threshold: cfg.PI_PRICE_CIRCUIT_BREAKER_THRESHOLD,
      resetMs: cfg.PI_PRICE_CIRCUIT_BREAKER_RESET_MS,
    });
  }

  /**
   * Return the current Pi/USD price.
   * Throws PriceUnavailableError (→ 503) on ANY failure: network down, stale,
   * circuit open, invalid response. Never returns a fabricated or stale price.
   */
  async getPrice(): Promise<PriceResult> {
    const cfg = getConfig();

    if (this.breaker.isOpen()) {
      throw new PriceUnavailableError(
        `Price circuit breaker is OPEN for provider "${this.provider.name}"`,
      );
    }

    // Attempt fetch with retry + backoff
    let lastErr: unknown;
    const maxAttempts = cfg.PI_PRICE_RETRY_ATTEMPTS;
    const baseDelay = cfg.PI_PRICE_RETRY_BASE_DELAY_MS;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const result = await this.breaker.execute(() => this.provider.fetchPrice());

        // Persist snapshot for audit (fire-and-forget)
        this.persistSnapshot(result);

        this.cache = result;
        logger.info({ provider: result.source, rate: result.piUsdRate }, 'price fetched');
        return result;
      } catch (err) {
        lastErr = err;
        if (attempt < maxAttempts) {
          const delay = baseDelay * Math.pow(2, attempt - 1);
          await sleep(delay);
        }
      }
    }

    // All attempts failed. Check if we have a fresh-enough cached value.
    if (this.cache) {
      const ageMs = nowMs() - this.cache.fetchedAt;
      const maxAgeMs = cfg.PI_PRICE_MAX_AGE_SECONDS * 1000;
      if (ageMs <= maxAgeMs) {
        // Cache is still within TTL — safe to return while logging the degraded state
        logger.warn(
          { ageMs, maxAgeMs, provider: this.provider.name },
          'price fetch failed, returning cached value within TTL',
        );
        return this.cache;
      }
      // Cache is too old
      const staleErr = new PriceStaleError(ageMs, maxAgeMs);
      logger.error({ ageMs, maxAgeMs }, 'price cache stale, refusing to serve');
      throw staleErr;
    }

    // No cache at all
    logger.error({ err: lastErr }, 'price fetch failed, no cache available');
    throw new PriceUnavailableError(
      `All ${maxAttempts} fetch attempts failed: ${(lastErr as Error)?.message ?? String(lastErr)}`,
    );
  }

  private persistSnapshot(result: PriceResult): void {
    try {
      const db = getDb();
      db.prepare(
        `INSERT INTO price_snapshots (id, provider, pi_usd_rate, fetched_at)
         VALUES (?, ?, ?, ?)`,
      ).run(uuidv4(), result.source, result.piUsdRate, result.fetchedAt);
    } catch {
      // Non-fatal: price snapshot is audit only
    }
  }

  resetCache(): void {
    this.cache = null;
    this.breaker.reset();
  }

  getCircuitState() {
    return this.breaker.getState();
  }
}

// Singleton factory — replaceable in tests via setPriceService()
let _svc: PriceService | null = null;

export function getPriceService(): PriceService {
  if (_svc) return _svc;
  const cfg = getConfig();
  let provider: PriceProvider;
  if (cfg.PI_PRICE_SOURCE === 'mock') {
    const { MockPriceProvider } = require('./mock') as typeof import('./mock');
    provider = new MockPriceProvider();
  } else {
    provider = new MedianPriceProvider();
  }
  _svc = new PriceService(provider);
  return _svc;
}

export function setPriceService(svc: PriceService): void {
  _svc = svc;
}

export function resetPriceService(): void {
  _svc = null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
