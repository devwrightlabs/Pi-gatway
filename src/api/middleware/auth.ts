import { Request, Response, NextFunction } from 'express';
import { resolveApiKey } from '../../merchants/service';
import { InvalidApiKeyError } from '../../merchants/types';
import { getConfig } from '../../config';

/** Require a valid merchant secret key in the Authorization header. */
export function requireMerchantAuth(req: Request, res: Response, next: NextFunction): void {
  const authHeader = req.headers['authorization'];
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Missing Bearer token' } });
    return;
  }
  const rawKey = authHeader.slice('Bearer '.length).trim();
  try {
    const { merchant } = resolveApiKey(rawKey, 'secret');
    req.merchantId = merchant.id;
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
