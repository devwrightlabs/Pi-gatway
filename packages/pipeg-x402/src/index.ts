/**
 * @devwrightlabs/pipeg-x402
 * Standalone HTTP 402 Payment Required middleware for Express / Connect servers.
 */

export interface PipegX402Config {
  secretKey: string;
  /** Pi price per paid API call. Charged exactly, with no conversion buffer. Takes precedence over priceUsd. */
  pricePi?: number;
  /** @deprecated Use pricePi instead. */
  priceUsd?: number;
  description?: string;
  apiBase?: string;
}

export interface HttpReq {
  headers: Record<string, string | string[] | undefined>;
}

export interface HttpRes {
  setHeader(name: string, value: string): void;
  status(code: number): { json(body: unknown): void };
}

let warnedDeprecatedPriceUsd = false;

function validPricePi(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 1_000_000 &&
    Math.abs(value * 10_000_000 - Math.round(value * 10_000_000)) < 0.00001;
}

function validateX402Price(config: { pricePi?: number; priceUsd?: number }): void {
  if (config.pricePi !== undefined) {
    if (!validPricePi(config.pricePi)) {
      throw new Error('pricePi must be a positive number up to 1000000 with at most 7 decimal places');
    }
    return;
  }
  if (config.priceUsd !== undefined) {
    if (!warnedDeprecatedPriceUsd) {
      warnedDeprecatedPriceUsd = true;
      console.warn('[PegPay x402] priceUsd is deprecated; use pricePi instead.');
    }
    return;
  }
  throw new Error('pricePi is required for PegPay x402');
}

export function pipegX402(config: PipegX402Config) {
  if (!config.secretKey || !config.secretKey.startsWith('sk_')) {
    throw new Error('pipegX402 requires a server-side secretKey starting with sk_test_ or sk_live_.');
  }
  validateX402Price(config);
  const apiBase = (config.apiBase ?? 'https://pi-gateway-app.pages.dev').replace(/\/+$/, '');
  const description = config.description ?? 'Paid API resource via PegPay x402';

  return async function x402Middleware(req: HttpReq, res: HttpRes, next: () => void): Promise<void> {
    const rawProof = req.headers['x-payment-proof'];
    const proofChargeId = Array.isArray(rawProof) ? rawProof[0] : rawProof;

    if (proofChargeId && proofChargeId.trim()) {
      const verifyRes = await fetch(`${apiBase}/v1/charges/${encodeURIComponent(proofChargeId.trim())}`, {
        headers: { Authorization: `Bearer ${config.secretKey}` },
      });
      if (verifyRes.ok) {
        const data = (await verifyRes.json()) as {
          charge?: { status?: string; entitlementGranted?: boolean };
          status?: string;
          entitlementGranted?: boolean;
        };
        const status = data.charge?.status ?? data.status;
        const granted = data.charge?.entitlementGranted ?? data.entitlementGranted;
        if (status === 'completed' && granted === true) {
          res.setHeader('X-Payment-Settled', 'true');
          next();
          return;
        }
      }
    }

    // Issue HTTP 402 Payment Required with fresh live-priced PegPay quote & charge
    const quoteRes = await fetch(`${apiBase}/v1/quotes`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.secretKey}`,
      },
      body: JSON.stringify(config.pricePi !== undefined ? { piAmount: config.pricePi } : { usdAmount: config.priceUsd }),
    });
    if (!quoteRes.ok) {
      res.status(503).json({ error: { code: 'PRICE_FEED_UNAVAILABLE', message: 'Unable to quote Pi price right now.' } });
      return;
    }
    const quoteData = (await quoteRes.json()) as { quote?: { id: string; piAmount: number; expiresAt: number }; quoteId?: string; id?: string; piAmount?: number; expiresAt?: number };
    const quote = quoteData.quote ?? { id: (quoteData.quoteId ?? quoteData.id)!, piAmount: quoteData.piAmount!, expiresAt: quoteData.expiresAt! };

    if (config.pricePi !== undefined && quote.piAmount !== config.pricePi) {
      res.status(503).json({ error: { code: 'PRICE_MISMATCH', message: 'The gateway did not return the requested Pi price.' } });
      return;
    }

    const chargeRes = await fetch(`${apiBase}/v1/charges`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.secretKey}`,
        'Idempotency-Key': `x402-${quote.id}`,
      },
      body: JSON.stringify({ quoteId: quote.id, metadata: { x402: true, description } }),
    });
    const chargeData = (await chargeRes.json()) as { charge?: { id: string }; id?: string };
    const chargeId = chargeData.charge?.id ?? chargeData.id ?? '';

    const challenge = {
      protocol: 'PiPeg-x402',
      amountPi: quote.piAmount,
      quoteId: quote.id,
      chargeId,
      payUrl: `${apiBase}/pay/pos/${chargeId}`,
      expiresAt: quote.expiresAt,
      description,
    };

    res.setHeader('WWW-Authenticate', 'PiPeg-x402');
    res.setHeader('X-Payment-Required', JSON.stringify(challenge));
    res.status(402).json({
      error: { code: 'PAYMENT_REQUIRED', message: 'Settle the PegPay charge and retry with X-Payment-Proof: <chargeId>.' },
      paymentRequired: challenge,
    });
  };
}

export default pipegX402;
