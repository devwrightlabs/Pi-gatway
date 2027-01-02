// Parser retained for the docs drop-in builder, which creates SDK snippets using usdAmount.

export const QUOTE_PREVIEW_MIN_USD = 0.01;
export const QUOTE_PREVIEW_MAX_USD = 10000;
export const QUOTE_PREVIEW_DEFAULT_USD = '10.00';
export type QuoteAmountState =
  | { kind: 'ok'; usd: number; note: string | null }
  | { kind: 'empty' }
  | { kind: 'invalid'; note: string };

/** Parse the custom price input safely: never yields NaN, clamps to [0.01, 10,000]. */
export function parseQuoteAmount(raw: string): QuoteAmountState {
  const cleaned = raw.replace(/[$,\s]/g, '');
  if (!cleaned) return { kind: 'empty' };
  if (!/^\d*\.?\d*$/.test(cleaned) || cleaned === '.') return { kind: 'invalid', note: 'Enter a price like 25 or 42.50.' };
  const n = Number(cleaned);
  if (!isFinite(n)) return { kind: 'invalid', note: 'Enter a price like 25 or 42.50.' };
  if (n <= 0) return { kind: 'invalid', note: 'Enter a price of at least 0.01.' };
  if (n < QUOTE_PREVIEW_MIN_USD) return { kind: 'ok', usd: QUOTE_PREVIEW_MIN_USD, note: 'Minimum price is 0.01 — showing 0.01.' };
  if (n > QUOTE_PREVIEW_MAX_USD) return { kind: 'ok', usd: QUOTE_PREVIEW_MAX_USD, note: 'Maximum price is 10,000 — showing 10,000.00.' };
  return { kind: 'ok', usd: Math.round(n * 100) / 100, note: null };
}
