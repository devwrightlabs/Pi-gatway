import { Router, Request, Response, NextFunction } from 'express';
import { requireSession } from '../../auth/middleware';
import {
  Pirc2Error,
  cancelPirc2Subscription,
  createPirc2Plan,
  extendPirc2Subscription,
  getPublicPirc2PlanBySlug,
  listMerchantPirc2Plans,
  recordPirc2Subscription,
  resolvePirc2Config,
  updateMerchantPirc2Plan,
} from '../../pirc2/service';

export const pirc2Router = Router();

function getMerchantIdOrFail(req: Request, res: Response): string | null {
  const merchantId = req.pipegSession?.merchantId ?? '';
  if (!merchantId) {
    res.status(403).json({ error: { code: 'NO_MERCHANT', message: 'No merchant linked to session' } });
    return null;
  }
  return merchantId;
}

function handlePirc2(fn: (req: Request, res: Response) => void | Promise<void>) {
  return (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve().then(() => fn(req, res)).catch((err) => {
      if (err instanceof Pirc2Error) {
        res.status(err.statusCode).json({
          error: {
            code: err.code,
            message: err.message,
            ...(err.details ? { details: err.details } : {}),
          },
        });
        return;
      }
      next(err);
    });
  };
}

// Public non-sensitive PiRC2 config (contract address, passphrase, Testnet badge, 180-day period limits)
pirc2Router.get(
  '/v1/pirc2/config',
  handlePirc2((_req, res) => {
    const config = resolvePirc2Config(process.env);
    res.status(200).json({ config });
  }),
);

// Merchant-authenticated plan CRUD (tenant-scoped)
pirc2Router.get(
  '/v1/pirc2/plans',
  requireSession,
  handlePirc2((req, res) => {
    const merchantId = getMerchantIdOrFail(req, res);
    if (!merchantId) return;
    const data = listMerchantPirc2Plans(merchantId, process.env);
    res.status(200).json(data);
  }),
);

pirc2Router.post(
  '/v1/pirc2/plans',
  requireSession,
  handlePirc2((req, res) => {
    const merchantId = getMerchantIdOrFail(req, res);
    if (!merchantId) return;
    const data = createPirc2Plan(merchantId, req.body ?? {}, process.env);
    res.status(201).json(data);
  }),
);

pirc2Router.patch(
  '/v1/pirc2/plans/:id',
  requireSession,
  handlePirc2((req, res) => {
    const merchantId = getMerchantIdOrFail(req, res);
    if (!merchantId) return;
    const plan = updateMerchantPirc2Plan(merchantId, String(req.params.id), req.body ?? {});
    res.status(200).json({ plan });
  }),
);

// Public subscriber plan lookup (404 when missing/inactive)
pirc2Router.get(
  '/v1/public/pirc2/plans/:slug',
  handlePirc2((req, res) => {
    const data = getPublicPirc2PlanBySlug(String(req.params.slug), process.env);
    res.status(200).json(data);
  }),
);

// Non-custodial subscriber lifecycle recording (after Pi.SmartContract.Subscription calls)
pirc2Router.post(
  '/v1/public/pirc2/subscriptions',
  handlePirc2((req, res) => {
    const subscription = recordPirc2Subscription(req.body ?? {}, process.env);
    res.status(201).json({ subscription });
  }),
);

pirc2Router.post(
  '/v1/public/pirc2/subscriptions/:id/cancel',
  handlePirc2((req, res) => {
    const subscription = cancelPirc2Subscription(String(req.params.id), req.body ?? {});
    res.status(200).json({ subscription });
  }),
);

pirc2Router.post(
  '/v1/public/pirc2/subscriptions/:id/extend',
  handlePirc2((req, res) => {
    const subscription = extendPirc2Subscription(String(req.params.id), req.body ?? {}, process.env);
    res.status(200).json({ subscription });
  }),
);
