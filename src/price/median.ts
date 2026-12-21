import { PriceProvider, PriceResult, PriceUnavailableError } from './types';
import { CoinGeckoProvider } from './coingecko';

export interface ExchangeFetcher {
  name: string;
  fetchRate(): Promise<number>;
}

/** Compute the exact median of a non-empty array of positive finite numbers. */
export function computeMedian(values: number[]): number {
  const clean = values.filter((v) => typeof v === 'number' && isFinite(v) && v > 0).sort((a, b) => a - b);
  if (clean.length === 0) {
    throw new PriceUnavailableError('No valid positive prices available for median calculation');
  }
  const mid = Math.floor(clean.length / 2);
  if (clean.length % 2 === 1) {
    return clean[mid];
  }
  return (clean[mid - 1] + clean[mid]) / 2;
}

async function fetchJsonWithTimeout(url: string, timeoutMs = 4500): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { Accept: 'application/json', 'User-Agent': 'PegPay-Gateway/2.0' },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

export const defaultExchangeFetchers: ExchangeFetcher[] = [
  {
    name: 'gateio',
    async fetchRate(): Promise<number> {
      const data = (await fetchJsonWithTimeout(
        'https://api.gateio.ws/api/v4/spot/tickers?currency_pair=PI_USDT',
      )) as Array<{ last?: string }>;
      const rate = parseFloat(data?.[0]?.last ?? '');
      if (!isFinite(rate) || rate <= 0) throw new Error('Invalid Gate.io PI_USDT price');
      return rate;
    },
  },
  {
    name: 'okx',
    async fetchRate(): Promise<number> {
      const data = (await fetchJsonWithTimeout(
        'https://www.okx.com/api/v5/market/ticker?instId=PI-USDT',
      )) as { data?: Array<{ last?: string }> };
      const rate = parseFloat(data?.data?.[0]?.last ?? '');
      if (!isFinite(rate) || rate <= 0) throw new Error('Invalid OKX PI-USDT price');
      return rate;
    },
  },
  {
    name: 'bitget',
    async fetchRate(): Promise<number> {
      const data = (await fetchJsonWithTimeout(
        'https://api.bitget.com/api/v2/spot/market/tickers?symbol=PIUSDT',
      )) as { data?: Array<{ lastPr?: string }> };
      const rate = parseFloat(data?.data?.[0]?.lastPr ?? '');
      if (!isFinite(rate) || rate <= 0) throw new Error('Invalid Bitget PIUSDT price');
      return rate;
    },
  },
];

/**
 * PegPay reference price provider:
 * 1. Queries Gate.io, OKX, and Bitget in parallel and takes the median of valid responses.
 * 2. Falls back to CoinGecko only if all three exchange feeds fail.
 * 3. Fails closed (throws PriceUnavailableError -> HTTP 503) if all feeds fail.
 */
export class MedianPriceProvider implements PriceProvider {
  readonly name = 'median(gateio,okx,bitget)';

  constructor(
    private readonly exchanges: ExchangeFetcher[] = defaultExchangeFetchers,
    private readonly fallback: PriceProvider = new CoinGeckoProvider(),
  ) {}

  async fetchPrice(): Promise<PriceResult> {
    const settled = await Promise.allSettled(
      this.exchanges.map(async (ex) => ({ name: ex.name, rate: await ex.fetchRate() })),
    );

    const ok: Array<{ name: string; rate: number }> = [];
    for (const s of settled) {
      if (s.status === 'fulfilled' && isFinite(s.value.rate) && s.value.rate > 0) {
        ok.push(s.value);
      }
    }

    if (ok.length > 0) {
      const medianRate = computeMedian(ok.map((x) => x.rate));
      const sources = ok.map((x) => x.name).join(',');
      return {
        piUsdRate: medianRate,
        fetchedAt: Date.now(),
        source: `median(${sources})`,
      };
    }

    // Fallback to CoinGecko
    try {
      const cg = await this.fallback.fetchPrice();
      if (isFinite(cg.piUsdRate) && cg.piUsdRate > 0) {
        return {
          piUsdRate: cg.piUsdRate,
          fetchedAt: cg.fetchedAt,
          source: 'coingecko-fallback',
        };
      }
    } catch {
      // Fall through to fail-closed error
    }

    throw new PriceUnavailableError(
      'All live Pi/USD price feeds failed (Gate.io, OKX, Bitget, and CoinGecko fallback). Refusing to quote.',
    );
  }
}
