import type { Request, Response, NextFunction, RequestHandler } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { getDb, nowMs } from '../db';
import { getPriceService } from '../price/service';
import { computePiAmount } from '../pegging/compute';
import { getConfig } from '../config';

export interface PipegX402Options {
  /** Merchant secret key (sk_*) or merchantId when running in-process. */
  secretKey?: string;
  merchantId?: string;
  /** Pi price per paid API call. Charged exactly, with no conversion buffer. Takes precedence over priceUsd. */
  pricePi?: number;
  /** @deprecated Use pricePi instead. */
  priceUsd?: number;
  /** Human-readable description of the protected resource. */
  description?: string;
  /** Base URL of the PegPay gateway (defaults to request origin). */
  apiBase?: string;
  /** Optional custom charge verifier (defaults to in-process DB check when running inside PegPay). */
  verifyCharge?: (chargeId: string, merchantId: string) => Promise<X402VerificationResult>;
}

export interface X402VerificationResult {
  settled: boolean;
  reason?: string;
  chargeId?: string;
  piAmountPaid?: number;
}

export interface X402Challenge {
  protocol: 'PiPeg-x402';
  amountPi: number;
  quoteId: string;
  chargeId: string;
  payUrl: string;
  expiresAt: number;
  description: string;
}

function verifyChargeInDb(chargeId: string, merchantId: string): X402VerificationResult {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT id, merchant_id, status, entitlement_granted, pi_amount_paid
         FROM charges
        WHERE id=? AND merchant_id=?`,
    )
    .get(chargeId, merchantId) as
    | {
        id: string;
        merchant_id: string;
        status: string;
        entitlement_granted: number;
        pi_amount_paid: number | null;
      }
    | undefined;

  if (!row) {
    return { settled: false, reason: 'CHARGE_NOT_FOUND' };
  }
  if (row.status !== 'completed' || row.entitlement_granted !== 1) {
    return { settled: false, reason: `CHARGE_NOT_SETTLED (status=${row.status})` };
  }
  return {
    settled: true,
    chargeId: row.id,
    piAmountPaid: row.pi_amount_paid ?? 0,
  };
}

/**
 * Create a live-priced x402 quote + pending charge for a merchant.
 * Fails closed if price feeds are unavailable.
 */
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

export async function createX402Challenge(params: {
  merchantId: string;
  pricePi?: number;
  priceUsd?: number;
  description: string;
  apiBase?: string;
  mode?: 'test' | 'live';
}): Promise<X402Challenge> {
  const db = getDb();
  const cfg = getConfig();
  const now = nowMs();
  const price = await getPriceService().getPrice();
  let buffer = cfg.DEFAULT_BUFFER;
  let usdAmount: number;
  let piAmount: number;
  if (params.pricePi !== undefined) {
    if (!validPricePi(params.pricePi)) {
      throw new RangeError('pricePi must be a positive number up to 1000000 with at most 7 decimal places');
    }
    buffer = 0;
    piAmount = params.pricePi;
    usdAmount = params.pricePi * price.piUsdRate;
  } else {
    if (params.priceUsd === undefined) throw new RangeError('pricePi is required for PegPay x402');
    usdAmount = params.priceUsd;
    piAmount = computePiAmount(params.priceUsd, price.piUsdRate, buffer, price.source).piAmount;
  }

  const quoteId = uuidv4();
  const chargeId = uuidv4();
  const expiresAt = now + cfg.QUOTE_TTL_SECONDS * 1000;
  const mode = params.mode ?? 'test';

  db.prepare(
    `INSERT INTO quotes
       (id, merchant_id, product_id, usd_amount, pi_amount, pi_usd_rate, buffer, source, status, expires_at, created_at, consumed_at)
     VALUES (?, ?, NULL, ?, ?, ?, ?, ?, 'consumed', ?, ?, ?)`,
  ).run(quoteId, params.merchantId, usdAmount, piAmount, price.piUsdRate, buffer, price.source, expiresAt, now, now);

  db.prepare(
    `INSERT INTO charges
       (id, merchant_id, quote_id, idempotency_key, product_id, product_ref, usd_amount, pi_amount_quoted, pi_amount_paid,
        pi_usd_rate, pi_payment_id, status, entitlement_granted, metadata, mode, created_at, completed_at)
     VALUES (?, ?, ?, ?, NULL, 'x402', ?, ?, NULL, ?, NULL, 'pending', 0, ?, ?, ?, NULL)`,
  ).run(
    chargeId,
    params.merchantId,
    quoteId,
    `x402-${chargeId}`,
    usdAmount,
    piAmount,
    price.piUsdRate,
    JSON.stringify({ x402: true, description: params.description }),
    mode,
    now,
  );

  const payUrl = `${(params.apiBase ?? '').replace(/\/+$/, '')}/pay/pos/${chargeId}`;
  return {
    protocol: 'PiPeg-x402',
    amountPi: piAmount,
    quoteId,
    chargeId,
    payUrl,
    expiresAt,
    description: params.description,
  };
}

/**
 * Express middleware implementing x402 HTTP 402 Payment Required for programmatic
 * and AI-agent Pi micro-payments.
 */
export function pipegX402(options: PipegX402Options): RequestHandler {
  validateX402Price(options);
  const description = options.description ?? 'Paid API resource via PegPay x402';

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const merchantId = options.merchantId ?? req.merchantId;
      if (!merchantId) {
        res.status(500).json({ error: { code: 'X402_MISCONFIGURED', message: 'merchantId is required for pipegX402' } });
        return;
      }

      const proof = req.headers['x-payment-proof'];
      const chargeId = typeof proof === 'string' ? proof.trim() : '';

      if (chargeId) {
        const result = options.verifyCharge
          ? await options.verifyCharge(chargeId, merchantId)
          : verifyChargeInDb(chargeId, merchantId);

        if (result.settled) {
          res.setHeader('X-Payment-Settled', 'true');
          res.setHeader('X-Payment-Charge-Id', chargeId);
          (req as Request & { x402Payment?: X402VerificationResult }).x402Payment = result;
          next();
          return;
        }

        // Reject unverified, pending, failed, or refunded proofs with 402!
        const challenge = await createX402Challenge({
          merchantId,
          ...(options.pricePi !== undefined ? { pricePi: options.pricePi } : { priceUsd: options.priceUsd }),
          description,
          apiBase: options.apiBase,
        });
        res.setHeader('WWW-Authenticate', 'PiPeg-x402');
        res.setHeader('X-Payment-Required', JSON.stringify(challenge));
        res.status(402).json({
          error: {
            code: 'PAYMENT_REQUIRED',
            reason: result.reason ?? 'PAYMENT_NOT_SETTLED',
            message: 'Provided X-Payment-Proof is not a settled charge. Complete payment and retry.',
          },
          paymentRequired: challenge,
        });
        return;
      }

      // No proof provided -> issue HTTP 402 Payment Required challenge
      const challenge = await createX402Challenge({
        merchantId,
        ...(options.pricePi !== undefined ? { pricePi: options.pricePi } : { priceUsd: options.priceUsd }),
        description,
        apiBase: options.apiBase,
      });
      res.setHeader('WWW-Authenticate', 'PiPeg-x402');
      res.setHeader('X-Payment-Required', JSON.stringify(challenge));
      res.status(402).json({
        error: {
          code: 'PAYMENT_REQUIRED',
          message: 'Payment required. Pay the quoted Pi amount and retry with X-Payment-Proof: <chargeId>.',
        },
        paymentRequired: challenge,
      });
    } catch (err) {
      next(err);
    }
  };
}
