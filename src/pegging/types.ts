export interface ComputeResult {
  piAmount: number;
  piUsdRate: number;
  buffer: number;
  usdAmount: number;
  computedAt: number;
  source: string;
}

export type QuoteStatus = 'pending' | 'consumed' | 'expired';

export interface Quote {
  id: string;
  merchantId: string;
  productId: string | null;
  usdAmount: number;
  piAmount: number;
  piUsdRate: number;
  buffer: number;
  source: string;
  status: QuoteStatus;
  expiresAt: number;
  createdAt: number;
  consumedAt: number | null;
}

export class QuoteExpiredError extends Error {
  constructor(quoteId: string) {
    super(`Quote ${quoteId} has expired`);
    this.name = 'QuoteExpiredError';
  }
}

export class QuoteConsumedError extends Error {
  constructor(quoteId: string) {
    super(`Quote ${quoteId} has already been consumed`);
    this.name = 'QuoteConsumedError';
  }
}

export class QuoteNotFoundError extends Error {
  constructor(quoteId: string) {
    super(`Quote ${quoteId} not found`);
    this.name = 'QuoteNotFoundError';
  }
}
