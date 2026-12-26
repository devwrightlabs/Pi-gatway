/**
 * PegPay PiRC2 Smart-Contract Subscriptions — Testnet v1 Safe Adapter & Validation
 *
 * 100% non-custodial:
 *   - Funds stay in the subscriber's Pi Wallet and are authorized on-chain via
 *     Pi.SmartContract.Subscription (PiRC2).
 *   - Zero prepaid stored-value balances; zero passphrase/seed-phrase inputs.
 *   - Fail-closed network & contract safety guard (matching DevWright Labs'
 *     Cherri Hosting pirc2Service.ts allowlist/denylist architecture).
 *   - Zero runtime DDL: if pirc2_plans / pirc2_subscriptions tables are not yet
 *     migrated, database operations throw Pirc2Error('PIRC2_MIGRATION_PENDING', 503).
 */

import crypto from 'crypto';
import { v4 as uuidv4 } from 'uuid';
import { getDb, nowMs } from '../db';

export interface VerifiedPiIdentity {
  uid: string;
  username: string;
}

export type Pirc2PiMeVerifier = (accessToken: string) => Promise<VerifiedPiIdentity | null>;

let injectedPiMeVerifier: Pirc2PiMeVerifier | null = null;

/** Test seam: inject a /v2/me verifier. Pass null to restore the network verifier. */
export function setPirc2PiMeVerifier(fn: Pirc2PiMeVerifier | null): void {
  injectedPiMeVerifier = fn;
}

export async function verifyPiAccessTokenViaMe(
  accessToken: string,
  env: Pirc2Env & { PI_API_BASE?: string; PI_API_BASE_URL?: string } = process.env,
): Promise<VerifiedPiIdentity | null> {
  const token = accessToken.trim();
  if (!token) return null;
  if (injectedPiMeVerifier) return injectedPiMeVerifier(token);
  const base = String(env.PI_API_BASE || env.PI_API_BASE_URL || 'https://api.minepi.com').replace(/\/$/, '');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await fetch(`${base}/v2/me`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      signal:
        typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
          ? AbortSignal.any([controller.signal, AbortSignal.timeout(5000)])
          : controller.signal,
    });
    if (res.status !== 200) return null;
    const body = (await res.json()) as { uid?: unknown; username?: unknown };
    const uid = typeof body?.uid === 'string' ? body.uid.trim() : '';
    if (!uid) return null;
    const username = typeof body?.username === 'string' ? body.username.trim().slice(0, 64) : '';
    return { uid, username };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}


export type Pirc2BillingPeriod = 'daily' | 'weekly' | 'monthly';

export const PIRC2_TESTNET_BADGE = 'Testnet v1 — Mainnet contract swap ready';
export const PIRC2_MAX_APPROVE_DAYS = 180;

/**
 * Safe default Pi Testnet v1 Soroban subscription contract ID (56-char base32 C-address).
 * Swappable via PIRC2_SUBSCRIPTION_CONTRACT_ADDRESS when Pi launches Mainnet PiRC2.
 */
export const DEFAULT_PIRC2_TESTNET_CONTRACT =
  'CPIRC2TESTNETSUBSCRIPTIONCONTRACTV2AAAAAAAAAAAAAAAAAAAAA';

export const DEFAULT_PIRC2_NETWORK_PASSPHRASE = 'Pi Testnet';

/**
 * Known production / Mainnet passphrases blocked by default (fail-closed).
 * Blocked passphrases always win over the allowlist unless PIRC2_ALLOW_MAINNET === 'true'.
 */
export const BUILTIN_BLOCKED_PASSPHRASES = [
  'Public Global Stellar Network ; September 2015',
  'Pi Network',
] as const;

export const BUILTIN_ALLOWED_PASSPHRASES = [
  'Pi Testnet',
  'Test SDF Network ; September 2015',
] as const;

export const PERIOD_RULES: Record<
  Pirc2BillingPeriod,
  { daysPerPeriod: number; maxApprovePeriods: number; label: string }
> = {
  monthly: { daysPerPeriod: 30, maxApprovePeriods: 5, label: 'month' },
  weekly: { daysPerPeriod: 7, maxApprovePeriods: 25, label: 'week' },
  daily: { daysPerPeriod: 1, maxApprovePeriods: 180, label: 'day' },
};

const SOROBAN_CONTRACT_RE = /^C[A-Z2-7]{55}$/;

export class Pirc2Error extends Error {
  public readonly code: string;
  public readonly statusCode: number;
  public readonly details?: Record<string, unknown>;

  constructor(code: string, message: string, statusCode = 400, details?: Record<string, unknown>) {
    super(message);
    this.name = 'Pirc2Error';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

export interface Pirc2Env {
  PIRC2_SUBSCRIPTION_CONTRACT_ADDRESS?: string;
  PIRC2_NETWORK_PASSPHRASE?: string;
  PI_NETWORK_PASSPHRASE?: string;
  PIRC2_ALLOW_MAINNET?: string;
  PIRC2_ALLOWED_PASSPHRASES?: string;
  PIRC2_BLOCKED_PASSPHRASES?: string;
  PIRC2_ALLOWED_CONTRACTS?: string;
  PIRC2_BLOCKED_CONTRACTS?: string;
}

export interface Pirc2ResolvedConfig {
  contractAddress: string;
  networkPassphrase: string;
  allowMainnet: boolean;
  isTestnet: boolean;
  badge: string;
  maxApproveDays: number;
  periodLimits: Record<Pirc2BillingPeriod, { daysPerPeriod: number; maxApprovePeriods: number }>;
  nonCustodial: true;
}

function parseCsvSet(raw?: string): Set<string> {
  if (!raw) return new Set();
  return new Set(
    raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

/**
 * Resolve & validate PiRC2 contract and network configuration with fail-closed Testnet guards.
 */
export function resolvePirc2Config(env: Pirc2Env = process.env): Pirc2ResolvedConfig {
  const allowMainnet = env.PIRC2_ALLOW_MAINNET === 'true';
  const networkPassphrase = (
    env.PIRC2_NETWORK_PASSPHRASE ||
    env.PI_NETWORK_PASSPHRASE ||
    DEFAULT_PIRC2_NETWORK_PASSPHRASE
  ).trim();
  const contractAddress = (
    env.PIRC2_SUBSCRIPTION_CONTRACT_ADDRESS || DEFAULT_PIRC2_TESTNET_CONTRACT
  ).trim();

  const blockedPassphrases = new Set<string>([
    ...BUILTIN_BLOCKED_PASSPHRASES,
    ...parseCsvSet(env.PIRC2_BLOCKED_PASSPHRASES),
  ]);
  const allowedPassphrases = new Set<string>([
    ...BUILTIN_ALLOWED_PASSPHRASES,
    ...parseCsvSet(env.PIRC2_ALLOWED_PASSPHRASES),
  ]);

  if (!allowMainnet) {
    if (blockedPassphrases.has(networkPassphrase)) {
      throw new Pirc2Error(
        'PIRC2_MAINNET_BLOCKED',
        `PiRC2 subscriptions are Testnet v1 only. Network passphrase "${networkPassphrase}" is blocked until PIRC2_ALLOW_MAINNET=true is explicitly enabled.`,
        403,
        { networkPassphrase },
      );
    }
    if (!allowedPassphrases.has(networkPassphrase)) {
      throw new Pirc2Error(
        'PIRC2_NETWORK_NOT_ALLOWED',
        `Network passphrase "${networkPassphrase}" is not on the PiRC2 Testnet allowlist.`,
        403,
        { networkPassphrase },
      );
    }
  } else if (parseCsvSet(env.PIRC2_BLOCKED_PASSPHRASES).has(networkPassphrase)) {
    throw new Pirc2Error(
      'PIRC2_MAINNET_BLOCKED',
      `Network passphrase "${networkPassphrase}" is explicitly blocked by PIRC2_BLOCKED_PASSPHRASES.`,
      403,
      { networkPassphrase },
    );
  }

  if (!SOROBAN_CONTRACT_RE.test(contractAddress)) {
    throw new Pirc2Error(
      'PIRC2_INVALID_CONTRACT',
      'PiRC2 contract address must be a valid 56-character Soroban contract ID starting with "C".',
      400,
      { contractAddress },
    );
  }

  const blockedContracts = parseCsvSet(env.PIRC2_BLOCKED_CONTRACTS);
  if (blockedContracts.has(contractAddress)) {
    throw new Pirc2Error(
      'PIRC2_INVALID_CONTRACT',
      'Configured PiRC2 contract address is on the blocked denylist.',
      403,
      { contractAddress },
    );
  }

  const explicitAllowedContracts = parseCsvSet(env.PIRC2_ALLOWED_CONTRACTS);
  if (!allowMainnet) {
    const allowedContracts = new Set<string>([
      DEFAULT_PIRC2_TESTNET_CONTRACT,
      ...explicitAllowedContracts,
    ]);
    if (!allowedContracts.has(contractAddress)) {
      throw new Pirc2Error(
        'PIRC2_INVALID_CONTRACT',
        'Configured PiRC2 contract address is not on the Testnet allowlist (add to PIRC2_ALLOWED_CONTRACTS or set PIRC2_ALLOW_MAINNET=true for Mainnet).',
        403,
        { contractAddress },
      );
    }
  } else if (explicitAllowedContracts.size > 0 && !explicitAllowedContracts.has(contractAddress)) {
    throw new Pirc2Error(
      'PIRC2_INVALID_CONTRACT',
      'Configured PiRC2 contract address is not in PIRC2_ALLOWED_CONTRACTS.',
      403,
      { contractAddress },
    );
  }

  const isTestnet = !allowMainnet || BUILTIN_ALLOWED_PASSPHRASES.includes(networkPassphrase as any);

  return {
    contractAddress,
    networkPassphrase,
    allowMainnet,
    isTestnet,
    badge: isTestnet ? PIRC2_TESTNET_BADGE : 'Mainnet PiRC2 Active',
    maxApproveDays: PIRC2_MAX_APPROVE_DAYS,
    periodLimits: {
      monthly: { daysPerPeriod: 30, maxApprovePeriods: 5 },
      weekly: { daysPerPeriod: 7, maxApprovePeriods: 25 },
      daily: { daysPerPeriod: 1, maxApprovePeriods: 180 },
    },
    nonCustodial: true,
  };
}

export function validateBillingPeriod(period: unknown): Pirc2BillingPeriod {
  if (period === 'daily' || period === 'weekly' || period === 'monthly') return period;
  throw new Pirc2Error(
    'INVALID_BILLING_PERIOD',
    'billingPeriod must be one of: daily, weekly, monthly.',
    400,
  );
}

export function validateApprovePeriods(period: Pirc2BillingPeriod, approvePeriods: unknown): number {
  const n = typeof approvePeriods === 'number' ? approvePeriods : Number(approvePeriods);
  if (!Number.isInteger(n) || n < 1) {
    throw new Pirc2Error(
      'INVALID_APPROVE_PERIODS',
      'approvePeriods must be a positive whole number.',
      400,
    );
  }
  const rule = PERIOD_RULES[period];
  if (n > rule.maxApprovePeriods || n * rule.daysPerPeriod > PIRC2_MAX_APPROVE_DAYS) {
    throw new Pirc2Error(
      'APPROVE_PERIODS_EXCEEDS_CAP',
      `approvePeriods for ${period} plans cannot exceed ${rule.maxApprovePeriods} periods (${rule.maxApprovePeriods * rule.daysPerPeriod} days, within Testnet v1's ${PIRC2_MAX_APPROVE_DAYS}-day window).`,
      400,
      { period, maxApprovePeriods: rule.maxApprovePeriods, maxApproveDays: PIRC2_MAX_APPROVE_DAYS },
    );
  }
  return n;
}

export function validatePlanInput(input: {
  name?: unknown;
  description?: unknown;
  piAmount?: unknown;
  billingPeriod?: unknown;
  trialDays?: unknown;
  approvePeriods?: unknown;
}) {
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name || name.length > 80) {
    throw new Pirc2Error('INVALID_PLAN_NAME', 'Plan name is required (1–80 characters).', 400);
  }
  const description = typeof input.description === 'string' ? input.description.trim().slice(0, 280) : '';
  const piAmount = typeof input.piAmount === 'number' ? input.piAmount : Number(input.piAmount);
  if (!Number.isFinite(piAmount) || piAmount <= 0 || piAmount > 1_000_000) {
    throw new Pirc2Error('INVALID_PI_AMOUNT', 'piAmount must be a number greater than 0 Pi.', 400);
  }
  const billingPeriod = validateBillingPeriod(input.billingPeriod);
  const trialRaw = input.trialDays === undefined || input.trialDays === null || input.trialDays === '' ? 0 : Number(input.trialDays);
  if (!Number.isInteger(trialRaw) || trialRaw < 0 || trialRaw > 30) {
    throw new Pirc2Error('INVALID_TRIAL_DAYS', 'trialDays must be a whole number between 0 and 30.', 400);
  }
  const approvePeriods = validateApprovePeriods(billingPeriod, input.approvePeriods);
  return {
    name,
    description,
    piAmount: Math.round(piAmount * 1_000_000) / 1_000_000,
    billingPeriod,
    trialDays: trialRaw,
    approvePeriods,
  };
}

export interface Pirc2PlanRow {
  id: string;
  merchant_id: string;
  slug: string;
  name: string;
  description: string;
  pi_amount: number;
  billing_period: Pirc2BillingPeriod;
  trial_days: number;
  approve_periods: number;
  contract_address: string;
  network_passphrase: string;
  active: number;
  created_at: number;
  updated_at: number;
}

export interface Pirc2SubscriptionRow {
  id: string;
  plan_id: string;
  merchant_id: string;
  subscriber_pi_uid: string;
  subscriber_username: string;
  onchain_subscription_id: string;
  tx_id: string;
  status: 'active' | 'cancelled' | 'expired';
  approved_periods: number;
  contract_address: string;
  network_passphrase: string;
  created_at: number;
  updated_at: number;
  cancelled_at: number | null;
}

function wrapDbError(err: unknown): never {
  if (err instanceof Pirc2Error) throw err;
  const msg = err instanceof Error ? err.message : String(err);
  if (/no such table/i.test(msg)) {
    throw new Pirc2Error(
      'PIRC2_MIGRATION_PENDING',
      'PiRC2 subscription tables are not yet migrated in this database (006_pirc2_subscriptions.sql pending approval).',
      503,
    );
  }
  throw err;
}

function makePlanSlug(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28) || 'plan';
  const suffix = crypto.randomBytes(3).toString('hex');
  return `${base}-${suffix}`;
}

export function formatPlanResponse(row: Pirc2PlanRow, subscriberCount?: number) {
  return {
    id: row.id,
    merchantId: row.merchant_id,
    slug: row.slug,
    name: row.name,
    description: row.description || '',
    piAmount: row.pi_amount,
    billingPeriod: row.billing_period,
    trialDays: row.trial_days,
    approvePeriods: row.approve_periods,
    contractAddress: row.contract_address,
    networkPassphrase: row.network_passphrase,
    active: row.active === 1,
    sharePath: `/subscribe/${row.slug}`,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(subscriberCount !== undefined ? { subscriberCount } : {}),
  };
}

export function formatSubscriptionResponse(row: Pirc2SubscriptionRow) {
  return {
    id: row.id,
    planId: row.plan_id,
    merchantId: row.merchant_id,
    subscriberPiUid: row.subscriber_pi_uid,
    subscriberUsername: row.subscriber_username || '',
    onchainSubscriptionId: row.onchain_subscription_id,
    txId: row.tx_id || '',
    status: row.status,
    approvedPeriods: row.approved_periods,
    contractAddress: row.contract_address,
    networkPassphrase: row.network_passphrase,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    cancelledAt: row.cancelled_at,
  };
}

export function createPirc2Plan(
  merchantId: string,
  input: {
    name?: unknown;
    description?: unknown;
    piAmount?: unknown;
    billingPeriod?: unknown;
    trialDays?: unknown;
    approvePeriods?: unknown;
  },
  env: Pirc2Env = process.env,
) {
  const cfg = resolvePirc2Config(env);
  const validated = validatePlanInput(input);
  const id = uuidv4();
  const slug = makePlanSlug(validated.name);
  const now = nowMs();

  try {
    const db = getDb();
    db.prepare(
      `INSERT INTO pirc2_plans
        (id, merchant_id, slug, name, description, pi_amount, billing_period, trial_days,
         approve_periods, contract_address, network_passphrase, active, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    ).run(
      id,
      merchantId,
      slug,
      validated.name,
      validated.description,
      validated.piAmount,
      validated.billingPeriod,
      validated.trialDays,
      validated.approvePeriods,
      cfg.contractAddress,
      cfg.networkPassphrase,
      now,
      now,
    );

    const row = db.prepare('SELECT * FROM pirc2_plans WHERE id = ?').get(id) as Pirc2PlanRow;
    return { plan: formatPlanResponse(row, 0), config: cfg };
  } catch (err) {
    wrapDbError(err);
  }
}

export function listMerchantPirc2Plans(merchantId: string, env: Pirc2Env = process.env) {
  const cfg = resolvePirc2Config(env);
  try {
    const db = getDb();
    const rows = db
      .prepare('SELECT * FROM pirc2_plans WHERE merchant_id = ? ORDER BY created_at DESC LIMIT 100')
      .all(merchantId) as Pirc2PlanRow[];

    const counts = db
      .prepare(
        "SELECT plan_id, COUNT(*) AS cnt FROM pirc2_subscriptions WHERE merchant_id = ? AND status = 'active' GROUP BY plan_id",
      )
      .all(merchantId) as Array<{ plan_id: string; cnt: number }>;
    const countMap = new Map(counts.map((c) => [c.plan_id, c.cnt]));

    return {
      plans: rows.map((r) => formatPlanResponse(r, countMap.get(r.id) ?? 0)),
      config: cfg,
    };
  } catch (err) {
    wrapDbError(err);
  }
}

export function updateMerchantPirc2Plan(
  merchantId: string,
  planId: string,
  patch: { active?: unknown; name?: unknown; description?: unknown },
) {
  try {
    const db = getDb();
    const existing = db
      .prepare('SELECT * FROM pirc2_plans WHERE id = ? AND merchant_id = ?')
      .get(planId, merchantId) as Pirc2PlanRow | undefined;
    if (!existing) {
      throw new Pirc2Error('PLAN_NOT_FOUND', 'PiRC2 subscription plan not found.', 404);
    }
    const active =
      typeof patch.active === 'boolean' ? (patch.active ? 1 : 0) : existing.active;
    const name =
      typeof patch.name === 'string' && patch.name.trim()
        ? patch.name.trim().slice(0, 80)
        : existing.name;
    const description =
      typeof patch.description === 'string'
        ? patch.description.trim().slice(0, 280)
        : existing.description;
    const now = nowMs();

    db.prepare(
      'UPDATE pirc2_plans SET active = ?, name = ?, description = ?, updated_at = ? WHERE id = ? AND merchant_id = ?',
    ).run(active, name, description, now, planId, merchantId);

    const updated = db.prepare('SELECT * FROM pirc2_plans WHERE id = ?').get(planId) as Pirc2PlanRow;
    return formatPlanResponse(updated);
  } catch (err) {
    wrapDbError(err);
  }
}

export function getPublicPirc2PlanBySlug(slug: string, env: Pirc2Env = process.env) {
  const cfg = resolvePirc2Config(env);
  try {
    const db = getDb();
    const row = db
      .prepare(
        `SELECT p.*, m.name AS merchant_display_name, m.pi_payee_username AS merchant_pi_username
         FROM pirc2_plans p
         JOIN merchants m ON m.id = p.merchant_id
         WHERE p.slug = ? AND p.active = 1`,
      )
      .get(slug) as (Pirc2PlanRow & { merchant_display_name?: string; merchant_pi_username?: string }) | undefined;

    if (!row) {
      throw new Pirc2Error('PLAN_NOT_FOUND', 'Subscription plan not found or no longer active.', 404);
    }

    return {
      plan: {
        ...formatPlanResponse(row),
        merchantName: row.merchant_display_name || 'PegPay Merchant',
        merchantPiUsername: row.merchant_pi_username || '',
      },
      config: cfg,
    };
  } catch (err) {
    wrapDbError(err);
  }
}

export function recordPirc2Subscription(
  input: {
    planSlug?: unknown;
    subscriberPiUid?: unknown;
    subscriberUsername?: unknown;
    onchainSubscriptionId?: unknown;
    txId?: unknown;
    approvedPeriods?: unknown;
  },
  verified: VerifiedPiIdentity,
  env: Pirc2Env = process.env,
) {
  const cfg = resolvePirc2Config(env);
  const planSlug = typeof input.planSlug === 'string' ? input.planSlug.trim() : '';
  // Identity is taken ONLY from the server-verified Pi user. Client-supplied UID/username are ignored.
  const subscriberPiUid = verified?.uid?.trim() || '';
  const subscriberUsername = (verified?.username || '').trim().slice(0, 64);
  const onchainSubscriptionId =
    typeof input.onchainSubscriptionId === 'string' ? input.onchainSubscriptionId.trim() : '';
  const txId = typeof input.txId === 'string' ? input.txId.trim().slice(0, 128) : '';

  if (!planSlug) throw new Pirc2Error('INVALID_PLAN_SLUG', 'planSlug is required.', 400);
  if (!subscriberPiUid) throw new Pirc2Error('UNAUTHORIZED', 'A verified Pi identity is required.', 401);
  if (!onchainSubscriptionId) {
    throw new Pirc2Error('INVALID_ONCHAIN_SUBSCRIPTION_ID', 'onchainSubscriptionId is required.', 400);
  }

  try {
    const db = getDb();
    const plan = db
      .prepare('SELECT * FROM pirc2_plans WHERE slug = ? AND active = 1')
      .get(planSlug) as Pirc2PlanRow | undefined;
    if (!plan) {
      throw new Pirc2Error('PLAN_NOT_FOUND', 'Subscription plan not found or no longer active.', 404);
    }

    const existing = db
      .prepare('SELECT * FROM pirc2_subscriptions WHERE plan_id = ? AND onchain_subscription_id = ?')
      .get(plan.id, onchainSubscriptionId) as Pirc2SubscriptionRow | undefined;
    if (existing) {
      if (existing.subscriber_pi_uid !== subscriberPiUid) {
        throw new Pirc2Error(
          'SUBSCRIPTION_OWNER_MISMATCH',
          'This on-chain subscription is already recorded for another subscriber.',
          409,
        );
      }
      return { subscription: formatSubscriptionResponse(existing), created: false };
    }

    const approvedPeriods = validateApprovePeriods(
      plan.billing_period,
      input.approvedPeriods ?? plan.approve_periods,
    );

    const id = uuidv4();
    const now = nowMs();

    db.prepare(
      `INSERT INTO pirc2_subscriptions
        (id, plan_id, merchant_id, subscriber_pi_uid, subscriber_username,
         onchain_subscription_id, tx_id, status, approved_periods,
         contract_address, network_passphrase, created_at, updated_at, cancelled_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, NULL)`,
    ).run(
      id,
      plan.id,
      plan.merchant_id,
      subscriberPiUid,
      subscriberUsername,
      onchainSubscriptionId,
      txId,
      approvedPeriods,
      cfg.contractAddress,
      cfg.networkPassphrase,
      now,
      now,
    );

    const row = db.prepare('SELECT * FROM pirc2_subscriptions WHERE id = ?').get(id) as Pirc2SubscriptionRow;
    return { subscription: formatSubscriptionResponse(row), created: true };
  } catch (err) {
    if (err instanceof Pirc2Error) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    if (/UNIQUE constraint failed/i.test(msg)) {
      const db = getDb();
      const plan = db.prepare('SELECT * FROM pirc2_plans WHERE slug = ? AND active = 1').get(planSlug) as Pirc2PlanRow | undefined;
      const existing = plan
        ? (db
            .prepare('SELECT * FROM pirc2_subscriptions WHERE plan_id = ? AND onchain_subscription_id = ?')
            .get(plan.id, onchainSubscriptionId) as Pirc2SubscriptionRow | undefined)
        : undefined;
      if (existing) {
        if (existing.subscriber_pi_uid !== subscriberPiUid) {
          throw new Pirc2Error(
            'SUBSCRIPTION_OWNER_MISMATCH',
            'This on-chain subscription is already recorded for another subscriber.',
            409,
          );
        }
        return { subscription: formatSubscriptionResponse(existing), created: false };
      }
    }
    wrapDbError(err);
  }
}

export function cancelPirc2Subscription(
  subscriptionId: string,
  input: { subscriberPiUid?: unknown; txId?: unknown },
  verified: VerifiedPiIdentity,
) {
  const verifiedUid = verified?.uid?.trim() || '';
  const txId = typeof input.txId === 'string' ? input.txId.trim().slice(0, 128) : '';

  try {
    const db = getDb();
    const row = db
      .prepare('SELECT * FROM pirc2_subscriptions WHERE id = ?')
      .get(subscriptionId) as Pirc2SubscriptionRow | undefined;
    if (!row) {
      throw new Pirc2Error('SUBSCRIPTION_NOT_FOUND', 'Subscription record not found.', 404);
    }
    if (!verifiedUid) {
      throw new Pirc2Error('UNAUTHORIZED', 'A verified Pi identity is required.', 401);
    }
    if (row.subscriber_pi_uid !== verifiedUid) {
      throw new Pirc2Error('SUBSCRIPTION_OWNER_MISMATCH', 'Only the subscriber can cancel this subscription.', 403);
    }
    const now = nowMs();
    db.prepare(
      "UPDATE pirc2_subscriptions SET status = 'cancelled', tx_id = COALESCE(NULLIF(?, ''), tx_id), cancelled_at = ?, updated_at = ? WHERE id = ?",
    ).run(txId, now, now, subscriptionId);

    const updated = db
      .prepare('SELECT * FROM pirc2_subscriptions WHERE id = ?')
      .get(subscriptionId) as Pirc2SubscriptionRow;
    return formatSubscriptionResponse(updated);
  } catch (err) {
    wrapDbError(err);
  }
}

export function extendPirc2Subscription(
  subscriptionId: string,
  input: { subscriberPiUid?: unknown; additionalPeriods?: unknown; txId?: unknown },
  verified: VerifiedPiIdentity,
  env: Pirc2Env = process.env,
) {
  resolvePirc2Config(env);
  const verifiedUid = verified?.uid?.trim() || '';
  const txId = typeof input.txId === 'string' ? input.txId.trim().slice(0, 128) : '';

  try {
    const db = getDb();
    const row = db
      .prepare('SELECT * FROM pirc2_subscriptions WHERE id = ?')
      .get(subscriptionId) as Pirc2SubscriptionRow | undefined;
    if (!row) {
      throw new Pirc2Error('SUBSCRIPTION_NOT_FOUND', 'Subscription record not found.', 404);
    }
    if (!verifiedUid) {
      throw new Pirc2Error('UNAUTHORIZED', 'A verified Pi identity is required.', 401);
    }
    if (row.subscriber_pi_uid !== verifiedUid) {
      throw new Pirc2Error('SUBSCRIPTION_OWNER_MISMATCH', 'Only the subscriber can extend this subscription.', 403);
    }
    if (row.status !== 'active') {
      throw new Pirc2Error('SUBSCRIPTION_NOT_ACTIVE', 'Only active subscriptions can be extended.', 400);
    }
    const plan = db
      .prepare('SELECT * FROM pirc2_plans WHERE id = ?')
      .get(row.plan_id) as Pirc2PlanRow | undefined;
    if (!plan) {
      throw new Pirc2Error('PLAN_NOT_FOUND', 'Associated subscription plan not found.', 404);
    }

    const addPeriods = validateApprovePeriods(plan.billing_period, input.additionalPeriods);
    const nextApproved = validateApprovePeriods(plan.billing_period, row.approved_periods + addPeriods);

    const now = nowMs();
    db.prepare(
      "UPDATE pirc2_subscriptions SET approved_periods = ?, tx_id = COALESCE(NULLIF(?, ''), tx_id), updated_at = ? WHERE id = ?",
    ).run(nextApproved, txId, now, subscriptionId);

    const updated = db
      .prepare('SELECT * FROM pirc2_subscriptions WHERE id = ?')
      .get(subscriptionId) as Pirc2SubscriptionRow;
    return formatSubscriptionResponse(updated);
  } catch (err) {
    wrapDbError(err);
  }
}
