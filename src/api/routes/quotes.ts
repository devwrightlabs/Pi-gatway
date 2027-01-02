import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../errors';
import { requirePublicOrSecretAuth } from '../middleware/auth';
import { merchantRateLimit } from '../middleware/rate-limit';
import { idempotency } from '../middleware/idempotency';
import { createQuote } from '../../pegging/quotes';
import { getProduct } from '../../merchants/service';

const router = Router();

const createQuoteSchema = z.object({
  productRef: z.string().min(1).max(128).optional(),
  usdAmount: z.number().positive().max(1_000_000).optional(),
  piAmount: z.number().positive().max(1_000_000)
    .refine((v) => Math.abs(v * 10_000_000 - Math.round(v * 10_000_000)) < 0.00001, 'piAmount supports at most 7 decimal places')
    .optional(),
}).refine(
  (d) => d.productRef !== undefined || d.usdAmount !== undefined || d.piAmount !== undefined,
  { message: 'Provide piAmount, productRef, or usdAmount' },
).refine(
  (d) => d.piAmount === undefined || (d.productRef === undefined && d.usdAmount === undefined),
  { message: 'Provide only one of piAmount, productRef, or usdAmount' },
);

router.post(
  '/v1/quotes',
  requirePublicOrSecretAuth,
  merchantRateLimit,
  idempotency,
  asyncHandler(async (req, res) => {
    const body = createQuoteSchema.parse(req.body);
    const merchantId = req.merchantId!;

    let usdAmount: number;
    let productId: string | undefined;

    if (body.piAmount !== undefined) {
      usdAmount = 0;
    } else if (body.productRef) {
      const product = getProduct(merchantId, body.productRef);
      usdAmount = product.usdAmount;
      productId = product.id;
    } else {
      usdAmount = body.usdAmount!;
    }

    const quote = await createQuote({ merchantId, usdAmount, productId, ...(body.piAmount !== undefined ? { piAmount: body.piAmount } : {}) });

    res.status(201).json({
      quoteId: quote.id,
      usdAmount: quote.usdAmount,
      piAmount: quote.piAmount,
      piUsdRate: quote.piUsdRate,
      buffer: quote.buffer,
      source: quote.source,
      expiresAt: quote.expiresAt,
      createdAt: quote.createdAt,
    });
  }),
);

export { router as quotesRouter };
