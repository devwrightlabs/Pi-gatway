import { v4 as uuidv4 } from 'uuid';
import { getDb, nowMs } from '../db';
import { getConfig } from '../config';
import { consumeQuote } from '../pegging/quotes';
import { isWithinTolerance } from '../pegging/compute';
import { getPiClient } from './pi-client';
import {
  Charge,
  ChargeStatus,
  ChargeNotFoundError,
  ChargeStateError,
  DuplicateChargeError,
} from './types';
import { audit } from '../audit';
import { logger } from '../logger';
import { recordChargeMeter } from '../metering/service';
import { enqueueWebhook } from '../webhooks/delivery';

// ── Create Charge ─────────────────────────────────────────────────────────────

export interface CreateChargeInput {
  merchantId: string;
  quoteId: string;
  idempotencyKey: string;
  productRef?: string;
  metadata?: Record<string, unknown>;
}

export async function createCharge(input: CreateChargeInput): Promise<Charge> {
  const db = getDb();

  // Check idempotency: if this key already exists, handle retry vs conflict
  const existing = db
    .prepare(`SELECT * FROM charges WHERE merchant_id=? AND idempotency_key=?`)
    .get(input.merchantId, input.idempotencyKey) as DbCharge | undefined;

  if (existing) {
    if (existing.quote_id === input.quoteId) {
      // True retry of identical request — return existing charge idempotently
      return rowToCharge(existing);
    }
    // Same key but different quote — unresolvable conflict
    throw new DuplicateChargeError(existing.id);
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
        status, failure_reason, metadata, entitlement_granted,
        created_at, approved_at, completed_at, failed_at)
     VALUES (?,?,?,?,NULL,?,?,?,?,NULL,?,'pending',NULL,?,0,?,NULL,NULL,NULL)`,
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

  const approveTxn = db.transaction(async () => {
    const row = requireCharge(db, input.chargeId, input.merchantId);

    // Idempotent: if already approved with the same payment ID, succeed
    if (row.status === 'approved' && row.pi_payment_id === input.piPaymentId) {
      return row;
    }
    if (row.status !== 'pending') {
      throw new ChargeStateError(input.chargeId, row.status, 'pending');
    }

    // Validate quote is still fresh — already consumed, but check it wasn't somehow expired
    // (The quote TTL is independent; quote was consumed at createCharge time)

    db.prepare(
      `UPDATE charges SET status='approved', pi_payment_id=?, approved_at=?
       WHERE id=? AND merchant_id=? AND status='pending'`,
    ).run(input.piPaymentId, nowMs(), input.chargeId, input.merchantId);

    audit(db, {
      merchantId: input.merchantId,
      entityType: 'charge',
      entityId: input.chargeId,
      action: 'approved',
      details: { piPaymentId: input.piPaymentId },
    });

    return db
      .prepare(`SELECT * FROM charges WHERE id=?`)
      .get(input.chargeId) as DbCharge;
  });

  // Approve with Pi Network API
  const piClient = getPiClient();
  await piClient.approvePayment(input.piPaymentId);

  const updatedRow = await approveTxn();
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
  const cfg = getConfig();

  const completeTxn = db.transaction((): DbCharge => {
    const row = requireCharge(db, input.chargeId, input.merchantId);

    // Idempotent: already completed → return as-is
    if (row.status === 'completed') {
      return row;
    }

    if (row.status !== 'approved') {
      throw new ChargeStateError(input.chargeId, row.status, 'approved');
    }

    // Verify piPaymentId matches
    if (row.pi_payment_id !== input.piPaymentId) {
      throw new ChargeStateError(
        input.chargeId,
        'pi_payment_id_mismatch',
        `Expected ${row.pi_payment_id}, got ${input.piPaymentId}`,
      );
    }

    const now = nowMs();

    // Amount tolerance check
    if (!isWithinTolerance(row.pi_amount_quoted, input.paidPiAmount, cfg.PAYMENT_AMOUNT_TOLERANCE)) {
      db.prepare(
        `UPDATE charges SET status='rejected', failure_reason=?, pi_amount_paid=?, failed_at=?
         WHERE id=?`,
      ).run(
        `Paid amount ${input.paidPiAmount} Pi is outside tolerance of quoted ${row.pi_amount_quoted} Pi`,
        input.paidPiAmount,
        now,
        input.chargeId,
      );
      audit(db, {
        merchantId: input.merchantId,
        entityType: 'charge',
        entityId: input.chargeId,
        action: 'rejected',
        details: { quotedPi: row.pi_amount_quoted, paidPi: input.paidPiAmount, tolerance: cfg.PAYMENT_AMOUNT_TOLERANCE },
      });
      return db.prepare(`SELECT * FROM charges WHERE id=?`).get(input.chargeId) as DbCharge;
    }

    // Atomic complete
    const info = db.prepare(
      `UPDATE charges
         SET status='completed', pi_amount_paid=?, completed_at=?, entitlement_granted=1
       WHERE id=? AND merchant_id=? AND status='approved'`,
    ).run(input.paidPiAmount, now, input.chargeId, input.merchantId);

    if (info.changes !== 1) {
      // Race condition — re-read and return current state
      return db.prepare(`SELECT * FROM charges WHERE id=?`).get(input.chargeId) as DbCharge;
    }

    audit(db, {
      merchantId: input.merchantId,
      entityType: 'charge',
      entityId: input.chargeId,
      action: 'completed',
      details: { txid: input.txid, paidPi: input.paidPiAmount },
    });

    return db.prepare(`SELECT * FROM charges WHERE id=?`).get(input.chargeId) as DbCharge;
  });

  // Call Pi Network API to complete
  const piClient = getPiClient();
  await piClient.completePayment(input.piPaymentId, input.txid);

  const finalRow = completeTxn();
  const charge = rowToCharge(finalRow);

  // Post-completion side effects (non-blocking)
  if (charge.status === 'completed') {
    recordChargeMeter(charge).catch((e) =>
      logger.error({ err: e, chargeId: charge.id }, 'metering record failed'),
    );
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
