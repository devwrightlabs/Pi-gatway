import crypto from 'crypto';
import type { Db } from '../db';
import { nowMs } from '../db';
import { getConfig } from '../config';

const VAULT_PREFIX = 'v1';
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;

export type PiKeyMode = 'test' | 'live';

/**
 * Derive a 32-byte AES-256 key for the merchant Pi API Key Vault.
 * Uses PEGPAY_VAULT_KEY when set; otherwise falls back to a deterministic
 * SHA-256 derivation from SESSION_SECRET / PI_API_KEY for local dev & tests.
 */
export function deriveVaultKeyBytes(secretOverride?: string): Buffer {
  const explicit = (secretOverride ?? process.env['PEGPAY_VAULT_KEY'] ?? '').trim();
  if (explicit) {
    return crypto.createHash('sha256').update(`pegpay-vault-key-v1:${explicit}`).digest();
  }
  const fallback =
    (process.env['SESSION_SECRET'] ?? '').trim() ||
    (process.env['PI_API_KEY'] ?? '').trim() ||
    'pegpay-dev-local-vault-key';
  return crypto.createHash('sha256').update(`pegpay-vault-fallback-v1:${fallback}`).digest();
}

/**
 * Encrypt a plaintext Pi API key with AES-256-GCM (random 12-byte IV).
 * Wire format: `v1:<iv_b64>:<ct_with_auth_tag_b64>` (compatible with Web Crypto AES-GCM).
 */
export function encryptPiApiKey(plaintext: string, secretOverride?: string): string {
  const clean = plaintext.trim();
  if (!clean) throw new Error('Pi API key cannot be empty');
  const key = deriveVaultKeyBytes(secretOverride);
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(clean, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  const combined = Buffer.concat([encrypted, tag]);
  return `${VAULT_PREFIX}:${iv.toString('base64')}:${combined.toString('base64')}`;
}

/**
 * Decrypt an AES-256-GCM encrypted Pi API key.
 * Throws on invalid format, wrong key, or tampered IV/ciphertext/auth tag.
 */
export function decryptPiApiKey(encoded: string, secretOverride?: string): string {
  if (!encoded || typeof encoded !== 'string') {
    throw new Error('Encrypted Pi API key is missing');
  }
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
  const key = deriveVaultKeyBytes(secretOverride);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  if (!plaintext) throw new Error('Decrypted Pi API key is empty');
  return plaintext;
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
    const enc = encryptPiApiKey(input.piApiKey);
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
 * Priority:
 *   1. Merchant's own AES-256-GCM encrypted key for that exact mode (decrypted in memory only).
 *   2. Platform fallback env.PI_API_KEY (for PegPay's own workspace).
 *   3. null (caller fails closed with PiApiUnconfiguredError).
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
    const plaintext = decryptPiApiKey(enc);
    return { apiKey: plaintext, source: 'merchant_vault', mode };
  }

  const platformKey = getConfig().PI_API_KEY?.trim();
  if (platformKey) {
    return { apiKey: platformKey, source: 'platform_env', mode };
  }

  return { apiKey: null, source: 'none', mode };
}
