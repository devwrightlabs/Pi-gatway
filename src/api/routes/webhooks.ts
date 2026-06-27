import { Router } from 'express';
import { asyncHandler } from '../errors';
import { requireMerchantAuth } from '../middleware/auth';
import { getDelivery, redeliverWebhook } from '../../webhooks/delivery';

const router = Router();

router.get(
  '/v1/webhooks/deliveries/:id',
  requireMerchantAuth,
  asyncHandler(async (req, res) => {
    const delivery = getDelivery(req.params['id']!, req.merchantId!);
    if (!delivery) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Delivery not found' } });
      return;
    }
    res.json(delivery);
  }),
);

router.post(
  '/v1/webhooks/deliveries/:id/redeliver',
  requireMerchantAuth,
  asyncHandler(async (req, res) => {
    const success = await redeliverWebhook(req.params['id']!, req.merchantId!);
    res.json({ redelivered: success });
  }),
);

export { router as webhooksRouter };
