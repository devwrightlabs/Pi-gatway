import { Request, Response, NextFunction } from 'express';
import { getConfig } from '../../config';
import { getDb, nowMs } from '../../db';
import { getMerchant } from '../../merchants/service';

/**
 * Per-merchant rate limiter using a sliding-window counter backed by the DB.
 * For production, replace the DB counter with an in-memory or Redis store for
 * better throughput — the DB store is correct but adds a write per request.
 */
export function merchantRateLimit(req: Request, res: Response, next: NextFunction): void {
  if (!req.merchantId) {
    next();
    return;
  }

  const cfg = getConfig();
  const windowMs = cfg.RATE_LIMIT_WINDOW_MS;
  const now = nowMs();
  const windowStart = now - windowMs;

  try {
    const db = getDb();

    // Determine merchant's tier limit
    let maxRpm = cfg.RATE_LIMIT_STANDARD_RPM;
    try {
      const merchant = getMerchant(req.merchantId);
      if (merchant.rateLimitTier === 'premium') maxRpm = cfg.RATE_LIMIT_PREMIUM_RPM;
    } catch {
      // If merchant lookup fails, use standard limit
    }

    // Count requests in the window
    const count = (
      db
        .prepare(
          `SELECT COUNT(*) as cnt FROM rate_limit_hits
           WHERE key=? AND hit_at >= ?`,
        )
        .get(req.merchantId, windowStart) as { cnt: number }
    ).cnt;

    if (count >= maxRpm) {
      res.status(429).json({
        error: {
          code: 'RATE_LIMITED',
          message: 'Too many requests',
          details: { limit: maxRpm, windowMs },
        },
      });
      return;
    }

    // Record this hit
    const { v4: uuidv4 } = require('uuid') as typeof import('uuid');
    db.prepare(`INSERT INTO rate_limit_hits (id, key, endpoint, hit_at) VALUES (?,?,?,?)`)
      .run(uuidv4(), req.merchantId, req.path, now);

    // Prune old entries (every ~100 requests to reduce churn)
    if (Math.random() < 0.01) {
      db.prepare(`DELETE FROM rate_limit_hits WHERE hit_at < ?`).run(windowStart - windowMs);
    }

    res.setHeader('X-RateLimit-Limit', maxRpm);
    res.setHeader('X-RateLimit-Remaining', Math.max(0, maxRpm - count - 1));

    next();
  } catch (err) {
    next(err);
  }
}

/** Global IP-based rate limiter (light guard for unauthenticated endpoints). */
export function ipRateLimit(maxPerMinute: number) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const cfg = getConfig();
    const windowMs = cfg.RATE_LIMIT_WINDOW_MS;
    const now = nowMs();
    const windowStart = now - windowMs;
    const ip = req.ip ?? 'unknown';

    try {
      const db = getDb();
      const count = (
        db
          .prepare(`SELECT COUNT(*) as cnt FROM rate_limit_hits WHERE key=? AND hit_at >= ?`)
          .get(`ip:${ip}`, windowStart) as { cnt: number }
      ).cnt;

      if (count >= maxPerMinute) {
        res.status(429).json({ error: { code: 'RATE_LIMITED', message: 'Too many requests' } });
        return;
      }
      const { v4: uuidv4 } = require('uuid') as typeof import('uuid');
      db.prepare(`INSERT INTO rate_limit_hits (id, key, endpoint, hit_at) VALUES (?,?,?,?)`)
        .run(uuidv4(), `ip:${ip}`, req.path, now);
      next();
    } catch {
      next();
    }
  };
}
