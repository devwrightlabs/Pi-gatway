import request from 'supertest';
import { createApp, CONTENT_SECURITY_POLICY } from '../../src/api/app';
import { setupTestDb, teardownTestDb } from '../helpers/setup';
import { createMockPriceProvider } from '../helpers/factories';
import { resetConfig } from '../../src/config';
import { APP_STUDIO_LOGIN_URL } from '../../src/auth/pi-verify';
import type { Db } from '../../src/db';

const EXPECTED_CSP =
  "default-src 'self'; script-src 'self' https://sdk.minepi.com; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; connect-src 'self' https://socialchain.app; frame-ancestors 'self' https://*.pinet.com https://*.minepi.com https://*.piappengine.com https://*.staging.piappengine.com; base-uri 'self'; form-action 'self'";

describe('Phase 7b — Pi App Studio Pi Auth (sole sign-in), session cookie, CSP headers', () => {
  let app: ReturnType<typeof createApp>;
  let db: Db;
  const realFetch = global.fetch;
  let fetchMock: jest.Mock;

  function stubAppStudio(status: number, body: unknown) {
    fetchMock.mockImplementation(async () =>
      new Response(typeof body === 'string' ? body : JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
  }

  function useProduction() {
    process.env['NODE_ENV'] = 'production';
    resetConfig();
  }

  beforeEach(() => {
    db = setupTestDb();
    createMockPriceProvider(1.5);
    app = createApp();
    fetchMock = jest.fn();
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    global.fetch = realFetch;
    process.env['NODE_ENV'] = 'test';
    resetConfig();
    teardownTestDb();
  });

  describe('Email/password flow removed', () => {
    it('no longer exposes POST /v1/auth/signup or POST /v1/auth/login', async () => {
      const s = await request(app).post('/v1/auth/signup').send({ email: 'a@b.c', password: 'password123', businessName: 'X' });
      const l = await request(app).post('/v1/auth/login').send({ email: 'a@b.c', password: 'password123' });
      expect(s.status).toBe(404);
      expect(l.status).toBe(404);
    });
  });

  describe('App Studio exchange', () => {
    it('exchanges accessToken with App Studio /pi/auth/v1/login (never /v2/me) and issues session from returned uid/username', async () => {
      useProduction();
      stubAppStudio(200, { sessionToken: 'appstudio-session', user: { uid: 'uid-alice', username: 'alice' } });

      const res = await request(app).post('/v1/auth/signin').send({ accessToken: 'real-pi-access-token' });

      expect(res.status).toBe(200);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe('https://backend.appstudio-u7cm9zhmha0ruwv8.piappengine.com/pi/auth/v1/login');
      expect(url).toBe(APP_STUDIO_LOGIN_URL);
      expect(init.method).toBe('POST');
      expect(JSON.parse(String(init.body))).toEqual({ accessToken: 'real-pi-access-token' });
      const calledUrls = fetchMock.mock.calls.map(c => String(c[0]));
      expect(calledUrls.some(u => u.includes('/v2/me') || u.includes('api.minepi.com'))).toBe(false);

      expect(res.body.sessionToken).toMatch(/^ppsg_/);
      expect(res.body.session.piUid).toBe('uid-alice');
      expect(res.body.session.piUsername).toBe('alice');
      expect(res.body.merchant.piPayeeUsername).toBe('alice');
      expect(res.body.isNewMerchant).toBe(true);
      expect(res.body.keys.publicKey).toMatch(/^pk_test_/);
      expect(res.body.keys.secretKey).toMatch(/^sk_test_/);

      const row = db.prepare('SELECT merchant_id, pi_username FROM pi_identities WHERE pi_uid=?').get('uid-alice') as { pi_username: string };
      expect(row.pi_username).toBe('alice');
    });

    it('returning Pi user signs in (200) to the same merchant without re-issuing keys', async () => {
      useProduction();
      stubAppStudio(200, { sessionToken: 's', user: { uid: 'uid-bob', username: 'bob' } });
      const first = await request(app).post('/v1/auth/signin').send({ accessToken: 'tok-1' });
      expect(first.status).toBe(200);

      const second = await request(app).post('/v1/auth/signin').send({ accessToken: 'tok-2' });
      expect(second.status).toBe(200);
      expect(second.body.isNewMerchant).toBe(false);
      expect(second.body.keys).toBeUndefined();
      expect(second.body.merchant.id).toBe(first.body.merchant.id);
      expect(second.body.sessionToken).toMatch(/^ppsg_/);

      const keys = await request(app).get('/v1/dashboard/keys').set('Authorization', `Bearer ${second.body.sessionToken}`);
      expect(keys.status).toBe(200);
      expect(keys.body.keys.length).toBe(2);

      // Previous session was invalidated (one active session per Pi user)
      const old = await request(app).get('/v1/dashboard/me').set('Authorization', `Bearer ${first.body.sessionToken}`);
      expect(old.status).toBe(401);
    });

    it('matches returning user by uid even when the Pi username changed', async () => {
      useProduction();
      stubAppStudio(200, { sessionToken: 's', user: { uid: 'uid-carol', username: 'carol' } });
      const first = await request(app).post('/v1/auth/signin').send({ accessToken: 'tok-1' });
      stubAppStudio(200, { sessionToken: 's', user: { uid: 'uid-carol', username: 'carol_renamed' } });
      const second = await request(app).post('/v1/auth/signin').send({ accessToken: 'tok-2' });
      expect(second.status).toBe(200);
      expect(second.body.merchant.id).toBe(first.body.merchant.id);
    });

    it('ignores browser-supplied uid/username/user in the request body (no impersonation)', async () => {
      useProduction();
      stubAppStudio(200, { sessionToken: 's', user: { uid: 'uid-victim', username: 'victim' } });
      const victim = await request(app).post('/v1/auth/signin').send({ accessToken: 'victim-token' });
      expect(victim.status).toBe(200);

      stubAppStudio(200, { sessionToken: 's', user: { uid: 'uid-attacker', username: 'attacker' } });
      const spoof = await request(app).post('/v1/auth/signin').send({
        accessToken: 'attacker-token',
        uid: 'uid-victim',
        username: 'victim',
        user: { uid: 'uid-victim', username: 'victim' },
        piUid: 'uid-victim',
      });
      expect(spoof.status).toBe(200);
      expect(spoof.body.session.piUid).toBe('uid-attacker');
      expect(spoof.body.session.piUsername).toBe('attacker');
      expect(spoof.body.merchant.id).not.toBe(victim.body.merchant.id);
      expect(spoof.body.merchant.piPayeeUsername).toBe('attacker');

      const me = await request(app).get('/v1/dashboard/me').set('Authorization', `Bearer ${spoof.body.sessionToken}`);
      expect(me.body.merchant.id).toBe(spoof.body.merchant.id);
      expect(me.body.piUsername).toBe('attacker');
    });

    it.each([
      [401, { error: 'invalid' }],
      [500, { user: { uid: 'x', username: 'y' } }],
      [200, { sessionToken: 's', user: { username: 'nouser' } }],
      [200, { sessionToken: 's', user: { uid: 'nouid' } }],
      [200, { sessionToken: 's' }],
      [200, 'not-json'],
    ])('fails closed with 401 when App Studio responds %s / %j', async (status, body) => {
      useProduction();
      stubAppStudio(status as number, body);
      const res = await request(app).post('/v1/auth/signin').send({ accessToken: 'bad-token' });
      expect(res.status).toBe(401);
      expect(res.headers['set-cookie']).toBeUndefined();
      const count = db.prepare('SELECT COUNT(*) AS n FROM merchants').get() as { n: number };
      expect(count.n).toBe(0);
    });

    it('fails closed with 401 when the App Studio exchange throws', async () => {
      useProduction();
      fetchMock.mockRejectedValue(new Error('network down'));
      const res = await request(app).post('/v1/auth/signin').send({ accessToken: 'tok' });
      expect(res.status).toBe(401);
    });

    it('rejects mock_ tokens in production without calling App Studio', async () => {
      useProduction();
      const res = await request(app).post('/v1/auth/signin').send({ accessToken: 'mock_attacker' });
      expect(res.status).toBe(401);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('rejects a missing accessToken with 422', async () => {
      const res = await request(app).post('/v1/auth/signin').send({ uid: 'x', username: 'y' });
      expect(res.status).toBe(422);
    });
  });

  describe('Session cookie', () => {
    it('sets pipeg_session with HttpOnly, Secure, SameSite=None, Path=/ and accepts cookie-authenticated requests', async () => {
      const res = await request(app).post('/v1/auth/signin').send({ accessToken: 'mock_cookieuser' });
      expect(res.status).toBe(200);
      const cookies = res.headers['set-cookie'] as unknown as string[];
      const cookie = cookies.find(c => c.startsWith('pipeg_session='))!;
      expect(cookie).toBeDefined();
      expect(cookie).toContain(`pipeg_session=${res.body.sessionToken}`);
      expect(cookie).toMatch(/HttpOnly/i);
      expect(cookie).toMatch(/Secure/i);
      expect(cookie).toMatch(/SameSite=None/i);
      expect(cookie).toMatch(/Path=\//i);

      const cookieHeader = cookie.split(';')[0]!;
      const me = await request(app).get('/v1/dashboard/me').set('Cookie', cookieHeader);
      expect(me.status).toBe(200);
      expect(me.body.piUsername).toBe('cookieuser');

      const keys = await request(app).get('/v1/dashboard/keys').set('Cookie', cookieHeader);
      expect(keys.status).toBe(200);

      const anon = await request(app).get('/v1/dashboard/me');
      expect(anon.status).toBe(401);
      const forged = await request(app).get('/v1/dashboard/me').set('Cookie', 'pipeg_session=ppsg_forged');
      expect(forged.status).toBe(401);
    });

    it('clears the cookie and invalidates the session on logout', async () => {
      const res = await request(app).post('/v1/auth/signin').send({ accessToken: 'mock_logoutuser' });
      const cookieHeader = (res.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;

      const out = await request(app).post('/v1/auth/logout').set('Cookie', cookieHeader);
      expect(out.status).toBe(200);
      const cleared = (out.headers['set-cookie'] as unknown as string[]).find(c => c.startsWith('pipeg_session='))!;
      expect(cleared).toMatch(/Max-Age=0/);
      expect(cleared).toMatch(/HttpOnly/i);
      expect(cleared).toMatch(/SameSite=None/i);

      const me = await request(app).get('/v1/dashboard/me').set('Cookie', cookieHeader);
      expect(me.status).toBe(401);
    });
  });

  describe('Security headers & CSP', () => {
    it('sends the exact CSP and no X-Frame-Options on API, legal, and 404 responses', async () => {
      expect(CONTENT_SECURITY_POLICY).toBe(EXPECTED_CSP);
      for (const path of ['/health', '/terms', '/privacy', '/v1/does-not-exist']) {
        const res = await request(app).get(path);
        expect(res.headers['x-frame-options']).toBeUndefined();
        expect(res.headers['content-security-policy']).toBe(EXPECTED_CSP);
      }
      const csp = EXPECTED_CSP;
      expect(csp).toContain("script-src 'self' https://sdk.minepi.com");
      const connect = csp.split(';').map(s => s.trim()).find(s => s.startsWith('connect-src'))!;
      expect(connect).toBe("connect-src 'self' https://socialchain.app");
      expect(connect).not.toContain('*');
      // The App Studio backend origin must never be a browser connect-src target
      // (the server exchanges the token). Pi App Studio's preview iframe is hosted on
      // *.piappengine.com, so that origin family is allowed only as a frame ancestor.
      expect(connect).not.toContain('appstudio');
      expect(connect).not.toContain('piappengine');
      const ancestors = csp.split(';').map(s => s.trim()).find(s => s.startsWith('frame-ancestors'))!;
      expect(ancestors).toBe("frame-ancestors 'self' https://*.pinet.com https://*.minepi.com https://*.piappengine.com https://*.staging.piappengine.com");
      expect(ancestors.split(' ')).not.toContain('*');
      expect(csp.split(';').map(s => s.trim()).find(s => s.startsWith('script-src'))).not.toContain('unsafe-inline');
    });
  });
});
