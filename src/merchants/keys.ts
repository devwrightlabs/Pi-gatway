import crypto from 'crypto';

export type KeyEnv = 'live' | 'test';

/** Generate a raw API key string: `pk_<env>_<48 hex chars>` */
export function generatePublicKey(env: KeyEnv = 'live'): string {
  return `pk_${env}_${crypto.randomBytes(24).toString('hex')}`;
}

/** Generate a raw secret key: `sk_<env>_<48 hex chars>` */
export function generateSecretKey(env: KeyEnv = 'live'): string {
  return `sk_${env}_${crypto.randomBytes(24).toString('hex')}`;
}

/** Hash a raw key for storage (SHA-256 hex). */
export function hashKey(rawKey: string): string {
  return crypto.createHash('sha256').update(rawKey).digest('hex');
}

/** Extract the first 12 characters as a loggable prefix (safe to log). */
export function keyPrefix(rawKey: string): string {
  return rawKey.slice(0, 12);
}

/** Constant-time comparison to prevent timing attacks on key verification. */
export function keysEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}
