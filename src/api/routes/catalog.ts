import { Router } from 'express';
import { asyncHandler } from '../errors';
import { requirePublicOrSecretAuth } from '../middleware/auth';
import { listProducts } from '../../merchants/service';
import { getPriceService } from '../../price/service';
import { computePiAmount } from '../../pegging/compute';
import { getConfig } from '../../config';
import { getMerchant } from '../../merchants/service';

const router = Router();

router.get(
  '/v1/catalog',
  requirePublicOrSecretAuth,
  asyncHandler(async (req, res) => {
    const merchantId = req.merchantId!;
    const merchant = getMerchant(merchantId);
    const products = listProducts(merchantId);
    const cfg = getConfig();

    // Fetch live price to show current Pi-equivalent for each product
    let priceResult: Awaited<ReturnType<typeof getPriceService>>['getPrice'] extends (...args: infer _A) => Promise<infer R> ? R : never;
    try {
      priceResult = await getPriceService().getPrice();
    } catch {
      // Return catalog without pegged prices if price is unavailable
      res.json({
        merchantId,
        products: products.map((p) => ({
          ref: p.ref,
          name: p.name,
          description: p.description,
          usdAmount: p.usdAmount,
          piAmount: null,
          piUsdRate: null,
        })),
        priceAvailable: false,
      });
      return;
    }

    const buffer = merchant.bufferOverride ?? cfg.DEFAULT_BUFFER;

    res.json({
      merchantId,
      piUsdRate: priceResult.piUsdRate,
      source: priceResult.source,
      fetchedAt: priceResult.fetchedAt,
      products: products.map((p) => {
        const computed = computePiAmount(p.usdAmount, priceResult.piUsdRate, buffer, priceResult.source);
        return {
          ref: p.ref,
          name: p.name,
          description: p.description,
          usdAmount: p.usdAmount,
          piAmount: computed.piAmount,
          piUsdRate: priceResult.piUsdRate,
        };
      }),
      priceAvailable: true,
    });
  }),
);

export { router as catalogRouter };
