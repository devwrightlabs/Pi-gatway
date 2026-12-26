/**
 * PegPay Playground — client-side webhook signing & verification helpers.
 *
 * Mirrors PegPay's real delivery signing (src/webhooks/verify.ts + cloudflare/worker.js):
 *   Header:  X-PegPay-Signature (legacy alias X-PiPeg-Signature)
 *   Format:  t=<unix seconds>,v1=<hex HMAC-SHA256(secret, t + "." + rawBody)>
 *   Legacy:  sha256=<hex HMAC-SHA256(secret, rawBody)>
 *   Replay:  reject when |now - t| > 300s.
 * Runs 100% in the browser via Web Crypto (crypto.subtle).
 */

export const WEBHOOK_SIGNATURE_HEADER = 'X-PegPay-Signature';
export const WEBHOOK_LEGACY_SIGNATURE_HEADER = 'X-PiPeg-Signature';
export const WEBHOOK_REPLAY_WINDOW_SEC = 300;
export const PLAYGROUND_DEFAULT_SECRET = 'whsec_test_pegpay_demo_secret';

export type PlaygroundWebhookEvent =
  | 'payment.approved'
  | 'payment.completed'
  | 'payment.cancelled'
  | 'charge.completed'
  | 'charge.failed'
  | 'charge.refunded';

export const PLAYGROUND_WEBHOOK_EVENTS: Array<{ value: PlaygroundWebhookEvent; label: string; real: boolean }> = [
  { value: 'payment.approved', label: 'payment.approved', real: false },
  { value: 'payment.completed', label: 'payment.completed', real: false },
  { value: 'payment.cancelled', label: 'payment.cancelled', real: false },
  { value: 'charge.completed', label: 'charge.completed (live delivery)', real: true },
  { value: 'charge.failed', label: 'charge.failed (live delivery)', real: true },
  { value: 'charge.refunded', label: 'charge.refunded (live delivery)', real: true },
];

const STATUS_FOR_EVENT: Record<PlaygroundWebhookEvent, string> = {
  'payment.approved': 'approved',
  'payment.completed': 'completed',
  'payment.cancelled': 'cancelled',
  'charge.completed': 'completed',
  'charge.failed': 'failed',
  'charge.refunded': 'refunded',
};

export interface SamplePayloadOptions {
  chargeId?: string;
  merchantId?: string;
  timestampMs?: number;
  usdAmount?: number;
  piUsdRate?: number;
}

/** Build a realistic PegPay webhook payload using the production field schema. */
export function buildSampleWebhookPayload(event: PlaygroundWebhookEvent, opts: SamplePayloadOptions = {}): Record<string, unknown> {
  const usdAmount = opts.usdAmount ?? 8.5;
  const rate = opts.piUsdRate ?? 0.42;
  const base = Math.ceil(Math.round((usdAmount / rate) * 1e6) / 1e6 * 1e0) / 1e6;
  const total = Math.ceil(Math.round(((usdAmount * 1.02) / rate) * 1e6) / 1e6) / 1e6;
  const status = STATUS_FOR_EVENT[event];
  const paid = status === 'completed' || status === 'refunded' ? Math.round(total * 100) / 100 : null;
  return {
    event,
    chargeId: opts.chargeId ?? 'chg_demo_7f3a9c21',
    merchantId: opts.merchantId ?? 'mch_demo_coffee_co',
    status,
    usdAmount,
    piAmountQuoted: Math.round(total * 1e6) / 1e6,
    piAmountPaid: paid,
    piUsdRate: rate,
    productRef: 'pos-iced-latte-pastry',
    metadata: { item: 'Iced Latte + Pastry', merchant: 'Demo Coffee Co.', basePi: Math.round(base * 1e6) / 1e6 },
    timestamp: opts.timestampMs ?? Date.now(),
  };
}

function toHex(buf: ArrayBuffer): string {
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** HMAC-SHA256 hex digest using Web Crypto. */
export async function hmacSha256Hex(message: string, secret: string, subtle: typeof crypto.subtle = crypto.subtle): Promise<string> {
  const enc = new TextEncoder();
  const key = await subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await subtle.sign('HMAC', key, enc.encode(message));
  return toHex(sig);
}

/** t=<unix>,v1=<hex> — identical to buildTimestampedSignatureHeader on the server. */
export async function buildTimestampedSignatureHeader(rawBody: string, secret: string, timestampSec = Math.floor(Date.now() / 1000), subtle?: typeof crypto.subtle): Promise<string> {
  const t = Math.floor(timestampSec);
  return 't=' + t + ',v1=' + (await hmacSha256Hex(t + '.' + rawBody, secret, subtle));
}

/** sha256=<hex> — legacy header format. */
export async function buildLegacySignatureHeader(rawBody: string, secret: string, subtle?: typeof crypto.subtle): Promise<string> {
  return 'sha256=' + (await hmacSha256Hex(rawBody, secret, subtle));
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

/** Strip an optional "X-PegPay-Signature:" prefix a developer may paste along with the value. */
export function normalizeSignatureHeaderInput(input: string): string {
  return String(input || '').trim().replace(/^(x-pegpay-signature|x-pipeg-signature)\s*:\s*/i, '').trim();
}

/** Constant-time comparison of two hex strings (case-insensitive). */
export function constantTimeEqualHex(a: string, b: string): boolean {
  const x = String(a || '').toLowerCase();
  const y = String(b || '').toLowerCase();
  let diff = x.length ^ y.length;
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i++) {
    diff |= (x.charCodeAt(i) || 0) ^ (y.charCodeAt(i) || 0);
  }
  return diff === 0;
}

export interface PlaygroundVerifyResult {
  valid: boolean;
  signatureValid: boolean;
  timestampValid: boolean | null;
  format: 'timestamped' | 'legacy' | 'malformed';
  skewSec: number | null;
  reason?: string;
  hint?: string;
}

/**
 * Verify a supplied signature header against the raw body and secret.
 * Accepts t=...,v1=... (enforcing the ±5 minute replay window) and legacy sha256=...
 */
export async function verifyPlaygroundSignature(
  rawBody: string,
  headerInput: string,
  secret: string,
  nowMs: number = Date.now(),
  subtle?: typeof crypto.subtle,
): Promise<PlaygroundVerifyResult> {
  const header = normalizeSignatureHeaderInput(headerInput);
  if (!secret) {
    return { valid: false, signatureValid: false, timestampValid: null, format: 'malformed', skewSec: null, reason: 'Enter your webhook secret', hint: 'Use the dedicated whsec_ signing secret from Dev → Webhooks.' };
  }
  if (header.startsWith('sha256=')) {
    const supplied = header.slice('sha256='.length);
    const expected = await hmacSha256Hex(rawBody, secret, subtle);
    const ok = /^[a-f0-9]{64}$/i.test(supplied) && constantTimeEqualHex(supplied, expected);
    return ok
      ? { valid: true, signatureValid: true, timestampValid: null, format: 'legacy', skewSec: null }
      : { valid: false, signatureValid: false, timestampValid: null, format: 'legacy', skewSec: null, reason: 'HMAC-SHA256 signature mismatch', hint: 'Legacy sha256= signatures cover the raw body only. Check the secret and make sure the body is byte-for-byte identical.' };
  }
  const parsed = parseTimestampedSignatureHeader(header);
  if (!parsed) {
    return { valid: false, signatureValid: false, timestampValid: null, format: 'malformed', skewSec: null, reason: 'Malformed signature header', hint: 'Expected t=<unix seconds>,v1=<64 hex chars> as sent in X-PegPay-Signature.' };
  }
  const expected = await hmacSha256Hex(parsed.t + '.' + rawBody, secret, subtle);
  const signatureValid = constantTimeEqualHex(parsed.v1, expected);
  const skewSec = Math.abs(nowMs / 1000 - parsed.t);
  const timestampValid = skewSec <= WEBHOOK_REPLAY_WINDOW_SEC;
  if (!signatureValid) {
    return { valid: false, signatureValid: false, timestampValid, format: 'timestamped', skewSec, reason: 'HMAC-SHA256 signature mismatch', hint: 'The HMAC is computed over t + "." + raw body. Re-formatted or re-serialized JSON, a changed body, or the wrong whsec_ secret will not match.' };
  }
  if (!timestampValid) {
    return { valid: false, signatureValid: true, timestampValid: false, format: 'timestamped', skewSec, reason: 'Timestamp outside replay window (±300s)', hint: 'The signature matches, but t is more than 5 minutes from now. PegPay rejects stale deliveries to block replays.' };
  }
  return { valid: true, signatureValid: true, timestampValid: true, format: 'timestamped', skewSec };
}

export interface WebhookCurlInput {
  signature: string;
  body: string;
  url?: string;
  headerName?: string;
}

/** Escape a string for safe inclusion inside POSIX single quotes ('...'). */
export function escapeShellSingleQuotes(value: string): string {
  return String(value).replace(/'/g, `'"'"'`);
}

/**
 * Build a ready-to-run curl command for testing PegPay webhook signature verification locally.
 * Properly escapes single quotes in the JSON body and includes X-PegPay-Signature.
 */
export function buildWebhookCurlCommand(input: WebhookCurlInput): string {
  const url = (input.url || 'http://localhost:3000/webhooks/pegpay').trim();
  const header = (input.headerName || WEBHOOK_SIGNATURE_HEADER).trim();
  const sig = String(input.signature || '').replace(/[\r\n"]/g, '');
  const escapedBody = escapeShellSingleQuotes(input.body || '{}');
  return `curl -X POST ${url} -H "Content-Type: application/json" -H "${header}: ${sig}" -d '${escapedBody}'`;
}
