/**
 * PegPay M1 Paid Receipt — browser-side offline verifier.
 * Decodes the base45 receipt, verifies the gateway Ed25519 signature with
 * WebCrypto against cached public keys, checks merchant, amount and the
 * 30-minute replay window, and keeps an offline verification log that
 * auto-reconciles with the gateway when the device is back online.
 * Non-custodial: verification only. No credit, no stored value.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */
// Lazy + guarded: reading window.localStorage throws SecurityError inside cross-origin
// iframes when storage is blocked; callers already wrap reads/writes in try/catch.
const safeLocalStorage = {
  getItem(k: string): string | null {
    const s = (globalThis as any).localStorage;
    return s ? s.getItem(k) : null;
  },
  setItem(k: string, v: string): void {
    const s = (globalThis as any).localStorage;
    if (!s) throw new Error('storage unavailable');
    s.setItem(k, v);
  },
};
const btoa: (s: string) => string = (globalThis as any).btoa;
const atob: (s: string) => string = (globalThis as any).atob;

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
  sig: string;
}

export interface GatewayKey {
  kid: string;
  x: string;
  status?: string;
}

export interface VerificationLogEntry {
  payment_id: string;
  merchant_id: string;
  amount_pi: string;
  paid_at: number;
  verified_at: number;
  short_code: string;
  qr: string;
  sync_status: 'pending_sync' | 'synced';
  reconcile_status?: string;
}

const te = new TextEncoder();
const td = new TextDecoder('utf-8', { fatal: true });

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

export function normalizeReceiptText(input: string): string {
  let s = String(input || '').trim().replace(/[\r\n\t_\u2010-\u2015]+/g, '');
  if (/^ppr1:/i.test(s)) s = s.slice(5);
  return s.toUpperCase();
}

export function decodeReceiptBytes(bytes: Uint8Array): { receipt: PaidReceipt; body: Uint8Array; sig: Uint8Array } {
  if (bytes.length < 72) throw new Error('MALFORMED_RECEIPT');
  const body = bytes.subarray(0, bytes.length - 64);
  const sig = bytes.subarray(bytes.length - 64);
  let o = 0;
  if (body[o++] !== 1) throw new Error('UNSUPPORTED_VERSION');
  const readField = (): string => {
    if (o >= body.length) throw new Error('MALFORMED_RECEIPT');
    const len = body[o++]!;
    if (o + len > body.length) throw new Error('MALFORMED_RECEIPT');
    const s = td.decode(body.subarray(o, o + len));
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
  return { receipt: { v: 1, kid, payment_id, txid, merchant_id, amount_pi, paid_at, sig: b64u(sig) }, body, sig };
}

function b64u(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64uToBytes(s: string): Uint8Array {
  const t = s.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(t + '='.repeat((4 - (t.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export async function shortVerificationCode(paymentId: string): Promise<string> {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', te.encode('pegpay-short:' + paymentId)));
  const alpha = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  let out = '';
  for (let i = 0; i < 8; i++) out += alpha[h[i]! % 32];
  return out.slice(0, 4) + '-' + out.slice(4);
}

/** "12.5" -> "12.5000000" for exact string comparison (no float math). */
export function normalizePiAmount(input: string | number): string | null {
  const s = String(input).trim().replace(/,/g, '');
  const m = s.match(/^(\d+)(?:\.(\d{1,7}))?$/);
  if (!m) return null;
  return String(BigInt(m[1]!)) + '.' + (m[2] || '').padEnd(7, '0');
}

// ── Storage (localStorage; works offline in Pi Browser WebViews) ─────────────
const KEYS_STORE = 'pegpay_offline_keys_v1';
const MERCHANT_STORE = 'pegpay_offline_merchant_v1';
const LOG_STORE = 'pegpay_offline_verification_log_v1';

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = safeLocalStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}
const CLOCK_STORE = 'pegpay_offline_clock_v1';

/** Visible storage-failure reporting: offline checks depend on localStorage, so failures must not be silent. */
let storageFailed = false;
const storageListeners = new Set<(failed: boolean) => void>();
export function isOfflineStorageFailing(): boolean {
  return storageFailed;
}
export function onOfflineStorageStatus(cb: (failed: boolean) => void): () => void {
  storageListeners.add(cb);
  return () => { storageListeners.delete(cb); };
}
function setStorageFailed(failed: boolean): void {
  if (storageFailed === failed) return;
  storageFailed = failed;
  storageListeners.forEach((cb) => cb(failed));
}

function writeJson(key: string, value: unknown): boolean {
  try {
    safeLocalStorage.setItem(key, JSON.stringify(value));
    if (safeLocalStorage.getItem(key) === null) throw new Error('storage write not persisted');
    setStorageFailed(false);
    return true;
  } catch {
    setStorageFailed(true);
    return false;
  }
}

/** Device clock offset vs server (ms): server_time - device_time, measured while online. */
export function getClockOffsetMs(): number {
  const v = readJson<{ offset_ms: number } | null>(CLOCK_STORE, null);
  return v && Number.isFinite(v.offset_ms) ? v.offset_ms : 0;
}
export function storeClockOffset(serverTimeMs: number, sentAtMs: number, receivedAtMs: number): number {
  const offset = Math.round(serverTimeMs - (sentAtMs + receivedAtMs) / 2);
  writeJson(CLOCK_STORE, { offset_ms: offset, measured_at: receivedAtMs });
  return offset;
}
/** Warn threshold for a skewed device clock. */
export const CLOCK_SKEW_WARN_MS = 60_000;
/** Server-corrected current time (uses the last measured offset). */
export function correctedNow(): number {
  return Date.now() + getClockOffsetMs();
}

export interface CachedKeys {
  keys: GatewayKey[];
  active_kid: string;
  cached_at: number;
}

export function getCachedKeys(): CachedKeys | null {
  return readJson<CachedKeys | null>(KEYS_STORE, null);
}

export async function refreshGatewayKeys(): Promise<CachedKeys> {
  const sentAt = Date.now();
  const res = await fetch('/v1/offline/keys', {  });
  if (!res.ok) throw new Error('Could not download gateway keys');
  const receivedAt = Date.now();
  const data = (await res.json()) as { keys: GatewayKey[]; active_kid: string; server_time_ms?: number; server_time?: string };
  const serverMs = typeof data.server_time_ms === 'number' ? data.server_time_ms : data.server_time ? Date.parse(data.server_time) : NaN;
  if (Number.isFinite(serverMs)) storeClockOffset(serverMs, sentAt, receivedAt);
  const cached: CachedKeys = { keys: data.keys, active_kid: data.active_kid, cached_at: Date.now() };
  writeJson(KEYS_STORE, cached);
  return cached;
}

export interface CachedMerchant {
  id: string;
  name: string;
}
export function getCachedMerchant(): CachedMerchant | null {
  return readJson<CachedMerchant | null>(MERCHANT_STORE, null);
}
function hasLocalSession(): boolean {
  try { return !!(globalThis as any).localStorage?.getItem('pipeg_token'); } catch { return false; }
}

export async function refreshMerchantIdentity(): Promise<CachedMerchant | null> {
  // Signed out: don't call the session endpoint (avoids 401 console errors); use the cached merchant.
  if (!hasLocalSession()) return getCachedMerchant();
  const res = await fetch('/v1/dashboard/me', { credentials: 'include' });
  if (!res.ok) return getCachedMerchant();
  const data = (await res.json()) as { merchant?: { id: string; name: string } | null };
  if (data.merchant?.id) {
    const m = { id: data.merchant.id, name: data.merchant.name };
    writeJson(MERCHANT_STORE, m);
    return m;
  }
  return getCachedMerchant();
}

export function readVerificationLog(): VerificationLogEntry[] {
  return readJson<VerificationLogEntry[]>(LOG_STORE, []);
}
function writeVerificationLog(log: VerificationLogEntry[]): void {
  writeJson(LOG_STORE, log.slice(-500));
}

export type VerifyFailure =
  | 'MALFORMED'
  | 'NO_KEYS'
  | 'UNKNOWN_KID'
  | 'BAD_SIGNATURE'
  | 'UNSUPPORTED_CRYPTO'
  | 'NO_MERCHANT'
  | 'MERCHANT_MISMATCH'
  | 'AMOUNT_MISMATCH'
  | 'EXPIRED'
  | 'NOT_YET_VALID'
  | 'DUPLICATE';

export interface VerifyResult {
  ok: boolean;
  reason?: VerifyFailure;
  message: string;
  receipt?: PaidReceipt;
  shortCode?: string;
  entry?: VerificationLogEntry;
}

const FAILURE_MESSAGES: Record<VerifyFailure, string> = {
  MALFORMED: 'This code is not a PegPay paid receipt. Check the scan or typed code and try again.',
  NO_KEYS: 'Gateway keys are not cached on this device. Connect once and tap Refresh Keys.',
  UNKNOWN_KID: 'This receipt was signed with a gateway key this device does not have. Refresh keys while online.',
  BAD_SIGNATURE: 'Signature check failed. This receipt was altered or is not genuine. Do not release goods.',
  UNSUPPORTED_CRYPTO: 'This browser cannot verify Ed25519 signatures offline. Update the browser or Pi Browser.',
  NO_MERCHANT: 'Merchant identity is not cached. Sign in once while online so receipts can be matched to your shop.',
  MERCHANT_MISMATCH: 'This receipt was paid to a different merchant. Do not release goods.',
  AMOUNT_MISMATCH: 'The amount on this receipt does not match the expected amount.',
  EXPIRED: 'This receipt is older than 30 minutes and can no longer be accepted offline.',
  NOT_YET_VALID: 'This receipt is timestamped in the future. Check the device clock.',
  DUPLICATE: 'This receipt was already accepted on this device. Each paid receipt works once.',
};

async function verifyEd25519(key: GatewayKey, sig: Uint8Array, body: Uint8Array): Promise<boolean | null> {
  try {
    const pub = await crypto.subtle.importKey('jwk', { kty: 'OKP', crv: 'Ed25519', x: key.x }, { name: 'Ed25519' }, false, ['verify']);
    return await crypto.subtle.verify({ name: 'Ed25519' }, pub, sig as never, body as never);
  } catch (e) {
    const name = (e as { name?: string })?.name || '';
    if (name === 'NotSupportedError' || name === 'SyntaxError') return null;
    return false;
  }
}

export async function verifyReceiptOffline(
  input: string,
  opts: { expectedAmountPi?: string; merchantId?: string; now?: number; record?: boolean } = {},
): Promise<VerifyResult> {
  const fail = (reason: VerifyFailure, receipt?: PaidReceipt): VerifyResult => ({
    ok: false,
    reason,
    message: FAILURE_MESSAGES[reason],
    ...(receipt ? { receipt } : {}),
  });
  let decoded;
  try {
    decoded = decodeReceiptBytes(base45Decode(normalizeReceiptText(input)));
  } catch {
    return fail('MALFORMED');
  }
  const r = decoded.receipt;
  const cached = getCachedKeys();
  if (!cached || cached.keys.length === 0) return fail('NO_KEYS', r);
  const key = cached.keys.find((k) => k.kid === r.kid);
  if (!key) return fail('UNKNOWN_KID', r);
  const sigOk = await verifyEd25519(key, decoded.sig, decoded.body);
  if (sigOk === null) return fail('UNSUPPORTED_CRYPTO', r);
  if (!sigOk) return fail('BAD_SIGNATURE', r);

  const merchantId = opts.merchantId ?? getCachedMerchant()?.id;
  if (!merchantId) return fail('NO_MERCHANT', r);
  if (merchantId !== r.merchant_id) return fail('MERCHANT_MISMATCH', r);

  if (opts.expectedAmountPi !== undefined && opts.expectedAmountPi.trim() !== '') {
    const expected = normalizePiAmount(opts.expectedAmountPi);
    if (!expected || expected !== normalizePiAmount(r.amount_pi)) return fail('AMOUNT_MISMATCH', r);
  }

  const now = Math.floor((opts.now ?? correctedNow()) / 1000);
  if (now > r.paid_at + REPLAY_WINDOW_SECONDS) return fail('EXPIRED', r);
  if (now < r.paid_at - CLOCK_SKEW_SECONDS) return fail('NOT_YET_VALID', r);

  const log = readVerificationLog();
  if (log.some((e) => e.payment_id === r.payment_id)) return fail('DUPLICATE', r);

  const shortCode = await shortVerificationCode(r.payment_id);
  const entry: VerificationLogEntry = {
    payment_id: r.payment_id,
    merchant_id: r.merchant_id,
    amount_pi: r.amount_pi,
    paid_at: r.paid_at,
    verified_at: now,
    short_code: shortCode,
    qr: RECEIPT_PREFIX + normalizeReceiptText(input),
    sync_status: 'pending_sync',
  };
  if (opts.record !== false) writeVerificationLog([...log, entry]);
  return { ok: true, message: 'Paid receipt verified offline.', receipt: r, shortCode, entry };
}

/** Upload pending offline verifications. Safe to call repeatedly (server is idempotent). */
export async function reconcileVerificationLog(): Promise<{ synced: number; pending: number }> {
  const log = readVerificationLog();
  const pending = log.filter((e) => e.sync_status === 'pending_sync');
  if (pending.length === 0) return { synced: 0, pending: 0 };
  const res = await fetch('/v1/receipts/reconcile', {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      receipts: pending.slice(0, 200).map((e) => ({ payment_id: e.payment_id, qr: e.qr, verified_at: e.verified_at })),
    }),
  });
  if (!res.ok) throw new Error('Sync failed (HTTP ' + res.status + ')');
  const data = (await res.json()) as { results: Array<{ payment_id: string | null; status: string }> };
  const done = new Map(data.results.map((x) => [x.payment_id, x.status]));
  let synced = 0;
  const next = readVerificationLog().map((e) => {
    const st = done.get(e.payment_id);
    if (e.sync_status === 'pending_sync' && st && (st === 'synced' || st === 'already_synced' || st === 'rejected')) {
      synced++;
      return { ...e, sync_status: 'synced' as const, reconcile_status: st };
    }
    return e;
  });
  writeVerificationLog(next);
  return { synced, pending: next.filter((e) => e.sync_status === 'pending_sync').length };
}

export function registerPegPayServiceWorker(): void {
  try {
    const nav = (globalThis as any).navigator;
    if (typeof nav === 'undefined' || !('serviceWorker' in nav) || !nav.serviceWorker) return;
    // Inside a cross-origin iframe (PiNet / Pi App Studio preview) registration can be refused.
    const w = globalThis as any;
    try {
      if (w.top && w.self && w.top !== w.self) return;
    } catch {
      return;
    }
    Promise.resolve(nav.serviceWorker.register('/pegpay-sw.js', { scope: '/' })).catch(() => {
      // Service workers may be unavailable inside some in-app browsers; localStorage caching still works.
    });
  } catch {
    // Never let service-worker setup break rendering.
  }
}

export { b64uToBytes };
