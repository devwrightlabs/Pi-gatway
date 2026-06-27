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
