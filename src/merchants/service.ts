import crypto from 'crypto';
import { v4 as uuidv4 } from 'uuid';
import { getDb, nowMs } from '../db';
import { audit } from '../audit';
import {
  Merchant,
  ApiKey,
  KeyPair,
  Product,
  MerchantNotFoundError,
  MerchantSuspendedError,
  ProductNotFoundError,
  InvalidApiKeyError,
  FeeModel,
  RateLimitTier,
} from './types';
import { generatePublicKey, generateSecretKey, hashKey, keyPrefix, KeyEnv } from './keys';
import { getConfig } from '../config';

// ── Merchant CRUD ─────────────────────────────────────────────────────────────

export interface CreateMerchantInput {
  name: string;
  piPayeeUsername: string;
  webhookUrl?: string;
  bufferOverride?: number;
  rateLimitTier?: RateLimitTier;
  feeModel?: FeeModel;
  feeRate?: number;
  subscriptionTier?: string;
  keyEnv?: KeyEnv;
}

export interface CreateMerchantResult {
  merchant: Merchant;
  keys: KeyPair;
}

export function createMerchant(input: CreateMerchantInput): CreateMerchantResult {
  const db = getDb();
  const cfg = getConfig();
  const env = input.keyEnv ?? (cfg.PI_TESTNET ? 'test' : 'live');

  const merchantId = uuidv4();
  const now = nowMs();

  const rawPublic = generatePublicKey(env);
  const rawSecret = generateSecretKey(env);

  const pkId = uuidv4();
  const skId = uuidv4();

  const merchant: Merchant = {
    id: merchantId,
    name: input.name,
    piPayeeUsername: input.piPayeeUsername,
    webhookUrl: input.webhookUrl ?? null,
    bufferOverride: input.bufferOverride ?? null,
    rateLimitTier: input.rateLimitTier ?? 'standard',
    feeModel: input.feeModel ?? 'percentage',
    feeRate: input.feeRate ?? 0.01,
    subscriptionTier: input.subscriptionTier ?? null,
    status: 'active',
    createdAt: now,
    updatedAt: now,
  };

  const insertMerchant = db.transaction(() => {
    db.prepare(
      `INSERT INTO merchants
         (id, name, pi_payee_username, webhook_url, buffer_override,
          rate_limit_tier, fee_model, fee_rate, subscription_tier, status, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      merchant.id,
      merchant.name,
      merchant.piPayeeUsername,
      merchant.webhookUrl,
      merchant.bufferOverride,
      merchant.rateLimitTier,
      merchant.feeModel,
      merchant.feeRate,
      merchant.subscriptionTier,
      merchant.status,
      merchant.createdAt,
      merchant.updatedAt,
    );

    // Insert public key
    db.prepare(
      `INSERT INTO api_keys (id, merchant_id, key_hash, key_prefix, key_type, status, created_at)
       VALUES (?,?,?,?,?,?,?)`,
    ).run(pkId, merchantId, hashKey(rawPublic), keyPrefix(rawPublic), 'public', 'active', now);

    // Insert secret key
    db.prepare(
      `INSERT INTO api_keys (id, merchant_id, key_hash, key_prefix, key_type, status, created_at)
       VALUES (?,?,?,?,?,?,?)`,
    ).run(skId, merchantId, hashKey(rawSecret), keyPrefix(rawSecret), 'secret', 'active', now);

    audit(db, {
      merchantId,
      entityType: 'merchant',
      entityId: merchantId,
      action: 'created',
      details: { name: merchant.name, piPayeeUsername: merchant.piPayeeUsername },
    });
  });

  insertMerchant();

  return {
    merchant,
    keys: {
      publicKey: rawPublic,
      secretKey: rawSecret,
      publicKeyId: pkId,
      secretKeyId: skId,
    },
  };
}

/** Generate a dedicated per-merchant webhook signing secret: whsec_<48 hex chars>. */
export function generateWebhookSecret(): string {
  return `whsec_${crypto.randomBytes(24).toString('hex')}`;
}

/**
 * Return the merchant's dedicated whsec_* signing secret, lazily generating
 * and persisting one if the merchant row was created prior to v3.
 * NEVER uses or hashes any API key.
 */
export function ensureMerchantWebhookSecret(merchantId: string): string {
  const db = getDb();
  const row = db
    .prepare(`SELECT webhook_secret FROM merchants WHERE id=?`)
    .get(merchantId) as { webhook_secret: string | null } | undefined;
  if (!row) throw new MerchantNotFoundError(merchantId);
  if (row.webhook_secret && row.webhook_secret.startsWith('whsec_')) {
    return row.webhook_secret;
  }
  const secret = generateWebhookSecret();
  db.prepare(`UPDATE merchants SET webhook_secret=?, updated_at=? WHERE id=?`).run(secret, nowMs(), merchantId);
  return secret;
}

export function getMerchant(merchantId: string): Merchant {
  const db = getDb();
  const row = db.prepare(`SELECT * FROM merchants WHERE id=?`).get(merchantId) as DbMerchant | undefined;
  if (!row) throw new MerchantNotFoundError(merchantId);
  return rowToMerchant(row);
}

export function requireActiveMerchant(merchantId: string): Merchant {
  const m = getMerchant(merchantId);
  if (m.status === 'suspended') throw new MerchantSuspendedError(merchantId);
  return m;
}

export function listMerchants(): Merchant[] {
  const db = getDb();
  const rows = db.prepare(`SELECT * FROM merchants ORDER BY created_at DESC`).all() as DbMerchant[];
  return rows.map(rowToMerchant);
}

export interface UpdateMerchantInput {
  webhookUrl?: string | null;
  bufferOverride?: number | null;
  rateLimitTier?: RateLimitTier;
  feeModel?: FeeModel;
  feeRate?: number;
  subscriptionTier?: string | null;
}

export function updateMerchant(merchantId: string, input: UpdateMerchantInput): Merchant {
  const db = getDb();
  getMerchant(merchantId); // verify exists
  const now = nowMs();
  const fields: string[] = [];
  const values: unknown[] = [];

  if ('webhookUrl' in input) {
    fields.push('webhook_url=?');
    values.push(input.webhookUrl ?? null);
  }
  if ('bufferOverride' in input) {
    fields.push('buffer_override=?');
    values.push(input.bufferOverride ?? null);
  }
  if (input.rateLimitTier) {
    fields.push('rate_limit_tier=?');
    values.push(input.rateLimitTier);
  }
  if (input.feeModel) {
    fields.push('fee_model=?');
    values.push(input.feeModel);
  }
  if (typeof input.feeRate === 'number') {
    fields.push('fee_rate=?');
    values.push(input.feeRate);
  }
  if ('subscriptionTier' in input) {
    fields.push('subscription_tier=?');
    values.push(input.subscriptionTier ?? null);
  }
  if (fields.length === 0) return getMerchant(merchantId);

  fields.push('updated_at=?');
  values.push(now);
  values.push(merchantId);

  db.prepare(`UPDATE merchants SET ${fields.join(',')} WHERE id=?`).run(...values);
  return getMerchant(merchantId);
}

export function suspendMerchant(merchantId: string): Merchant {
  const db = getDb();
  getMerchant(merchantId);
  db.prepare(`UPDATE merchants SET status='suspended', updated_at=? WHERE id=?`).run(nowMs(), merchantId);
  audit(db, { merchantId, entityType: 'merchant', entityId: merchantId, action: 'suspended' });
  return getMerchant(merchantId);
}

export function reactivateMerchant(merchantId: string): Merchant {
  const db = getDb();
  getMerchant(merchantId);
  db.prepare(`UPDATE merchants SET status='active', updated_at=? WHERE id=?`).run(nowMs(), merchantId);
  audit(db, { merchantId, entityType: 'merchant', entityId: merchantId, action: 'reactivated' });
  return getMerchant(merchantId);
}

// ── Key Resolution ────────────────────────────────────────────────────────────

/**
 * Resolve a raw API key → merchant. Enforces key hash lookup + active status.
 * Throws InvalidApiKeyError on any failure (never reveals reason to callers).
 */
export function resolveApiKey(rawKey: string, keyType: 'public' | 'secret' = 'secret'): {
  merchant: Merchant;
  keyRecord: ApiKey;
} {
  const db = getDb();
  const hash = hashKey(rawKey);
  const row = db
    .prepare(
      `SELECT k.*, m.status as merchant_status
       FROM api_keys k
       JOIN merchants m ON m.id = k.merchant_id
       WHERE k.key_hash=? AND k.key_type=? AND k.status='active'`,
    )
    .get(hash, keyType) as (DbApiKey & { merchant_status: string }) | undefined;

  if (!row) throw new InvalidApiKeyError();
  if (row.merchant_status === 'suspended') throw new MerchantSuspendedError(row.merchant_id);

  db.prepare(`UPDATE api_keys SET last_used_at=? WHERE id=?`).run(nowMs(), row.id);
  const merchant = getMerchant(row.merchant_id);
  return {
    merchant,
    keyRecord: rowToApiKey(row),
  };
}

/** Rotate keys: revoke old keys and issue fresh ones. Returns new raw keys (shown once). */
export interface ScopedApiKeyResult {
  id: string;
  rawKey: string;
  keyPrefix: string;
  keyType: 'public' | 'secret';
  env: 'test' | 'live';
  label: string;
  status: 'active';
  createdAt: number;
  rotatedFromId?: string;
}

/**
 * Create a single scoped & labeled API key (publishable pk_* or secret sk_*).
 * Stores ONLY the SHA-256 hash; caller receives rawKey exactly once.
 */
export function createScopedApiKey(
  merchantId: string,
  opts: {
    label?: string;
    env?: 'test' | 'live';
    keyType: 'public' | 'secret';
  },
): ScopedApiKeyResult {
  requireActiveMerchant(merchantId);
  const db = getDb();
  const now = nowMs();
  const env: 'test' | 'live' = opts.env === 'live' ? 'live' : 'test';
  const label = (opts.label?.trim() || `${env === 'live' ? 'Live' : 'Test'} ${opts.keyType === 'public' ? 'Publishable' : 'Secret'} Key`).slice(0, 64);
  const id = uuidv4();
  const rawKey = opts.keyType === 'public' ? generatePublicKey(env) : generateSecretKey(env);
  const prefix = keyPrefix(rawKey);

  db.prepare(
    `INSERT INTO api_keys (id, merchant_id, key_hash, key_prefix, key_type, label, env, status, created_at)
     VALUES (?,?,?,?,?,?,?,'active',?)`,
  ).run(id, merchantId, hashKey(rawKey), prefix, opts.keyType, label, env, now);

  audit(db, {
    merchantId,
    entityType: 'key',
    entityId: id,
    action: 'created',
    details: { keyType: opts.keyType, env, label, prefix },
  });

  return {
    id,
    rawKey,
    keyPrefix: prefix,
    keyType: opts.keyType,
    env,
    label,
    status: 'active',
    createdAt: now,
  };
}

/**
 * Rotate a single API key by ID: revokes the old key and issues a replacement
 * with the same keyType, env, and label. Returns the new rawKey once.
 */
export function rotateSingleApiKey(merchantId: string, keyId: string): ScopedApiKeyResult | null {
  requireActiveMerchant(merchantId);
  const db = getDb();
  const existing = db
    .prepare(`SELECT id, key_type, env, label, status FROM api_keys WHERE id=? AND merchant_id=?`)
    .get(keyId, merchantId) as
    | { id: string; key_type: 'public' | 'secret'; env: string | null; label: string | null; status: string }
    | undefined;

  if (!existing) return null;

  const env: 'test' | 'live' = existing.env === 'live' ? 'live' : 'test';
  const keyType: 'public' | 'secret' = existing.key_type === 'public' ? 'public' : 'secret';
  const label = existing.label || `${env === 'live' ? 'Live' : 'Test'} ${keyType === 'public' ? 'Publishable' : 'Secret'} Key`;
  const now = nowMs();
  const newId = uuidv4();
  const rawKey = keyType === 'public' ? generatePublicKey(env) : generateSecretKey(env);
  const prefix = keyPrefix(rawKey);

  const tx = db.transaction(() => {
    db.prepare(`UPDATE api_keys SET status='revoked', revoked_at=? WHERE id=? AND merchant_id=?`).run(
      now,
      existing.id,
      merchantId,
    );
    db.prepare(
      `INSERT INTO api_keys (id, merchant_id, key_hash, key_prefix, key_type, label, env, status, created_at)
       VALUES (?,?,?,?,?,?,?,'active',?)`,
    ).run(newId, merchantId, hashKey(rawKey), prefix, keyType, label, env, now);

    audit(db, {
      merchantId,
      entityType: 'key',
      entityId: newId,
      action: 'rotated',
      details: { rotatedFromId: existing.id, keyType, env, label, prefix },
    });
  });

  tx();

  return {
    id: newId,
    rawKey,
    keyPrefix: prefix,
    keyType,
    env,
    label,
    status: 'active',
    createdAt: now,
    rotatedFromId: existing.id,
  };
}

export function rotateKeys(merchantId: string): KeyPair {
  const db = getDb();
  getMerchant(merchantId);
  const cfg = getConfig();
  const env = cfg.PI_TESTNET ? 'test' : 'live';
  const now = nowMs();

  const rawPublic = generatePublicKey(env);
  const rawSecret = generateSecretKey(env);
  const pkId = uuidv4();
  const skId = uuidv4();

  db.transaction(() => {
    // Revoke all existing active keys
    db.prepare(
      `UPDATE api_keys SET status='revoked', revoked_at=? WHERE merchant_id=? AND status='active'`,
    ).run(now, merchantId);

    db.prepare(
      `INSERT INTO api_keys (id, merchant_id, key_hash, key_prefix, key_type, status, created_at)
       VALUES (?,?,?,?,?,?,?)`,
    ).run(pkId, merchantId, hashKey(rawPublic), keyPrefix(rawPublic), 'public', 'active', now);

    db.prepare(
      `INSERT INTO api_keys (id, merchant_id, key_hash, key_prefix, key_type, status, created_at)
       VALUES (?,?,?,?,?,?,?)`,
    ).run(skId, merchantId, hashKey(rawSecret), keyPrefix(rawSecret), 'secret', 'active', now);

    audit(db, { merchantId, entityType: 'key', entityId: merchantId, action: 'rotated' });
  })();

  return { publicKey: rawPublic, secretKey: rawSecret, publicKeyId: pkId, secretKeyId: skId };
}

// ── Products ──────────────────────────────────────────────────────────────────

export function createProduct(
  merchantId: string,
  input: { ref: string; name: string; description?: string; usdAmount: number },
): Product {
  const db = getDb();
  requireActiveMerchant(merchantId);
  const id = uuidv4();
  const now = nowMs();
  db.prepare(
    `INSERT INTO products (id, merchant_id, ref, name, description, usd_amount, active, created_at, updated_at)
     VALUES (?,?,?,?,?,?,1,?,?)`,
  ).run(id, merchantId, input.ref, input.name, input.description ?? null, input.usdAmount, now, now);
  return getProduct(merchantId, input.ref);
}

export function getProduct(merchantId: string, ref: string): Product {
  const db = getDb();
  const row = db
    .prepare(`SELECT * FROM products WHERE merchant_id=? AND ref=? AND active=1`)
    .get(merchantId, ref) as DbProduct | undefined;
  if (!row) throw new ProductNotFoundError(ref);
  return rowToProduct(row);
}

export function listProducts(merchantId: string): Product[] {
  const db = getDb();
  const rows = db
    .prepare(`SELECT * FROM products WHERE merchant_id=? AND active=1 ORDER BY name`)
    .all(merchantId) as DbProduct[];
  return rows.map(rowToProduct);
}

// ── DB row mappers ────────────────────────────────────────────────────────────

interface DbMerchant {
  id: string;
  name: string;
  pi_payee_username: string;
  webhook_url: string | null;
  buffer_override: number | null;
  rate_limit_tier: string;
  fee_model: string;
  fee_rate: number;
  subscription_tier: string | null;
  status: string;
  created_at: number;
  updated_at: number;
}

function rowToMerchant(row: DbMerchant): Merchant {
  return {
    id: row.id,
    name: row.name,
    piPayeeUsername: row.pi_payee_username,
    webhookUrl: row.webhook_url,
    bufferOverride: row.buffer_override,
    rateLimitTier: row.rate_limit_tier as RateLimitTier,
    feeModel: row.fee_model as FeeModel,
    feeRate: row.fee_rate,
    subscriptionTier: row.subscription_tier,
    status: row.status as Merchant['status'],
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

interface DbApiKey {
  id: string;
  merchant_id: string;
  key_hash: string;
  key_prefix: string;
  key_type: string;
  status: string;
  created_at: number;
  revoked_at: number | null;
}

function rowToApiKey(row: DbApiKey): ApiKey {
  return {
    id: row.id,
    merchantId: row.merchant_id,
    keyHash: row.key_hash,
    keyPrefix: row.key_prefix,
    keyType: row.key_type as 'public' | 'secret',
    status: row.status as 'active' | 'revoked',
    createdAt: row.created_at,
    revokedAt: row.revoked_at,
  };
}

interface DbProduct {
  id: string;
  merchant_id: string;
  ref: string;
  name: string;
  description: string | null;
  usd_amount: number;
  active: number;
  created_at: number;
  updated_at: number;
}

function rowToProduct(row: DbProduct): Product {
  return {
    id: row.id,
    merchantId: row.merchant_id,
    ref: row.ref,
    name: row.name,
    description: row.description,
    usdAmount: row.usd_amount,
    active: row.active === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
