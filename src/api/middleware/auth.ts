import { Request, Response, NextFunction } from 'express';
import { resolveApiKey } from '../../merchants/service';
import { InvalidApiKeyError } from '../../merchants/types';
import { getConfig } from '../../config';

function extractRawKey(req: Request): string | null {
  const authHeader = req.headers['authorization'];
  if (authHeader && authHeader.startsWith('Bearer ')) {
    return authHeader.slice('Bearer '.length).trim();
  }
  const xApiKey = req.headers['x-api-key'];
  if (typeof xApiKey === 'string' && xApiKey.trim()) {
    return xApiKey.trim();
  }
  return null;
}

/**
 * Require a valid merchant SECRET key (sk_*) in the Authorization header.
 * Explicitly rejects publishable keys (pk_*) with HTTP 403 SECRET_KEY_REQUIRED.
 */
export function requireMerchantAuth(req: Request, res: Response, next: NextFunction): void {
  const rawKey = extractRawKey(req);
  if (!rawKey) {
    res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Missing Bearer token' } });
    return;
  }
  try {
    const { merchant, keyRecord } = resolveApiKey(rawKey, 'secret');
    req.merchantId = merchant.id;
    (req as Request & { apiKeyEnv?: 'test' | 'live' }).apiKeyEnv = keyEnvOf(keyRecord, rawKey);
    next();
  } catch (err) {
    if (err instanceof InvalidApiKeyError) {
      // Check if caller presented a valid publishable key (pk_*) — return 403 SECRET_KEY_REQUIRED
      try {
        resolveApiKey(rawKey, 'public');
        res.status(403).json({
          error: {
            code: 'SECRET_KEY_REQUIRED',
            message: 'This endpoint requires a secret API key (sk_*). Publishable keys (pk_*) are not permitted.',
          },
        });
        return;
      } catch {
        // Not a valid public key either
      }
      res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Invalid or revoked API key' } });
      return;
    }
    next(err);
  }
}

/**
 * Allow either a publishable key (pk_*) or secret key (sk_*) for client-safe routes:
 * GET /v1/catalog, POST /v1/quotes, POST /v1/charges.
 */
export function requirePublicOrSecretAuth(req: Request, res: Response, next: NextFunction): void {
  const rawKey = extractRawKey(req);
  if (!rawKey) {
    res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Missing Bearer token' } });
    return;
  }
  try {
    const { merchant, keyRecord } = resolveApiKey(rawKey, 'secret');
    req.merchantId = merchant.id;
    (req as Request & { apiKeyEnv?: 'test' | 'live' }).apiKeyEnv = keyEnvOf(keyRecord, rawKey);
    next();
    return;
  } catch (err) {
    if (!(err instanceof InvalidApiKeyError)) {
      next(err);
      return;
    }
  }
  try {
    const { merchant, keyRecord } = resolveApiKey(rawKey, 'public');
    req.merchantId = merchant.id;
    (req as Request & { apiKeyEnv?: 'test' | 'live' }).apiKeyEnv = keyEnvOf(keyRecord, rawKey);
    next();
  } catch (err) {
    if (err instanceof InvalidApiKeyError) {
      res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Invalid or revoked API key' } });
      return;
    }
    next(err);
  }
}

/** Require operator admin key for admin routes. */
export function requireAdminAuth(req: Request, res: Response, next: NextFunction): void {
  const cfg = getConfig();
  if (!cfg.OPERATOR_ADMIN_KEY) {
    res.status(503).json({ error: { code: 'ADMIN_DISABLED', message: 'Admin API is not configured' } });
    return;
  }
  const authHeader = req.headers['authorization'];
  if (!authHeader || authHeader !== `Bearer ${cfg.OPERATOR_ADMIN_KEY}`) {
    res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Invalid admin key' } });
    return;
  }
  next();
}

/** Test/live scope of an API key: stored env, falling back to the sk_live_/pk_live_ prefix. */
export function keyEnvOf(keyRecord: unknown, rawKey: string): 'test' | 'live' {
  const env = (keyRecord as { env?: string } | undefined)?.env;
  if (env === 'live' || env === 'test') return env;
  return /^(sk|pk)_live_/.test(rawKey) ? 'live' : 'test';
}
