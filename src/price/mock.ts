import { PriceProvider, PriceResult, PriceUnavailableError } from './types';

export class MockPriceProvider implements PriceProvider {
  readonly name = 'mock';

  private _rate: number | null = 1.5;
  private _shouldFail = false;
  private _failMessage = 'Mock failure';
  private _callCount = 0;

  setRate(rate: number | null): void {
    this._rate = rate;
  }

  setShouldFail(fail: boolean, message = 'Mock failure'): void {
    this._shouldFail = fail;
    this._failMessage = message;
  }

  get callCount(): number {
    return this._callCount;
  }

  reset(): void {
    this._rate = 1.5;
    this._shouldFail = false;
    this._callCount = 0;
  }

  async fetchPrice(): Promise<PriceResult> {
    this._callCount++;
    if (this._shouldFail) {
      throw new PriceUnavailableError(this._failMessage);
    }
    if (this._rate === null || this._rate <= 0) {
      throw new PriceUnavailableError('Mock rate is invalid');
    }
    return { piUsdRate: this._rate, fetchedAt: Date.now(), source: this.name };
  }
}
