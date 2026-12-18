import { PiVerifyResponse, AuthError } from './types';
import { getConfig } from '../config';

/**
 * Verify a Pi Network access token against the Pi Network API.
 *
 * In production (NODE_ENV === 'production'), mock_ tokens are strictly rejected
 * and all tokens are verified against the live Pi Network API.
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

  // ── Live Pi Network verification ────────────────────────────────────────────
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await fetch(`${cfg.PI_API_BASE_URL}/v2/me`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new AuthError(`Pi identity verification failed: HTTP ${res.status}`);
    }
    const body = (await res.json()) as { uid: string; username: string; roles?: string[] };
    if (!body.uid || !body.username) {
      throw new AuthError('Pi identity response missing uid or username');
    }
    return { uid: body.uid, username: body.username, roles: body.roles ?? [] };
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
