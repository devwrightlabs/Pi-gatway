import { Request, Response, NextFunction } from 'express';
import { getSession } from './session-store';
import { readSessionCookie } from './cookies';

/**
 * Extract the dashboard session token from `Authorization: Bearer <token>`
 * or, if absent, from the `pipeg_session` cookie.
 */
export function extractSessionToken(req: Request): string | null {
  const authHeader = req.headers['authorization'];
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const t = authHeader.slice('Bearer '.length).trim();
    if (t) return t;
  }
  return readSessionCookie(req.headers['cookie']);
}

/**
 * Require a valid PegPay session token (Bearer ppsg_<session_id> or pipeg_session cookie).
 * Sets req.session on the request for downstream route handlers.
 */
export function requireSession(req: Request, res: Response, next: NextFunction): void {
  const token = extractSessionToken(req);
  if (!token) {
    res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Missing Bearer session token or session cookie' } });
    return;
  }

  // Strip "ppsg_" prefix if present
  const sessionId = token.startsWith('ppsg_') ? token.slice(5) : token;

  const session = getSession(sessionId);
  if (!session) {
    res.status(401).json({ error: { code: 'SESSION_EXPIRED', message: 'Session not found or expired. Please sign in again.' } });
    return;
  }

  req.pipegSession = session;
  next();
}

/** Require Pro tier — must come after requireSession. */
export function requirePro(req: Request, res: Response, next: NextFunction): void {
  if (!req.pipegSession || (req.pipegSession.tier !== 'pro' && req.pipegSession.tier !== 'studio')) {
    res.status(403).json({
      error: {
        code: 'PRO_REQUIRED',
        message: 'This feature requires a Pro subscription. Upgrade at /dashboard.',
      },
    });
    return;
  }
  next();
}
