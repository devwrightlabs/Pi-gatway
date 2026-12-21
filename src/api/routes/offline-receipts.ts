/**
 * PegPay M1 Paid Receipt routes (Express). Non-custodial: signs receipts for
 * payments that already completed. No M2 credit, no M3 prepaid balances.
 *
 *   GET  /v1/offline/keys           (+ /api/v1/offline/keys)
 *   POST /v1/receipts               (+ /api/v1/receipts)        { payment_id }
 *   GET  /v1/receipts/:id           (+ /api/v1/receipts/:id)
 *   POST /v1/receipts/reconcile     (+ /api/v1/receipts/reconcile)
 *   GET  /v1/receipts/reconcile     merchant's offline verification log (session)
 */
import { Router } from 'express';
import { getDb } from '../../db';
import { requireSession, extractSessionToken } from '../../auth/middleware';
import { getSession } from '../../auth/session-store';
import {
  REPLAY_WINDOW_SECONDS,
  CLOCK_SKEW_SECONDS,
  encodeReceiptText,
  typedCode,
  shortVerificationCode,
  gatewayJwks,
  signPaidReceipt,
  verifyPaidReceiptSignature,
  normalizeReceiptText,
  base45Decode,
  formatPiAmount,
  type PaidReceipt,
} from '../../offline/paid-receipt';

export const offlineReceiptsRouter = Router();

interface ChargeRow {
  id: string;
  merchant_id: string;
  status: string;
  pi_payment_id: string | null;
  pi_amount_paid: number | null;
  pi_amount_quoted: number;
  usd_amount: number;
  pi_usd_rate: number;
  completed_at: number | null;
  merchant_name: string;
}

function ensureTable(): void {
  getDb().exec(`CREATE TABLE IF NOT EXISTS paid_receipts (
    payment_id TEXT PRIMARY KEY,
    merchant_id TEXT NOT NULL,
    amount_pi TEXT NOT NULL,
    txid TEXT,
    kid TEXT NOT NULL,
    payload TEXT NOT NULL,
    signed_at INTEGER NOT NULL,
    verified_at INTEGER,
    reconciled_at INTEGER,
    reconcile_count INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_paid_receipts_merchant ON paid_receipts(merchant_id);`);
}

function findCompletedCharge(id: string): ChargeRow | undefined {
  return getDb()
    .prepare(
      `SELECT c.id, c.merchant_id, c.status, c.pi_payment_id, c.pi_amount_paid, c.pi_amount_quoted, c.usd_amount, c.pi_usd_rate, c.completed_at, m.name AS merchant_name
         FROM charges c JOIN merchants m ON m.id = c.merchant_id
        WHERE c.id = ? OR c.pi_payment_id = ?
        LIMIT 1`,
    )
    .get(id, id) as ChargeRow | undefined;
}

export function issuePaidReceipt(id: string): { status: number; body: Record<string, unknown> } {
  ensureTable();
  const row = findCompletedCharge(id);
  if (!row) return { status: 404, body: { error: { code: 'NOT_FOUND', message: 'Payment not found' } } };
  if (row.status !== 'completed') {
    return { status: 409, body: { error: { code: 'PAYMENT_NOT_COMPLETED', message: 'A paid receipt is only issued after the Pi payment completes.' } } };
  }
  const db = getDb();
  // Freshness: never issue a brand-new receipt that is already outside the offline replay window.
  const alreadyIssued = db.prepare('SELECT 1 FROM paid_receipts WHERE payment_id = ?').get(row.id);
  if (!alreadyIssued && row.completed_at && Math.floor(row.completed_at / 1000) + REPLAY_WINDOW_SECONDS < Math.floor(Date.now() / 1000)) {
    return { status: 409, body: { error: { code: 'RECEIPT_WINDOW_EXPIRED', message: 'This payment is older than the 30-minute offline receipt window, so no new offline receipt is issued.' } } };
  }
  const existing = db.prepare('SELECT payload FROM paid_receipts WHERE payment_id = ?').get(row.id) as { payload: string } | undefined;
  let receipt: PaidReceipt;
  if (existing) {
    receipt = JSON.parse(existing.payload) as PaidReceipt;
  } else {
    const paidAtMs = row.completed_at ?? Date.now();
    receipt = signPaidReceipt({
      payment_id: row.id,
      txid: row.pi_payment_id || row.id,
      merchant_id: row.merchant_id,
      amount_pi: formatPiAmount(row.pi_amount_paid ?? row.pi_amount_quoted),
      paid_at: Math.floor(paidAtMs / 1000),
    });
    db.prepare(
      'INSERT OR IGNORE INTO paid_receipts (payment_id, merchant_id, amount_pi, txid, kid, payload, signed_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(receipt.payment_id, receipt.merchant_id, receipt.amount_pi, receipt.txid, receipt.kid, JSON.stringify(receipt), Date.now());
    const again = db.prepare('SELECT payload FROM paid_receipts WHERE payment_id = ?').get(row.id) as { payload: string };
    receipt = JSON.parse(again.payload) as PaidReceipt;
  }
  const qr = encodeReceiptText(receipt);
  const expiresAt = receipt.paid_at + REPLAY_WINDOW_SECONDS;
  return {
    status: 200,
    body: {
      receipt,
      qr,
      typedCode: typedCode(qr),
      shortCode: shortVerificationCode(receipt.payment_id),
      expiresAt,
      replayWindowSeconds: REPLAY_WINDOW_SECONDS,
      merchantName: row.merchant_name,
      usdAmount: row.usd_amount,
      piUsdRate: row.pi_usd_rate,
      expired: expiresAt < Math.floor(Date.now() / 1000),
      mode: 'M1_PAID_RECEIPT',
    },
  };
}

function readPaymentId(body: unknown): string {
  const b = (body ?? {}) as Record<string, unknown>;
  const v = b['payment_id'] ?? b['paymentId'] ?? b['charge_id'] ?? b['chargeId'];
  return typeof v === 'string' ? v.trim() : '';
}

for (const prefix of ['/v1', '/api/v1']) {
  offlineReceiptsRouter.get(prefix + '/offline/keys', (_req, res) => {
    try {
      res.setHeader('Cache-Control', 'public, max-age=300');
      res.setHeader('Access-Control-Allow-Origin', '*');
      const nowMs = Date.now();
      res.json({ ...gatewayJwks(), server_time: new Date(nowMs).toISOString(), server_time_ms: nowMs });
    } catch (e) {
      res.status(503).json({ error: { code: 'OFFLINE_KEYS_UNAVAILABLE', message: e instanceof Error ? e.message : 'Keys unavailable' } });
    }
  });

  offlineReceiptsRouter.post(prefix + '/receipts', (req, res) => {
    const id = readPaymentId(req.body);
    if (!id) {
      res.status(422).json({ error: { code: 'VALIDATION_ERROR', message: 'payment_id is required' } });
      return;
    }
    try {
      const out = issuePaidReceipt(id);
      res.status(out.status).json(out.body);
    } catch (e) {
      res.status(503).json({ error: { code: 'RECEIPT_SIGNING_UNAVAILABLE', message: e instanceof Error ? e.message : 'Signing unavailable' } });
    }
  });

  offlineReceiptsRouter.post(prefix + '/receipts/reconcile', (req, res) => {
    ensureTable();
    const body = (req.body ?? {}) as { receipts?: unknown };
    const list = Array.isArray(body.receipts) ? body.receipts : [];
    if (list.length === 0 || list.length > 200) {
      res.status(422).json({ error: { code: 'VALIDATION_ERROR', message: 'receipts must be a non-empty array of up to 200 items' } });
      return;
    }
    // Optional merchant session: when present, receipts for other merchants are rejected.
    let sessionMerchant: string | null = null;
    const token = extractSessionToken(req);
    if (token) {
      const session = getSession(token.startsWith('ppsg_') ? token.slice(5) : token);
      sessionMerchant = session?.merchantId ?? null;
    }
    let keys: Array<{ kid: string; x: string }> = [];
    try {
      keys = gatewayJwks().keys;
    } catch (e) {
      res.status(503).json({ error: { code: 'OFFLINE_KEYS_UNAVAILABLE', message: e instanceof Error ? e.message : 'Keys unavailable' } });
      return;
    }
    const db = getDb();
    const nowSec = Math.floor(Date.now() / 1000);
    const results = list.map((item) => {
      const it = (item ?? {}) as Record<string, unknown>;
      const code = typeof it['qr'] === 'string' ? it['qr'] : typeof it['code'] === 'string' ? it['code'] : '';
      const verifiedAt = typeof it['verified_at'] === 'number' ? Math.floor(it['verified_at']) : null;
      if (!code) return { payment_id: typeof it['payment_id'] === 'string' ? it['payment_id'] : null, status: 'rejected', reason: 'MISSING_RECEIPT_CODE' };
      let decoded;
      try {
        decoded = base45Decode(normalizeReceiptText(code));
      } catch {
        return { payment_id: null, status: 'rejected', reason: 'MALFORMED_RECEIPT' };
      }
      const v = verifyPaidReceiptSignature(decoded, keys);
      if (!v.ok || !v.receipt) return { payment_id: v.receipt?.payment_id ?? null, status: 'rejected', reason: v.reason ?? 'BAD_SIGNATURE' };
      const r = v.receipt;
      if (typeof it['payment_id'] === 'string' && it['payment_id'] !== r.payment_id) return { payment_id: r.payment_id, status: 'rejected', reason: 'PAYMENT_ID_MISMATCH' };
      if (sessionMerchant && sessionMerchant !== r.merchant_id) return { payment_id: r.payment_id, status: 'rejected', reason: 'MERCHANT_MISMATCH' };
      const charge = db.prepare('SELECT status, merchant_id FROM charges WHERE id = ?').get(r.payment_id) as { status: string; merchant_id: string } | undefined;
      if (!charge || charge.status !== 'completed') return { payment_id: r.payment_id, status: 'rejected', reason: 'PAYMENT_NOT_COMPLETED' };
      if (charge.merchant_id !== r.merchant_id) return { payment_id: r.payment_id, status: 'rejected', reason: 'MERCHANT_MISMATCH' };
      const checkAt = verifiedAt ?? nowSec;
      const late = checkAt > r.paid_at + REPLAY_WINDOW_SECONDS + CLOCK_SKEW_SECONDS || checkAt < r.paid_at - CLOCK_SKEW_SECONDS;
      const prev = db.prepare('SELECT reconciled_at, reconcile_count FROM paid_receipts WHERE payment_id = ?').get(r.payment_id) as { reconciled_at: number | null; reconcile_count: number } | undefined;
      if (!prev) {
        db.prepare('INSERT OR IGNORE INTO paid_receipts (payment_id, merchant_id, amount_pi, txid, kid, payload, signed_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(r.payment_id, r.merchant_id, r.amount_pi, r.txid, r.kid, JSON.stringify(r), Date.now());
      }
      const already = !!prev?.reconciled_at;
      db.prepare('UPDATE paid_receipts SET reconciled_at = COALESCE(reconciled_at, ?), verified_at = COALESCE(verified_at, ?), reconcile_count = reconcile_count + 1 WHERE payment_id = ?').run(Date.now(), verifiedAt ? verifiedAt * 1000 : Date.now(), r.payment_id);
      return {
        payment_id: r.payment_id,
        status: already ? 'already_synced' : 'synced',
        verified_offline_late: late,
        duplicate_offline_verification: (prev?.reconcile_count ?? 0) > 0,
      };
    });
    res.json({
      reconciled: results.filter((x) => x.status === 'synced' || x.status === 'already_synced').length,
      results,
      syncedAt: Date.now(),
    });
  });

  offlineReceiptsRouter.get(prefix + '/receipts/reconcile', requireSession, (req, res) => {
    ensureTable();
    const merchantId = req.pipegSession?.merchantId;
    const rows = merchantId
      ? db_all(merchantId)
      : [];
    res.json({ receipts: rows });
  });

  offlineReceiptsRouter.get(prefix + '/receipts/:id', (req, res) => {
    try {
      const out = issuePaidReceipt(String(req.params['id']));
      res.status(out.status).json(out.body);
    } catch (e) {
      res.status(503).json({ error: { code: 'RECEIPT_SIGNING_UNAVAILABLE', message: e instanceof Error ? e.message : 'Signing unavailable' } });
    }
  });
}

function db_all(merchantId: string) {
  return getDb()
    .prepare('SELECT payment_id, merchant_id, amount_pi, txid, kid, signed_at, verified_at, reconciled_at, reconcile_count FROM paid_receipts WHERE merchant_id = ? ORDER BY signed_at DESC LIMIT 100')
    .all(merchantId);
}
