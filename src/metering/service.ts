import { v4 as uuidv4 } from 'uuid';
import { getDb, nowMs } from '../db';
import { Charge } from '../payment/types';
import { UsageRecord } from './types';
import { getMerchant } from '../merchants/service';
import { audit } from '../audit';
import { logger } from '../logger';

/**
 * Record a completed charge into the merchant's current open usage cycle.
 * Concurrency-safe: uses UPDATE with WHERE clause + INSERT OR IGNORE pattern.
 */
export async function recordChargeMeter(charge: Charge): Promise<void> {
  const db = getDb();
  const merchant = getMerchant(charge.merchantId);
  const now = nowMs();

  // Current cycle: month boundary (UTC month)
  const { cycleStart, cycleEnd } = currentCycle(now);

  // Fee calculation
  let feeUsd = 0;
  if (merchant.feeModel === 'percentage') {
    feeUsd = charge.usdAmount * merchant.feeRate;
  }
  // subscription fees are billed separately at cycle close, not per charge

  const recordMeter = db.transaction(() => {
    // Upsert pattern: try to find existing open record for this cycle
    let record = db
      .prepare(
        `SELECT * FROM usage_records
         WHERE merchant_id=? AND cycle_start=? AND status='open'`,
      )
      .get(charge.merchantId, cycleStart) as DbUsageRecord | undefined;

    if (!record) {
      const newId = uuidv4();
      db.prepare(
        `INSERT OR IGNORE INTO usage_records
           (id, merchant_id, cycle_start, cycle_end, charge_count, volume_usd,
            volume_pi, fee_usd, fee_pi, fee_charge_id, status, created_at, updated_at)
         VALUES (?,?,?,?,0,0,0,0,NULL,NULL,'open',?,?)`,
      ).run(newId, charge.merchantId, cycleStart, cycleEnd, now, now);

      record = db
        .prepare(`SELECT * FROM usage_records WHERE merchant_id=? AND cycle_start=?`)
        .get(charge.merchantId, cycleStart) as DbUsageRecord;
    }

    // Atomic increment — safe under concurrent writes in SQLite WAL
    db.prepare(
      `UPDATE usage_records
         SET charge_count = charge_count + 1,
             volume_usd   = volume_usd + ?,
             volume_pi    = volume_pi + ?,
             fee_usd      = fee_usd + ?,
             updated_at   = ?
       WHERE id=?`,
    ).run(
      charge.usdAmount,
      charge.piAmountPaid ?? 0,
      feeUsd,
      now,
      record.id,
    );

    audit(db, {
      merchantId: charge.merchantId,
      entityType: 'metering',
      entityId: record.id,
      action: 'charge_recorded',
      details: { chargeId: charge.id, usdAmount: charge.usdAmount, feeUsd },
    });
  });

  recordMeter();
  logger.info({ chargeId: charge.id, merchantId: charge.merchantId, feeUsd }, 'metering recorded');
}

/** Get the current open usage record for a merchant. */
export function getCurrentUsage(merchantId: string): UsageRecord | null {
  const db = getDb();
  const { cycleStart } = currentCycle(nowMs());
  const row = db
    .prepare(`SELECT * FROM usage_records WHERE merchant_id=? AND cycle_start=? AND status='open'`)
    .get(merchantId, cycleStart) as DbUsageRecord | undefined;
  return row ? rowToUsage(row) : null;
}

/** Get all usage records for a merchant. */
export function listUsageRecords(merchantId: string): UsageRecord[] {
  const db = getDb();
  const rows = db
    .prepare(`SELECT * FROM usage_records WHERE merchant_id=? ORDER BY cycle_start DESC`)
    .all(merchantId) as DbUsageRecord[];
  return rows.map(rowToUsage);
}

/** Admin: list all merchants' current period usage. */
export function listAllUsage(): UsageRecord[] {
  const db = getDb();
  const { cycleStart } = currentCycle(nowMs());
  const rows = db
    .prepare(`SELECT * FROM usage_records WHERE cycle_start=? ORDER BY volume_usd DESC`)
    .all(cycleStart) as DbUsageRecord[];
  return rows.map(rowToUsage);
}

/** Close the current cycle and open a new one. Returns the closed record. */
export function closeCycle(merchantId: string): UsageRecord | null {
  const db = getDb();
  const { cycleStart } = currentCycle(nowMs());
  const now = nowMs();

  const closed = db.transaction(() => {
    const row = db
      .prepare(`SELECT * FROM usage_records WHERE merchant_id=? AND cycle_start=? AND status='open'`)
      .get(merchantId, cycleStart) as DbUsageRecord | undefined;
    if (!row) return null;

    db.prepare(`UPDATE usage_records SET status='invoiced', updated_at=? WHERE id=?`).run(now, row.id);
    audit(db, {
      merchantId,
      entityType: 'metering',
      entityId: row.id,
      action: 'cycle_closed',
      details: { chargeCount: row.charge_count, volumeUsd: row.volume_usd, feeUsd: row.fee_usd },
    });
    return db.prepare(`SELECT * FROM usage_records WHERE id=?`).get(row.id) as DbUsageRecord;
  });

  const row = closed();
  return row ? rowToUsage(row) : null;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function currentCycle(now: number): { cycleStart: number; cycleEnd: number } {
  const d = new Date(now);
  const start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
  const end = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) - 1;
  return { cycleStart: start, cycleEnd: end };
}

interface DbUsageRecord {
  id: string;
  merchant_id: string;
  cycle_start: number;
  cycle_end: number;
  charge_count: number;
  volume_usd: number;
  volume_pi: number;
  fee_usd: number;
  fee_pi: number | null;
  fee_charge_id: string | null;
  status: string;
  created_at: number;
  updated_at: number;
}

function rowToUsage(row: DbUsageRecord): UsageRecord {
  return {
    id: row.id,
    merchantId: row.merchant_id,
    cycleStart: row.cycle_start,
    cycleEnd: row.cycle_end,
    chargeCount: row.charge_count,
    volumeUsd: row.volume_usd,
    volumePi: row.volume_pi,
    feeUsd: row.fee_usd,
    feePi: row.fee_pi,
    feeChargeId: row.fee_charge_id,
    status: row.status as UsageRecord['status'],
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
