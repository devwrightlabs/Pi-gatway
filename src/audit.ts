import { v4 as uuidv4 } from 'uuid';
import type { Db } from './db';

export interface AuditEntry {
  merchantId?: string | null;
  entityType: string;
  entityId: string;
  action: string;
  actor?: string;
  details?: unknown;
}

export function audit(db: Db, entry: AuditEntry): void {
  try {
    db.prepare(
      `INSERT INTO audit_log (id, merchant_id, entity_type, entity_id, action, actor, details, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      uuidv4(),
      entry.merchantId ?? null,
      entry.entityType,
      entry.entityId,
      entry.action,
      entry.actor ?? null,
      entry.details ? JSON.stringify(entry.details) : null,
      Date.now(),
    );
  } catch {
    // Audit is best-effort; never fail the main flow
  }
}
