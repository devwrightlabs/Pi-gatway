import { v4 as uuidv4 } from 'uuid';
import { remainingRefundablePiMessage } from '../../cloudflare/pi-format.js';
import { getDb, nowMs } from '../db';
import { consumeQuote } from '../pegging/quotes';
import { QuoteExpiredError } from '../pegging/types';
import { clampedRefundPi, clampedRefundPiStroops, sumUsdCentsExact, centsToUsd, usdToCents } from '../pegging/compute';
import { getPiClient } from './pi-client';
import { requireMerchantPiApiKeyForCharge, type PiKeyMode } from '../merchants/pi-vault';
import { currentUtcMonthStartMs, getEffectiveTier, TIER_LIMITS } from '../billing/pro-plan';
import { ApiError } from '../api/errors';
import {
  Charge,
  ChargeStatus,
  ChargeNotFoundError,
  ChargeStateError,
  DuplicateChargeError,
  Refund,
  RefundStatus,
  RefundAmountError,
  UnderpaymentError,
  PaymentVerificationError,
} from './types';
import { audit } from '../audit';
import { logger } from '../logger';
import { recordChargeMeter } from '../metering/service';
import { enqueueWebhook } from '../webhooks/delivery';
import { dispatchMerchantAlert } from '../alerts/service';
import { isUnreconciledTopUp, parseChargeMetadata, piToStroops, reconcileTopUpCompletion } from './topup';

// ── Create Charge ─────────────────────────────────────────────────────────────

export interface CreateChargeInput {
  merchantId: string;
  quoteId: string;
  idempotencyKey: string;
  productRef?: string;
  metadata?: Record<string, unknown>;
  /** API key scope (test vs live). Defaults to 'test'. */
  mode?: 'test' | 'live';
}

export async function createCharge(input: CreateChargeInput): Promise<Charge> {
  const db = getDb();

  // Check idempotency: if this key already exists, handle retry vs conflict
  const existing = db
    .prepare(`SELECT * FROM charges WHERE merchant_id=? AND idempotency_key=?`)
    .get(input.merchantId, input.idempotencyKey) as DbCharge | undefined;

  if (existing) {
    if (String(existing.quote_id) === String(input.quoteId)) {
      // True retry of identical request — return existing charge idempotently
      return rowToCharge(existing);
    }
    // Same key but different quote — unresolvable conflict
    throw new DuplicateChargeError(existing.id);
  }

  // Enforce Starter 25 Live checkouts/month cap (Test Mode is always unlimited)
  const chargeMode = input.mode === 'live' ? 'live' : 'test';
  if (chargeMode === 'live') {
    const mRow = db
      .prepare('SELECT subscription_tier, tier_expires_at FROM merchants WHERE id=?')
      .get(input.merchantId) as { subscription_tier: string | null; tier_expires_at: number | null } | undefined;
    const eff = getEffectiveTier(mRow?.subscription_tier ?? 'free', mRow?.tier_expires_at ?? null);
    const liveLimit = TIER_LIMITS[eff.tier].liveCheckoutsPerMonth;
    if (liveLimit !== null) {
      const used = Number(
        (
          db
            .prepare(`SELECT COUNT(*) AS cnt FROM charges WHERE merchant_id=? AND mode='live' AND created_at >= ?`)
            .get(input.merchantId, currentUtcMonthStartMs()) as { cnt: number } | undefined
        )?.cnt ?? 0,
      );
      if (used >= liveLimit) {
        throw new ApiError(
          402,
          'TIER_LIMIT_REACHED',
          `Starter plan includes up to ${liveLimit} Live checkouts per month (${used}/${liveLimit} used). Upgrade to Pro for unlimited Live checkouts.`,
          { limit: liveLimit, used, upgradeUrl: '/pricing' },
        );
      }
    }
  }

  // Consume the quote atomically — throws if expired/consumed/not found
  const quote = consumeQuote(input.quoteId, input.merchantId);

  const now = nowMs();
  const chargeId = uuidv4();

  const charge: Charge = {
    id: chargeId,
    merchantId: input.merchantId,
    quoteId: input.quoteId,
    idempotencyKey: input.idempotencyKey,
    piPaymentId: null,
    productId: quote.productId,
    productRef: input.productRef ?? null,
    usdAmount: quote.usdAmount,
    piAmountQuoted: quote.piAmount,
    piAmountPaid: null,
    piUsdRate: quote.piUsdRate,
    status: 'pending',
    failureReason: null,
    metadata: input.metadata ?? null,
    entitlementGranted: false,
    createdAt: now,
    approvedAt: null,
    completedAt: null,
    failedAt: null,
  };

  db.prepare(
    `INSERT INTO charges
       (id, merchant_id, quote_id, idempotency_key, pi_payment_id, product_id,
        product_ref, usd_amount, pi_amount_quoted, pi_amount_paid, pi_usd_rate,
        status, failure_reason, metadata, entitlement_granted, mode,
        created_at, approved_at, completed_at, failed_at)
     VALUES (?,?,?,?,NULL,?,?,?,?,NULL,?,'pending',NULL,?,0,?,?,NULL,NULL,NULL)`,
  ).run(
    charge.id,
    charge.merchantId,
    charge.quoteId,
    charge.idempotencyKey,
    charge.productId,
    charge.productRef,
    charge.usdAmount,
    charge.piAmountQuoted,
    charge.piUsdRate,
    charge.metadata ? JSON.stringify(charge.metadata) : null,
    input.mode === 'live' ? 'live' : 'test',
    charge.createdAt,
  );

  audit(db, {
    merchantId: charge.merchantId,
    entityType: 'charge',
    entityId: charge.id,
    action: 'created',
    details: { quoteId: charge.quoteId, usdAmount: charge.usdAmount, piAmountQuoted: charge.piAmountQuoted },
  });

  logger.info({ chargeId: charge.id, merchantId: charge.merchantId }, 'charge created');
  return charge;
}

// ── Approve Charge ─────────────────────────────────────────────────────────────

export interface ApproveChargeInput {
  chargeId: string;
  merchantId: string;
  piPaymentId: string;
}

export async function approveCharge(input: ApproveChargeInput): Promise<Charge> {
  const db = getDb();
  const existing = requireCharge(db, input.chargeId, input.merchantId);

  // Idempotent: if already approved with the same payment ID, succeed
  if (existing.status === 'approved' && existing.pi_payment_id === input.piPaymentId) {
    return rowToCharge(existing);
  }
  if (existing.status !== 'pending') {
    throw new ChargeStateError(input.chargeId, existing.status, 'pending');
  }

  // Quote expiry is enforced at settlement (checkout links, invoices, SDK, POS).
  {
    const q = db.prepare('SELECT expires_at FROM quotes WHERE id=?').get(existing.quote_id) as { expires_at: number } | undefined;
    if (q && q.expires_at < nowMs()) throw new QuoteExpiredError(existing.quote_id);
  }

  // Resolve merchant's Pi API key for this charge's mode (live fails closed without a vaulted key)
  const chargeMode: PiKeyMode = ((existing as unknown as { mode?: string }).mode === 'test') ? 'test' : 'live';
  // Fail closed (HTTP 422 MERCHANT_PI_KEY_REQUIRED) BEFORE any Pi Network API call.
  const apiKeyOverride = requireMerchantPiApiKeyForCharge(db, input.merchantId, chargeMode);

  // Verify payment with Pi Network API and enforce strict amount check (fail closed)
  const piClient = getPiClient();
  const piRecord = await piClient.getPayment(input.piPaymentId, apiKeyOverride);
  if (!piRecord || typeof piRecord.amount !== 'number' || !Number.isFinite(piRecord.amount)) {
    throw new PaymentVerificationError(`Pi payment ${input.piPaymentId} could not be verified`);
  }
  {
    const meta = parseChargeMetadata(existing.metadata);
    const fixedStroopsRaw = typeof meta['fixedPiStroops'] === 'string' ? meta['fixedPiStroops'] : null;
    if (fixedStroopsRaw) {
      if (piToStroops(piRecord.amount) < BigInt(fixedStroopsRaw)) {
        throw new UnderpaymentError(existing.pi_amount_quoted, piRecord.amount);
      }
    } else if (piRecord.amount < existing.pi_amount_quoted * 0.9999) {
      throw new UnderpaymentError(existing.pi_amount_quoted, piRecord.amount);
    }
  }

  await piClient.approvePayment(input.piPaymentId, apiKeyOverride);

  const approveTxn = db.transaction((): DbCharge => {
    const row = requireCharge(db, input.chargeId, input.merchantId);
    if (row.status === 'approved' && row.pi_payment_id === input.piPaymentId) {
      return row;
    }
    if (row.status !== 'pending') {
      throw new ChargeStateError(input.chargeId, row.status, 'pending');
    }

    db.prepare(
      `UPDATE charges SET status='approved', pi_payment_id=?, approved_at=?
       WHERE id=? AND merchant_id=? AND status='pending'`,
    ).run(input.piPaymentId, nowMs(), input.chargeId, input.merchantId);

    audit(db, {
      merchantId: input.merchantId,
      entityType: 'charge',
      entityId: input.chargeId,
      action: 'approved',
      details: { piPaymentId: input.piPaymentId, verifiedPiAmount: piRecord.amount },
    });

    return db
      .prepare(`SELECT * FROM charges WHERE id=?`)
      .get(input.chargeId) as DbCharge;
  });

  const updatedRow = approveTxn();
  const charge = rowToCharge(updatedRow);
  logger.info({ chargeId: charge.id, piPaymentId: input.piPaymentId }, 'charge approved');
  return charge;
}

// ── Complete Charge ────────────────────────────────────────────────────────────

export interface CompleteChargeInput {
  chargeId: string;
  merchantId: string;
  piPaymentId: string;
  txid: string;
  paidPiAmount: number;
}

export async function completeCharge(input: CompleteChargeInput): Promise<Charge> {
  const db = getDb();
  const preRow = requireCharge(db, input.chargeId, input.merchantId);

  // Idempotent: already completed → finish pending top-up reconciliation if needed, then return
  if (preRow.status === 'completed') {
    if (isUnreconciledTopUp(preRow)) {
      const retryRow = db.transaction((): DbCharge => {
        const fresh = requireCharge(db, input.chargeId, input.merchantId);
        if (isUnreconciledTopUp(fresh)) {
          reconcileTopUpCompletion(db, fresh, fresh.pi_amount_paid ?? input.paidPiAmount, nowMs());
          return db.prepare(`SELECT * FROM charges WHERE id=?`).get(input.chargeId) as DbCharge;
        }
        return fresh;
      })();
      return rowToCharge(retryRow);
    }
    return rowToCharge(preRow);
  }

  // Refuse completion when the charge was approved after its quote expired.
  {
    const q = db.prepare('SELECT expires_at FROM quotes WHERE id=?').get(preRow.quote_id) as { expires_at: number } | undefined;
    if (q && preRow.approved_at && preRow.approved_at > q.expires_at) throw new QuoteExpiredError(preRow.quote_id);
  }

  // Strict underpayment check FIRST (exact integer stroops for fixed-Pi top-ups; 0.01% tolerance otherwise)
  {
    const meta = parseChargeMetadata(preRow.metadata);
    const fixedStroopsRaw = typeof meta['fixedPiStroops'] === 'string' ? meta['fixedPiStroops'] : null;
    if (fixedStroopsRaw) {
      if (piToStroops(input.paidPiAmount) < BigInt(fixedStroopsRaw)) {
        throw new UnderpaymentError(preRow.pi_amount_quoted, input.paidPiAmount);
      }
    } else if (input.paidPiAmount < preRow.pi_amount_quoted * 0.9999) {
      throw new UnderpaymentError(preRow.pi_amount_quoted, input.paidPiAmount);
    }
  }

  if (preRow.status !== 'approved') {
    throw new ChargeStateError(input.chargeId, preRow.status, 'approved');
  }

  if (preRow.pi_payment_id !== input.piPaymentId) {
    throw new ChargeStateError(
      input.chargeId,
      'pi_payment_id_mismatch',
      `Expected ${preRow.pi_payment_id}, got ${input.piPaymentId}`,
    );
  }

  // Resolve merchant's Pi API key for this charge's mode (live fails closed without a vaulted key)
  const chargeMode: PiKeyMode = ((preRow as unknown as { mode?: string }).mode === 'test') ? 'test' : 'live';
  // Fail closed (HTTP 422 MERCHANT_PI_KEY_REQUIRED) BEFORE any Pi Network API call.
  const apiKeyOverride = requireMerchantPiApiKeyForCharge(db, input.merchantId, chargeMode);

  // Verify with Pi Network API (fail closed) and cross-check verified on-chain amount
  const piClient = getPiClient();
  const piRecord = await piClient.completePayment(input.piPaymentId, input.txid, apiKeyOverride);
  const verifiedAmount = typeof piRecord?.amount === 'number' && Number.isFinite(piRecord.amount)
    ? piRecord.amount
    : input.paidPiAmount;

  {
    const meta = parseChargeMetadata(preRow.metadata);
    const fixedStroopsRaw = typeof meta['fixedPiStroops'] === 'string' ? meta['fixedPiStroops'] : null;
    if (fixedStroopsRaw) {
      if (piToStroops(verifiedAmount) < BigInt(fixedStroopsRaw)) {
        throw new UnderpaymentError(preRow.pi_amount_quoted, verifiedAmount);
      }
    } else if (verifiedAmount < preRow.pi_amount_quoted * 0.9999) {
      throw new UnderpaymentError(preRow.pi_amount_quoted, verifiedAmount);
    }
  }

  const effectivePaidPi = Math.min(input.paidPiAmount, verifiedAmount);

  const completeTxn = db.transaction((): DbCharge => {
    const row = requireCharge(db, input.chargeId, input.merchantId);
    if (row.status === 'completed') return row;
    if (row.status !== 'approved') {
      throw new ChargeStateError(input.chargeId, row.status, 'approved');
    }

    const now = nowMs();

    // Atomic complete
    const info = db.prepare(
      `UPDATE charges
         SET status='completed', pi_amount_paid=?, completed_at=?, entitlement_granted=1
       WHERE id=? AND merchant_id=? AND status='approved'`,
    ).run(effectivePaidPi, now, input.chargeId, input.merchantId);

    if (info.changes !== 1) {
      return db.prepare(`SELECT * FROM charges WHERE id=?`).get(input.chargeId) as DbCharge;
    }

    audit(db, {
      merchantId: input.merchantId,
      entityType: 'charge',
      entityId: input.chargeId,
      action: 'completed',
      details: { txid: input.txid, paidPi: effectivePaidPi },
    });

    const completedRow = db.prepare(`SELECT * FROM charges WHERE id=?`).get(input.chargeId) as DbCharge;
    reconcileTopUpCompletion(db, completedRow, effectivePaidPi, now);
    return completedRow;
  });

  const finalRow = completeTxn();
  const charge = rowToCharge(finalRow);

  // Post-completion side effects (non-blocking)
  if (charge.status === 'completed') {
    recordChargeMeter(charge).catch((e) =>
      logger.error({ err: e, chargeId: charge.id }, 'metering record failed'),
    );
    dispatchMerchantAlert(charge.merchantId, {
      eventType: 'charge.completed',
      title: 'Payment completed',
      message: `Charge ${charge.id.slice(0, 8)} settled via Pi Network.`,
      usdAmount: charge.usdAmount,
      piAmount: charge.piAmountPaid ?? charge.piAmountQuoted,
      chargeId: charge.id,
      mode: 'live',
    }).catch(() => null);
    enqueueWebhook(charge, 'charge.completed').catch((e) =>
      logger.error({ err: e, chargeId: charge.id }, 'webhook enqueue failed'),
    );
  } else if (charge.status === 'rejected') {
    enqueueWebhook(charge, 'charge.failed').catch((e) =>
      logger.error({ err: e, chargeId: charge.id }, 'webhook enqueue failed'),
    );
  }

  logger.info({ chargeId: charge.id, status: charge.status }, 'charge completion processed');
  return charge;
}

// ── Fail Charge ────────────────────────────────────────────────────────────────

export function failCharge(chargeId: string, merchantId: string, reason: string): Charge {
  const db = getDb();
  const row = requireCharge(db, chargeId, merchantId);
  if (row.status === 'failed' || row.status === 'completed' || row.status === 'rejected') {
    return rowToCharge(row);
  }
  const now = nowMs();
  db.prepare(
    `UPDATE charges SET status='failed', failure_reason=?, failed_at=? WHERE id=?`,
  ).run(reason, now, chargeId);

  audit(db, {
    merchantId,
    entityType: 'charge',
    entityId: chargeId,
    action: 'failed',
    details: { reason },
  });

  const updated = db.prepare(`SELECT * FROM charges WHERE id=?`).get(chargeId) as DbCharge;
  const charge = rowToCharge(updated);

  enqueueWebhook(charge, 'charge.failed').catch(() => null);
  return charge;
}

// ── Get Charge ─────────────────────────────────────────────────────────────────

export function getCharge(chargeId: string, merchantId: string): Charge {
  const db = getDb();
  const row = db
    .prepare(`SELECT * FROM charges WHERE id=? AND merchant_id=?`)
    .get(chargeId, merchantId) as DbCharge | undefined;
  if (!row) throw new ChargeNotFoundError(chargeId);
  return rowToCharge(row);
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function requireCharge(db: ReturnType<typeof getDb>, id: string, merchantId: string): DbCharge {
  const row = db
    .prepare(`SELECT * FROM charges WHERE id=? AND merchant_id=?`)
    .get(id, merchantId) as DbCharge | undefined;
  if (!row) throw new ChargeNotFoundError(id);
  return row;
}

interface DbCharge {
  id: string;
  merchant_id: string;
  quote_id: string;
  idempotency_key: string;
  pi_payment_id: string | null;
  product_id: string | null;
  product_ref: string | null;
  usd_amount: number;
  pi_amount_quoted: number;
  pi_amount_paid: number | null;
  pi_usd_rate: number;
  status: string;
  failure_reason: string | null;
  metadata: string | null;
  entitlement_granted: number;
  created_at: number;
  approved_at: number | null;
  completed_at: number | null;
  failed_at: number | null;
}

export function rowToCharge(row: DbCharge): Charge {
  return {
    id: row.id,
    merchantId: row.merchant_id,
    quoteId: row.quote_id,
    idempotencyKey: row.idempotency_key,
    piPaymentId: row.pi_payment_id,
    productId: row.product_id,
    productRef: row.product_ref,
    usdAmount: row.usd_amount,
    piAmountQuoted: row.pi_amount_quoted,
    piAmountPaid: row.pi_amount_paid,
    piUsdRate: row.pi_usd_rate,
    status: row.status as ChargeStatus,
    failureReason: row.failure_reason,
    metadata: row.metadata ? (JSON.parse(row.metadata) as Record<string, unknown>) : null,
    entitlementGranted: row.entitlement_granted === 1,
    createdAt: row.created_at,
    approvedAt: row.approved_at,
    completedAt: row.completed_at,
    failedAt: row.failed_at,
  };
}

// ── List Charges ──────────────────────────────────────────────────────────────

export function listCharges(merchantId: string, limit = 100): Array<Charge & { refundedUsdAmount: number }> {
  const db = getDb();
  const rows = db
    .prepare(`SELECT * FROM charges WHERE merchant_id=? ORDER BY created_at DESC LIMIT ?`)
    .all(merchantId, limit) as DbCharge[];

  return rows.map((row) => {
    const charge = rowToCharge(row);
    const refundedUsdAmount = getRefundedUsdAmount(charge.id);
    return { ...charge, refundedUsdAmount };
  });
}

export function getRefundedUsdAmount(chargeId: string): number {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(usd_amount), 0) AS total
       FROM refunds WHERE charge_id=? AND status IN ('recorded', 'completed')`,
    )
    .get(chargeId) as { total: number } | undefined;
  return +(row?.total ?? 0).toFixed(2);
}

// ── Refunds ───────────────────────────────────────────────────────────────────

export interface RefundChargeInput {
  chargeId: string;
  merchantId: string;
  usdAmount?: number;
  reason?: string;
}

export interface RefundChargeResult {
  refund: Refund;
  charge: Charge;
}

export async function refundCharge(input: RefundChargeInput): Promise<RefundChargeResult> {
  const db = getDb();

  const refundTxn = db.transaction(() => {
    const row = requireCharge(db, input.chargeId, input.merchantId);

    const previousPi = (): number[] =>
      (db.prepare(
        "SELECT pi_amount FROM refunds WHERE charge_id=? AND status IN ('recorded', 'completed')",
      ).all(input.chargeId) as Array<{ pi_amount: number }>).map((refund) => refund.pi_amount);

    if (row.status !== 'completed' && row.status !== 'partially_refunded') {
      const error = new ChargeStateError(input.chargeId, row.status, 'completed');
      if (row.status === 'refunded') {
        error.message = remainingRefundablePiMessage(
          clampedRefundPiStroops(0, row.usd_amount, row.pi_amount_paid ?? row.pi_amount_quoted, previousPi()),
        );
      }
      throw error;
    }

    const sumRow = db
      .prepare(
        `SELECT COALESCE(SUM(usd_amount), 0) AS total
         FROM refunds WHERE charge_id=? AND status IN ('recorded', 'completed')`,
      )
      .get(input.chargeId) as { total: number } | undefined;

    const alreadyRefundedUsd = sumUsdCentsExact([sumRow?.total ?? 0]);
    const remainingUsd = centsToUsd(usdToCents(row.usd_amount) - usdToCents(alreadyRefundedUsd));

    if (remainingUsd <= 0) {
      const error = new ChargeStateError(input.chargeId, 'refunded', 'completed');
      error.message = remainingRefundablePiMessage(0n);
      throw error;
    }

    const refundUsd =
      input.usdAmount !== undefined ? centsToUsd(usdToCents(Number(input.usdAmount))) : remainingUsd;

    if (!Number.isFinite(refundUsd) || refundUsd <= 0) {
      throw new RefundAmountError('Refund amount must be greater than 0');
    }

    if (usdToCents(refundUsd) > usdToCents(remainingUsd)) {
      throw new RefundAmountError(
        remainingRefundablePiMessage(
          clampedRefundPiStroops(remainingUsd, row.usd_amount, row.pi_amount_paid ?? row.pi_amount_quoted, previousPi()),
        ),
      );
    }

    const paidPi = row.pi_amount_paid ?? row.pi_amount_quoted;
    const refundPi = clampedRefundPi(refundUsd, row.usd_amount, paidPi, previousPi());

    const now = nowMs();
    const refundId = uuidv4();
    const reason = input.reason?.trim() ? input.reason.trim() : null;

    db.prepare(
      `INSERT INTO refunds (id, charge_id, merchant_id, usd_amount, pi_amount, reason, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'recorded', ?)`,
    ).run(refundId, input.chargeId, input.merchantId, refundUsd, refundPi, reason, now);

    const newTotalRefunded = centsToUsd(usdToCents(alreadyRefundedUsd) + usdToCents(refundUsd));
    const newStatus: ChargeStatus =
      usdToCents(newTotalRefunded) >= usdToCents(row.usd_amount) ? 'refunded' : 'partially_refunded';

    if (newStatus === 'refunded') {
      db.prepare(`UPDATE charges SET status=?, entitlement_granted=0 WHERE id=? AND merchant_id=?`).run(
        newStatus,
        input.chargeId,
        input.merchantId,
      );
    } else {
      db.prepare(`UPDATE charges SET status=? WHERE id=? AND merchant_id=?`).run(
        newStatus,
        input.chargeId,
        input.merchantId,
      );
    }

    audit(db, {
      merchantId: input.merchantId,
      entityType: 'refund',
      entityId: refundId,
      action: 'created',
      details: {
        chargeId: input.chargeId,
        usdAmount: refundUsd,
        piAmount: refundPi,
        reason,
        chargeStatus: newStatus,
      },
    });

    const updatedChargeRow = db
      .prepare(`SELECT * FROM charges WHERE id=?`)
      .get(input.chargeId) as DbCharge;

    const refund: Refund = {
      id: refundId,
      chargeId: input.chargeId,
      merchantId: input.merchantId,
      usdAmount: refundUsd,
      piAmount: refundPi,
      reason,
      status: 'recorded',
      createdAt: now,
    };

    return { refund, charge: rowToCharge(updatedChargeRow) };
  });

  const result = refundTxn();

  dispatchMerchantAlert(result.charge.merchantId, {
    eventType: 'refund.recorded',
    title: 'Refund recorded',
    message: `Refund recorded for charge ${result.charge.id.slice(0, 8)} (manual Pi payout required).`,
    usdAmount: result.refund.usdAmount,
    piAmount: result.refund.piAmount,
    chargeId: result.charge.id,
    mode: 'live',
  }).catch(() => null);
  enqueueWebhook(result.charge, 'charge.refunded').catch((e) =>
    logger.error({ err: e, chargeId: result.charge.id, refundId: result.refund.id }, 'refund webhook enqueue failed'),
  );

  logger.info(
    { refundId: result.refund.id, chargeId: result.charge.id, usdAmount: result.refund.usdAmount },
    'charge refunded',
  );

  return result;
}

export function listRefunds(merchantId: string, chargeId?: string): Refund[] {
  const db = getDb();
  const rows = chargeId
    ? (db
        .prepare(`SELECT * FROM refunds WHERE merchant_id=? AND charge_id=? ORDER BY created_at DESC`)
        .all(merchantId, chargeId) as DbRefund[])
    : (db
        .prepare(`SELECT * FROM refunds WHERE merchant_id=? ORDER BY created_at DESC`)
        .all(merchantId) as DbRefund[]);
  return rows.map(rowToRefund);
}

interface DbRefund {
  id: string;
  charge_id: string;
  merchant_id: string;
  usd_amount: number;
  pi_amount: number;
  reason: string | null;
  status: string;
  created_at: number;
}

function rowToRefund(row: DbRefund): Refund {
  return {
    id: row.id,
    chargeId: row.charge_id,
    merchantId: row.merchant_id,
    usdAmount: row.usd_amount,
    piAmount: row.pi_amount,
    reason: row.reason,
    status: row.status as RefundStatus,
    createdAt: row.created_at,
  };
}
