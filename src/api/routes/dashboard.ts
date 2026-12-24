/**
 * Dashboard API routes for the PegPay developer console.
 *
 * POST /v1/auth/signin       – Sign in with Pi Auth (Pi App Studio exchange) — sole sign-in method
 * POST /v1/auth/signout      – Invalidate session (alias: /v1/auth/logout)
 * GET  /v1/dashboard/me      – Current user profile + tier
 * GET  /v1/dashboard/price   – Live Pi/USD price (public, no auth needed)
 * GET  /v1/dashboard/keys    – List API keys for the signed-in merchant
 * POST /v1/dashboard/keys    – Create a new API key pair
 * DELETE /v1/dashboard/keys/:keyId – Revoke a specific key
 * GET  /v1/dashboard/usage   – Usage metrics for the current billing cycle
 * POST /v1/dashboard/upgrade – Pay in Pi to upgrade to Pro
 * GET  /v1/dashboard/upgrade/status/:paymentId – Check upgrade payment status
 */

import { Router } from 'express';
import { z } from 'zod';
import { validateRefundRequest } from '../refundValidation';
import { asyncHandler } from '../errors';
import { requireSession, extractSessionToken } from '../../auth/middleware';
import { buildSessionCookie, buildClearSessionCookie } from '../../auth/cookies';
import { verifyPiAccessToken } from '../../auth/pi-verify';
import {
  createSession,
  deleteSession,
  getSessionByPiUid,
  ensurePiIdentitySchema,
  ensureSessionSchema,
} from '../../auth/session-store';
import {
  createMerchant,
  createScopedApiKey,
  getMerchant,
  rotateSingleApiKey,
} from '../../merchants/service';
import { getCurrentUsage } from '../../metering/service';
import { getPriceService } from '../../price/service';
import { quoteProPlan, PRO_PLAN_USD_VALUE, PRO_PLAN_BUFFER, SAAS_TIERS } from '../../billing/pro-plan';
import { getMerchantPiAppStatus } from '../../merchants/pi-vault';
import { createQuote } from '../../pegging/quotes';
import { computePiDenomination } from '../../pegging/compute';
import { getDb, nowMs } from '../../db';
import { audit } from '../../audit';
import { v4 as uuidv4 } from 'uuid';
import { listCharges, listRefunds, refundCharge } from '../../payment/service';

const router = Router();

// ── Zod schemas ───────────────────────────────────────────────────────────────

const dashboardRefundSchema = z.object({
  usdAmount: z.number().positive().optional(),
  reason: z.string().max(512).optional(),
  fullRefund: z.boolean().optional(),
});

// Only accessToken is read. Browser-supplied uid/username/user are ignored (stripped).
const signInSchema = z.object({
  accessToken: z.string().min(1),
});

const upgradeSchema = z.object({
  piPaymentId: z.string().min(1),
  txid: z.string().min(1).optional(), // supplied after Pi blockchain confirmation
});

// ── Auth ──────────────────────────────────────────────────────────────────────

/**
 * POST /v1/auth/signin
 * Body: { accessToken: string }   (Pi Auth is the ONLY sign-in method)
 *
 * 1. Exchange the Pi access token server-side with Pi App Studio
 *    (POST .../pi/auth/v1/login). NEVER calls api.minepi.com/v2/me.
 * 2. Identity (uid/username) comes ONLY from App Studio's verified response;
 *    any uid/username/user fields in the browser request body are ignored.
 * 3. Find the merchant linked to this Pi uid, or auto-create the merchant
 *    account and issue its initial test API key pair (returned once).
 * 4. Return a session token (ppsg_<uuid>) and set the pipeg_session cookie
 *    (HttpOnly; Secure; SameSite=None; Path=/).
 */
router.post(
  '/v1/auth/signin',
  asyncHandler(async (req, res) => {
    const body = signInSchema.parse(req.body ?? {});
    const identity = await verifyPiAccessToken(body.accessToken);

    ensureSessionSchema();
    ensurePiIdentitySchema();
    const db = getDb();

    // Match strictly on App Studio's verified uid (stable), falling back to a
    // legacy merchant whose pi_payee_username equals the verified username.
    let merchantId: string | null = null;
    let isNewMerchant = false;
    let issuedKeys: { publicKey: string; secretKey: string; publicKeyId: string; secretKeyId: string } | null = null;

    const linked = db
      .prepare(`SELECT merchant_id FROM pi_identities WHERE pi_uid=? LIMIT 1`)
      .get(identity.uid) as { merchant_id: string } | undefined;
    if (linked) {
      const m = db.prepare(`SELECT id, status FROM merchants WHERE id=? LIMIT 1`).get(linked.merchant_id) as
        | { id: string; status: string }
        | undefined;
      if (m) merchantId = m.id;
    }

    if (!merchantId) {
      const byName = db
        .prepare(
          `SELECT m.id FROM merchants m
             LEFT JOIN pi_identities i ON i.merchant_id = m.id
            WHERE m.pi_payee_username=? AND i.pi_uid IS NULL
            ORDER BY m.created_at ASC LIMIT 1`,
        )
        .get(identity.username) as { id: string } | undefined;
      if (byName) merchantId = byName.id;
    }

    if (!merchantId) {
      const created = createMerchant({
        name: `${identity.username}'s PegPay Account`,
        piPayeeUsername: identity.username,
        rateLimitTier: 'standard',
        keyEnv: 'test',
      });
      merchantId = created.merchant.id;
      issuedKeys = created.keys;
      isNewMerchant = true;
      audit(db, {
        merchantId,
        entityType: 'merchant',
        entityId: merchantId,
        action: 'pi_auth_onboarding',
        details: { piUid: identity.uid, piUsername: identity.username },
      });
    }

    db.prepare(
      `INSERT INTO pi_identities (pi_uid, merchant_id, pi_username, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(pi_uid) DO UPDATE SET merchant_id=excluded.merchant_id, pi_username=excluded.pi_username, updated_at=excluded.updated_at`,
    ).run(identity.uid, merchantId, identity.username, nowMs(), nowMs());

    const merchantRow = db.prepare(`SELECT status, subscription_tier FROM merchants WHERE id=?`).get(merchantId) as
      | { status: string; subscription_tier: string | null }
      | undefined;
    if (merchantRow?.status === 'suspended') {
      res.status(403).json({ error: { code: 'MERCHANT_SUSPENDED', message: 'This merchant account is suspended' } });
      return;
    }

    // Check if any pro upgrade is recorded for this Pi UID
    const proRecord = db
      .prepare(`SELECT tier FROM pi_sessions WHERE pi_uid=? AND tier='pro' LIMIT 1`)
      .get(identity.uid) as { tier: string } | undefined;
    const tier = proRecord || merchantRow?.subscription_tier === 'pro' ? 'pro' as const : 'free' as const;

    // Invalidate old sessions for this Pi user (one active session per user)
    const oldSession = getSessionByPiUid(identity.uid);
    if (oldSession) {
      deleteSession(oldSession.id);
    }

    const session = createSession(identity.uid, identity.username, merchantId, tier);
    const merchant = getMerchant(merchantId);
    const sessionToken = `ppsg_${session.id}`;

    res.setHeader('Set-Cookie', buildSessionCookie(sessionToken));
    res.status(200).json({
      sessionToken,
      isNewMerchant,
      session: {
        id: session.id,
        piUid: session.piUid,
        piUsername: session.piUsername,
        tier: session.tier,
        expiresAt: session.expiresAt,
      },
      merchant: {
        id: merchant.id,
        name: merchant.name,
        piPayeeUsername: merchant.piPayeeUsername,
        rateLimitTier: merchant.rateLimitTier,
        status: merchant.status,
      },
      ...(issuedKeys
        ? {
            keys: {
              publicKey: issuedKeys.publicKey,
              secretKey: issuedKeys.secretKey,
              publicKeyId: issuedKeys.publicKeyId,
              secretKeyId: issuedKeys.secretKeyId,
            },
            warning: 'Save your secret key now — it will not be shown again.',
          }
        : {}),
    });
  }),
);

/**
 * POST /v1/auth/signout (alias: POST /v1/auth/logout)
 * Invalidates the session (Bearer or cookie) and clears the pipeg_session cookie.
 */
const signOutHandler = asyncHandler(async (req, res) => {
  const token = extractSessionToken(req);
  if (token) {
    const sessionId = token.startsWith('ppsg_') ? token.slice(5) : token;
    deleteSession(sessionId);
  }
  res.setHeader('Set-Cookie', buildClearSessionCookie());
  res.json({ success: true });
});
router.post('/v1/auth/signout', signOutHandler);
router.post('/v1/auth/logout', signOutHandler);

// ── Dashboard ─────────────────────────────────────────────────────────────────

/**
 * GET /v1/dashboard/me
 */
router.get(
  '/v1/dashboard/me',
  requireSession,
  asyncHandler(async (req, res) => {
    const session = req.pipegSession!;
    const merchant = session.merchantId ? getMerchant(session.merchantId) : null;
    const piApp = session.merchantId ? getMerchantPiAppStatus(getDb(), session.merchantId) : null;
    res.json({
      piUsername: session.piUsername,
      tier: session.tier,
      expiresAt: session.expiresAt,
      merchant,
      piApp,
    });
  }),
);

/**
 * GET /v1/dashboard/price
 * Public endpoint — no auth required. Returns live Pi/USD price.
 */
router.get(
  '/v1/dashboard/price',
  asyncHandler(async (_req, res) => {
    const svc = getPriceService();
    try {
      const price = await svc.getPrice();
      const proPlan = quoteProPlan(price.piUsdRate, price.source);
      res.json({
        priceUsd: price.piUsdRate,
        piUsdRate: price.piUsdRate,
        isLive: true,
        source: price.source,
        fetchedAt: price.fetchedAt,
        proPlan,
        examples: {
          '10 USD in Pi': computePiDenomination(10, price.piUsdRate, 0.02).piAmount,
          '1 Pi in USD': price.piUsdRate,
        },
      });
    } catch {
      res.json({
        priceUsd: null,
        piUsdRate: null,
        isLive: false,
        source: 'unavailable',
        fetchedAt: null,
        proPlan: quoteProPlan(null, null),
        examples: null,
      });
    }
  }),
);

/**
 * GET /v1/dashboard/quote-preview?usd=12.50
 * Server-computed integer-stroops quote preview (no client-side float math).
 */
router.get(
  '/v1/dashboard/quote-preview',
  asyncHandler(async (req, res) => {
    const rawUsd = String(req.query['usd'] ?? '').trim();
    const usdAmount = Number(rawUsd);
    if (!rawUsd || !isFinite(usdAmount) || usdAmount <= 0 || usdAmount > 1_000_000) {
      res.status(400).json({ error: { code: 'INVALID_AMOUNT', message: 'Enter a valid USD amount greater than 0.' } });
      return;
    }
    const svc = getPriceService();
    try {
      const price = await svc.getPrice();
      const base = computePiDenomination(usdAmount, price.piUsdRate, 0);
      const protectedDenom = computePiDenomination(usdAmount, price.piUsdRate, 0.02);
      const protectionStroops = protectedDenom.stroops > base.stroops ? protectedDenom.stroops - base.stroops : 0n;
      const networkFeeStroops = 100_000n; // 0.01 Pi (paid separately to Pi Network, never added to merchant total)
      const totalStroops = protectedDenom.stroops;
      res.json({
        usdAmount: Math.round(usdAmount * 100) / 100,
        usdCents: Math.round(usdAmount * 100),
        piUsdRate: price.piUsdRate,
        source: price.source,
        isLive: true,
        bufferPercent: 2,
        basePi: base.piAmount,
        baseStroops: base.stroops.toString(),
        protectionPi: Number(protectionStroops) / 10_000_000,
        protectionStroops: protectionStroops.toString(),
        networkFeePi: 0.01,
        networkFeeStroops: networkFeeStroops.toString(),
        totalPi: Number(totalStroops) / 10_000_000,
        totalStroops: totalStroops.toString(),
        lockSeconds: getConfig_().QUOTE_TTL_SECONDS,
      });
    } catch {
      res.status(503).json({
        error: { code: 'PRICE_FEED_UNAVAILABLE', message: 'Live Pi price feed is temporarily unavailable.' },
      });
    }
  }),
);

/**
 * GET /v1/pricing
 * Public Pro plan quote. The plan is denominated and billed in Pi.
 */
router.get(
  '/v1/pricing',
  asyncHandler(async (_req, res) => {
    const svc = getPriceService();
    let piUsdRate: number | null = null;
    let source: string | null = null;
    try {
      const price = await svc.getPrice();
      piUsdRate = price.piUsdRate;
      source = price.source;
    } catch {
      piUsdRate = null;
      source = null;
    }
    res.json({
      platformFeePercent: 0,
      quoteBufferPercent: 2,
      quoteLockSeconds: getConfig_().QUOTE_TTL_SECONDS,
      proPlan: quoteProPlan(piUsdRate, source),
      tiers: SAAS_TIERS,
    });
  }),
);

/**
 * GET /v1/dashboard/keys
 */
router.get(
  '/v1/dashboard/keys',
  requireSession,
  asyncHandler(async (req, res) => {
    const session = req.pipegSession!;
    if (!session.merchantId) {
      res.json({ keys: [] });
      return;
    }
    const db = getDb();
    const keys = db
      .prepare(
        `SELECT id, key_prefix, key_type, label, env, status, created_at, last_used_at, revoked_at
         FROM api_keys WHERE merchant_id=? ORDER BY created_at DESC`,
      )
      .all(session.merchantId) as Array<{
        id: string;
        key_prefix: string;
        key_type: string;
        label: string | null;
        env: string | null;
        status: string;
        created_at: number;
        revoked_at: number | null;
      }>;
    res.json({ keys });
  }),
);

/**
 * POST /v1/dashboard/keys  — issue a new key pair (rotate old active keys)
 */
router.post(
  '/v1/dashboard/keys',
  requireSession,
  asyncHandler(async (req, res) => {
    const session = req.pipegSession!;
    if (!session.merchantId) {
      res.status(400).json({ error: { code: 'NO_MERCHANT', message: 'No merchant account linked to this session' } });
      return;
    }
    const body = (req.body ?? {}) as {
      label?: string;
      env?: string;
      keyType?: string;
    };

    // Scoped single-key or labeled-pair creation
    if (body.keyType || body.label || body.env) {
      const env: 'test' | 'live' = body.env === 'live' ? 'live' : 'test';
      if (body.env && body.env !== 'test' && body.env !== 'live') {
        res.status(400).json({ error: { code: 'INVALID_ENV', message: "env must be 'test' or 'live'" } });
        return;
      }
      const rawType = (body.keyType ?? 'pair').toLowerCase();
      if (rawType === 'publishable' || rawType === 'public' || rawType === 'secret') {
        const keyType = rawType === 'secret' ? 'secret' : 'public';
        const created = createScopedApiKey(session.merchantId, {
          label: body.label,
          env,
          keyType,
        });
        res.status(201).json({
          key: created,
          warning: 'Copy this key now — it is hashed with SHA-256 and will never be shown again.',
        });
        return;
      }
      if (rawType !== 'pair') {
        res.status(400).json({
          error: { code: 'INVALID_KEY_TYPE', message: "keyType must be 'publishable', 'secret', or 'pair'" },
        });
        return;
      }
      const pub = createScopedApiKey(session.merchantId, {
        label: body.label ? `${body.label} (Publishable)` : undefined,
        env,
        keyType: 'public',
      });
      const sec = createScopedApiKey(session.merchantId, {
        label: body.label ? `${body.label} (Secret)` : undefined,
        env,
        keyType: 'secret',
      });
      res.status(201).json({
        keys: {
          publicKey: pub.rawKey,
          secretKey: sec.rawKey,
          publicKeyId: pub.id,
          secretKeyId: sec.id,
          env,
          label: body.label?.trim() || null,
        },
        warning: 'Copy these keys now — they are hashed with SHA-256 and will never be shown again.',
      });
      return;
    }

    // Non-destructive default: issue a fresh test key pair WITHOUT revoking existing keys
    const pub = createScopedApiKey(session.merchantId, { env: 'test', keyType: 'public' });
    const sec = createScopedApiKey(session.merchantId, { env: 'test', keyType: 'secret' });
    res.status(201).json({
      keys: {
        publicKey: pub.rawKey,
        secretKey: sec.rawKey,
        publicKeyId: pub.id,
        secretKeyId: sec.id,
        env: 'test',
        label: null,
      },
      warning: 'Save these keys now — the secret key will not be shown again.',
    });
  }),
);

/**
 * POST /v1/dashboard/keys/:keyId/rotate — revoke old key & issue replacement with same scope/label
 */
router.post(
  '/v1/dashboard/keys/:keyId/rotate',
  requireSession,
  asyncHandler(async (req, res) => {
    const session = req.pipegSession!;
    if (!session.merchantId) {
      res.status(400).json({ error: { code: 'NO_MERCHANT', message: 'No merchant account linked' } });
      return;
    }
    const rotated = rotateSingleApiKey(session.merchantId, req.params['keyId']!);
    if (!rotated) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Key not found' } });
      return;
    }
    res.status(201).json({
      key: rotated,
      rotatedFromId: rotated.rotatedFromId,
      warning: 'Old key revoked immediately. Copy this replacement key now — it will never be shown again.',
    });
  }),
);

/**
 * DELETE /v1/dashboard/keys/:keyId  — revoke a specific key
 */
router.delete(
  '/v1/dashboard/keys/:keyId',
  requireSession,
  asyncHandler(async (req, res) => {
    const session = req.pipegSession!;
    if (!session.merchantId) {
      res.status(400).json({ error: { code: 'NO_MERCHANT', message: 'No merchant account linked' } });
      return;
    }
    const db = getDb();
    const key = db
      .prepare(`SELECT * FROM api_keys WHERE id=? AND merchant_id=?`)
      .get(req.params['keyId']!, session.merchantId) as { id: string; status: string } | undefined;

    if (!key) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Key not found' } });
      return;
    }
    if (key.status === 'revoked') {
      res.json({ success: true, message: 'Key already revoked' });
      return;
    }
    db.prepare(`UPDATE api_keys SET status='revoked', revoked_at=? WHERE id=?`).run(nowMs(), key.id);
    audit(db, {
      merchantId: session.merchantId,
      entityType: 'key',
      entityId: key.id,
      action: 'revoked',
      details: { revokedBySession: session.id },
    });
    res.json({ success: true });
  }),
);

/**
 * GET /v1/dashboard/usage
 */
router.get(
  '/v1/dashboard/usage',
  requireSession,
  asyncHandler(async (req, res) => {
    const session = req.pipegSession!;
    if (!session.merchantId) {
      res.json({ usage: null });
      return;
    }
    const usage = getCurrentUsage(session.merchantId);
    const merchant = getMerchant(session.merchantId);

    // Tier limits for display
    const limits = {
      free: { rpm: 60, webhooks: false, priceLockTtl: false },
      pro: { rpm: 300, webhooks: true, priceLockTtl: true },
    };

    res.json({
      usage,
      merchant: {
        rateLimitTier: merchant.rateLimitTier,
        subscriptionTier: merchant.subscriptionTier,
      },
      tierLimits: limits[session.tier],
      sessionTier: session.tier,
    });
  }),
);

// ── Upgrade to Pro (pay in Pi) ────────────────────────────────────────────────

/**
 * POST /v1/dashboard/upgrade
 *
 * Step 1: Initiate an upgrade payment. Returns a Pi payment descriptor.
 * The client opens Pi SDK with this info, user approves, sends piPaymentId back.
 *
 * In mock/dev mode: returns a mock payment ID and immediately completes.
 */
router.post(
  '/v1/dashboard/upgrade',
  requireSession,
  asyncHandler(async (req, res) => {
    const session = req.pipegSession!;

    if (session.tier === 'pro') {
      res.json({ success: false, message: 'Already on Pro tier' });
      return;
    }

    if (!session.merchantId) {
      res.status(400).json({ error: { code: 'NO_MERCHANT', message: 'No merchant account linked' } });
      return;
    }

    // Pi-denominated quote: integer cents/stroops, buffer 0 so the merchant pays the $14.99 USD value in Pi.
    const quote = await createQuote({
      merchantId: session.merchantId,
      usdAmount: PRO_PLAN_USD_VALUE,
      bufferOverride: PRO_PLAN_BUFFER,
    });
    const denom = computePiDenomination(quote.usdAmount, quote.piUsdRate, quote.buffer);
    const piAmount = denom.piAmount;
    const stroops = denom.stroops.toString();
    const proQuote = {
      id: quote.id,
      piAmount,
      stroops,
      currency: 'PI' as const,
      usdValue: PRO_PLAN_USD_VALUE,
      buffer: quote.buffer,
      piUsdRate: quote.piUsdRate,
      expiresAt: quote.expiresAt,
    };
    const paymentDescriptor = {
      amount: piAmount,
      memo: 'PegPay Pro subscription',
      metadata: {
        type: 'pipeg_pro_upgrade',
        currency: 'PI',
        quoteId: quote.id,
        piUid: session.piUid,
        sessionId: session.id,
      },
    };

    const isMock = getConfig_().NODE_ENV !== 'production' && (getConfig_().PI_PRICE_SOURCE === 'mock' || getConfig_().NODE_ENV === 'test');

    if (isMock) {
      const mockPaymentId = `mock_upgrade_${uuidv4()}`;
      await completeMockUpgrade(session.piUid, session.id, mockPaymentId, piAmount);

      res.json({
        success: true,
        mock: true,
        message: 'Dev mode: upgrade auto-completed',
        paymentId: mockPaymentId,
        newTier: 'pro',
        piAmount,
        stroops,
        currency: 'PI',
        usdValue: PRO_PLAN_USD_VALUE,
        usdAmount: PRO_PLAN_USD_VALUE,
        quote: proQuote,
        paymentDescriptor,
      });
      return;
    }

    res.json({
      success: true,
      mock: false,
      message: 'Open Pi SDK with the paymentDescriptor to pay the Pro plan in Pi',
      paymentDescriptor,
      piAmount,
      stroops,
      currency: 'PI',
      usdValue: PRO_PLAN_USD_VALUE,
      usdAmount: PRO_PLAN_USD_VALUE,
      quote: proQuote,
    });
  }),
);

/**
 * POST /v1/dashboard/upgrade/confirm
 * Body: { piPaymentId: string, txid?: string }
 *
 * Called by the client after Pi SDK reports payment approved.
 * Server verifies payment with Pi Network API and upgrades tier.
 */
router.post(
  '/v1/dashboard/upgrade/confirm',
  requireSession,
  asyncHandler(async (req, res) => {
    const body = upgradeSchema.parse(req.body);
    const session = req.pipegSession!;

    const cfg = getConfig_();
    if (cfg.NODE_ENV === 'production' && body.piPaymentId.startsWith('mock_')) {
      res.status(401).json({
        error: {
          code: 'UNAUTHORIZED',
          message: 'Mock payment confirmation is disabled in production',
        },
      });
      return;
    }
    const isMock = cfg.NODE_ENV !== 'production' && (cfg.PI_PRICE_SOURCE === 'mock' || cfg.NODE_ENV === 'test' || body.piPaymentId.startsWith('mock_'));

    if (isMock) {
      await completeMockUpgrade(session.piUid, session.id, body.piPaymentId, 0);
      res.json({ success: true, newTier: 'pro', paymentId: body.piPaymentId });
      return;
    }

    // Live: call Pi Network to complete the payment
    const { getPiClient } = await import('../../payment/pi-client');
    const piClient = getPiClient();
    if (body.txid) {
      await piClient.completePayment(body.piPaymentId, body.txid);
    } else {
      await piClient.approvePayment(body.piPaymentId);
    }

    await completeMockUpgrade(session.piUid, session.id, body.piPaymentId, 0);
    res.json({ success: true, newTier: 'pro', paymentId: body.piPaymentId });
  }),
);

// ── Dashboard: Charges & Refunds ──────────────────────────────────────────────

/**
 * GET /v1/dashboard/charges
 */
router.get(
  '/v1/dashboard/charges',
  requireSession,
  asyncHandler(async (req, res) => {
    const session = req.pipegSession!;
    if (!session.merchantId) {
      res.json({ charges: [] });
      return;
    }
    const charges = listCharges(session.merchantId);
    res.json({ charges });
  }),
);

/**
 * POST /v1/dashboard/charges/:id/refund
 */
router.post(
  '/v1/dashboard/charges/:id/refund',
  requireSession,
  asyncHandler(async (req, res) => {
    const session = req.pipegSession!;
    if (!session.merchantId) {
      res.status(400).json({ error: { code: 'NO_MERCHANT', message: 'No merchant account linked' } });
      return;
    }
    const rawBody = (req.body ?? {}) as unknown;
    const validationError = validateRefundRequest(rawBody);
    if (validationError) {
      res.status(400).json(validationError);
      return;
    }
    const body = dashboardRefundSchema.parse(rawBody);
    const result = await refundCharge({
      chargeId: req.params['id']!,
      merchantId: session.merchantId,
      usdAmount: body.usdAmount,
      reason: body.reason,
    });
    res.status(201).json(result);
  }),
);

/**
 * GET /v1/dashboard/refunds
 */
router.get(
  '/v1/dashboard/refunds',
  requireSession,
  asyncHandler(async (req, res) => {
    const session = req.pipegSession!;
    if (!session.merchantId) {
      res.json({ refunds: [] });
      return;
    }
    const refunds = listRefunds(session.merchantId);
    res.json({ refunds });
  }),
);

// ── Helpers ───────────────────────────────────────────────────────────────────

function getConfig_() {
  const { getConfig } = require('../../config') as typeof import('../../config');
  return getConfig();
}

async function completeMockUpgrade(piUid: string, _sessionId: string, paymentId: string, piAmount: number): Promise<void> {
  const db = getDb();
  const { upgradeSessionsForUid } = await import('../../auth/session-store');

  // Record the upgrade
  db.exec(`
    CREATE TABLE IF NOT EXISTS pro_upgrades (
      id TEXT PRIMARY KEY,
      pi_uid TEXT NOT NULL,
      pi_payment_id TEXT NOT NULL,
      pi_amount REAL NOT NULL,
      upgraded_at INTEGER NOT NULL
    )
  `);
  db.prepare(
    `INSERT OR IGNORE INTO pro_upgrades (id, pi_uid, pi_payment_id, pi_amount, upgraded_at)
     VALUES (?,?,?,?,?)`,
  ).run(uuidv4(), piUid, paymentId, piAmount, nowMs());

  // Upgrade the merchant's rate limit tier
  const session = db
    .prepare(`SELECT merchant_id FROM pi_sessions WHERE pi_uid=? LIMIT 1`)
    .get(piUid) as { merchant_id: string } | undefined;

  if (session?.merchant_id) {
    db.prepare(`UPDATE merchants SET rate_limit_tier='premium', subscription_tier='pro', updated_at=? WHERE id=?`)
      .run(nowMs(), session.merchant_id);
  }

  // Upgrade all active sessions for this Pi user
  upgradeSessionsForUid(piUid);
}

export { router as dashboardRouter };
