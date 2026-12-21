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
}).refine(
  (d) => d.productRef !== undefined || d.usdAmount !== undefined,
  { message: 'Provide either productRef or usdAmount' },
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

    if (body.productRef) {
      const product = getProduct(merchantId, body.productRef);
      usdAmount = product.usdAmount;
      productId = product.id;
    } else {
      usdAmount = body.usdAmount!;
    }

    const quote = await createQuote({ merchantId, usdAmount, productId });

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
