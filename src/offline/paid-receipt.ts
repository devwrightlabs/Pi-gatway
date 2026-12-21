/**
 * PegPay M1 "Paid Receipt" offline core (shared by the Express server).
 * 100% non-custodial: the gateway only SIGNS a receipt for a payment that already
 * completed customer -> merchant. No credit (M2) and no prepaid balances (M3).
 *
 * Wire format (binary, then base45 for QR / typed code):
 *   u8  v (=1)
 *   u8  kid_len   + kid
 *   u8  pid_len   + payment_id
 *   u8  txid_len  + txid
 *   u8  mid_len   + merchant_id
 *   u8  amt_len   + amount_pi (decimal string, 7 dp)
 *   u32 paid_at (unix seconds, big endian)
 *   64  Ed25519 signature over all preceding bytes
 * Text form: "PPR1:" + base45(binary). Typed form: groups of 5 separated by '-'.
 */
import crypto from 'node:crypto';

export const RECEIPT_PREFIX = 'PPR1:';
export const REPLAY_WINDOW_SECONDS = 30 * 60;
export const CLOCK_SKEW_SECONDS = 2 * 60;
const B45 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:';

export interface PaidReceipt {
  v: 1;
  kid: string;
  payment_id: string;
  txid: string;
  merchant_id: string;
  amount_pi: string;
  paid_at: number;
  sig: string; // base64url
}

export function base45Encode(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 2) {
    if (i + 1 < bytes.length) {
      const v = bytes[i]! * 256 + bytes[i + 1]!;
      out += B45[v % 45]! + B45[Math.floor(v / 45) % 45]! + B45[Math.floor(v / (45 * 45))]!;
    } else {
      const v = bytes[i]!;
      out += B45[v % 45]! + B45[Math.floor(v / 45)]!;
    }
  }
  return out;
}

export function base45Decode(str: string): Uint8Array {
  const vals: number[] = [];
  for (const ch of str) {
    const idx = B45.indexOf(ch);
    if (idx < 0) throw new Error('INVALID_BASE45');
    vals.push(idx);
  }
  const out: number[] = [];
  let i = 0;
  for (; i + 2 < vals.length; i += 3) {
    const v = vals[i]! + vals[i + 1]! * 45 + vals[i + 2]! * 45 * 45;
    if (v > 0xffff) throw new Error('INVALID_BASE45');
    out.push(v >> 8, v & 0xff);
  }
  const rem = vals.length - i;
  if (rem === 2) {
    const v = vals[i]! + vals[i + 1]! * 45;
    if (v > 0xff) throw new Error('INVALID_BASE45');
    out.push(v);
  } else if (rem === 1) {
    throw new Error('INVALID_BASE45');
  }
  return Uint8Array.from(out);
}

const enc = new TextEncoder();
const dec = new TextDecoder('utf-8', { fatal: true });

function pushField(parts: number[], s: string): void {
  const b = enc.encode(s);
  if (b.length > 255) throw new Error('FIELD_TOO_LONG');
  parts.push(b.length, ...b);
}

export function encodeReceiptBody(r: Omit<PaidReceipt, 'sig'>): Uint8Array {
  const parts: number[] = [1];
  pushField(parts, r.kid);
  pushField(parts, r.payment_id);
  pushField(parts, r.txid);
  pushField(parts, r.merchant_id);
  pushField(parts, r.amount_pi);
  const t = r.paid_at >>> 0;
  parts.push((t >>> 24) & 0xff, (t >>> 16) & 0xff, (t >>> 8) & 0xff, t & 0xff);
  return Uint8Array.from(parts);
}

export function decodeReceiptBytes(bytes: Uint8Array): { receipt: PaidReceipt; body: Uint8Array; sig: Uint8Array } {
  if (bytes.length < 64 + 8) throw new Error('MALFORMED_RECEIPT');
  const body = bytes.subarray(0, bytes.length - 64);
  const sig = bytes.subarray(bytes.length - 64);
  let o = 0;
  const v = body[o++]!;
  if (v !== 1) throw new Error('UNSUPPORTED_VERSION');
  const readField = (): string => {
    if (o >= body.length) throw new Error('MALFORMED_RECEIPT');
    const len = body[o++]!;
    if (o + len > body.length) throw new Error('MALFORMED_RECEIPT');
    const s = dec.decode(body.subarray(o, o + len));
    o += len;
    return s;
  };
  const kid = readField();
  const payment_id = readField();
  const txid = readField();
  const merchant_id = readField();
  const amount_pi = readField();
  if (o + 4 !== body.length) throw new Error('MALFORMED_RECEIPT');
  const paid_at = ((body[o]! << 24) | (body[o + 1]! << 16) | (body[o + 2]! << 8) | body[o + 3]!) >>> 0;
  return {
    receipt: { v: 1, kid, payment_id, txid, merchant_id, amount_pi, paid_at, sig: Buffer.from(sig).toString('base64url') },
    body,
    sig,
  };
}

/** Accepts QR text ("PPR1:..."), typed code (dashes/spaces/newlines), or lowercase input. */
export function normalizeReceiptText(input: string): string {
  let s = String(input || '').trim();
  s = s.replace(/[\r\n\t_]+/g, '');
  if (/^ppr1:/i.test(s)) s = s.slice(5);
  // Base45 alphabet is uppercase; typed lowercase letters are unambiguous.
  return s.toUpperCase();
}

export function encodeReceiptText(r: PaidReceipt): string {
  const body = encodeReceiptBody(r);
  const sig = Buffer.from(r.sig, 'base64url');
  const all = new Uint8Array(body.length + sig.length);
  all.set(body, 0);
  all.set(sig, body.length);
  return RECEIPT_PREFIX + base45Encode(all);
}

export function typedCode(text: string): string {
  const s = text.startsWith(RECEIPT_PREFIX) ? text.slice(RECEIPT_PREFIX.length) : text;
  return (s.match(/.{1,5}/g) || []).join('_');
}

export function shortVerificationCode(paymentId: string): string {
  const h = crypto.createHash('sha256').update('pegpay-short:' + paymentId).digest();
  const alpha = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  let out = '';
  for (let i = 0; i < 8; i++) out += alpha[h[i]! % 32];
  return out.slice(0, 4) + '-' + out.slice(4);
}

// ── Keys ────────────────────────────────────────────────────────────────────
const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

function privateKeyFromSeed(seed: Buffer): crypto.KeyObject {
  return crypto.createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]), format: 'der', type: 'pkcs8' });
}

function seedFromEnv(raw: string): Buffer {
  const s = raw.trim();
  if (/^[0-9a-fA-F]{64}$/.test(s)) return Buffer.from(s, 'hex');
  const b = Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  if (b.length === 32) return b;
  if (b.length === 64) return b.subarray(0, 32);
  // PKCS8 DER (48 bytes)
  if (b.length === 48 && b.subarray(0, 16).equals(PKCS8_ED25519_PREFIX)) return b.subarray(16);
  throw new Error('OFFLINE_RECEIPT_SIGNING_KEY must be a 32-byte Ed25519 seed (base64, base64url, or hex)');
}

export interface GatewayKeyInfo {
  kid: string;
  seed: Buffer;
  devFallback: boolean;
}

export function loadGatewaySigningKey(env: NodeJS.ProcessEnv = process.env): GatewayKeyInfo {
  const kid = (env['OFFLINE_RECEIPT_KID'] || 'gw-2026-12').trim();
  const raw = env['OFFLINE_RECEIPT_SIGNING_KEY'];
  if (raw && raw.trim()) return { kid, seed: seedFromEnv(raw), devFallback: false };
  const isProd = env['NODE_ENV'] === 'production' || env['PEGPAY_ENV'] === 'production';
  if (isProd) throw new Error('OFFLINE_RECEIPT_SIGNING_KEY is required in production');
  // Deterministic dev/test fallback — never used in production.
  return { kid, seed: crypto.createHash('sha256').update('pegpay-offline-dev-fallback-v1').digest(), devFallback: true };
}

export function publicKeyRaw(seed: Buffer): Buffer {
  const jwk = crypto.createPublicKey(privateKeyFromSeed(seed)).export({ format: 'jwk' }) as { x: string };
  return Buffer.from(jwk.x, 'base64url');
}

export interface Jwk { kty: 'OKP'; crv: 'Ed25519'; kid: string; alg: 'EdDSA'; use: 'sig'; x: string; status: 'active' | 'retired' }

export function gatewayJwks(env: NodeJS.ProcessEnv = process.env): { keys: Jwk[]; active_kid: string; replay_window_seconds: number; dev_fallback?: boolean } {
  const k = loadGatewaySigningKey(env);
  const keys: Jwk[] = [{ kty: 'OKP', crv: 'Ed25519', kid: k.kid, alg: 'EdDSA', use: 'sig', x: publicKeyRaw(k.seed).toString('base64url'), status: 'active' }];
  const prev = env['OFFLINE_RECEIPT_PREVIOUS_PUBLIC_KEYS'];
  if (prev && prev.trim()) {
    try {
      const arr = JSON.parse(prev) as Array<{ kid: string; x: string }>;
      for (const p of arr) {
        if (p && typeof p.kid === 'string' && typeof p.x === 'string' && !keys.some((q) => q.kid === p.kid)) {
          keys.push({ kty: 'OKP', crv: 'Ed25519', kid: p.kid, alg: 'EdDSA', use: 'sig', x: p.x, status: 'retired' });
        }
      }
    } catch {
      // ignore malformed rotation config
    }
  }
  return { keys, active_kid: k.kid, replay_window_seconds: REPLAY_WINDOW_SECONDS, ...(k.devFallback ? { dev_fallback: true } : {}) };
}

export function signPaidReceipt(fields: Omit<PaidReceipt, 'sig' | 'v' | 'kid'>, env: NodeJS.ProcessEnv = process.env): PaidReceipt {
  const k = loadGatewaySigningKey(env);
  const unsigned = { v: 1 as const, kid: k.kid, ...fields };
  const body = encodeReceiptBody(unsigned);
  const sig = crypto.sign(null, Buffer.from(body), privateKeyFromSeed(k.seed));
  return { ...unsigned, sig: sig.toString('base64url') };
}

export function verifyPaidReceiptSignature(bytes: Uint8Array, keys: Array<{ kid: string; x: string }>): { ok: boolean; receipt?: PaidReceipt; reason?: string } {
  let decoded;
  try {
    decoded = decodeReceiptBytes(bytes);
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : 'MALFORMED_RECEIPT' };
  }
  const key = keys.find((k) => k.kid === decoded.receipt.kid);
  if (!key) return { ok: false, receipt: decoded.receipt, reason: 'UNKNOWN_KID' };
  const pub = crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: key.x }, format: 'jwk' });
  const ok = crypto.verify(null, Buffer.from(decoded.body), pub, Buffer.from(decoded.sig));
  return ok ? { ok: true, receipt: decoded.receipt } : { ok: false, receipt: decoded.receipt, reason: 'BAD_SIGNATURE' };
}

export function formatPiAmount(pi: number): string {
  const stroops = BigInt(Math.round(Number(pi) * 10_000_000));
  const whole = stroops / 10_000_000n;
  const frac = (stroops % 10_000_000n).toString().padStart(7, '0');
  return whole.toString() + '.' + frac;
}
