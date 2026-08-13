/**
 * Dev-only seed endpoint: POST /v1/dev/seed
 * Creates a demo merchant + sample usage so the dashboard looks populated.
 * Only available when NODE_ENV !== 'production'.
 */

import { Router } from 'express';
import { asyncHandler } from '../errors';
import { createMerchant, createProduct } from '../../merchants/service';
import { getDb, nowMs } from '../../db';
import { v4 as uuidv4 } from 'uuid';
import { createSession } from '../../auth/session-store';
import { getConfig } from '../../config';

const router = Router();

router.post(
  '/v1/dev/seed',
  asyncHandler(async (_req, res) => {
    const cfg = getConfig();
    if (cfg.NODE_ENV === 'production') {
      res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Seed not available in production' } });
      return;
    }

    const db = getDb();

    // Check if already seeded
    const existingDemo = db
      .prepare(`SELECT id FROM merchants WHERE pi_payee_username='demo_devwright'`)
      .get() as { id: string } | undefined;

    if (existingDemo) {
      res.json({ success: true, message: 'Already seeded', merchantId: existingDemo.id });
      return;
    }

    // Create demo merchant
    const result = createMerchant({
      name: 'DevWright Demo Store',
      piPayeeUsername: 'demo_devwright',
      webhookUrl: 'https://demo.devwrightlabs.io/webhook',
      rateLimitTier: 'premium',
      feeModel: 'percentage',
      feeRate: 0.01,
      subscriptionTier: 'pro',
    });

    // Create a sample product
    createProduct(result.merchant.id, {
      ref: 'api-access-monthly',
      name: 'API Access - Monthly',
      description: 'Full API access for 30 days',
      usdAmount: 9.99,
    });

    createProduct(result.merchant.id, {
      ref: 'api-access-yearly',
      name: 'API Access - Yearly',
      description: 'Full API access for 12 months',
      usdAmount: 79.99,
    });

    // Seed some usage records for a realistic dashboard
    const now = nowMs();
    const cycleStart = Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1);
    const cycleEnd = Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + 1, 1) - 1;

    db.prepare(
      `INSERT OR IGNORE INTO usage_records
         (id, merchant_id, cycle_start, cycle_end, charge_count, volume_usd, volume_pi, fee_usd, fee_pi, status, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,NULL,'open',?,?)`,
    ).run(uuidv4(), result.merchant.id, cycleStart, cycleEnd, 47, 312.45, 208.30, 3.12, now, now);

    // Create a demo session for the seeded user
    const session = createSession('pi_uid_demo_devwright', 'demo_devwright', result.merchant.id, 'pro');

    res.status(201).json({
      success: true,
      merchant: result.merchant,
      sessionToken: `ppsg_${session.id}`,
      keys: {
        publicKey: result.keys.publicKey,
        secretKey: result.keys.secretKey,
      },
      message: 'Demo data seeded. Use the session token or API keys to explore the dashboard.',
    });
  }),
);

export { router as seedRouter };
