import { v4 as uuidv4 } from 'uuid';
import { getDb, nowMs } from '../db';
import { getConfig } from '../config';
import { getPriceService } from '../price/service';
import { computePiAmount } from './compute';
import {
  Quote,
  QuoteExpiredError,
  QuoteConsumedError,
  QuoteNotFoundError,
} from './types';
import { logger } from '../logger';
import { audit } from '../audit';

export interface CreateQuoteInput {
  merchantId: string;
  usdAmount: number;
  piAmount?: number;
  productId?: string;
  bufferOverride?: number;
  assertOwnership?: () => void;
}

export async function createQuote(input: CreateQuoteInput): Promise<Quote> {
  const cfg = getConfig();
  const priceSvc = getPriceService();
  const buffer = input.piAmount !== undefined ? 0 : (input.bufferOverride ?? cfg.DEFAULT_BUFFER);

  // Fetch live price — throws PriceUnavailableError if unavailable/stale
  const priceResult = await priceSvc.getPrice();

  const computed = input.piAmount !== undefined
    ? { piAmount: input.piAmount }
    : computePiAmount(input.usdAmount, priceResult.piUsdRate, buffer, priceResult.source);
  const quoteUsdAmount = input.piAmount !== undefined ? input.piAmount * priceResult.piUsdRate : input.usdAmount;
  const now = nowMs();
  const expiresAt = now + cfg.QUOTE_TTL_SECONDS * 1000;

  const quote: Quote = {
    id: uuidv4(),
    merchantId: input.merchantId,
    productId: input.productId ?? null,
    usdAmount: quoteUsdAmount,
    piAmount: computed.piAmount,
    piUsdRate: priceResult.piUsdRate,
    buffer,
    source: priceResult.source,
    status: 'pending',
    expiresAt,
    createdAt: now,
    consumedAt: null,
  };

  const db = getDb();
  input.assertOwnership?.();
  db.prepare(
    `INSERT INTO quotes
       (id, merchant_id, product_id, usd_amount, pi_amount, pi_usd_rate,
        buffer, source, status, expires_at, created_at, consumed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, NULL)`,
  ).run(
    quote.id,
    quote.merchantId,
    quote.productId,
    quote.usdAmount,
    quote.piAmount,
    quote.piUsdRate,
    quote.buffer,
    quote.source,
    quote.expiresAt,
    quote.createdAt,
  );

  audit(db, {
    merchantId: quote.merchantId,
    entityType: 'quote',
    entityId: quote.id,
    action: 'created',
    details: { usdAmount: quote.usdAmount, piAmount: quote.piAmount, piUsdRate: quote.piUsdRate },
  });

  logger.info({ quoteId: quote.id, piAmount: quote.piAmount, usd: quote.usdAmount }, 'quote created');
  return quote;
}

export interface CreateFixedPiQuoteInput {
  merchantId: string;
  piAmount: number;
  usdAmount: number;
  piUsdRate: number;
  productId?: string;
  source?: string;
}

/**
 * Create a quote with a fixed exact Pi amount (0% buffer, no USD-to-Pi conversion).
 * Used for server-derived exact shortfall top-up links.
 */
export function createFixedPiQuote(input: CreateFixedPiQuoteInput): Quote {
  const cfg = getConfig();
  const now = nowMs();
  const expiresAt = now + cfg.QUOTE_TTL_SECONDS * 1000;
  const source = input.source ?? 'fixed_pi_topup';

  const quote: Quote = {
    id: uuidv4(),
    merchantId: input.merchantId,
    productId: input.productId ?? null,
    usdAmount: input.usdAmount,
    piAmount: input.piAmount,
    piUsdRate: input.piUsdRate > 0 ? input.piUsdRate : 0.05,
    buffer: 0,
    source,
    status: 'pending',
    expiresAt,
    createdAt: now,
    consumedAt: null,
  };

  const db = getDb();
  db.prepare(
    `INSERT INTO quotes
       (id, merchant_id, product_id, usd_amount, pi_amount, pi_usd_rate,
        buffer, source, status, expires_at, created_at, consumed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, NULL)`,
  ).run(
    quote.id,
    quote.merchantId,
    quote.productId,
    quote.usdAmount,
    quote.piAmount,
    quote.piUsdRate,
    quote.buffer,
    quote.source,
    quote.expiresAt,
    quote.createdAt,
  );

  audit(db, {
    merchantId: quote.merchantId,
    entityType: 'quote',
    entityId: quote.id,
    action: 'created',
    details: { usdAmount: quote.usdAmount, piAmount: quote.piAmount, piUsdRate: quote.piUsdRate, fixedPi: true },
  });

  logger.info({ quoteId: quote.id, piAmount: quote.piAmount, fixedPi: true }, 'fixed-Pi quote created');
  return quote;
}

export function getQuote(quoteId: string, merchantId: string): Quote {
  const db = getDb();
  const row = db
    .prepare(`SELECT * FROM quotes WHERE id = ? AND merchant_id = ?`)
    .get(quoteId, merchantId) as DbQuote | undefined;

  if (!row) throw new QuoteNotFoundError(quoteId);
  return rowToQuote(row);
}

/**
 * Mark a quote as consumed. Concurrency-safe via atomic UPDATE with status check.
 * Returns the consumed quote or throws if expired/already consumed.
 */
export function consumeQuote(quoteId: string, merchantId: string): Quote {
  const db = getDb();
  const now = nowMs();

  // Read quote first (within transaction so we get consistent state)
  const consumeInTxn = db.transaction(() => {
    const row = db
      .prepare(`SELECT * FROM quotes WHERE id = ? AND merchant_id = ?`)
      .get(quoteId, merchantId) as DbQuote | undefined;

    if (!row) throw new QuoteNotFoundError(quoteId);

    if (row.status === 'consumed') throw new QuoteConsumedError(quoteId);

    // Check expiry (also mark expired quotes)
    if (now >= row.expires_at) {
      db.prepare(`UPDATE quotes SET status='expired' WHERE id=? AND status='pending'`).run(quoteId);
      throw new QuoteExpiredError(quoteId);
    }

    // Atomic: only succeed if still pending
    const info = db
      .prepare(
        `UPDATE quotes SET status='consumed', consumed_at=?
         WHERE id=? AND merchant_id=? AND status='pending'`,
      )
      .run(now, quoteId, merchantId);

    if (info.changes !== 1) {
      // Race: another request consumed it between our read and write
      const latest = db
        .prepare(`SELECT status FROM quotes WHERE id=?`)
        .get(quoteId) as { status: string } | undefined;
      if (latest?.status === 'consumed') throw new QuoteConsumedError(quoteId);
      throw new QuoteExpiredError(quoteId);
    }

    audit(db, {
      merchantId,
      entityType: 'quote',
      entityId: quoteId,
      action: 'consumed',
    });

    return db
      .prepare(`SELECT * FROM quotes WHERE id=?`)
      .get(quoteId) as DbQuote;
  });

  const row = consumeInTxn();
  return rowToQuote(row);
}

/** Expire all pending quotes past their expiry time. Call periodically. */
export function expireStaleQuotes(): number {
  const db = getDb();
  const info = db
    .prepare(`UPDATE quotes SET status='expired' WHERE status='pending' AND expires_at <= ?`)
    .run(nowMs());
  return info.changes;
}

// ── Row mapping ───────────────────────────────────────────────────────────────

interface DbQuote {
  id: string;
  merchant_id: string;
  product_id: string | null;
  usd_amount: number;
  pi_amount: number;
  pi_usd_rate: number;
  buffer: number;
  source: string;
  status: string;
  expires_at: number;
  created_at: number;
  consumed_at: number | null;
}

function rowToQuote(row: DbQuote): Quote {
  return {
    id: row.id,
    merchantId: row.merchant_id,
    productId: row.product_id,
    usdAmount: row.usd_amount,
    piAmount: row.pi_amount,
    piUsdRate: row.pi_usd_rate,
    buffer: row.buffer,
    source: row.source,
    status: row.status as Quote['status'],
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    consumedAt: row.consumed_at,
  };
}
