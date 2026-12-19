import { PriceProvider, PriceResult, PriceUnavailableError } from './types';
import { getConfig } from '../config';

interface CoinGeckoResponse {
  'pi-network': { usd: number };
}

export class CoinGeckoProvider implements PriceProvider {
  readonly name = 'coingecko';

  async fetchPrice(): Promise<PriceResult> {
    const cfg = getConfig();
    const errors: string[] = [];

    // 1. Primary: CoinGecko
    try {
      const url = `${cfg.PI_PRICE_COINGECKO_BASE_URL}/simple/price?ids=pi-network&vs_currencies=usd`;
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (cfg.PI_PRICE_COINGECKO_API_KEY) {
        headers['x-cg-demo-api-key'] = cfg.PI_PRICE_COINGECKO_API_KEY;
      }
      const data = (await this.fetchJson(url, headers, cfg.PI_PRICE_FETCH_TIMEOUT_MS)) as CoinGeckoResponse;
      const rate = data?.['pi-network']?.usd;
      if (typeof rate === 'number' && rate > 0 && isFinite(rate)) {
        return { piUsdRate: rate, fetchedAt: Date.now(), source: 'coingecko' };
      }
      errors.push(`CoinGecko invalid rate: ${JSON.stringify(rate)}`);
    } catch (err) {
      errors.push(`CoinGecko: ${err instanceof Error ? err.message : String(err)}`);
    }

    // 2. Secondary live exchange: OKX
    try {
      const data = (await this.fetchJson(
        'https://www.okx.com/api/v5/market/ticker?instId=PI-USDT',
        { Accept: 'application/json' },
        cfg.PI_PRICE_FETCH_TIMEOUT_MS,
      )) as { data?: Array<{ last?: string }> };
      const rate = Number(data?.data?.[0]?.last);
      if (Number.isFinite(rate) && rate > 0) {
        return { piUsdRate: rate, fetchedAt: Date.now(), source: 'okx' };
      }
      errors.push('OKX invalid rate');
    } catch (err) {
      errors.push(`OKX: ${err instanceof Error ? err.message : String(err)}`);
    }

    // 3. Tertiary live exchange: Gate.io
    try {
      const data = (await this.fetchJson(
        'https://api.gateio.ws/api/v4/spot/tickers?currency_pair=PI_USDT',
        { Accept: 'application/json' },
        cfg.PI_PRICE_FETCH_TIMEOUT_MS,
      )) as Array<{ last?: string }>;
      const rate = Number(data?.[0]?.last);
      if (Number.isFinite(rate) && rate > 0) {
        return { piUsdRate: rate, fetchedAt: Date.now(), source: 'gateio' };
      }
      errors.push('Gate.io invalid rate');
    } catch (err) {
      errors.push(`Gate.io: ${err instanceof Error ? err.message : String(err)}`);
    }

    // Fail closed — never return a hardcoded fallback price
    throw new PriceUnavailableError(`All live price feeds failed: ${errors.join('; ')}`);
  }

  private async fetchJson(url: string, headers: Record<string, string>, timeoutMs: number): Promise<unknown> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { headers, signal: controller.signal });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      return await res.json();
    } finally {
      clearTimeout(timeout);
    }
  }
}
