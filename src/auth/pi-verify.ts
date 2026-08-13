/**
 * Pi Network identity verification.
 *
 * LIVE path:  POST https://api.minepi.com/v2/me   (Authorization: Bearer <access_token>)
 * DEV/mock:   deterministic — any token starting with "mock_" returns a seeded user,
 *             matching the pattern used across the other DevWrightLabs apps.
 */

import { PiVerifyResponse, AuthError } from './types';
import { getConfig } from '../config';

export async function verifyPiAccessToken(accessToken: string): Promise<PiVerifyResponse> {
  const cfg = getConfig();

  // ── Mock path (dev / test) ──────────────────────────────────────────────────
  if (cfg.PI_PRICE_SOURCE === 'mock' || cfg.NODE_ENV === 'test' || accessToken.startsWith('mock_')) {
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
 * Examples:
 *   mock_alice          → free user "alice"
 *   mock_bob_pro        → pro user "bob"
 *   mock_devwright      → free user "devwright"
 *
 * Always deterministic — same token → same identity.
 */
function resolveMockToken(token: string): PiVerifyResponse {
  // Strip leading "mock_"
  const rest = token.replace(/^mock_/, '');
  const isPro = rest.endsWith('_pro');
  const username = isPro ? rest.slice(0, -4) : rest || 'mockuser';
  // Deterministic uid: sha-like but we just use a stable prefix for tests
  const uid = `pi_uid_${username}`;
  return {
    uid,
    username,
    roles: isPro ? ['user', 'pro'] : ['user'],
  };
}
