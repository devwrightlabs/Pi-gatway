import { Router } from 'express';
import type { RequestHandler, Response } from 'express';
import { z } from 'zod';
import { ApiError, asyncHandler } from '../errors';
import { requirePublicOrSecretAuth } from '../middleware/auth';
import { merchantRateLimit } from '../middleware/rate-limit';
import {
  IdempotencyReservationLostError,
  assertIdempotencyReservation,
  idempotency,
  respondToLostIdempotencyReservation,
} from '../middleware/idempotency';
import { createQuote } from '../../pegging/quotes';
import { getProduct } from '../../merchants/service';
import { CORS_EXPOSED_HEADERS, QUOTE_DEPRECATION_HEADERS, mergeExposedHeaders } from '../quote-deprecation';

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

// Also covers idempotent replays of previously stored quote responses.
const markDeprecatedQuoteFields: RequestHandler = (_req, res, next) => {
  const originalJson = res.json.bind(res);
  res.json = function (body: unknown): Response {
    if (
      res.statusCode >= 200 && res.statusCode < 300 &&
      body !== null && typeof body === 'object' &&
      ('usdAmount' in body || 'piUsdRate' in body)
    ) {
      for (const [name, value] of Object.entries(QUOTE_DEPRECATION_HEADERS)) {
        res.setHeader(name, value);
      }
      res.setHeader(
        'Access-Control-Expose-Headers',
        mergeExposedHeaders(res.getHeader('Access-Control-Expose-Headers'), CORS_EXPOSED_HEADERS),
      );
    }
    return originalJson(body);
  };
  next();
};

router.post(
  '/v1/quotes',
  requirePublicOrSecretAuth,
  merchantRateLimit,
  markDeprecatedQuoteFields,
  idempotency,
  asyncHandler(async (req, res) => {
    const parsed = createQuoteSchema.safeParse(req.body);
    if (!parsed.success) {
      const raw = req.body as Record<string, unknown> | undefined;
      if (raw && typeof raw === 'object' && !Array.isArray(raw) && raw.piAmount !== undefined) {
        if (raw.usdAmount !== undefined || raw.productRef !== undefined) {
          throw new ApiError(422, 'VALIDATION_ERROR', 'Provide only one of piAmount, productRef, or usdAmount');
        }
        if (parsed.error.issues.some((issue) => issue.path[0] === 'piAmount')) {
          throw new ApiError(422, 'VALIDATION_ERROR', 'Provide a positive piAmount with at most 7 decimal places');
        }
      }
      throw parsed.error;
    }
    const body = parsed.data;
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

    let quote: Awaited<ReturnType<typeof createQuote>>;
    try {
      quote = await createQuote({
        merchantId,
        usdAmount,
        productId,
        ...(body.piAmount !== undefined ? { piAmount: body.piAmount } : {}),
        assertOwnership: () => assertIdempotencyReservation(res),
      });
    } catch (err) {
      if (err instanceof IdempotencyReservationLostError) {
        respondToLostIdempotencyReservation(res);
        return;
      }
      throw err;
    }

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
