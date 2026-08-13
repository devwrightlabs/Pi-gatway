import { Request, Response, NextFunction } from 'express';
import { v4 as uuidv4 } from 'uuid';

import type { Session } from '../../auth/types';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      requestId: string;
      merchantId?: string;
      pipegSession?: Session;
    }
  }
}

export function requestIdMiddleware(req: Request, res: Response, next: NextFunction): void {
  const id = (req.headers['x-request-id'] as string) || uuidv4();
  req.requestId = id;
  res.setHeader('X-Request-Id', id);
  next();
}
