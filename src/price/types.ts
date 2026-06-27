export interface PriceResult {
  piUsdRate: number;
  fetchedAt: number;  // Unix ms
  source: string;
}

export interface PriceProvider {
  readonly name: string;
  /** Fetch the current Pi/USD rate. Throws on any failure. */
  fetchPrice(): Promise<PriceResult>;
}

export class PriceUnavailableError extends Error {
  constructor(
    public readonly reason: string,
    public readonly retryable: boolean = true,
  ) {
    super(`Price unavailable: ${reason}`);
    this.name = 'PriceUnavailableError';
  }
}

export class PriceStaleError extends Error {
  constructor(
    public readonly ageMs: number,
    public readonly maxAgeMs: number,
  ) {
    super(`Cached price is stale (age=${ageMs}ms, max=${maxAgeMs}ms)`);
    this.name = 'PriceStaleError';
  }
}
