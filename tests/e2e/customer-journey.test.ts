/**
 * Customer E2E journey:
 *  1. Sign in with Pi (mock)
 *  2. Price quote
 *  3. Create API key
 *  4. Call metered endpoint (quotes)
 *  5. Hit Free rate limit (429)
 *  6. Pay in Pi → upgrade to Pro
 *  7. Pro limit works (no 429 for the same burst)
 *  8. Revoke key
 *
 * Rate limits are set very low (2 standard / 10 premium) so the journey
 * completes quickly without thousands of requests.
 */

import request from 'supertest';
import { setupTestDb, teardownTestDb } from '../helpers/setup';
import { createMockPriceProvider } from '../helpers/factories';
import { createApp } from '../../src/api/app';
import type { Express } from 'express';

let app: Express;

beforeEach(() => {
  setupTestDb();
  // Low RPM limits so we can trigger 429 in a few requests
  process.env['RATE_LIMIT_STANDARD_RPM'] = '2';
  process.env['RATE_LIMIT_PREMIUM_RPM'] = '10';
  process.env['RATE_LIMIT_WINDOW_MS'] = '60000';
  const { resetConfig } = require('../../src/config');
  resetConfig();
  createMockPriceProvider(1.5); // 1 Pi = $1.50
  app = createApp();
});

afterEach(() => {
  teardownTestDb();
});

// ── helpers ───────────────────────────────────────────────────────────────────

async function signInWithPi(username: string): Promise<string> {
  const res = await request(app)
    .post('/v1/auth/signin')
    .send({ accessToken: `mock_${username}` });
  expect(res.status).toBe(200);
  expect(res.body.sessionToken).toMatch(/^ppsg_/);
  return res.body.sessionToken as string;
}

// ── Step 1+2: sign-in + price ─────────────────────────────────────────────────

test('STEP 1 — sign in with Pi (mock)', async () => {
  const sessionToken = await signInWithPi('e2euser');
  expect(sessionToken).toBeTruthy();
});

test('STEP 2 — get live Pi/USD price', async () => {
  const res = await request(app).get('/v1/dashboard/price');
  expect(res.status).toBe(200);
  expect(res.body.piUsdRate).toBe(1.5);
  expect(res.body.source).toBe('mock');
});

// ── Steps 3–8: full journey in one test ──────────────────────────────────────

test('STEPS 3–8 — full customer journey: key → quota → upgrade → pro → revoke', async () => {
  // ── STEP 3: create API key ────────────────────────────────────────────────
  const sessionToken = await signInWithPi('e2euser');

  const createKeyRes = await request(app)
    .post('/v1/dashboard/keys')
    .set('Authorization', `Bearer ${sessionToken}`);
  expect(createKeyRes.status).toBe(201);
  expect(createKeyRes.body.keys.secretKey).toMatch(/^sk_/);
  const secretKey = createKeyRes.body.keys.secretKey as string;
  const keyId = createKeyRes.body.keys.secretKeyId as string;
  console.log('  ✓ STEP 3: API key created:', secretKey.slice(0, 20) + '...');

  // ── STEP 4: call metered endpoint (quotes) ─────────────────────────────────
  // Free limit = 2 RPM — first two calls should succeed
  const q1 = await request(app)
    .post('/v1/quotes')
    .set('Authorization', `Bearer ${secretKey}`)
    .send({ usdAmount: 5 });
  expect(q1.status).toBe(201);

  const q2 = await request(app)
    .post('/v1/quotes')
    .set('Authorization', `Bearer ${secretKey}`)
    .send({ usdAmount: 5 });
  expect(q2.status).toBe(201);
  console.log('  ✓ STEP 4: metered endpoint responded (2 quotes created)');

  // ── STEP 5: hit Free rate limit ────────────────────────────────────────────
  const q3 = await request(app)
    .post('/v1/quotes')
    .set('Authorization', `Bearer ${secretKey}`)
    .send({ usdAmount: 5 });
  expect(q3.status).toBe(429);
  expect(q3.body.error.code).toBe('RATE_LIMITED');
  console.log('  ✓ STEP 5: Free limit hit → 429 RATE_LIMITED');

  // ── STEP 6: pay in Pi → upgrade to Pro ────────────────────────────────────
  const upgradeRes = await request(app)
    .post('/v1/dashboard/upgrade')
    .set('Authorization', `Bearer ${sessionToken}`);
  expect(upgradeRes.status).toBe(200);
  expect(upgradeRes.body.success).toBe(true);
  expect(upgradeRes.body.newTier).toBe('pro');
  expect(upgradeRes.body.mock).toBe(true);
  expect(upgradeRes.body.currency).toBe('PI');
  expect(upgradeRes.body.usdValue).toBe(14.99);
  expect(upgradeRes.body.quote.currency).toBe('PI');
  expect(upgradeRes.body.quote.buffer).toBe(0);
  expect(upgradeRes.body.stroops).toMatch(/^\d+$/);
  expect(upgradeRes.body.paymentDescriptor.amount).toBe(upgradeRes.body.piAmount);
  console.log(
    `  ✓ STEP 6: Upgraded to Pro — paid ${upgradeRes.body.piAmount} π Pi for $${upgradeRes.body.usdAmount}`,
  );

  // ── STEP 7: verify Pro limit — up to 10 RPM now, burst of 5 should succeed ─
  // After upgrade, the merchant's rate_limit_tier = 'premium'.
  // The session tier is updated; rotate keys to pick up new merchant tier.
  // (Existing key still belongs to the merchant; the DB merchant record is updated,
  //  so the next rate-limit check picks up 'premium'.)
  const proResults: number[] = [];
  for (let i = 0; i < 5; i++) {
    const r = await request(app)
      .post('/v1/quotes')
      .set('Authorization', `Bearer ${secretKey}`)
      .send({ usdAmount: 1 });
    proResults.push(r.status);
  }
  // All 5 should be 201 under the new premium (10 RPM) limit
  // Note: the previous 2 free-tier hits are still in the window,
  // so we have 2 + 5 = 7 total, still under 10.
  expect(proResults.every(s => s === 201)).toBe(true);
  console.log(`  ✓ STEP 7: Pro tier — burst of 5 quotes succeeded: [${proResults.join(', ')}]`);

  // ── STEP 8: revoke key ────────────────────────────────────────────────────
  const revokeRes = await request(app)
    .delete(`/v1/dashboard/keys/${keyId}`)
    .set('Authorization', `Bearer ${sessionToken}`);
  expect(revokeRes.status).toBe(200);
  expect(revokeRes.body.success).toBe(true);

  // Verify revoked key can no longer call API
  const afterRevoke = await request(app)
    .post('/v1/quotes')
    .set('Authorization', `Bearer ${secretKey}`)
    .send({ usdAmount: 1 });
  expect(afterRevoke.status).toBe(401);
  console.log('  ✓ STEP 8: Key revoked — subsequent call → 401');
});
