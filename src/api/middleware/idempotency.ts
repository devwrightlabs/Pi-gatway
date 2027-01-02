import { createHash } from 'crypto';
import { Request, Response, NextFunction } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { getDb, nowMs } from '../../db';

const IDEMPOTENCY_HEADER = 'idempotency-key';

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
 * The existing record id stores the request fingerprint after the UUID, separated by ':'.
 * Records do not expire.
 * On replay: returns the stored response verbatim with X-Idempotent-Replay: true.
 */
export function idempotency(req: Request, res: Response, next: NextFunction): void {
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

  const findExisting = (): DbIdempotency | undefined => db
    .prepare('SELECT * FROM idempotency_records WHERE merchant_id=? AND idempotency_key=? AND endpoint=?')
    .get(req.merchantId, key, endpoint) as DbIdempotency | undefined;

  const replay = (existing: DbIdempotency, send: (body: unknown) => Response): Response => {
    const storedFingerprint = existing.id.split(':')[1];
    if (storedFingerprint && storedFingerprint !== fingerprint) {
      return res.status(422).json({
        error: {
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'Idempotency key already used with a different request body',
        },
      });
    }
    res.status(existing.response_status).set('X-Idempotent-Replay', 'true');
    try {
      return send(JSON.parse(existing.response_body));
    } catch {
      return res.send(existing.response_body);
    }
  };

  const existing = findExisting();
  if (existing) {
    replay(existing, (body) => res.json(body));
    return;
  }

  // Intercept the response to store it
  const originalJson = res.json.bind(res);
  let captured = false;
  res.json = function (body: unknown) {
    if (!captured && res.statusCode < 500) {
      captured = true;
      const id = uuidv4() + ':' + fingerprint;
      let winner: DbIdempotency | undefined;
      try {
        const result = db.prepare(
          'INSERT OR IGNORE INTO idempotency_records (id, merchant_id, idempotency_key, endpoint, response_status, response_body, created_at) VALUES (?,?,?,?,?,?,?)',
        ).run(id, req.merchantId, key, endpoint, res.statusCode, JSON.stringify(body), nowMs());
        if (result.changes === 0) winner = findExisting();
      } catch {
        // Non-fatal
      }
      if (winner) return replay(winner, originalJson);
    }
    return originalJson(body);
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
