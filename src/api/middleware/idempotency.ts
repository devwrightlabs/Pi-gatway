import { createHash } from 'crypto';
import { Request, Response, NextFunction } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { getDb, nowMs } from '../../db';
import { encodeIdempotencyRecordId, parseIdempotencyRecordId } from './idempotency-record-id';

const IDEMPOTENCY_HEADER = 'idempotency-key';
const PENDING_STATUS = 0;
const STALE_AFTER_MS = 30_000;
// Eight reads at most: the initial read plus seven retries.
const BACKOFF_MS = [250, 500, 1000, 1000, 1000, 1000, 1000];

export class IdempotencyReservationLostError extends Error {
  constructor() {
    super('Idempotency reservation was reclaimed by another request');
    this.name = 'IdempotencyReservationLostError';
  }
}

export function respondToLostIdempotencyReservation(res: Response): void {
  const respond = res.locals['idempotencyReservationLost'] as (() => void) | undefined;
  if (!respond) throw new IdempotencyReservationLostError();
  respond();
}

export function assertIdempotencyReservation(res: Response): void {
  const check = res.locals['assertIdempotencyReservation'] as (() => void) | undefined;
  check?.();
}

function canonicalRequest(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalRequest);
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(obj).sort().map((key) => [key, canonicalRequest(obj[key])]));
  }
  return value;
}

/**
 * Idempotency middleware: caches responses keyed by (merchant_id, idempotency_key, endpoint).
 * A pending record reserves the key before the handler creates anything. Pending records older than
 * 30 seconds can be reclaimed. Completed records do not expire.
 * On replay: returns the stored response verbatim with X-Idempotent-Replay: true.
 */
export function idempotency(req: Request, res: Response, next: NextFunction): void {
  handle(req, res, next).catch(next);
}

async function handle(req: Request, res: Response, next: NextFunction): Promise<void> {
  const key = req.headers[IDEMPOTENCY_HEADER] as string | undefined;
  if (!key || !req.merchantId) {
    next();
    return;
  }

  // Validate key format: 1–128 printable ASCII chars
  if (!/^[\x21-\x7e]{1,128}$/.test(key)) {
    res.status(422).json({
      error: {
        code: 'INVALID_IDEMPOTENCY_KEY',
        message: 'Idempotency-Key must be 1–128 printable ASCII characters',
      },
    });
    return;
  }

  const db = getDb();
  const endpoint = req.method + ':' + req.path;
  const fingerprint = createHash('sha256')
    .update(JSON.stringify(canonicalRequest(req.body ?? null)))
    .digest('hex');
  const id = encodeIdempotencyRecordId(uuidv4(), fingerprint);
  let reservationId = id;
  let leaseTime = 0;

  const findExisting = (): DbIdempotency | undefined => db
    .prepare('SELECT * FROM idempotency_records WHERE merchant_id=? AND idempotency_key=? AND endpoint=?')
    .get(req.merchantId, key, endpoint) as DbIdempotency | undefined;

  const replay = (existing: DbIdempotency): void => {
    const storedFingerprint = parseIdempotencyRecordId(existing.id).fingerprint;
    if (storedFingerprint && storedFingerprint !== fingerprint) {
      res.status(422).json({
        error: {
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'Idempotency key already used with a different request body',
        },
      });
      return;
    }
    res.status(existing.response_status).set('X-Idempotent-Replay', 'true');
    let body: unknown;
    try {
      body = JSON.parse(existing.response_body);
    } catch {
      res.send(existing.response_body);
      return;
    }
    res.json(body);
  };

  for (let attempt = 0; ; attempt++) {
    const existing = findExisting();
    if (!existing) {
      leaseTime = nowMs();
      const result = db.prepare(
        'INSERT OR IGNORE INTO idempotency_records (id, merchant_id, idempotency_key, endpoint, response_status, response_body, created_at) VALUES (?,?,?,?,?,?,?)',
      ).run(id, req.merchantId, key, endpoint, PENDING_STATUS, '', leaseTime);
      if (result.changes === 1) {
        reservationId = id;
        break;
      }
    } else {
      const storedFingerprint = parseIdempotencyRecordId(existing.id).fingerprint;
      const mismatch = Boolean(storedFingerprint && storedFingerprint !== fingerprint);
      if (mismatch || existing.response_status !== PENDING_STATUS) {
        replay(existing);
        return;
      }
      const now = nowMs();
      if (now - existing.created_at > STALE_AFTER_MS) {
        const result = db.prepare(
          'UPDATE idempotency_records SET created_at=? WHERE id=? AND response_status=0 AND created_at=?',
        ).run(now, existing.id, existing.created_at);
        if (result.changes === 1) {
          reservationId = existing.id;
          leaseTime = now;
          break;
        }
      }
    }
    if (res.destroyed) return;
    const delay = BACKOFF_MS[attempt];
    if (delay === undefined) {
      res.setHeader('Retry-After', '1');
      res.status(503).json({
        error: {
          code: 'IDEMPOTENCY_IN_PROGRESS',
          message: 'A request with this Idempotency-Key is still in progress. Retry the request.',
        },
      });
      return;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, delay));
  }

  const ownsReservation = (): boolean => Boolean(db.prepare(
    'SELECT 1 FROM idempotency_records WHERE id=? AND response_status=? AND created_at=?',
  ).get(reservationId, PENDING_STATUS, leaseTime));

  res.locals['assertIdempotencyReservation'] = () => {
    if (!ownsReservation()) throw new IdempotencyReservationLostError();
  };

  let settled = false;
  const release = (): void => {
    if (settled) return;
    db.prepare('DELETE FROM idempotency_records WHERE id=? AND response_status=? AND created_at=?').run(reservationId, PENDING_STATUS, leaseTime);
    settled = true;
  };
  const releaseOnEnd = (): void => {
    if (settled || !db.open) return;
    try {
      release();
    } catch {
      // The response has already ended.
    }
  };
  res.once('finish', releaseOnEnd);
  res.once('close', () => {
    if (res.writableFinished) releaseOnEnd();
  });

  const originalJson = res.json.bind(res);
  res.json = function (body: unknown) {
    if (!settled) {
      let lost = false;
      try {
        if (res.statusCode < 500) {
          const result = db.prepare(
            'UPDATE idempotency_records SET response_status=?, response_body=? WHERE id=? AND response_status=? AND created_at=?',
          ).run(res.statusCode, JSON.stringify(body), reservationId, PENDING_STATUS, leaseTime);
          settled = true;
          lost = result.changes !== 1;
        } else {
          release();
        }
      } catch {
        // Preserve the original response if caching fails, and release the reservation.
        try { release(); } catch { /* Database may be unavailable. */ }
      }
      if (lost) return lostReservation();
    }
    return originalJson(body);
  };

  const lostReservation = (): Response => {
    settled = true;
    const current = findExisting();
    if (current) {
      const storedFingerprint = parseIdempotencyRecordId(current.id).fingerprint;
      if ((storedFingerprint && storedFingerprint !== fingerprint) || current.response_status !== PENDING_STATUS) {
        res.removeHeader('X-Idempotent-Replay');
        replay(current);
        return res;
      }
    }
    res.setHeader('Retry-After', '1');
    return originalJsonStatus503();
  };

  const originalJsonStatus503 = (): Response => {
    res.status(503);
    for (const name of ['Deprecation', 'Link', 'Warning']) res.removeHeader(name);
    return originalJson({
      error: {
        code: 'IDEMPOTENCY_IN_PROGRESS',
        message: 'A request with this Idempotency-Key is still in progress. Retry the request.',
      },
    });
  };

  res.locals['idempotencyReservationLost'] = () => {
    lostReservation();
  };
  next();
}

interface DbIdempotency {
  id: string;
  merchant_id: string;
  idempotency_key: string;
  endpoint: string;
  response_status: number;
  response_body: string;
  created_at: number;
}
