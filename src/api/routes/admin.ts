import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../errors';
import { requireAdminAuth } from '../middleware/auth';
import {
  createMerchant,
  listMerchants,
  getMerchant,
  updateMerchant,
  suspendMerchant,
  reactivateMerchant,
  rotateKeys,
  createProduct,
  listProducts,
} from '../../merchants/service';
import { listAllUsage, listUsageRecords } from '../../metering/service';

const router = Router();

const createMerchantSchema = z.object({
  name: z.string().min(1).max(200),
  piPayeeUsername: z.string().min(1).max(100),
  webhookUrl: z.string().url().optional(),
  bufferOverride: z.number().min(0).max(0.5).optional(),
  rateLimitTier: z.enum(['standard', 'premium']).optional(),
  feeModel: z.enum(['percentage', 'subscription', 'hybrid']).optional(),
  feeRate: z.number().min(0).max(0.5).optional(),
  subscriptionTier: z.string().optional(),
});

const updateMerchantSchema = z.object({
  webhookUrl: z.string().url().nullable().optional(),
  bufferOverride: z.number().min(0).max(0.5).nullable().optional(),
  rateLimitTier: z.enum(['standard', 'premium']).optional(),
  feeModel: z.enum(['percentage', 'subscription', 'hybrid']).optional(),
  feeRate: z.number().min(0).max(0.5).optional(),
  subscriptionTier: z.string().nullable().optional(),
});

const createProductSchema = z.object({
  ref: z.string().min(1).max(128).regex(/^[a-z0-9_-]+$/),
  name: z.string().min(1).max(200),
  description: z.string().max(1000).optional(),
  usdAmount: z.number().positive().max(1_000_000),
});

// ── Merchant Management ───────────────────────────────────────────────────────

router.post(
  '/v1/admin/merchants',
  requireAdminAuth,
  asyncHandler(async (req, res) => {
    const body = createMerchantSchema.parse(req.body);
    const result = createMerchant(body);
    res.status(201).json({
      merchant: result.merchant,
      keys: result.keys,
      warning: 'Save these keys now — the secret key will not be shown again.',
    });
  }),
);

router.get(
  '/v1/admin/merchants',
  requireAdminAuth,
  asyncHandler(async (_req, res) => {
    res.json({ merchants: listMerchants() });
  }),
);

router.get(
  '/v1/admin/merchants/:id',
  requireAdminAuth,
  asyncHandler(async (req, res) => {
    res.json(getMerchant(req.params['id']!));
  }),
);

router.patch(
  '/v1/admin/merchants/:id',
  requireAdminAuth,
  asyncHandler(async (req, res) => {
    const body = updateMerchantSchema.parse(req.body);
    const updated = updateMerchant(req.params['id']!, body);
    res.json(updated);
  }),
);

router.post(
  '/v1/admin/merchants/:id/suspend',
  requireAdminAuth,
  asyncHandler(async (req, res) => {
    res.json(suspendMerchant(req.params['id']!));
  }),
);

router.post(
  '/v1/admin/merchants/:id/reactivate',
  requireAdminAuth,
  asyncHandler(async (req, res) => {
    res.json(reactivateMerchant(req.params['id']!));
  }),
);

router.post(
  '/v1/admin/merchants/:id/rotate-keys',
  requireAdminAuth,
  asyncHandler(async (req, res) => {
    const keys = rotateKeys(req.params['id']!);
    res.json({ keys, warning: 'Save these keys now — the secret key will not be shown again.' });
  }),
);

// ── Products ──────────────────────────────────────────────────────────────────

router.post(
  '/v1/admin/merchants/:id/products',
  requireAdminAuth,
  asyncHandler(async (req, res) => {
    const body = createProductSchema.parse(req.body);
    const product = createProduct(req.params['id']!, body);
    res.status(201).json(product);
  }),
);

router.get(
  '/v1/admin/merchants/:id/products',
  requireAdminAuth,
  asyncHandler(async (req, res) => {
    res.json({ products: listProducts(req.params['id']!) });
  }),
);

// ── Usage / Billing ───────────────────────────────────────────────────────────

router.get(
  '/v1/admin/usage',
  requireAdminAuth,
  asyncHandler(async (_req, res) => {
    res.json({ usage: listAllUsage() });
  }),
);

router.get(
  '/v1/admin/merchants/:id/usage',
  requireAdminAuth,
  asyncHandler(async (req, res) => {
    res.json({ usage: listUsageRecords(req.params['id']!) });
  }),
);

export { router as adminRouter };
