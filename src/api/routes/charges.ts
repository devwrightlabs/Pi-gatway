import { Router } from 'express';
import { z } from 'zod';
import { validateRefundRequest } from '../refundValidation';
import { asyncHandler } from '../errors';
import { requireMerchantAuth, requirePublicOrSecretAuth } from '../middleware/auth';
import { merchantRateLimit } from '../middleware/rate-limit';
import {
  createCharge,
  approveCharge,
  completeCharge,
  failCharge,
  getCharge,
  listCharges,
  refundCharge,
  listRefunds,
} from '../../payment/service';

const router = Router();

const createChargeSchema = z.object({
  quoteId: z.string().uuid(),
  productRef: z.string().max(128).optional(),
  metadata: z.record(z.unknown()).optional(),
});

const approveSchema = z.object({
  piPaymentId: z.string().min(1).max(256),
});

const completeSchema = z.object({
  piPaymentId: z.string().min(1).max(256),
  txid: z.string().min(1).max(256),
  paidPiAmount: z.number().positive().optional(),
  paidPi: z.number().positive().optional(),
}).refine((d) => d.paidPiAmount !== undefined || d.paidPi !== undefined, {
  message: 'paidPiAmount (or paidPi) is required',
});

router.post(
  '/v1/charges',
  requirePublicOrSecretAuth,
  merchantRateLimit,
  asyncHandler(async (req, res) => {
    const body = createChargeSchema.parse(req.body);
    const idempotencyKey = req.headers['idempotency-key'] as string;
    if (!idempotencyKey) {
      res.status(422).json({
        error: {
          code: 'MISSING_IDEMPOTENCY_KEY',
          message: 'Idempotency-Key header is required for charge creation',
        },
      });
      return;
    }
    if (!/^[\x21-\x7e]{1,128}$/.test(idempotencyKey)) {
      res.status(422).json({
        error: {
          code: 'INVALID_IDEMPOTENCY_KEY',
          message: 'Idempotency-Key must be 1-128 printable ASCII characters (no spaces or control characters)',
        },
      });
      return;
    }

    const charge = await createCharge({
      merchantId: req.merchantId!,
      quoteId: body.quoteId,
      idempotencyKey,
      productRef: body.productRef,
      metadata: body.metadata,
      mode: (req as typeof req & { apiKeyEnv?: 'test' | 'live' }).apiKeyEnv ?? 'test',
    });

    res.status(201).json(serializeCharge(charge));
  }),
);

router.post(
  '/v1/charges/:id/approve',
  requireMerchantAuth,
  merchantRateLimit,
  asyncHandler(async (req, res) => {
    const body = approveSchema.parse(req.body);
    const charge = await approveCharge({
      chargeId: req.params['id']!,
      merchantId: req.merchantId!,
      piPaymentId: body.piPaymentId,
    });
    res.json(serializeCharge(charge));
  }),
);

router.post(
  '/v1/charges/:id/complete',
  requireMerchantAuth,
  merchantRateLimit,
  asyncHandler(async (req, res) => {
    const body = completeSchema.parse(req.body);
    const charge = await completeCharge({
      chargeId: req.params['id']!,
      merchantId: req.merchantId!,
      piPaymentId: body.piPaymentId,
      txid: body.txid,
      paidPiAmount: (body.paidPiAmount ?? body.paidPi)!,
    });
    res.json(serializeCharge(charge));
  }),
);

router.post(
  '/v1/charges/:id/fail',
  requireMerchantAuth,
  merchantRateLimit,
  asyncHandler(async (req, res) => {
    const body = z.object({ reason: z.string().max(512).optional() }).parse(req.body);
    const charge = failCharge(
      req.params['id']!,
      req.merchantId!,
      body.reason ?? 'Cancelled by merchant',
    );
    res.json(serializeCharge(charge));
  }),
);

router.get(
  '/v1/charges',
  requireMerchantAuth,
  asyncHandler(async (req, res) => {
    const charges = listCharges(req.merchantId!);
    res.json({ charges });
  }),
);

router.get(
  '/v1/charges/:id',
  requireMerchantAuth,
  asyncHandler(async (req, res) => {
    const charge = getCharge(req.params['id']!, req.merchantId!);
    res.json(serializeCharge(charge));
  }),
);

function serializeCharge(charge: Awaited<ReturnType<typeof getCharge>>) {
  return {
    id: charge.id,
    status: charge.status,
    quoteId: charge.quoteId,
    usdAmount: charge.usdAmount,
    piAmountQuoted: charge.piAmountQuoted,
    piAmountPaid: charge.piAmountPaid,
    piUsdRate: charge.piUsdRate,
    productId: charge.productId,
    productRef: charge.productRef,
    metadata: charge.metadata,
    entitlementGranted: charge.entitlementGranted,
    failureReason: charge.failureReason,
    createdAt: charge.createdAt,
    approvedAt: charge.approvedAt,
    completedAt: charge.completedAt,
    failedAt: charge.failedAt,
  };
}

const refundSchema = z.object({
  usdAmount: z.number().positive().optional(),
  reason: z.string().max(512).optional(),
  fullRefund: z.boolean().optional(),
});

router.post(
  '/v1/charges/:id/refund',
  requireMerchantAuth,
  merchantRateLimit,
  asyncHandler(async (req, res) => {
    const rawBody = (req.body ?? {}) as unknown;
    const validationError = validateRefundRequest(rawBody);
    if (validationError) {
      res.status(400).json(validationError);
      return;
    }
    const body = refundSchema.parse(rawBody);
    const { refund, charge } = await refundCharge({
      chargeId: req.params['id']!,
      merchantId: req.merchantId!,
      usdAmount: body.usdAmount,
      reason: body.reason,
    });
    res.status(201).json({
      refund,
      charge: serializeCharge(charge),
    });
  }),
);

router.get(
  '/v1/refunds',
  requireMerchantAuth,
  asyncHandler(async (req, res) => {
    const refunds = listRefunds(req.merchantId!);
    res.json({ refunds });
  }),
);

router.get(
  '/v1/charges/:id/refunds',
  requireMerchantAuth,
  asyncHandler(async (req, res) => {
    // Verify charge exists and belongs to this merchant
    getCharge(req.params['id']!, req.merchantId!);
    const refunds = listRefunds(req.merchantId!, req.params['id']!);
    res.json({ refunds });
  }),
);

export { router as chargesRouter };
