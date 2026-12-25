/**
 * PegPay PiRC2 Smart-Contract Subscriptions — Express + Worker Parity & Guardrails Tests
 */
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import request from 'supertest';
import { v4 as uuidv4 } from 'uuid';
import { createApp } from '../../src/api/app';
import { getDb, resetDb, nowMs } from '../../src/db';
import { createSession } from '../../src/auth/session-store';
import { SESSION_COOKIE_NAME } from '../../src/auth/cookies';
import {
  DEFAULT_PIRC2_TESTNET_CONTRACT,
  PIRC2_TESTNET_BADGE,
  Pirc2Error,
  resolvePirc2Config,
  validateApprovePeriods,
  validatePlanInput,
} from '../../src/pirc2/service';

const BIOMETRICS_TIP =
  'Tip: Turn on Face ID or Fingerprint in Pi Wallet → Settings for one-tap approval without typing your passphrase.';

const VALID_CUSTOM_CONTRACT = 'CCUSTOMTESTNETSUBSCRIPTIONCONTRACTV2AAAAAAAAAAAAAAAAAAAA';
const VALID_MAINNET_CONTRACT = 'CMAINNETPIRC2SUBSCRIPTIONCONTRACTV2AAAAAAAAAAAAAAAAAAAAA';

let app: ReturnType<typeof createApp>;

function seedMerchantAndCookie() {
  const db = getDb();
  const merchantId = uuidv4();
  const now = nowMs();
  db.prepare(
    `INSERT INTO merchants (id, name, pi_payee_username, status, created_at, updated_at)
     VALUES (?, ?, ?, 'active', ?, ?)`,
  ).run(merchantId, 'Test Pi Merchant', 'testmerchant', now, now);

  const session = createSession(`pi-uid-${merchantId.slice(0, 6)}`, 'testmerchant', merchantId, 'pro');
  return { merchantId, cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(`ppsg_${session.id}`)}` };
}

beforeEach(() => {
  process.env['NODE_ENV'] = 'test';
  resetDb();
  app = createApp();
});

afterAll(() => {
  resetDb();
});

describe('PiRC2 Testnet v1 Safety Guard (allowlist/denylist)', () => {
  it('defaults safely to Pi Testnet v1 with swappable contract badge', () => {
    const cfg = resolvePirc2Config({});
    expect(cfg.networkPassphrase).toBe('Pi Testnet');
    expect(cfg.contractAddress).toBe(DEFAULT_PIRC2_TESTNET_CONTRACT);
    expect(cfg.isTestnet).toBe(true);
    expect(cfg.allowMainnet).toBe(false);
    expect(cfg.nonCustodial).toBe(true);
    expect(cfg.badge).toBe(PIRC2_TESTNET_BADGE);
    expect(cfg.periodLimits.monthly.maxApprovePeriods).toBe(5);
    expect(cfg.periodLimits.weekly.maxApprovePeriods).toBe(25);
    expect(cfg.periodLimits.daily.maxApprovePeriods).toBe(180);
  });

  it('blocks Mainnet passphrases by default (fail-closed)', () => {
    for (const passphrase of ['Pi Network', 'Public Global Stellar Network ; September 2015']) {
      try {
        resolvePirc2Config({ PIRC2_NETWORK_PASSPHRASE: passphrase });
        throw new Error('Expected Mainnet passphrase to throw');
      } catch (err) {
        expect(err).toBeInstanceOf(Pirc2Error);
        expect((err as Pirc2Error).code).toBe('PIRC2_MAINNET_BLOCKED');
        expect((err as Pirc2Error).statusCode).toBe(403);
      }
    }
  });

  it('blocks unknown passphrases not on the Testnet allowlist', () => {
    expect(() => resolvePirc2Config({ PIRC2_NETWORK_PASSPHRASE: 'Some Random Network' })).toThrow(
      /not on the PiRC2 Testnet allowlist/,
    );
  });

  it('blocks malformed or non-allowlisted contract addresses on Testnet', () => {
    expect(() =>
      resolvePirc2Config({ PIRC2_SUBSCRIPTION_CONTRACT_ADDRESS: 'not-a-contract' }),
    ).toThrow(/valid 56-character Soroban contract ID/);

    expect(() =>
      resolvePirc2Config({ PIRC2_SUBSCRIPTION_CONTRACT_ADDRESS: VALID_CUSTOM_CONTRACT }),
    ).toThrow(/not on the Testnet allowlist/);
  });

  it('allows custom Testnet contract when explicitly allowlisted and blocks denylisted contracts', () => {
    const ok = resolvePirc2Config({
      PIRC2_SUBSCRIPTION_CONTRACT_ADDRESS: VALID_CUSTOM_CONTRACT,
      PIRC2_ALLOWED_CONTRACTS: VALID_CUSTOM_CONTRACT,
    });
    expect(ok.contractAddress).toBe(VALID_CUSTOM_CONTRACT);

    expect(() =>
      resolvePirc2Config({
        PIRC2_SUBSCRIPTION_CONTRACT_ADDRESS: VALID_CUSTOM_CONTRACT,
        PIRC2_ALLOWED_CONTRACTS: VALID_CUSTOM_CONTRACT,
        PIRC2_BLOCKED_CONTRACTS: VALID_CUSTOM_CONTRACT,
      }),
    ).toThrow(/blocked denylist/);
  });

  it('permits Mainnet swap only when PIRC2_ALLOW_MAINNET=true is explicitly set', () => {
    const cfg = resolvePirc2Config({
      PIRC2_ALLOW_MAINNET: 'true',
      PIRC2_NETWORK_PASSPHRASE: 'Pi Network',
      PIRC2_SUBSCRIPTION_CONTRACT_ADDRESS: VALID_MAINNET_CONTRACT,
    });
    expect(cfg.allowMainnet).toBe(true);
    expect(cfg.isTestnet).toBe(false);
    expect(cfg.contractAddress).toBe(VALID_MAINNET_CONTRACT);
    expect(cfg.networkPassphrase).toBe('Pi Network');
  });
});

describe('PiRC2 180-day approve_periods cap & plan input validation', () => {
  it('enforces monthly <= 5, weekly <= 25, daily <= 180', () => {
    expect(validateApprovePeriods('monthly', 5)).toBe(5);
    expect(validateApprovePeriods('weekly', 25)).toBe(25);
    expect(validateApprovePeriods('daily', 180)).toBe(180);

    expect(() => validateApprovePeriods('monthly', 6)).toThrow(/cannot exceed 5 periods/);
    expect(() => validateApprovePeriods('weekly', 26)).toThrow(/cannot exceed 25 periods/);
    expect(() => validateApprovePeriods('daily', 181)).toThrow(/cannot exceed 180 periods/);
    expect(() => validateApprovePeriods('monthly', 0)).toThrow(/positive whole number/);
  });

  it('rejects invalid piAmount, billingPeriod, and trialDays', () => {
    expect(() =>
      validatePlanInput({ name: 'Bad', piAmount: 0, billingPeriod: 'monthly', approvePeriods: 1 }),
    ).toThrow(/greater than 0 Pi/);
    expect(() =>
      validatePlanInput({ name: 'Bad', piAmount: 10, billingPeriod: 'yearly', approvePeriods: 1 }),
    ).toThrow(/daily, weekly, monthly/);
    expect(() =>
      validatePlanInput({ name: 'Bad', piAmount: 10, billingPeriod: 'monthly', trialDays: 31, approvePeriods: 1 }),
    ).toThrow(/between 0 and 30/);
  });
});

describe('PiRC2 Express API & Zero-DDL Migration Safety', () => {
  it('serves GET /v1/pirc2/config without auth', async () => {
    const res = await request(app).get('/v1/pirc2/config').expect(200);
    expect(res.body.config.badge).toBe(PIRC2_TESTNET_BADGE);
    expect(res.body.config.nonCustodial).toBe(true);
  });

  it('supports full merchant plan CRUD + public lookup + subscribe, extend, and cancel lifecycle', async () => {
    const { cookie } = seedMerchantAndCookie();

    // Unauthenticated create rejected
    await request(app)
      .post('/v1/pirc2/plans')
      .send({ name: 'No Auth', piAmount: 5, billingPeriod: 'monthly', approvePeriods: 2 })
      .expect(401);

    // Over-cap approvePeriods rejected with 400
    const bad = await request(app)
      .post('/v1/pirc2/plans')
      .set('Cookie', cookie)
      .send({ name: 'Over Cap', piAmount: 5, billingPeriod: 'monthly', approvePeriods: 6 })
      .expect(400);
    expect(bad.body.error.code).toBe('APPROVE_PERIODS_EXCEEDS_CAP');

    // Create valid monthly plan
    const created = await request(app)
      .post('/v1/pirc2/plans')
      .set('Cookie', cookie)
      .send({
        name: 'Pioneer Club',
        description: 'Monthly supporter perks',
        piAmount: 12.5,
        billingPeriod: 'monthly',
        trialDays: 7,
        approvePeriods: 3,
      })
      .expect(201);

    const plan = created.body.plan;
    expect(plan.slug).toMatch(/^pioneer-club-[a-f0-9]{6}$/);
    expect(plan.sharePath).toBe(`/subscribe/${plan.slug}`);
    expect(plan.piAmount).toBe(12.5);

    // Public plan lookup succeeds
    const pub = await request(app).get(`/v1/public/pirc2/plans/${plan.slug}`).expect(200);
    expect(pub.body.plan.merchantName).toBe('Test Pi Merchant');
    expect(pub.body.config.badge).toBe(PIRC2_TESTNET_BADGE);

    // Missing slug returns 404
    await request(app).get('/v1/public/pirc2/plans/nonexistent-plan').expect(404);

    // Record on-chain subscription
    const subRes = await request(app)
      .post('/v1/public/pirc2/subscriptions')
      .set('Cookie', cookie)
      .send({
        planSlug: plan.slug,
        subscriberPiUid: 'spoofed-uid',
        subscriberUsername: 'spoofed-name',
        onchainSubscriptionId: 'onchain-sub-001',
        txId: 'tx-sub-001',
        approvedPeriods: 3,
      })
      .expect(201);
    expect(subRes.body.subscription.subscriberPiUid).not.toBe('spoofed-uid');
    expect(subRes.body.subscription.subscriberUsername).toBe('testmerchant');
    const subId = subRes.body.subscription.id;
    expect(subRes.body.subscription.status).toBe('active');
    expect(subRes.body.subscription.approvedPeriods).toBe(3);

    // Merchant list shows subscriberCount = 1
    const listRes = await request(app).get('/v1/pirc2/plans').set('Cookie', cookie).expect(200);
    expect(listRes.body.plans[0].subscriberCount).toBe(1);

    // Extend within cap (3 + 2 = 5 <= 5) succeeds
    const extOk = await request(app)
      .post(`/v1/public/pirc2/subscriptions/${subId}/extend`)
      .set('Cookie', cookie)
      .send({ subscriberPiUid: 'spoofed-uid', additionalPeriods: 2, txId: 'tx-ext-001' })
      .expect(200);
    expect(extOk.body.subscription.approvedPeriods).toBe(5);

    // Extending further (5 + 1 = 6 > 5) rejected with 400
    const extOver = await request(app)
      .post(`/v1/public/pirc2/subscriptions/${subId}/extend`)
      .set('Cookie', cookie)
      .send({ additionalPeriods: 1 })
      .expect(400);
    expect(extOver.body.error.code).toBe('APPROVE_PERIODS_EXCEEDS_CAP');

    // Cancel subscription
    const cancelRes = await request(app)
      .post(`/v1/public/pirc2/subscriptions/${subId}/cancel`)
      .set('Cookie', cookie)
      .send({ txId: 'tx-cancel-001' })
      .expect(200);
    expect(cancelRes.body.subscription.status).toBe('cancelled');
    expect(cancelRes.body.subscription.cancelledAt).toBeGreaterThan(0);

    // Deactivate plan -> public lookup returns 404
    await request(app)
      .patch(`/v1/pirc2/plans/${plan.id}`)
      .set('Cookie', cookie)
      .send({ active: false })
      .expect(200);
    await request(app).get(`/v1/public/pirc2/plans/${plan.slug}`).expect(404);
  });

  it('fails closed with 503 PIRC2_MIGRATION_PENDING and executes ZERO runtime DDL when tables are unapplied', async () => {
    const db = getDb();
    db.exec('DROP TABLE IF EXISTS pirc2_subscriptions; DROP TABLE IF EXISTS pirc2_plans;');

    const res = await request(app).get('/v1/public/pirc2/plans/any-slug').expect(503);
    expect(res.body.error.code).toBe('PIRC2_MIGRATION_PENDING');

    // Confirm zero runtime DDL occurred
    const tableCheck = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('pirc2_plans', 'pirc2_subscriptions')")
      .all();
    expect(tableCheck).toHaveLength(0);
  });

  it('migration 006_pirc2_subscriptions.sql is idempotent and matches schema', () => {
    const sql = fs.readFileSync(
      path.resolve(__dirname, '../../cloudflare/migrations/006_pirc2_subscriptions.sql'),
      'utf8',
    );
    const db = getDb();
    db.exec('DROP TABLE IF EXISTS pirc2_subscriptions; DROP TABLE IF EXISTS pirc2_plans;');
    db.exec(sql);
    db.exec(sql);
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('pirc2_plans', 'pirc2_subscriptions') ORDER BY name")
      .all() as Array<{ name: string }>;
    expect(tables.map((t) => t.name)).toEqual(['pirc2_plans', 'pirc2_subscriptions']);
  });

  it('includes the exact one-time checkout biometrics tip on Express GET /checkout', async () => {
    const res = await request(app).get('/checkout').expect(200);
    expect(res.text).toContain(BIOMETRICS_TIP);
  });
});

describe('PiRC2 Cloudflare Worker Parity', () => {
  it('verifies Worker /v1/pirc2/config, /checkout biometrics tip, /subscribe/nonexistent 404 + noindex, and zero-DDL 503', () => {
    const workerUrl = path.resolve(__dirname, '../../cloudflare/worker.js');
    const script = `
      import worker from ${JSON.stringify('file://' + workerUrl)};
      const unmigratedEnv = {
        DB: {
          prepare(sql) {
            return {
              bind() { return this; },
              async first() {
                if (/pirc2_/i.test(sql)) throw new Error('D1_ERROR: no such table: pirc2_plans');
                return null;
              },
              async all() {
                if (/pirc2_/i.test(sql)) throw new Error('D1_ERROR: no such table: pirc2_plans');
                return { results: [] };
              },
              async run() {
                if (/pirc2_/i.test(sql)) throw new Error('D1_ERROR: no such table: pirc2_plans');
                return { success: true };
              },
            };
          },
        },
      };

      const cfgRes = await worker.fetch(new Request('https://pi-gateway-app.pages.dev/v1/pirc2/config'), unmigratedEnv);
      const cfgJson = await cfgRes.json();

      const pendingRes = await worker.fetch(new Request('https://pi-gateway-app.pages.dev/v1/public/pirc2/plans/test-plan'), unmigratedEnv);
      const pendingJson = await pendingRes.json();

      const sub404 = await worker.fetch(new Request('https://pi-gateway-app.pages.dev/subscribe/nonexistent'), unmigratedEnv);
      const sub404Html = await sub404.text();

      const chkRes = await worker.fetch(new Request('https://pi-gateway-app.pages.dev/checkout'), unmigratedEnv);
      const chkHtml = await chkRes.text();

      console.log(JSON.stringify({
        cfgStatus: cfgRes.status,
        cfgBadge: cfgJson.config.badge,
        cfgNonCustodial: cfgJson.config.nonCustodial,
        pendingStatus: pendingRes.status,
        pendingCode: pendingJson.error.code,
        sub404Status: sub404.status,
        sub404RobotsHeader: sub404.headers.get('X-Robots-Tag'),
        sub404HasNoIndex: sub404Html.includes('noindex, nofollow'),
        sub404HasCanonical: sub404Html.includes('rel="canonical"'),
        chkStatus: chkRes.status,
        chkHasTip: chkHtml.includes(${JSON.stringify(BIOMETRICS_TIP)}),
      }));
    `;

    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
      cwd: path.resolve(__dirname, '../..'),
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const res = JSON.parse(out.trim());
    expect(res.cfgStatus).toBe(200);
    expect(res.cfgBadge).toBe(PIRC2_TESTNET_BADGE);
    expect(res.cfgNonCustodial).toBe(true);
    expect(res.pendingStatus).toBe(503);
    expect(res.pendingCode).toBe('PIRC2_MIGRATION_PENDING');
    expect(res.sub404Status).toBe(404);
    expect(res.sub404RobotsHeader).toBe('noindex, nofollow');
    expect(res.sub404HasNoIndex).toBe(true);
    expect(res.sub404HasCanonical).toBe(false);
    expect(res.chkStatus).toBe(200);
    expect(res.chkHasTip).toBe(true);
  });
});


describe('PiRC2 subscriber auth & ownership (Express)', () => {
  it('rejects unauthenticated subscribe, cancel, and extend with 401, including missing-UID cancel/extend', async () => {
    const { cookie } = seedMerchantAndCookie();
    const created = await request(app)
      .post('/v1/pirc2/plans')
      .set('Cookie', cookie)
      .send({ name: 'Auth Plan', piAmount: 4, billingPeriod: 'monthly', approvePeriods: 2 })
      .expect(201);
    const slug = created.body.plan.slug;

    await request(app)
      .post('/v1/public/pirc2/subscriptions')
      .send({ planSlug: slug, subscriberPiUid: 'attacker', onchainSubscriptionId: 'onchain-x' })
      .expect(401);

    const sub = await request(app)
      .post('/v1/public/pirc2/subscriptions')
      .set('Cookie', cookie)
      .send({ planSlug: slug, onchainSubscriptionId: 'onchain-x', approvedPeriods: 2 })
      .expect(201);

    await request(app)
      .post(`/v1/public/pirc2/subscriptions/${sub.body.subscription.id}/cancel`)
      .send({})
      .expect(401);
    await request(app)
      .post(`/v1/public/pirc2/subscriptions/${sub.body.subscription.id}/extend`)
      .send({ additionalPeriods: 1 })
      .expect(401);
  });

  it('ignores spoofed body subscriberPiUid and stores the server-verified session UID', async () => {
    const owner = seedMerchantAndCookie();
    const created = await request(app)
      .post('/v1/pirc2/plans')
      .set('Cookie', owner.cookie)
      .send({ name: 'Spoof Plan', piAmount: 3, billingPeriod: 'weekly', approvePeriods: 2 })
      .expect(201);
    const res = await request(app)
      .post('/v1/public/pirc2/subscriptions')
      .set('Cookie', owner.cookie)
      .send({
        planSlug: created.body.plan.slug,
        subscriberPiUid: 'victim-uid',
        subscriberUsername: 'victim',
        onchainSubscriptionId: 'onchain-spoof',
      })
      .expect(201);
    expect(res.body.subscription.subscriberPiUid).not.toBe('victim-uid');
    expect(res.body.subscription.subscriberUsername).toBe('testmerchant');
  });

  it('returns 403 when a different verified subscriber cancels or extends', async () => {
    const owner = seedMerchantAndCookie();
    const other = seedMerchantAndCookie();
    const created = await request(app)
      .post('/v1/pirc2/plans')
      .set('Cookie', owner.cookie)
      .send({ name: 'Owner Plan', piAmount: 2, billingPeriod: 'monthly', approvePeriods: 3 })
      .expect(201);
    const sub = await request(app)
      .post('/v1/public/pirc2/subscriptions')
      .set('Cookie', owner.cookie)
      .send({ planSlug: created.body.plan.slug, onchainSubscriptionId: 'onchain-owner', approvedPeriods: 2 })
      .expect(201);
    const id = sub.body.subscription.id;

    const cancel = await request(app)
      .post(`/v1/public/pirc2/subscriptions/${id}/cancel`)
      .set('Cookie', other.cookie)
      .send({ subscriberPiUid: sub.body.subscription.subscriberPiUid })
      .expect(403);
    expect(cancel.body.error.code).toBe('SUBSCRIPTION_OWNER_MISMATCH');

    const extend = await request(app)
      .post(`/v1/public/pirc2/subscriptions/${id}/extend`)
      .set('Cookie', other.cookie)
      .send({ additionalPeriods: 1, subscriberPiUid: sub.body.subscription.subscriberPiUid })
      .expect(403);
    expect(extend.body.error.code).toBe('SUBSCRIPTION_OWNER_MISMATCH');
  });

  it('returns the existing record on idempotent retry by the same subscriber and 409 for another subscriber', async () => {
    const owner = seedMerchantAndCookie();
    const other = seedMerchantAndCookie();
    const created = await request(app)
      .post('/v1/pirc2/plans')
      .set('Cookie', owner.cookie)
      .send({ name: 'Idem Plan', piAmount: 2, billingPeriod: 'daily', approvePeriods: 2 })
      .expect(201);
    const payload = { planSlug: created.body.plan.slug, onchainSubscriptionId: 'onchain-idem', approvedPeriods: 1 };
    const first = await request(app)
      .post('/v1/public/pirc2/subscriptions')
      .set('Cookie', owner.cookie)
      .send(payload)
      .expect(201);
    const retry = await request(app)
      .post('/v1/public/pirc2/subscriptions')
      .set('Cookie', owner.cookie)
      .send(payload)
      .expect(200);
    expect(retry.body.subscription.id).toBe(first.body.subscription.id);
    const count = getDb()
      .prepare('SELECT COUNT(*) AS n FROM pirc2_subscriptions WHERE onchain_subscription_id = ?')
      .get('onchain-idem') as { n: number };
    expect(count.n).toBe(1);

    const conflict = await request(app)
      .post('/v1/public/pirc2/subscriptions')
      .set('Cookie', other.cookie)
      .send(payload)
      .expect(409);
    expect(conflict.body.error.code).toBe('SUBSCRIPTION_OWNER_MISMATCH');
  });

  it('accepts a piAccessToken verified via injected /v2/me and ignores spoofed body UID', async () => {
    const { setPirc2PiMeVerifier } = await import('../../src/pirc2/service');
    setPirc2PiMeVerifier(async (token) => {
      if (token === 'good-pi-token') return { uid: 'verified-pi-uid', username: 'verifieduser' };
      return null;
    });
    try {
      const owner = seedMerchantAndCookie();
      const created = await request(app)
        .post('/v1/pirc2/plans')
        .set('Cookie', owner.cookie)
        .send({ name: 'Token Plan', piAmount: 1, billingPeriod: 'monthly', approvePeriods: 1 })
        .expect(201);
      const bad = await request(app)
        .post('/v1/public/pirc2/subscriptions')
        .send({ planSlug: created.body.plan.slug, piAccessToken: 'bad-token', onchainSubscriptionId: 'onchain-tok' })
        .expect(401);
      expect(bad.body.error.code).toBe('UNAUTHORIZED');

      const ok = await request(app)
        .post('/v1/public/pirc2/subscriptions')
        .send({
          planSlug: created.body.plan.slug,
          piAccessToken: 'good-pi-token',
          subscriberPiUid: 'spoofed',
          subscriberUsername: 'spoofed',
          onchainSubscriptionId: 'onchain-tok',
        })
        .expect(201);
      expect(ok.body.subscription.subscriberPiUid).toBe('verified-pi-uid');
      expect(ok.body.subscription.subscriberUsername).toBe('verifieduser');
    } finally {
      setPirc2PiMeVerifier(null);
    }
  });
});

describe('PiRC2 Cloudflare Worker subscriber auth & ownership', () => {
  it('enforces verified identity, ignores spoofed UIDs, blocks cross-subscriber mutations, and is idempotent', () => {
    const workerUrl = path.resolve(__dirname, '../../cloudflare/worker.js');
    const mig = path.resolve(__dirname, '../../cloudflare/migrations/006_pirc2_subscriptions.sql');
    const schema = path.resolve(__dirname, '../../src/db/schema.sql');
    const script = `
      import { createRequire } from 'module';
      import fs from 'fs';
      const require = createRequire(import.meta.url);
      const Database = require('better-sqlite3');
      const worker = (await import(${JSON.stringify('file://' + workerUrl)})).default;
      const db = new Database(':memory:');
      db.exec(fs.readFileSync(${JSON.stringify(schema)}, 'utf8'));
      db.exec(fs.readFileSync(${JSON.stringify(mig)}, 'utf8'));
      db.exec("CREATE TABLE IF NOT EXISTS pi_sessions (id TEXT PRIMARY KEY, token TEXT, pi_uid TEXT, pi_username TEXT, merchant_id TEXT, tier TEXT, created_at INTEGER, expires_at INTEGER)");
      const now = Date.now();
      db.prepare("INSERT INTO merchants (id, name, pi_payee_username, status, created_at, updated_at) VALUES ('m1','M','merchant','active',?,?)").run(now, now);
      db.prepare(\`INSERT INTO pirc2_plans (id, merchant_id, slug, name, description, pi_amount, billing_period, trial_days, approve_periods, contract_address, network_passphrase, active, created_at, updated_at)
        VALUES ('p1','m1','worker-plan','Worker Plan','',5,'monthly',0,3,'CPIRC2TESTNETSUBSCRIPTIONCONTRACTV2AAAAAAAAAAAAAAAAAAAAA','Pi Testnet',1,?,?)\`).run(now, now);
      db.prepare("INSERT INTO pi_sessions (id, token, pi_uid, pi_username, merchant_id, tier, created_at, expires_at) VALUES ('s1','ppsg_owner','uid-owner','owner',null,'free',?,?)").run(now, now + 86400000);
      db.prepare("INSERT INTO pi_sessions (id, token, pi_uid, pi_username, merchant_id, tier, created_at, expires_at) VALUES ('s2','ppsg_other','uid-other','other',null,'free',?,?)").run(now, now + 86400000);

      const env = {
        DB: {
          prepare(sql) {
            const stmt = db.prepare(sql);
            let args = [];
            const api = {
              bind(...a) { args = a; return api; },
              async first() { return stmt.get(...args) ?? null; },
              async all() { return { results: stmt.all(...args) }; },
              async run() { const info = stmt.run(...args); return { success: true, meta: info }; },
            };
            return api;
          },
        },
        PIRC2_PI_ME_VERIFIER: async (token) => token === 'good-pi-token' ? { uid: 'uid-token', username: 'tokenuser' } : null,
      };

      const post = (url, body, headers = {}) => worker.fetch(new Request('https://pi-gateway-app.pages.dev' + url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
      }), env);

      const unauth = await post('/v1/public/pirc2/subscriptions', { planSlug: 'worker-plan', subscriberPiUid: 'attacker', onchainSubscriptionId: 'oc-1' });
      const created = await post('/v1/public/pirc2/subscriptions', { planSlug: 'worker-plan', subscriberPiUid: 'spoof', subscriberUsername: 'spoof', onchainSubscriptionId: 'oc-1', approvedPeriods: 2 }, { Authorization: 'Bearer ppsg_owner' });
      const createdJson = await created.json();
      const id = createdJson.subscription.id;
      const retry = await post('/v1/public/pirc2/subscriptions', { planSlug: 'worker-plan', onchainSubscriptionId: 'oc-1' }, { Authorization: 'Bearer ppsg_owner' });
      const retryJson = await retry.json();
      const conflict = await post('/v1/public/pirc2/subscriptions', { planSlug: 'worker-plan', onchainSubscriptionId: 'oc-1' }, { Authorization: 'Bearer ppsg_other' });
      const missingCancel = await post('/v1/public/pirc2/subscriptions/' + id + '/cancel', {});
      const missingExtend = await post('/v1/public/pirc2/subscriptions/' + id + '/extend', { additionalPeriods: 1 });
      const crossCancel = await post('/v1/public/pirc2/subscriptions/' + id + '/cancel', { subscriberPiUid: 'uid-owner' }, { Authorization: 'Bearer ppsg_other' });
      const crossExtend = await post('/v1/public/pirc2/subscriptions/' + id + '/extend', { additionalPeriods: 1, subscriberPiUid: 'uid-owner' }, { Authorization: 'Bearer ppsg_other' });
      const tokenCreate = await post('/v1/public/pirc2/subscriptions', { planSlug: 'worker-plan', piAccessToken: 'good-pi-token', subscriberPiUid: 'spoof', onchainSubscriptionId: 'oc-token' });
      const tokenJson = await tokenCreate.json();
      const badToken = await post('/v1/public/pirc2/subscriptions', { planSlug: 'worker-plan', piAccessToken: 'bad', onchainSubscriptionId: 'oc-bad' });
      const count = db.prepare("SELECT COUNT(*) AS n FROM pirc2_subscriptions WHERE onchain_subscription_id = 'oc-1'").get().n;
      console.log(JSON.stringify({
        unauth: unauth.status,
        created: created.status,
        storedUid: createdJson.subscription.subscriberPiUid,
        storedName: createdJson.subscription.subscriberUsername,
        retry: retry.status,
        retryId: retryJson.subscription.id,
        firstId: id,
        conflict: conflict.status,
        missingCancel: missingCancel.status,
        missingExtend: missingExtend.status,
        crossCancel: crossCancel.status,
        crossExtend: crossExtend.status,
        tokenCreate: tokenCreate.status,
        tokenUid: tokenJson.subscription && tokenJson.subscription.subscriberPiUid,
        badToken: badToken.status,
        count,
      }));
    `;
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
      cwd: path.resolve(__dirname, '../..'),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const res = JSON.parse(out.trim().split('\n').pop() as string);
    expect(res.unauth).toBe(401);
    expect(res.created).toBe(201);
    expect(res.storedUid).toBe('uid-owner');
    expect(res.storedName).toBe('owner');
    expect(res.retry).toBe(200);
    expect(res.retryId).toBe(res.firstId);
    expect(res.conflict).toBe(409);
    expect(res.missingCancel).toBe(401);
    expect(res.missingExtend).toBe(401);
    expect(res.crossCancel).toBe(403);
    expect(res.crossExtend).toBe(403);
    expect(res.tokenCreate).toBe(201);
    expect(res.tokenUid).toBe('uid-token');
    expect(res.badToken).toBe(401);
    expect(res.count).toBe(1);
  });
});
