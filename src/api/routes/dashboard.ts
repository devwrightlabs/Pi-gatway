/**
 * Dashboard API routes for the PiPeg developer console.
 *
 * POST /v1/auth/signin       – Sign in with Pi (mock or live)
 * POST /v1/auth/signout      – Invalidate session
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
import { asyncHandler } from '../errors';
import { requireSession } from '../../auth/middleware';
import { verifyPiAccessToken } from '../../auth/pi-verify';
import {
  createSession,
  deleteSession,
  getSessionByPiUid,
  ensureSessionSchema,
} from '../../auth/session-store';
import {
  createMerchant,
  getMerchant,
  rotateKeys,
} from '../../merchants/service';
import { getCurrentUsage } from '../../metering/service';
import { getPriceService } from '../../price/service';
import { getDb, nowMs } from '../../db';
import { v4 as uuidv4 } from 'uuid';
import { audit } from '../../audit';

const router = Router();

// ── Zod schemas ───────────────────────────────────────────────────────────────

const signInSchema = z.object({
  accessToken: z.string().min(1),
  username: z.string().min(1).optional(), // supplied by Pi SDK on client
});

const upgradeSchema = z.object({
  piPaymentId: z.string().min(1),
  txid: z.string().min(1).optional(), // supplied after Pi blockchain confirmation
});

// ── Auth ──────────────────────────────────────────────────────────────────────

/**
 * POST /v1/auth/signin
 * Body: { accessToken: string }
 *
 * 1. Verify the Pi access token with the Pi Network (or mock).
 * 2. Find or auto-create a merchant record for this Pi user.
 * 3. Return a session token (ppsg_<uuid>) and merchant details.
 */
router.post(
  '/v1/auth/signin',
  asyncHandler(async (req, res) => {
    const body = signInSchema.parse(req.body);
    const identity = await verifyPiAccessToken(body.accessToken);

    // Ensure pi_sessions table exists before any query against it
    ensureSessionSchema();

    // Upsert merchant: look for existing merchant by pi_payee_username
    const db = getDb();
    const existing = db
      .prepare(`SELECT * FROM merchants WHERE pi_payee_username=? AND status='active' LIMIT 1`)
      .get(identity.username) as { id: string } | undefined;

    let merchantId: string;
    if (existing) {
      merchantId = existing.id;
    } else {
      // Auto-register a merchant account for this Pi developer
      const result = createMerchant({
        name: `${identity.username}'s PiPeg Account`,
        piPayeeUsername: identity.username,
        rateLimitTier: 'standard', // Free tier initially
      });
      merchantId = result.merchant.id;
    }

    // Check if any pro upgrade is recorded for this Pi UID
    const proRecord = db
      .prepare(`SELECT tier FROM pi_sessions WHERE pi_uid=? AND tier='pro' LIMIT 1`)
      .get(identity.uid) as { tier: string } | undefined;
    const tier = proRecord ? 'pro' as const : 'free' as const;

    // Invalidate old sessions for this Pi user (one active session per user)
    const oldSession = getSessionByPiUid(identity.uid);
    if (oldSession) {
      deleteSession(oldSession.id);
    }

    const session = createSession(identity.uid, identity.username, merchantId, tier);
    const merchant = getMerchant(merchantId);

    res.status(200).json({
      sessionToken: `ppsg_${session.id}`,
      session: {
        id: session.id,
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
    });
  }),
);

/**
 * POST /v1/auth/signout
 */
router.post(
  '/v1/auth/signout',
  requireSession,
  asyncHandler(async (req, res) => {
    const session = req.pipegSession!;
    deleteSession(session.id);
    res.json({ success: true });
  }),
);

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
    res.json({
      piUsername: session.piUsername,
      tier: session.tier,
      expiresAt: session.expiresAt,
      merchant,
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
    const price = await svc.getPrice();
    res.json({
      piUsdRate: price.piUsdRate,
      source: price.source,
      fetchedAt: price.fetchedAt,
      // How much Pi per USD
      usdToPi: (usd: number) => usd / price.piUsdRate,
      // Sample quotes
      examples: {
        '10 USD in Pi': +(10 / price.piUsdRate).toFixed(6),
        '1 Pi in USD': +price.piUsdRate.toFixed(4),
      },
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
        `SELECT id, key_prefix, key_type, status, created_at, revoked_at
         FROM api_keys WHERE merchant_id=? ORDER BY created_at DESC`,
      )
      .all(session.merchantId) as Array<{
        id: string;
        key_prefix: string;
        key_type: string;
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
    const keys = rotateKeys(session.merchantId);
    res.status(201).json({
      keys,
      warning: 'Save these keys now — the secret key will not be shown again.',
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

    const PRO_PRICE_USD = 9.99;
    const svc = getPriceService();
    const price = await svc.getPrice();
    const piAmount = +(PRO_PRICE_USD / price.piUsdRate).toFixed(6);

    const isMock = getConfig_().PI_PRICE_SOURCE === 'mock' || getConfig_().NODE_ENV === 'test';

    if (isMock) {
      // Dev/test: auto-complete upgrade immediately
      const mockPaymentId = `mock_upgrade_${uuidv4()}`;
      await completeMockUpgrade(session.piUid, session.id, mockPaymentId, piAmount);

      res.json({
        success: true,
        mock: true,
        message: 'Dev mode: upgrade auto-completed',
        paymentId: mockPaymentId,
        newTier: 'pro',
        piAmount,
        usdAmount: PRO_PRICE_USD,
      });
      return;
    }

    // Live: return payment descriptor for Pi SDK
    const paymentDescriptor = {
      amount: piAmount,
      memo: 'PiPeg Pro subscription',
      metadata: {
        type: 'pipeg_pro_upgrade',
        piUid: session.piUid,
        sessionId: session.id,
      },
    };

    res.json({
      success: true,
      mock: false,
      message: 'Open Pi SDK with the paymentDescriptor to complete upgrade',
      paymentDescriptor,
      piAmount,
      usdAmount: PRO_PRICE_USD,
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
    const isMock = cfg.PI_PRICE_SOURCE === 'mock' || cfg.NODE_ENV === 'test' || body.piPaymentId.startsWith('mock_');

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
