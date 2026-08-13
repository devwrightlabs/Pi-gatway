import { v4 as uuidv4 } from 'uuid';
import { getDb, nowMs } from '../db';
import { getConfig } from '../config';
import { Charge } from '../payment/types';
import { WebhookPayload, WebhookEventType, WebhookDelivery, DeliveryStatus } from './types';
import { buildSignatureHeader } from './verify';
import { getMerchant as getMerchantSvc } from '../merchants/service';
import { audit } from '../audit';
import { logger } from '../logger';

// ── Enqueue ───────────────────────────────────────────────────────────────────

export async function enqueueWebhook(charge: Charge, event: WebhookEventType): Promise<void> {
  const db = getDb();
  const merchant = getMerchantSvc(charge.merchantId);
  if (!merchant.webhookUrl) return; // no webhook configured

  // Get merchant secret key for signing
  const secretKey = getMerchantSecretKeyRaw(charge.merchantId);
  if (!secretKey) {
    logger.warn({ merchantId: charge.merchantId }, 'no active secret key for webhook signing');
    return;
  }

  const payload: WebhookPayload = {
    event,
    chargeId: charge.id,
    merchantId: charge.merchantId,
    status: charge.status,
    usdAmount: charge.usdAmount,
    piAmountQuoted: charge.piAmountQuoted,
    piAmountPaid: charge.piAmountPaid,
    piUsdRate: charge.piUsdRate,
    productRef: charge.productRef,
    metadata: charge.metadata,
    timestamp: nowMs(),
  };

  const payloadJson = JSON.stringify(payload);
  const signature = buildSignatureHeader(payloadJson, secretKey);
  const deliveryId = uuidv4();
  const now = nowMs();

  db.prepare(
    `INSERT INTO webhook_deliveries
       (id, merchant_id, charge_id, event_type, payload, signature, status,
        attempt_count, next_attempt_at, last_attempt_at, last_error, created_at, delivered_at)
     VALUES (?,?,?,?,?,?,'pending',0,?,NULL,NULL,?,NULL)`,
  ).run(deliveryId, charge.merchantId, charge.id, event, payloadJson, signature, now, now);

  audit(db, {
    merchantId: charge.merchantId,
    entityType: 'webhook',
    entityId: deliveryId,
    action: 'enqueued',
    details: { event, chargeId: charge.id },
  });

  // Attempt immediate delivery (non-blocking)
  attemptDelivery(deliveryId, merchant.webhookUrl, payloadJson, signature).catch(() => null);
}

// ── Delivery attempt ──────────────────────────────────────────────────────────

export async function attemptDelivery(
  deliveryId: string,
  webhookUrl: string,
  payloadJson: string,
  signature: string,
): Promise<boolean> {
  const db = getDb();
  const cfg = getConfig();
  const now = nowMs();

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), cfg.WEBHOOK_DELIVERY_TIMEOUT_MS);

  let success = false;
  let lastError: string | null = null;

  try {
    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-PiPeg-Signature': signature,
        'X-PiPeg-Delivery': deliveryId,
      },
      body: payloadJson,
      signal: controller.signal,
    });
    success = res.ok; // 2xx = delivered
    if (!success) lastError = `HTTP ${res.status}`;
  } catch (err: unknown) {
    lastError = err instanceof Error ? err.message : String(err);
  } finally {
    clearTimeout(timeout);
  }

  if (success) {
    db.prepare(
      `UPDATE webhook_deliveries
         SET status='delivered', delivered_at=?, last_attempt_at=?, attempt_count=attempt_count+1
       WHERE id=?`,
    ).run(now, now, deliveryId);

    audit(db, {
      entityType: 'webhook',
      entityId: deliveryId,
      action: 'delivered',
    });
    logger.info({ deliveryId }, 'webhook delivered');
    return true;
  }

  // Failed — schedule retry or exhaust
  const row = db.prepare(`SELECT * FROM webhook_deliveries WHERE id=?`).get(deliveryId) as DbDelivery;
  const attemptCount = (row?.attempt_count ?? 0) + 1;
  const retryIntervals = cfg.WEBHOOK_RETRY_INTERVALS_MS;

  if (attemptCount >= retryIntervals.length + 1) {
    db.prepare(
      `UPDATE webhook_deliveries
         SET status='exhausted', last_attempt_at=?, attempt_count=?, last_error=?, next_attempt_at=NULL
       WHERE id=?`,
    ).run(now, attemptCount, lastError, deliveryId);
    logger.warn({ deliveryId, lastError, attemptCount }, 'webhook delivery exhausted');
  } else {
    const nextDelay = retryIntervals[attemptCount - 1] ?? retryIntervals[retryIntervals.length - 1];
    const nextAttemptAt = now + nextDelay;
    db.prepare(
      `UPDATE webhook_deliveries
         SET last_attempt_at=?, attempt_count=?, last_error=?, next_attempt_at=?
       WHERE id=?`,
    ).run(now, attemptCount, lastError, nextAttemptAt, deliveryId);
    logger.warn({ deliveryId, lastError, nextAttemptAt, attemptCount }, 'webhook delivery failed, will retry');
  }

  return false;
}

/** Process all pending webhook deliveries that are due. Call from a scheduled job. */
export async function drainWebhookQueue(): Promise<void> {
  const db = getDb();
  const now = nowMs();
  const due = db
    .prepare(
      `SELECT wd.*, m.webhook_url
       FROM webhook_deliveries wd
       JOIN merchants m ON m.id = wd.merchant_id
       WHERE wd.status='pending' AND wd.next_attempt_at <= ? AND m.webhook_url IS NOT NULL
       LIMIT 50`,
    )
    .all(now) as (DbDelivery & { webhook_url: string })[];

  await Promise.allSettled(
    due.map((d) => attemptDelivery(d.id, d.webhook_url, d.payload, d.signature)),
  );
}

/** Get a delivery record by ID (for redelivery endpoint). */
export function getDelivery(deliveryId: string, merchantId: string): WebhookDelivery | null {
  const db = getDb();
  const row = db
    .prepare(`SELECT * FROM webhook_deliveries WHERE id=? AND merchant_id=?`)
    .get(deliveryId, merchantId) as DbDelivery | undefined;
  return row ? rowToDelivery(row) : null;
}

/** Redeliver a specific webhook delivery immediately. */
export async function redeliverWebhook(deliveryId: string, merchantId: string): Promise<boolean> {
  const db = getDb();
  const merchant = getMerchantSvc(merchantId);
  if (!merchant.webhookUrl) return false;

  const row = db
    .prepare(`SELECT * FROM webhook_deliveries WHERE id=? AND merchant_id=?`)
    .get(deliveryId, merchantId) as DbDelivery | undefined;
  if (!row) return false;

  // Reset to pending for re-attempt
  db.prepare(
    `UPDATE webhook_deliveries SET status='pending', next_attempt_at=? WHERE id=?`,
  ).run(nowMs(), deliveryId);

  return attemptDelivery(deliveryId, merchant.webhookUrl, row.payload, row.signature);
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function getMerchantSecretKeyRaw(_merchantId: string): string | null {
  // We store hashes, not raw keys. For signing, we use the merchant's secret key hash
  // as the HMAC secret — this is a deliberate design: the operator knows all key hashes,
  // and merchants verify by re-hashing their own key to compare.
  //
  // In production, the merchant's raw secret key is the signing secret.
  // Since we only store hashes, we use the hash itself as the HMAC input.
  // Merchants are told: sign_secret = SHA256(your_secret_key).
  //
  // This is consistent and verifiable on both sides without storing raw keys.
  const db = getDb();
  const row = db
    .prepare(
      `SELECT key_hash FROM api_keys
       WHERE merchant_id=? AND key_type='secret' AND status='active'
       ORDER BY created_at DESC LIMIT 1`,
    )
    .get(_merchantId) as { key_hash: string } | undefined;
  return row?.key_hash ?? null;
}

interface DbDelivery {
  id: string;
  merchant_id: string;
  charge_id: string;
  event_type: string;
  payload: string;
  signature: string;
  status: string;
  attempt_count: number;
  next_attempt_at: number | null;
  last_attempt_at: number | null;
  last_error: string | null;
  created_at: number;
  delivered_at: number | null;
}

function rowToDelivery(row: DbDelivery): WebhookDelivery {
  return {
    id: row.id,
    merchantId: row.merchant_id,
    chargeId: row.charge_id,
    eventType: row.event_type as WebhookEventType,
    payload: JSON.parse(row.payload) as WebhookPayload,
    signature: row.signature,
    status: row.status as DeliveryStatus,
    attemptCount: row.attempt_count,
    nextAttemptAt: row.next_attempt_at,
    lastAttemptAt: row.last_attempt_at,
    lastError: row.last_error,
    createdAt: row.created_at,
    deliveredAt: row.delivered_at,
  };
}
