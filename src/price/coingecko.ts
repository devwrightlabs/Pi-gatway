import { PriceProvider, PriceResult, PriceUnavailableError } from './types';
import { getConfig } from '../config';

interface CoinGeckoResponse {
  'pi-network': { usd: number };
}

export class CoinGeckoProvider implements PriceProvider {
  readonly name = 'coingecko';

  async fetchPrice(): Promise<PriceResult> {
    const cfg = getConfig();
    const url = `${cfg.PI_PRICE_COINGECKO_BASE_URL}/simple/price?ids=pi-network&vs_currencies=usd`;
    const headers: Record<string, string> = {
      Accept: 'application/json',
    };
    if (cfg.PI_PRICE_COINGECKO_API_KEY) {
      headers['x-cg-demo-api-key'] = cfg.PI_PRICE_COINGECKO_API_KEY;
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), cfg.PI_PRICE_FETCH_TIMEOUT_MS);

    let res: Response;
    try {
      res = await fetch(url, { headers, signal: controller.signal });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new PriceUnavailableError(`CoinGecko fetch failed: ${msg}`);
    } finally {
      clearTimeout(timeout);
    }

    if (!res.ok) {
      throw new PriceUnavailableError(
        `CoinGecko returned HTTP ${res.status}`,
        res.status >= 500 || res.status === 429,
      );
    }

    let json: unknown;
    try {
      json = await res.json();
    } catch {
      throw new PriceUnavailableError('CoinGecko returned invalid JSON');
    }

    const data = json as CoinGeckoResponse;
    const rate = data?.['pi-network']?.usd;
    if (typeof rate !== 'number' || rate <= 0 || !isFinite(rate)) {
      throw new PriceUnavailableError(`CoinGecko returned invalid rate: ${JSON.stringify(rate)}`);
    }

    return { piUsdRate: rate, fetchedAt: Date.now(), source: this.name };
  }
}
