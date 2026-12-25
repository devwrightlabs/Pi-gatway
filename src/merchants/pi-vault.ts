import crypto from 'crypto';
import type { Db } from '../db';
import { nowMs } from '../db';
import { getConfig } from '../config';

const VAULT_PREFIX = 'v1';
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;

export type PiKeyMode = 'test' | 'live';

export class VaultKeyUnconfiguredError extends Error {
  public readonly code = 'VAULT_KEY_UNCONFIGURED';
  constructor() {
    super('VAULT_KEY_UNCONFIGURED: PEGPAY_VAULT_KEY is not configured; the merchant Pi API key vault fails closed.');
    this.name = 'VaultKeyUnconfiguredError';
  }
}

export class MerchantPiKeyRequiredError extends Error {
  public readonly code = 'MERCHANT_PI_KEY_REQUIRED';
  public readonly statusCode = 422;
  constructor() {
    super('Merchant must connect a live Pi Developer Portal API key in Developers before accepting live Pi payments.');
    this.name = 'MerchantPiKeyRequiredError';
  }
}

function vaultKeyBytesFromSecret(secret: string): Buffer {
  return crypto.createHash('sha256').update(`pegpay-vault-key-v1:${secret}`).digest();
}

/**
 * Vault key material.
 * - Current key: PEGPAY_VAULT_KEY (required outside NODE_ENV=test).
 * - Previous key (rotation only): PEGPAY_VAULT_KEY_PREV, used for decrypt fallback.
 * - Deterministic dev fallback ONLY when NODE_ENV === 'test' (never in production/development).
 * - secretOverride is honored only under NODE_ENV === 'test'.
 */
export function vaultKeyMaterial(secretOverride?: string): { current: Buffer; previous: Buffer | null } {
  const isTest = process.env['NODE_ENV'] === 'test';
  if (secretOverride && secretOverride.trim() && isTest) {
    return { current: vaultKeyBytesFromSecret(secretOverride.trim()), previous: null };
  }
  const explicit = (process.env['PEGPAY_VAULT_KEY'] ?? '').trim();
  const prev = (process.env['PEGPAY_VAULT_KEY_PREV'] ?? '').trim();
  if (explicit) {
    return { current: vaultKeyBytesFromSecret(explicit), previous: prev ? vaultKeyBytesFromSecret(prev) : null };
  }
  if (isTest) {
    return { current: crypto.createHash('sha256').update('pegpay-vault-test-only-key-v1').digest(), previous: prev ? vaultKeyBytesFromSecret(prev) : null };
  }
  throw new VaultKeyUnconfiguredError();
}

/** Back-compat helper: returns the current vault key bytes (throws VAULT_KEY_UNCONFIGURED when unconfigured). */
export function deriveVaultKeyBytes(secretOverride?: string): Buffer {
  return vaultKeyMaterial(secretOverride).current;
}

function vaultAad(merchantId: string, mode?: PiKeyMode): Buffer {
  if (!merchantId || typeof merchantId !== 'string' || !merchantId.trim()) {
    throw new Error('merchantId is required to encrypt or decrypt a merchant Pi API key');
  }
  const aad = mode ? `pegpay:pi-key:${merchantId}:${mode}` : `pegpay:pi-key:${merchantId}`;
  return Buffer.from(aad, 'utf8');
}

/**
 * Encrypt a plaintext Pi API key with AES-256-GCM (random 12-byte IV), bound to merchantId (+ mode) as AAD.
 * Always encrypts with the current PEGPAY_VAULT_KEY.
 * Wire format: `v1:<iv_b64>:<ct_with_auth_tag_b64>` (compatible with Web Crypto AES-GCM).
 */
export function encryptPiApiKey(plaintext: string, merchantId: string, mode?: PiKeyMode, secretOverride?: string): string {
  const clean = plaintext.trim();
  if (!clean) throw new Error('Pi API key cannot be empty');
  const aad = vaultAad(merchantId, mode);
  const key = vaultKeyMaterial(secretOverride).current;
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad);
  const encrypted = Buffer.concat([cipher.update(clean, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  const combined = Buffer.concat([encrypted, tag]);
  return `${VAULT_PREFIX}:${iv.toString('base64')}:${combined.toString('base64')}`;
}

function decryptWithKey(key: Buffer, iv: Buffer, ciphertext: Buffer, authTag: Buffer, aad: Buffer): string {
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(aad);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

/**
 * Decrypt an AES-256-GCM encrypted Pi API key bound to merchantId (+ mode) AAD.
 * Tries PEGPAY_VAULT_KEY first, then PEGPAY_VAULT_KEY_PREV (rotation).
 * Throws on invalid format, wrong key, wrong merchant/mode AAD, or tampering.
 */
export function decryptPiApiKey(encoded: string, merchantId: string, mode?: PiKeyMode, secretOverride?: string): string {
  if (!encoded || typeof encoded !== 'string') {
    throw new Error('Encrypted Pi API key is missing');
  }
  const aad = vaultAad(merchantId, mode);
  const parts = encoded.split(':');
  if (parts.length !== 3 || parts[0] !== VAULT_PREFIX) {
    throw new Error('Invalid encrypted Pi API key format');
  }
  const iv = Buffer.from(parts[1], 'base64');
  const combined = Buffer.from(parts[2], 'base64');
  if (iv.length !== IV_BYTES || combined.length <= AUTH_TAG_BYTES) {
    throw new Error('Invalid encrypted Pi API key payload');
  }
  const ciphertext = combined.subarray(0, combined.length - AUTH_TAG_BYTES);
  const authTag = combined.subarray(combined.length - AUTH_TAG_BYTES);
  const keys = vaultKeyMaterial(secretOverride);
  let plaintext: string;
  try {
    plaintext = decryptWithKey(keys.current, iv, ciphertext, authTag, aad);
  } catch (err) {
    if (!keys.previous) throw err;
    plaintext = decryptWithKey(keys.previous, iv, ciphertext, authTag, aad);
  }
  if (!plaintext) throw new Error('Decrypted Pi API key is empty');
  return plaintext;
}


export function isEncryptedVaultValue(value: string | null | undefined): boolean {
  if (!value || typeof value !== 'string') return false;
  const parts = value.split(':');
  return parts.length === 3 && parts[0] === VAULT_PREFIX;
}

export function alertChannelVaultAad(merchantId: string, channelType = 'telegram'): string {
  if (!merchantId || !merchantId.trim()) {
    throw new Error('merchantId is required for alert channel vault AAD');
  }
  return `pegpay:alert-channel:${merchantId}:${channelType}`;
}

/**
 * Encrypt any merchant secret (e.g., Telegram bot token) with AES-256-GCM bound to explicit AAD.
 * Fails closed with VaultKeyUnconfiguredError if PEGPAY_VAULT_KEY is unset outside NODE_ENV=test.
 */
export function encryptVaultSecret(plaintext: string, aad: string, secretOverride?: string): string {
  const clean = plaintext.trim();
  if (!clean) throw new Error('Secret cannot be empty');
  if (!aad || !aad.trim()) throw new Error('AAD is required to encrypt a secret');
  const key = vaultKeyMaterial(secretOverride).current;
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const encrypted = Buffer.concat([cipher.update(clean, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  const combined = Buffer.concat([encrypted, tag]);
  return `${VAULT_PREFIX}:${iv.toString('base64')}:${combined.toString('base64')}`;
}

/**
 * Decrypt an AES-256-GCM encrypted secret bound to explicit AAD.
 * Tries PEGPAY_VAULT_KEY first, then PEGPAY_VAULT_KEY_PREV (key rotation).
 */
export function decryptVaultSecret(encoded: string, aad: string, secretOverride?: string): string {
  if (!encoded || typeof encoded !== 'string') throw new Error('Encrypted secret is missing');
  if (!aad || !aad.trim()) throw new Error('AAD is required to decrypt a secret');
  const parts = encoded.split(':');
  if (parts.length !== 3 || parts[0] !== VAULT_PREFIX) {
    throw new Error('Invalid encrypted secret format');
  }
  const iv = Buffer.from(parts[1], 'base64');
  const combined = Buffer.from(parts[2], 'base64');
  if (iv.length !== IV_BYTES || combined.length <= AUTH_TAG_BYTES) {
    throw new Error('Invalid encrypted secret payload');
  }
  const ciphertext = combined.subarray(0, combined.length - AUTH_TAG_BYTES);
  const authTag = combined.subarray(combined.length - AUTH_TAG_BYTES);
  const keys = vaultKeyMaterial(secretOverride);
  const aadBuf = Buffer.from(aad, 'utf8');
  let plaintext: string;
  try {
    plaintext = decryptWithKey(keys.current, iv, ciphertext, authTag, aadBuf);
  } catch (err) {
    if (!keys.previous) throw err;
    plaintext = decryptWithKey(keys.previous, iv, ciphertext, authTag, aadBuf);
  }
  if (!plaintext) throw new Error('Decrypted secret is empty');
  return plaintext;
}

/**
 * Produce a safe masked preview of a Telegram alert target so bot tokens are NEVER returned in API responses.
 * Supports "<botToken>:<chatId>" and "https://api.telegram.org/bot<token>/sendMessage?chat_id=<id>".
 */
export function maskTelegramTarget(rawTarget: string): string {
  const clean = (rawTarget ?? '').trim();
  if (!clean) return '••••';
  if (clean.startsWith('https://api.telegram.org/')) {
    try {
      const u = new URL(clean);
      const m = u.pathname.match(/^\/bot([^/]+)(\/.*)?$/);
      const tok = m?.[1] ?? '';
      const last4 = tok.length > 4 ? tok.slice(-4) : tok;
      const chatId = u.searchParams.get('chat_id') ?? '';
      return chatId ? `••••${last4}:${chatId}` : `••••${last4}`;
    } catch {
      return '••••';
    }
  }
  const lastColon = clean.lastIndexOf(':');
  if (lastColon > 0) {
    const botToken = clean.slice(0, lastColon);
    const chatId = clean.slice(lastColon + 1);
    const last4 = botToken.length > 4 ? botToken.slice(-4) : botToken;
    return `••••${last4}:${chatId}`;
  }
  const last4 = clean.length > 4 ? clean.slice(-4) : clean;
  return `••••${last4}`;
}

export function extractLast4(key: string): string {
  const clean = key.trim();
  if (clean.length <= 4) return clean;
  return clean.slice(-4);
}

export function maskPiApiKeyLast4(last4: string | null | undefined): string | null {
  if (!last4) return null;
  return `••••${last4}`;
}

/**
 * Normalize and validate an allowed_origins input (array of URLs or comma-separated string).
 * Returns deduplicated list of normalized origins (e.g. "https://shop.example.com").
 */
export function parseAllowedOriginsInput(input: string | string[] | null | undefined): string[] {
  if (input == null) return [];
  const rawList = Array.isArray(input)
    ? input
    : typeof input === 'string'
      ? input.split(/[\n,]/g)
      : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of rawList) {
    const trimmed = String(item ?? '').trim();
    if (!trimmed) continue;
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error(`Invalid origin URL: "${trimmed}". Must include https:// or http://`);
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new Error(`Unsupported origin protocol for "${trimmed}". Use https:// or http://`);
    }
    const origin = parsed.origin.toLowerCase();
    if (!seen.has(origin)) {
      seen.add(origin);
      out.push(origin);
    }
  }
  return out;
}

export function parseStoredAllowedOrigins(raw: string | null | undefined): string[] {
  if (!raw || !raw.trim()) return [];
  const trimmed = raw.trim();
  if (trimmed.startsWith('[')) {
    try {
      const arr = JSON.parse(trimmed) as unknown;
      if (Array.isArray(arr)) {
        return arr.map((x) => String(x).trim().toLowerCase()).filter(Boolean);
      }
    } catch {
      // fall through to CSV
    }
  }
  return trimmed
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

export interface OriginCheckResult {
  allowed: boolean;
  configured: boolean;
  allowOriginHeader: string | null;
}

/**
 * Evaluate per-merchant allowed_origins CORS policy for /v1/public/sdk/*.
 * - When allowed_origins is empty: permissive (preserves existing embeds).
 * - When configured: always allows selfOrigin and (in test mode) https://sandbox.minepi.com;
 *   rejects non-matching Origin headers with allowed: false (caller returns 403).
 */
export function checkMerchantAllowedOrigin(
  allowedOriginsRaw: string | null | undefined,
  reqOrigin: string | undefined,
  mode: PiKeyMode,
  selfOrigin?: string,
): OriginCheckResult {
  const configuredList = parseStoredAllowedOrigins(allowedOriginsRaw);
  const origin = (reqOrigin ?? '').trim();
  if (configuredList.length === 0) {
    return { allowed: true, configured: false, allowOriginHeader: origin || '*' };
  }
  if (!origin) {
    // Non-browser or same-origin request without Origin header
    return { allowed: true, configured: true, allowOriginHeader: null };
  }
  let normalizedOrigin: string;
  try {
    normalizedOrigin = new URL(origin).origin.toLowerCase();
  } catch {
    return { allowed: false, configured: true, allowOriginHeader: null };
  }
  if (selfOrigin) {
    try {
      if (new URL(selfOrigin).origin.toLowerCase() === normalizedOrigin) {
        return { allowed: true, configured: true, allowOriginHeader: origin };
      }
    } catch {
      // ignore invalid selfOrigin
    }
  }
  if (mode === 'test' && normalizedOrigin === 'https://sandbox.minepi.com') {
    return { allowed: true, configured: true, allowOriginHeader: origin };
  }
  if (configuredList.includes(normalizedOrigin)) {
    return { allowed: true, configured: true, allowOriginHeader: origin };
  }
  return { allowed: false, configured: true, allowOriginHeader: null };
}

export interface MerchantPiAppStatus {
  piAppId: string | null;
  allowedOrigins: string[];
  testKeyConfigured: boolean;
  testKeyMasked: string | null;
  liveKeyConfigured: boolean;
  liveKeyMasked: string | null;
  updatedAt: number | null;
  usingPlatformFallback: boolean;
}

interface MerchantVaultRow {
  pi_app_id: string | null;
  pi_api_key_test_enc: string | null;
  pi_api_key_live_enc: string | null;
  pi_api_key_test_last4: string | null;
  pi_api_key_live_last4: string | null;
  pi_api_key_updated_at: number | null;
  allowed_origins: string | null;
}

export function getMerchantPiAppStatus(db: Db, merchantId: string): MerchantPiAppStatus {
  const row = db
    .prepare(
      `SELECT pi_app_id, pi_api_key_test_enc, pi_api_key_live_enc,
              pi_api_key_test_last4, pi_api_key_live_last4,
              pi_api_key_updated_at, allowed_origins
         FROM merchants WHERE id=?`,
    )
    .get(merchantId) as MerchantVaultRow | undefined;

  const testConfigured = Boolean(row?.pi_api_key_test_enc);
  const liveConfigured = Boolean(row?.pi_api_key_live_enc);
  return {
    piAppId: row?.pi_app_id ?? null,
    allowedOrigins: parseStoredAllowedOrigins(row?.allowed_origins),
    testKeyConfigured: testConfigured,
    testKeyMasked: testConfigured ? maskPiApiKeyLast4(row?.pi_api_key_test_last4) : null,
    liveKeyConfigured: liveConfigured,
    liveKeyMasked: liveConfigured ? maskPiApiKeyLast4(row?.pi_api_key_live_last4) : null,
    updatedAt: row?.pi_api_key_updated_at ?? null,
    usingPlatformFallback: !testConfigured && !liveConfigured,
  };
}

export function saveMerchantPiAppConfig(
  db: Db,
  merchantId: string,
  input: {
    piAppId?: string | null;
    allowedOrigins?: string | string[] | null;
    mode?: PiKeyMode;
    piApiKey?: string;
  },
): MerchantPiAppStatus {
  const sets: string[] = [];
  const params: unknown[] = [];
  const now = nowMs();

  if (input.piAppId !== undefined) {
    const cleanAppId = input.piAppId ? input.piAppId.trim() : null;
    sets.push('pi_app_id=?');
    params.push(cleanAppId || null);
  }

  if (input.allowedOrigins !== undefined) {
    const origins = parseAllowedOriginsInput(input.allowedOrigins);
    sets.push('allowed_origins=?');
    params.push(origins.length > 0 ? JSON.stringify(origins) : null);
  }

  if (input.piApiKey !== undefined && input.piApiKey.trim() !== '') {
    const mode: PiKeyMode = input.mode ?? 'test';
    const enc = encryptPiApiKey(input.piApiKey, merchantId, mode);
    const last4 = extractLast4(input.piApiKey);
    if (mode === 'live') {
      sets.push('pi_api_key_live_enc=?', 'pi_api_key_live_last4=?', 'pi_api_key_updated_at=?');
    } else {
      sets.push('pi_api_key_test_enc=?', 'pi_api_key_test_last4=?', 'pi_api_key_updated_at=?');
    }
    params.push(enc, last4, now);
  }

  if (sets.length > 0) {
    sets.push('updated_at=?');
    params.push(now, merchantId);
    db.prepare(`UPDATE merchants SET ${sets.join(', ')} WHERE id=?`).run(...params);
  }

  return getMerchantPiAppStatus(db, merchantId);
}

export function clearMerchantPiApiKey(db: Db, merchantId: string, mode: PiKeyMode): MerchantPiAppStatus {
  const now = nowMs();
  if (mode === 'live') {
    db.prepare(
      `UPDATE merchants SET pi_api_key_live_enc=NULL, pi_api_key_live_last4=NULL, pi_api_key_updated_at=?, updated_at=? WHERE id=?`,
    ).run(now, now, merchantId);
  } else {
    db.prepare(
      `UPDATE merchants SET pi_api_key_test_enc=NULL, pi_api_key_test_last4=NULL, pi_api_key_updated_at=?, updated_at=? WHERE id=?`,
    ).run(now, now, merchantId);
  }
  return getMerchantPiAppStatus(db, merchantId);
}

export interface ResolvedPiApiKey {
  apiKey: string | null;
  source: 'merchant_vault' | 'platform_env' | 'none';
  mode: PiKeyMode;
}

/**
 * Resolve the Pi API key for a merchant in the requested mode ('test' | 'live').
 * - Merchant's own AES-256-GCM encrypted key for that exact mode (decrypted in memory only).
 * - mode === 'test': platform env PI_API_KEY fallback (Sandbox only).
 * - mode === 'live': FAIL CLOSED (source 'none') unless this merchant IS the explicitly
 *   configured PEGPAY_PLATFORM_MERCHANT_ID (PegPay's own workspace). Never routes third-party
 *   Mainnet Pi through PegPay's own app wallet.
 */
export function resolveMerchantPiApiKey(
  db: Db,
  merchantId: string,
  mode: PiKeyMode = 'live',
): ResolvedPiApiKey {
  const row = db
    .prepare(`SELECT pi_api_key_test_enc, pi_api_key_live_enc FROM merchants WHERE id=?`)
    .get(merchantId) as { pi_api_key_test_enc: string | null; pi_api_key_live_enc: string | null } | undefined;

  const enc = mode === 'test' ? row?.pi_api_key_test_enc : row?.pi_api_key_live_enc;
  if (enc) {
    const plaintext = decryptPiApiKey(enc, merchantId, mode);
    return { apiKey: plaintext, source: 'merchant_vault', mode };
  }

  const platformKey = getConfig().PI_API_KEY?.trim();
  if (mode === 'test') {
    if (platformKey) return { apiKey: platformKey, source: 'platform_env', mode };
    return { apiKey: null, source: 'none', mode };
  }

  const platformMerchantId = (process.env['PEGPAY_PLATFORM_MERCHANT_ID'] ?? '').trim();
  if (platformMerchantId && platformMerchantId === merchantId && platformKey) {
    return { apiKey: platformKey, source: 'platform_env', mode };
  }
  return { apiKey: null, source: 'none', mode };
}

/**
 * Resolve the key for a merchant charge settlement call. Throws MerchantPiKeyRequiredError (HTTP 422)
 * when live-mode resolution is 'none' — callers MUST invoke this BEFORE any Pi Network API call.
 */
export function requireMerchantPiApiKeyForCharge(db: Db, merchantId: string, mode: PiKeyMode): string | undefined {
  const resolved = resolveMerchantPiApiKey(db, merchantId, mode);
  if (mode === 'live' && (resolved.source === 'none' || !resolved.apiKey)) {
    throw new MerchantPiKeyRequiredError();
  }
  return resolved.apiKey ?? undefined;
}
