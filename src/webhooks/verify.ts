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
