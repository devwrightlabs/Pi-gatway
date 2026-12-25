import { Router, Request, Response, NextFunction } from 'express';
import { requireSession } from '../../auth/middleware';
import { extractSessionToken } from '../../auth/middleware';
import { getSession } from '../../auth/session-store';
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
  verifyPiAccessTokenViaMe,
  type VerifiedPiIdentity,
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

function readCookie(req: Request): string | null {
  return extractSessionToken(req);
}

function sessionIdentity(token: string | null): VerifiedPiIdentity | null {
  if (!token) return null;
  const sessionId = token.startsWith('ppsg_') ? token.slice(5) : token;
  const session = getSession(sessionId);
  if (!session || !session.piUid) return null;
  return { uid: session.piUid, username: session.piUsername || '' };
}

function explicitPiAccessToken(req: Request): string {
  const header = req.headers['x-pi-access-token'];
  if (typeof header === 'string' && header.trim()) return header.trim();
  const bodyToken = req.body && typeof req.body.piAccessToken === 'string' ? req.body.piAccessToken.trim() : '';
  return bodyToken;
}

/**
 * Server-verified subscriber identity.
 * An explicit piAccessToken (body or X-Pi-Access-Token) is verified against Pi /v2/me and wins.
 * Otherwise a valid PegPay session (cookie or Bearer) is used.
 * Otherwise a non-session Authorization Bearer is tried as a Pi access token.
 * Client-supplied subscriberPiUid / subscriberUsername are never trusted.
 */
async function requireVerifiedPiIdentity(req: Request): Promise<VerifiedPiIdentity> {
  const explicit = explicitPiAccessToken(req);
  if (explicit) {
    const verified = await verifyPiAccessTokenViaMe(explicit, process.env);
    if (!verified?.uid) {
      throw new Pirc2Error('UNAUTHORIZED', 'Pi access token could not be verified.', 401);
    }
    return verified;
  }

  const sessionToken = readCookie(req);
  const fromSession = sessionIdentity(sessionToken);
  if (fromSession) return fromSession;

  const auth = req.headers.authorization;
  const bearer = typeof auth === 'string' && auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (bearer && bearer !== sessionToken) {
    const verified = await verifyPiAccessTokenViaMe(bearer, process.env);
    if (verified?.uid) return verified;
  } else if (bearer && !fromSession) {
    // Bearer was not a valid PegPay session; try it as a Pi access token.
    const verified = await verifyPiAccessTokenViaMe(bearer, process.env);
    if (verified?.uid) return verified;
  }

  throw new Pirc2Error('UNAUTHORIZED', 'A verified Pi identity is required.', 401);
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

pirc2Router.post(
  '/v1/public/pirc2/subscriptions',
  handlePirc2(async (req, res) => {
    const verified = await requireVerifiedPiIdentity(req);
    const result = recordPirc2Subscription(req.body ?? {}, verified, process.env);
    res.status(result.created ? 201 : 200).json({ subscription: result.subscription });
  }),
);

pirc2Router.post(
  '/v1/public/pirc2/subscriptions/:id/cancel',
  handlePirc2(async (req, res) => {
    const verified = await requireVerifiedPiIdentity(req);
    const subscription = cancelPirc2Subscription(String(req.params.id), req.body ?? {}, verified);
    res.status(200).json({ subscription });
  }),
);

pirc2Router.post(
  '/v1/public/pirc2/subscriptions/:id/extend',
  handlePirc2(async (req, res) => {
    const verified = await requireVerifiedPiIdentity(req);
    const subscription = extendPirc2Subscription(String(req.params.id), req.body ?? {}, verified, process.env);
    res.status(200).json({ subscription });
  }),
);
