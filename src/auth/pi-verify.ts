import { PiVerifyResponse, AuthError } from './types';
import { getConfig } from '../config';

/**
 * Pi App Studio auth exchange endpoint.
 * Per the Pi App Studio Pi Auth spec, the backend NEVER calls
 * https://api.minepi.com/v2/me directly; the Pi access token is exchanged
 * server-side with App Studio, which returns the verified uid/username.
 */
export const APP_STUDIO_LOGIN_URL =
  'https://backend.appstudio-u7cm9zhmha0ruwv8.piappengine.com/pi/auth/v1/login';

/**
 * Verify a Pi Network access token via the Pi App Studio auth exchange.
 *
 * In production (NODE_ENV === 'production'), mock_ tokens are strictly rejected.
 * In development / test modes, mock tokens are accepted for local testing.
 */
export async function verifyPiAccessToken(accessToken: string): Promise<PiVerifyResponse> {
  if (!accessToken || typeof accessToken !== 'string' || accessToken.trim() === '') {
    throw new AuthError('Missing Pi access token');
  }

  const cfg = getConfig();

  // Production security gate: never allow mock tokens in production
  if (cfg.NODE_ENV === 'production') {
    if (accessToken.startsWith('mock_')) {
      throw new AuthError('Mock authentication tokens are disabled in production');
    }
  } else if (cfg.PI_PRICE_SOURCE === 'mock' || cfg.NODE_ENV === 'test' || accessToken.startsWith('mock_')) {
    return resolveMockToken(accessToken);
  }

  // ── Pi App Studio server-side exchange ─────────────────────────────────────
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  try {
    let res: Response;
    try {
      res = await fetch(APP_STUDIO_LOGIN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ accessToken }),
        signal: controller.signal,
      });
    } catch {
      throw new AuthError('Pi App Studio auth exchange unavailable');
    }
    if (res.status !== 200) {
      throw new AuthError(`Pi identity verification failed: HTTP ${res.status}`);
    }
    let body: { sessionToken?: string; user?: { uid?: unknown; username?: unknown } };
    try {
      body = (await res.json()) as typeof body;
    } catch {
      throw new AuthError('Pi App Studio auth response was not valid JSON');
    }
    const uid = body?.user?.uid;
    const username = body?.user?.username;
    if (typeof uid !== 'string' || uid.trim() === '' || typeof username !== 'string' || username.trim() === '') {
      throw new AuthError('Pi App Studio auth response missing user.uid or user.username');
    }
    // Identity comes ONLY from App Studio's verified response.
    return { uid: uid.trim(), username: username.trim(), roles: [] };
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Mock token format:  mock_<username>[_pro]
 * Always deterministic — same token → same identity.
 */
function resolveMockToken(token: string): PiVerifyResponse {
  const rest = token.replace(/^mock_/, '');
  const isPro = rest.endsWith('_pro');
  const username = isPro ? rest.slice(0, -4) : rest || 'mockuser';
  const uid = `pi_uid_${username}`;
  return {
    uid,
    username,
    roles: isPro ? ['user', 'pro'] : ['user'],
  };
}
