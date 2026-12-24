import crypto from 'crypto';

/**
 * Sign a webhook payload with HMAC-SHA256.
 * Merchants verify this signature to reject spoofed webhooks.
 */
export function signPayload(payload: string, secretKey: string): string {
  return crypto.createHmac('sha256', secretKey).update(payload).digest('hex');
}

/**
 * Constant-time comparison to prevent timing attacks when verifying signatures.
 */
export function verifySignature(payload: string, signature: string, secretKey: string): boolean {
  const expected = signPayload(payload, secretKey);
  try {
    return crypto.timingSafeEqual(
      Buffer.from(signature, 'hex'),
      Buffer.from(expected, 'hex'),
    );
  } catch {
    return false;
  }
}

/**
 * Build the X-PiPeg-Signature header value.
 * Format: `sha256=<hex>` (same convention as GitHub webhooks).
 */
export function buildSignatureHeader(payload: string, secretKey: string): string {
  return `sha256=${signPayload(payload, secretKey)}`;
}

/**
 * Verify a full X-PiPeg-Signature header.
 */
export function verifySignatureHeader(
  payload: string,
  header: string,
  secretKey: string,
): boolean {
  if (!header.startsWith('sha256=')) return false;
  const sig = header.slice('sha256='.length);
  return verifySignature(payload, sig, secretKey);
}

/** Default replay protection window: ±5 minutes (300,000 ms). */
export const DEFAULT_REPLAY_WINDOW_MS = 300_000;

export interface ReplayVerifyResult {
  valid: boolean;
  signatureValid: boolean;
  timestampValid: boolean;
  skewMs: number | null;
  reason?: string;
}

/**
 * Verify both HMAC-SHA256 signature and timestamp freshness for replay protection.
 */
export function verifySignatureWithReplayProtection(
  payload: string,
  header: string,
  secretKey: string,
  timestampMs?: number | null,
  maxSkewMs: number = DEFAULT_REPLAY_WINDOW_MS,
  nowMsOverride?: number,
): ReplayVerifyResult {
  const signatureValid = verifySignatureHeader(payload, header, secretKey);
  const now = nowMsOverride ?? Date.now();

  let ts: number | null = typeof timestampMs === 'number' && isFinite(timestampMs) ? timestampMs : null;
  if (ts === null) {
    try {
      const parsed = JSON.parse(payload) as { timestamp?: unknown };
      if (typeof parsed?.timestamp === 'number' && isFinite(parsed.timestamp)) {
        ts = parsed.timestamp;
      }
    } catch {
      // Non-JSON payload without explicit timestamp
    }
  }

  if (ts === null) {
    return {
      valid: false,
      signatureValid,
      timestampValid: false,
      skewMs: null,
      reason: 'Missing webhook timestamp for replay protection',
    };
  }

  // Support seconds or milliseconds timestamps
  const normalizedTs = ts < 1e12 ? ts * 1000 : ts;
  const skewMs = Math.abs(now - normalizedTs);
  const timestampValid = skewMs <= maxSkewMs;

  if (!signatureValid) {
    return {
      valid: false,
      signatureValid: false,
      timestampValid,
      skewMs,
      reason: 'HMAC-SHA256 signature mismatch',
    };
  }

  if (!timestampValid) {
    return {
      valid: false,
      signatureValid: true,
      timestampValid: false,
      skewMs,
      reason: `Timestamp outside replay window (±${Math.round(maxSkewMs / 1000)}s)`,
    };
  }

  return { valid: true, signatureValid: true, timestampValid: true, skewMs };
}

/**
 * Timestamped webhook signature with replay protection.
 * Header format: t=<unix_seconds>,v1=<hex HMAC-SHA256(secret, t + "." + rawBody)>
 */
export function buildTimestampedSignatureHeader(payload: string, secretKey: string, timestampSec: number = Math.floor(Date.now() / 1000)): string {
  const t = Math.floor(timestampSec);
  return 't=' + t + ',v1=' + signPayload(t + '.' + payload, secretKey);
}

export function parseTimestampedSignatureHeader(header: string): { t: number; v1: string } | null {
  const parts = String(header || '').split(',').map((p) => p.trim());
  let t: number | null = null;
  let v1: string | null = null;
  for (const p of parts) {
    if (p.startsWith('t=')) t = Number(p.slice(2));
    if (p.startsWith('v1=')) v1 = p.slice(3);
  }
  if (t === null || !Number.isFinite(t) || !v1 || !/^[a-f0-9]{64}$/i.test(v1)) return null;
  return { t, v1 };
}

/** Verify t=...,v1=... and enforce the replay window on the signed timestamp. */
export function verifyTimestampedSignatureHeader(
  payload: string,
  header: string,
  secretKey: string,
  maxSkewMs: number = DEFAULT_REPLAY_WINDOW_MS,
  nowMsOverride?: number,
): ReplayVerifyResult {
  const parsed = parseTimestampedSignatureHeader(header);
  if (!parsed) return { valid: false, signatureValid: false, timestampValid: false, skewMs: null, reason: 'Malformed timestamped signature header' };
  const signatureValid = verifySignature(parsed.t + '.' + payload, parsed.v1, secretKey);
  const skewMs = Math.abs((nowMsOverride ?? Date.now()) - parsed.t * 1000);
  const timestampValid = skewMs <= maxSkewMs;
  return {
    valid: signatureValid && timestampValid,
    signatureValid,
    timestampValid,
    skewMs,
    ...(signatureValid ? (timestampValid ? {} : { reason: 'Timestamp outside replay window' }) : { reason: 'HMAC-SHA256 signature mismatch' }),
  };
}

/** Supported webhook signature headers (dual-sent on every delivery for PegPay + legacy PiPeg compatibility). */
export const SIGNATURE_HEADERS = ['x-pegpay-signature', 'x-pipeg-signature'] as const;
export const DELIVERY_HEADERS = ['x-pegpay-delivery', 'x-pipeg-delivery'] as const;

/** Extract signature header from incoming request headers (supports both X-PegPay-Signature and X-PiPeg-Signature). */
export function extractSignatureHeader(
  headers: Record<string, string | string[] | undefined>,
): string | null {
  for (const key of Object.keys(headers)) {
    const lower = key.toLowerCase();
    if (lower === 'x-pegpay-signature' || lower === 'x-pipeg-signature') {
      const val = headers[key];
      if (typeof val === 'string' && val.trim()) return val.trim();
      if (Array.isArray(val) && val[0]?.trim()) return val[0].trim();
    }
  }
  return null;
}
