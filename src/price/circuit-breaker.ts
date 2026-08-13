export type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export interface CircuitBreakerOptions {
  /** Number of consecutive failures before opening */
  threshold: number;
  /** How long to stay OPEN before trying HALF_OPEN (ms) */
  resetMs: number;
}

export class CircuitBreaker {
  private state: CircuitState = 'CLOSED';
  private failures = 0;
  private openedAt = 0;

  constructor(
    private readonly name: string,
    private readonly opts: CircuitBreakerOptions,
  ) {}

  isOpen(): boolean {
    if (this.state === 'CLOSED') return false;
    if (this.state === 'HALF_OPEN') return false;
    // OPEN — check if reset interval has passed
    if (Date.now() - this.openedAt >= this.opts.resetMs) {
      this.state = 'HALF_OPEN';
      return false;
    }
    return true;
  }

  onSuccess(): void {
    this.failures = 0;
    this.state = 'CLOSED';
  }

  onFailure(): void {
    this.failures++;
    if (this.state === 'HALF_OPEN' || this.failures >= this.opts.threshold) {
      this.state = 'OPEN';
      this.openedAt = Date.now();
    }
  }

  getState(): CircuitState {
    // Trigger the OPEN→HALF_OPEN transition check via isOpen
    this.isOpen();
    return this.state;
  }

  reset(): void {
    this.state = 'CLOSED';
    this.failures = 0;
    this.openedAt = 0;
  }

  async execute<T>(fn: () => Promise<T>): Promise<T> {
    if (this.isOpen()) {
      throw new Error(`Circuit breaker [${this.name}] is OPEN`);
    }
    try {
      const result = await fn();
      this.onSuccess();
      return result;
    } catch (err) {
      this.onFailure();
      throw err;
    }
  }
}
