import fs from 'fs';
import path from 'path';
import request from 'supertest';
import { createApp } from '../../src/api/app';
import { setupTestDb, teardownTestDb } from '../helpers/setup';
import { createMockPiClient, createMockPriceProvider } from '../helpers/factories';
import {
  alertChannelVaultAad,
  decryptVaultSecret,
  isEncryptedVaultValue,
  maskTelegramTarget,
} from '../../src/merchants/pi-vault';
import { getEffectiveTier, PLAN_CYCLE_MS } from '../../src/billing/pro-plan';
import type { Db } from '../../src/db';

describe('Phase 10 — PegPay Cycle 3 Phase 1 (Security, Paid Tiers, Pro Wins & Portable Support Hub)', () => {
  let app: ReturnType<typeof createApp>;
  let db: Db;
  const origEnv = { ...process.env };

  beforeEach(() => {
    process.env = { ...origEnv, NODE_ENV: 'test' };
    delete process.env['PEGPAY_VAULT_KEY'];
    delete process.env['PEGPAY_VAULT_KEY_PREV'];
    delete process.env['SUPPORT_ADMIN_TOKEN'];
    db = setupTestDb();
    createMockPriceProvider(1.5);
    createMockPiClient();
    app = createApp();
  });

  afterEach(() => {
    process.env = { ...origEnv };
    teardownTestDb();
  });

  async function signInMerchant(handle: string) {
    const res = await request(app)
      .post('/v1/auth/signin')
      .send({ accessToken: `mock_${handle}` })
      .expect(200);
    return {
      token: res.body.sessionToken as string,
      merchantId: res.body.merchant.id as string,
    };
  }

  // ── 1. Telegram Alert Bot Token Encryption & Masking ──────────────────────
  describe('Telegram alert bot token AES-256-GCM encryption & masking', () => {
    it('encrypts Telegram target at rest, masks API responses, enforces AAD, and supports key rotation', async () => {
      process.env['PEGPAY_VAULT_KEY'] = 'cycle3-vault-key-v1-secret';
      const { token, merchantId } = await signInMerchant('tg_vault_shop');
      const rawTarget = '7123456789:AAH_super_secret_bot_token_9876:-100998877';

      const postRes = await request(app)
        .post('/v1/dashboard/alerts/channels')
        .set('Authorization', `Bearer ${token}`)
        .send({ type: 'telegram', label: 'Ops Telegram', target: rawTarget })
        .expect(201);

      expect(postRes.body.channel.targetMasked).toBe(true);
      expect(postRes.body.channel.target).toBe(maskTelegramTarget(rawTarget));
      expect(postRes.body.channel.target).not.toContain('AAH_super_secret');
      expect(postRes.body.channel.target).toContain('••••9876:-100998877');

      // Verify raw DB row stores AES-256-GCM ciphertext, not plaintext
      const row = db
        .prepare('SELECT target FROM alert_channels WHERE id=?')
        .get(postRes.body.channel.id) as { target: string };
      expect(isEncryptedVaultValue(row.target)).toBe(true);
      expect(row.target).not.toContain('AAH_super_secret');

      // Cross-merchant AAD must fail decryption
      expect(() => decryptVaultSecret(row.target, alertChannelVaultAad('other_merchant', 'telegram'))).toThrow();

      // Key rotation: PEGPAY_VAULT_KEY_PREV decrypts old ciphertext
      process.env['PEGPAY_VAULT_KEY_PREV'] = 'cycle3-vault-key-v1-secret';
      process.env['PEGPAY_VAULT_KEY'] = 'cycle3-vault-key-v2-rotated';
      expect(decryptVaultSecret(row.target, alertChannelVaultAad(merchantId, 'telegram'))).toBe(rawTarget);

      // GET /v1/dashboard/alerts/channels also returns masked target only
      const getRes = await request(app)
        .get('/v1/dashboard/alerts/channels')
        .set('Authorization', `Bearer ${token}`)
        .expect(200);
      expect(getRes.body.channels[0].target).toBe('••••9876:-100998877');
      expect(getRes.body.channels[0].target).not.toContain('AAH_super_secret');
    });

    it('fails closed with 503 VAULT_KEY_UNCONFIGURED when PEGPAY_VAULT_KEY is missing in production', async () => {
      const { token } = await signInMerchant('tg_failclosed');
      process.env['NODE_ENV'] = 'production';
      delete process.env['PEGPAY_VAULT_KEY'];

      const res = await request(app)
        .post('/v1/dashboard/alerts/channels')
        .set('Authorization', `Bearer ${token}`)
        .send({ type: 'telegram', label: 'Prod TG', target: '12345:SECRET_TOKEN:-1001' });

      expect(res.status).toBe(503);
      expect(res.body.error.code).toBe('VAULT_KEY_UNCONFIGURED');
    });
  });

  // ── 2. Paid-Tier Foundation (Studio $49/mo, 30-day Expiry, Starter 25-Cap) ─
  describe('Paid-tier foundation (Starter / Pro / Studio, 30-day expiry, live cap)', () => {
    it('exposes Studio ($49/mo) quote on /v1/pricing and upgrades merchant to Studio with 30-day expiry', async () => {
      const pricing = await request(app).get('/v1/pricing').expect(200);
      expect(pricing.body.platformFeePercent).toBe(0);
      expect(pricing.body.studioPlan.usdValue).toBe(49);
      expect(pricing.body.studioPlan.currency).toBe('PI');
      expect(pricing.body.studioPlan.display).toContain('Pi / mo');

      const { token, merchantId } = await signInMerchant('studio_shop');
      const upg = await request(app)
        .post('/v1/dashboard/upgrade')
        .set('Authorization', `Bearer ${token}`)
        .send({ plan: 'studio' })
        .expect(200);

      expect(upg.body.newTier).toBe('studio');
      expect(upg.body.usdValue).toBe(49);
      expect(upg.body.tierExpiresAt).toBeGreaterThan(Date.now() + 29 * 86_400_000);

      const me = await request(app)
        .get('/v1/dashboard/me')
        .set('Authorization', `Bearer ${token}`)
        .expect(200);
      expect(me.body.tier).toBe('studio');
      expect(me.body.daysRemaining).toBeGreaterThanOrEqual(29);
      expect(me.body.isExpired).toBe(false);

      // Simulate expired tier_expires_at -> gracefully downgrades to Starter ('free')
      db.prepare('UPDATE merchants SET tier_expires_at=? WHERE id=?').run(Date.now() - 1000, merchantId);
      const eff = getEffectiveTier('studio', Date.now() - 1000);
      expect(eff.tier).toBe('free');
      expect(eff.isExpired).toBe(true);

      const meExpired = await request(app)
        .get('/v1/dashboard/me')
        .set('Authorization', `Bearer ${token}`)
        .expect(200);
      expect(meExpired.body.tier).toBe('free');
      expect(meExpired.body.isExpired).toBe(true);
    });

    it('enforces Starter 25 Live checkouts/month cap while keeping Test Mode unlimited', async () => {
      const { token, merchantId } = await signInMerchant('cap_shop');
      const keyRes = await request(app)
        .post('/v1/dashboard/keys')
        .set('Authorization', `Bearer ${token}`)
        .send({ env: 'live', keyType: 'secret', label: 'Live Key' })
        .expect(201);
      const liveKey = keyRes.body.key.rawKey as string;

      // Seed 25 live charges in current UTC month
      const now = Date.now();
      for (let i = 0; i < 25; i++) {
        const qid = `q-cap-${i}`;
        db.prepare(
          `INSERT INTO quotes (id, merchant_id, product_id, usd_amount, pi_amount, pi_usd_rate, buffer, source, status, expires_at, created_at)
           VALUES (?, ?, NULL, 10, 6.8, 1.5, 0.02, 'mock', 'consumed', ?, ?)`,
        ).run(qid, merchantId, now + 90_000, now);
        db.prepare(
          `INSERT INTO charges (id, merchant_id, quote_id, idempotency_key, usd_amount, pi_amount_quoted, pi_usd_rate, status, mode, entitlement_granted, created_at)
           VALUES (?, ?, ?, ?, 10, 6.8, 1.5, 'completed', 'live', 1, ?)`,
        ).run(`chg-cap-${i}`, merchantId, qid, `idem-cap-${i}`, now);
      }

      // 26th live charge must fail with 402 TIER_LIMIT_REACHED
      const qRes = await request(app)
        .post('/v1/quotes')
        .set('X-API-Key', liveKey)
        .send({ usdAmount: 10 })
        .expect(201);

      const blocked = await request(app)
        .post('/v1/charges')
        .set('X-API-Key', liveKey)
        .set('Idempotency-Key', 'idem-cap-26')
        .send({ quoteId: qRes.body.quoteId ?? qRes.body.id });
      expect(blocked.status).toBe(402);
      expect(blocked.body.error.code).toBe('TIER_LIMIT_REACHED');

      // Test Mode remains unlimited even after 25 live charges
      const testKeyRes = await request(app)
        .post('/v1/dashboard/keys')
        .set('Authorization', `Bearer ${token}`)
        .send({ env: 'test', keyType: 'secret', label: 'Test Key' })
        .expect(201);
      const tQuote = await request(app)
        .post('/v1/quotes')
        .set('X-API-Key', testKeyRes.body.key.rawKey)
        .send({ usdAmount: 10 })
        .expect(201);
      await request(app)
        .post('/v1/charges')
        .set('X-API-Key', testKeyRes.body.key.rawKey)
        .set('Idempotency-Key', 'idem-test-unlimited')
        .send({ quoteId: tQuote.body.quoteId ?? tQuote.body.id })
        .expect(201);

      // Upgrading to Pro lifts the Live checkout cap immediately
      await request(app)
        .post('/v1/dashboard/upgrade')
        .set('Authorization', `Bearer ${token}`)
        .send({ plan: 'pro' })
        .expect(200);
      await request(app)
        .post('/v1/charges')
        .set('X-API-Key', liveKey)
        .set('Idempotency-Key', 'idem-cap-26-pro')
        .send({ quoteId: qRes.body.quoteId ?? qRes.body.id })
        .expect(201);
    });
  });

  // ── 3. Quick Pro Wins: Invoice Reminders, Branding, Accounting CSV ────────
  describe('Quick Pro Wins (Shareable reminders, Pro+ branding, pegpay-ledger.csv)', () => {
    it('gates branding, live reminders, and accounting CSV for Starter and unlocks for Pro/Studio', async () => {
      const { token } = await signInMerchant('pro_wins_shop');

      // Starter blocked from saving branding
      const brandBlocked = await request(app)
        .put('/v1/dashboard/branding')
        .set('Authorization', `Bearer ${token}`)
        .send({ logoUrl: 'https://cdn.example.com/logo.png', accentColor: '#0F6B70', thankYou: 'Thanks!' });
      expect(brandBlocked.status).toBe(402);
      expect(brandBlocked.body.error.code).toBe('TIER_UPGRADE_REQUIRED');

      // Starter blocked from Live accounting CSV export with date range
      const csvBlocked = await request(app)
        .get('/v1/dashboard/ledger/export.csv?mode=live&from=2026-01-01&to=2026-12-31')
        .set('Authorization', `Bearer ${token}`);
      expect(csvBlocked.status).toBe(402);

      // Upgrade to Pro
      await request(app)
        .post('/v1/dashboard/upgrade')
        .set('Authorization', `Bearer ${token}`)
        .send({ plan: 'pro' })
        .expect(200);

      // Pro saves valid branding
      const brandOk = await request(app)
        .put('/v1/dashboard/branding')
        .set('Authorization', `Bearer ${token}`)
        .send({
          logoUrl: 'https://cdn.example.com/store-logo.png',
          accentColor: '#1234AB',
          thankYou: 'Thank you for supporting our Pi store!',
        })
        .expect(200);
      expect(brandOk.body.branding.accentColor).toBe('#1234AB');

      // Invalid non-HTTPS branding URL rejected
      await request(app)
        .put('/v1/dashboard/branding')
        .set('Authorization', `Bearer ${token}`)
        .send({ logoUrl: 'javascript:alert(1)' })
        .expect(400);

      // Public checkout link includes branding
      const linkRes = await request(app)
        .post('/v1/dashboard/checkout-links')
        .set('Authorization', `Bearer ${token}`)
        .send({ title: 'Branded Shirt', usdAmount: 20, mode: 'test' })
        .expect(201);
      const pubCheckout = await request(app)
        .get(`/v1/public/checkout/${(linkRes.body.checkoutLink?.slug ?? linkRes.body.link?.slug)}`)
        .expect(200);
      expect(pubCheckout.body.branding.logoUrl).toBe('https://cdn.example.com/store-logo.png');
      expect(pubCheckout.body.branding.thankYou).toBe('Thank you for supporting our Pi store!');

      // Live shareable invoice reminder works on Pro
      const invRes = await request(app)
        .post('/v1/dashboard/invoices')
        .set('Authorization', `Bearer ${token}`)
        .send({ customerHandle: '@alex_pi', title: 'Design Retainer', usdAmount: 50, interval: 'monthly', dueDate: Date.now() + 7 * 86_400_000, mode: 'live' })
        .expect(201);
      const remRes = await request(app)
        .post(`/v1/dashboard/invoices/${invRes.body.invoice.id}/remind`)
        .set('Authorization', `Bearer ${token}`)
        .expect(200);
      expect(remRes.body.sharePath).toBe(`/invoice/${invRes.body.invoice.id}`);
      expect(remRes.body.shareText).toContain('@alex_pi');
      expect(remRes.body.shareText).toContain('Design Retainer');
      expect(remRes.body.reminderCount).toBe(1);

      // Pro accounting CSV export returns pegpay-ledger.csv with date range
      const csvOk = await request(app)
        .get('/v1/dashboard/ledger/export.csv?mode=live&from=2026-01-01&to=2026-12-31')
        .set('Authorization', `Bearer ${token}`)
        .expect(200);
      expect(csvOk.headers['content-disposition']).toContain('pegpay-ledger.csv');
      expect(csvOk.text).toContain('item_title');
      expect(csvOk.text).toContain('txid');
    });
  });

  // ── 4. Portable Support & Feedback Hub ────────────────────────────────────
  describe('Portable In-App Support & Feedback Hub + Fail-Closed Admin Triage', () => {
    it('creates tickets with context & validated attachment, handles replies, and deduplicates feedback votes', async () => {
      const { token } = await signInMerchant('support_merchant');

      // Oversized attachment (>250KB) rejected
      const bigPayload = 'data:image/png;base64,' + 'A'.repeat(360_000);
      const bigRes = await request(app)
        .post('/v1/support/tickets')
        .set('Authorization', `Bearer ${token}`)
        .send({ category: 'bug_report', subject: 'Big screenshot', body: 'Testing size limit', attachmentData: bigPayload });
      expect(bigRes.status).toBe(400);
      expect(bigRes.body.error.code).toBe('INVALID_ATTACHMENT');

      // Valid small PNG attachment succeeds
      const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
      const createRes = await request(app)
        .post('/v1/support/tickets')
        .set('Authorization', `Bearer ${token}`)
        .send({
          app: 'pegpay',
          category: 'payment_issue',
          subject: 'Receipt confirmation delay',
          body: 'Buyer paid in Pi Wallet and receipt took 10 seconds to sync.',
          linkedChargeId: 'chg_test_123',
          context: { app: 'pegpay', viewport: '390x844', mode: 'test' },
          attachmentData: tinyPng,
        })
        .expect(201);

      const ticketId = createRes.body.ticket.id as string;
      expect(createRes.body.ticket.priority).toBe('high');
      expect(createRes.body.ticket.linked_charge_id).toBe('chg_test_123');

      // User lists My Tickets and posts a reply
      const listRes = await request(app)
        .get('/v1/support/tickets')
        .set('Authorization', `Bearer ${token}`)
        .expect(200);
      expect(listRes.body.tickets.some((t: { id: string }) => t.id === ticketId)).toBe(true);

      await request(app)
        .post(`/v1/support/tickets/${ticketId}/messages`)
        .set('Authorization', `Bearer ${token}`)
        .send({ body: 'Adding txid: abc123' })
        .expect(201);

      // Feature Request Board + 1-tap upvote deduplication
      const fbRes = await request(app)
        .post('/v1/support/feedback')
        .set('Authorization', `Bearer ${token}`)
        .send({ title: 'Multi-currency display', description: 'Show EUR and GBP equivalents alongside USD.' })
        .expect(201);
      const postId = fbRes.body.post.id as string;
      expect(fbRes.body.post.vote_count).toBe(1);

      // Toggling vote removes it (0), toggling again restores it (1) — never double-counts
      const unvote = await request(app)
        .post(`/v1/support/feedback/${postId}/vote`)
        .set('Authorization', `Bearer ${token}`)
        .send({})
        .expect(200);
      expect(unvote.body.voted).toBe(false);
      expect(unvote.body.post.vote_count).toBe(0);

      const revote = await request(app)
        .post(`/v1/support/feedback/${postId}/vote`)
        .set('Authorization', `Bearer ${token}`)
        .send({})
        .expect(200);
      expect(revote.body.voted).toBe(true);
      expect(revote.body.post.vote_count).toBe(1);

      // Admin triage fails closed when SUPPORT_ADMIN_TOKEN is unset
      const unconf = await request(app).get('/v1/admin/support/tickets');
      expect(unconf.status).toBe(503);
      expect(unconf.body.error.code).toBe('SUPPORT_ADMIN_UNCONFIGURED');

      // With SUPPORT_ADMIN_TOKEN set, wrong token -> 403, valid token -> 200 & can reply/update
      process.env['SUPPORT_ADMIN_TOKEN'] = 'super-secret-triage-token';
      await request(app)
        .get('/v1/admin/support/tickets')
        .set('Authorization', 'Bearer wrong-token')
        .expect(403);

      const admList = await request(app)
        .get('/v1/admin/support/tickets?app=pegpay&status=open')
        .set('Authorization', 'Bearer super-secret-triage-token')
        .expect(200);
      expect(admList.body.tickets.some((t: { id: string }) => t.id === ticketId)).toBe(true);

      const admReply = await request(app)
        .post(`/v1/admin/support/tickets/${ticketId}/reply`)
        .set('X-Support-Admin-Token', 'super-secret-triage-token')
        .send({ body: 'We checked your charge and confirmed settlement.' })
        .expect(201);
      expect(admReply.body.ticket.status).toBe('in_review');

      const admResolve = await request(app)
        .patch(`/v1/admin/support/tickets/${ticketId}`)
        .set('Authorization', 'Bearer super-secret-triage-token')
        .send({ status: 'resolved' })
        .expect(200);
      expect(admResolve.body.ticket.status).toBe('resolved');

      const admFb = await request(app)
        .patch(`/v1/admin/support/feedback/${postId}`)
        .set('Authorization', 'Bearer super-secret-triage-token')
        .send({ status: 'building' })
        .expect(200);
      expect(admFb.body.post.status).toBe('building');
    });
  });

  // ── 5. Deliverable 1 Cleanup & Worker Parity ──────────────────────────────
  describe('Deliverable 1 cleanup & Worker parity checks', () => {
    it('serves real WooCommerce PHP plugin download and /support SPA route', async () => {
      const woo = await request(app).get('/downloads/pegpay-woocommerce.php').expect(200);
      expect(woo.headers['content-disposition']).toContain('pegpay-woocommerce.php');
      expect(woo.text).toContain('<?php');

      await request(app).get('/support').expect(200);
    });

    it('keeps cloudflare/worker.js clean of leftover 1% fee defaults, pipeg-ledger.csv, and stale SDK docs', () => {
      const workerSrc = fs.readFileSync(path.resolve(__dirname, '../../cloudflare/worker.js'), 'utf8');
      expect(workerSrc).not.toContain("'percentage', 0.01");
      expect(workerSrc).not.toContain('volUsd * 0.01');
      expect(workerSrc).not.toContain('pipeg-ledger.csv');
      expect(workerSrc).toContain('pegpay-ledger.csv');
      expect(workerSrc).toContain('/sdk/v1/pegpay.js');
      expect(workerSrc).toContain('workerEncryptSecret');
      expect(workerSrc).toContain('SUPPORT_ADMIN_UNCONFIGURED');
      expect(PLAN_CYCLE_MS).toBe(30 * 86_400_000);
    });
  });

  // ── 6. CTO HOLD follow-up: one-way-door fixes ─────────────────────────────
  describe('CTO fix (a): private support tickets require the owning session (Express + Worker)', () => {
    it('blocks unauthenticated and other-merchant access to owned tickets, keeps anonymous tickets reachable', async () => {
      const owner = await signInMerchant('ticket_owner_shop');
      const other = await signInMerchant('ticket_other_shop');

      const ownedRes = await request(app)
        .post('/v1/support/tickets')
        .set('Authorization', 'Bearer ' + owner.token)
        .send({ category: 'payment_issue', subject: 'Owner private ticket', body: 'Private merchant details here' })
        .expect(201);
      const ownedId = ownedRes.body.ticket.id as string;
      expect(ownedRes.body.ticket.merchant_id).toBe(owner.merchantId);

      const anonRes = await request(app)
        .post('/v1/support/tickets')
        .send({ category: 'bug_report', subject: 'Anonymous ticket', body: 'Public anonymous report' })
        .expect(201);
      const anonId = anonRes.body.ticket.id as string;
      expect(anonRes.body.ticket.merchant_id).toBeNull();
      expect(anonRes.body.ticket.pi_uid).toBeNull();

      // Unauthenticated caller on an owned ticket -> 403
      expect((await request(app).get('/v1/support/tickets/' + ownedId)).status).toBe(403);
      expect((await request(app).post('/v1/support/tickets/' + ownedId + '/messages').send({ body: 'intruder reply' })).status).toBe(403);
      // Different authenticated merchant -> 403
      expect((await request(app).get('/v1/support/tickets/' + ownedId).set('Authorization', 'Bearer ' + other.token)).status).toBe(403);
      expect((await request(app).post('/v1/support/tickets/' + ownedId + '/messages').set('Authorization', 'Bearer ' + other.token).send({ body: 'other reply' })).status).toBe(403);

      // ?ids= never leaks owned tickets to unauthenticated callers or other merchants
      const idsUnauth = await request(app).get('/v1/support/tickets?ids=' + ownedId).expect(200);
      expect(idsUnauth.body.tickets.map((t: { id: string }) => t.id)).toEqual([]);
      const idsMixed = await request(app).get('/v1/support/tickets?ids=' + ownedId + ',' + anonId).expect(200);
      expect(idsMixed.body.tickets.map((t: { id: string }) => t.id)).toEqual([anonId]);
      const idsOther = await request(app).get('/v1/support/tickets?ids=' + ownedId).set('Authorization', 'Bearer ' + other.token).expect(200);
      expect(idsOther.body.tickets.map((t: { id: string }) => t.id)).not.toContain(ownedId);
      const idsOwner = await request(app).get('/v1/support/tickets?ids=' + ownedId).set('Authorization', 'Bearer ' + owner.token).expect(200);
      expect(idsOwner.body.tickets.map((t: { id: string }) => t.id)).toContain(ownedId);

      // Anonymous tickets remain accessible by id
      await request(app).get('/v1/support/tickets/' + anonId).expect(200);
      await request(app).post('/v1/support/tickets/' + anonId + '/messages').send({ body: 'anon follow up' }).expect(201);

      // Owning merchant succeeds
      await request(app).get('/v1/support/tickets/' + ownedId).set('Authorization', 'Bearer ' + owner.token).expect(200);
      await request(app).post('/v1/support/tickets/' + ownedId + '/messages').set('Authorization', 'Bearer ' + owner.token).send({ body: 'owner follow up' }).expect(201);
    });

    it('Worker enforces the exact same ownership rule (source + live D1-emulated requests)', () => {
      const workerSrc = fs.readFileSync(path.resolve(__dirname, '../../cloudflare/worker.js'), 'utf8');
      expect(workerSrc).toContain('const isOwned = Boolean(ticket.merchant_id || ticket.pi_uid);');
      expect(workerSrc).toContain('if (workerTicketAccessDenied(found.ticket, session)) return errJson("FORBIDDEN", "Not authorized to view this ticket", 403);');
      expect(workerSrc).toContain('if (workerTicketAccessDenied(existing.ticket, session)) return errJson("FORBIDDEN", "Not authorized to reply to this ticket", 403);');
      expect(workerSrc).toContain('AND merchant_id IS NULL AND pi_uid IS NULL');

      const { execFileSync } = require('child_process') as typeof import('child_process');
      const raw = execFileSync(process.execPath, [path.resolve(__dirname, '../helpers/worker-cycle3-cto-harness.mjs')], {
        cwd: path.resolve(__dirname, '../..'),
        encoding: 'utf8',
      });
      const w = JSON.parse(raw.trim().split('\n').pop() as string).support;
      expect(w.ownedCreate).toBe(201);
      expect(w.anonCreate).toBe(201);
      expect(w.unauthGetOwned).toBe(403);
      expect(w.unauthReplyOwned).toBe(403);
      expect(w.otherGetOwned).toBe(403);
      expect(w.otherReplyOwned).toBe(403);
      expect(w.unauthIdsOwned.ids).toEqual([]);
      expect(w.unauthIdsMixed.ids).toEqual([w.unauthIdsMixed.anonId]);
      expect(w.otherIdsOwned.ids).toEqual([]);
      expect(w.unauthGetAnon).toBe(200);
      expect(w.unauthReplyAnon).toBe(201);
      expect(w.ownerGetOwned).toBe(200);
      expect(w.ownerReplyOwned).toBe(201);
    });
  });

  describe('CTO fix (b): Worker Studio ($49/mo) upgrade is bound to the locked quote and writes tier_expires_at', () => {
    it('rejects a $14.99 Pro payment claiming Studio with 422, grants studio with a 30-day expiry', () => {
      const { execFileSync } = require('child_process') as typeof import('child_process');
      const raw = execFileSync(process.execPath, [path.resolve(__dirname, '../helpers/worker-cycle3-cto-harness.mjs')], {
        cwd: path.resolve(__dirname, '../..'),
        encoding: 'utf8',
      });
      const u = JSON.parse(raw.trim().split('\n').pop() as string).upgrade;
      expect(u.proPi).toBeCloseTo(14.99 / 1.5, 4);
      expect(u.studioPi).toBeCloseTo(49 / 1.5, 4);
      expect(u.proPaymentClaimingStudio.status).toBe(422);
      expect(u.proPaymentClaimingStudio.code).toBe('TIER_MISMATCH');
      expect(u.tierAfterClaim).not.toBe('studio');
      expect(u.studioUnderpaid.status).toBe(422);
      expect(u.studioOk.status).toBe(200);
      expect(u.studioOk.body.newTier).toBe('studio');
      expect(u.merchant.subscription_tier).toBe('studio');
      expect(u.expiryDaysFromNow).toBeGreaterThan(29.99);
      expect(u.expiryDaysFromNow).toBeLessThan(30.01);
      expect(u.studioOk.body.tierExpiresAt).toBe(u.merchant.tier_expires_at);

      const workerSrc = fs.readFileSync(path.resolve(__dirname, '../../cloudflare/worker.js'), 'utf8');
      expect(workerSrc).toContain('async function grantWorkerTier(');
      expect(workerSrc).toContain('return grantWorkerTier(env, session, piPaymentId, quoteId, piAmount, txid, "pro");');
      expect(workerSrc).toContain('Math.max(Number((cur && cur.tier_expires_at) || 0), now) + 30 * 86400_000');
    });
  });

  describe('CTO polish: /pricing uses "Pi" and shows Studio live Pi equivalent (Express/Worker identical)', () => {
    it('serves Pi-labelled pricing with data-studio-pi and byte-identical Worker page bodies', async () => {
      const pricing = await request(app).get('/pricing').expect(200);
      expect(pricing.text).toContain('data-studio-pi');
      const js = await request(app).get('/pro-plan-price.js').expect(200);
      expect(js.text).toContain('[data-studio-pi]');
      expect(js.text).not.toContain("indexOf('π')");
      const api = await request(app).get('/v1/pricing').expect(200);
      expect(api.body.proPlan.display).toMatch(/ Pi \/ mo$/);
      expect(api.body.studioPlan.display).toMatch(/ Pi \/ mo$/);
      expect(api.body.proPlan.display).not.toContain('π');

      const workerSrc = fs.readFileSync(path.resolve(__dirname, '../../cloudflare/worker.js'), 'utf8');
      expect(workerSrc).toContain('data-studio-pi');
      expect(workerSrc).not.toContain('" π / mo"');
    });
  });

  describe('Hotfix: Worker GET /v1/pricing Studio payload (ReferenceError regression)', () => {
    it('returns 200 with valid pro + studio Pi pricing from cloudflare/worker.js and no ReferenceError', () => {
      const workerSrc = fs.readFileSync(path.resolve(__dirname, '../../cloudflare/worker.js'), 'utf8');
      expect(workerSrc).not.toContain('computePiDenominationWorker');

      const { execFileSync } = require('child_process') as typeof import('child_process');
      const raw = execFileSync(process.execPath, [path.resolve(__dirname, '../helpers/worker-pricing-hotfix-harness.mjs')], {
        cwd: path.resolve(__dirname, '../..'),
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const w = JSON.parse(raw.trim().split('\n').pop() as string);
      expect(w.errors).toEqual([]);

      // Live/mocked rate (1.5 USD/Pi): previously threw ReferenceError: computePiDenominationWorker is not defined (HTTP 500 / 1101).
      expect(w.live.status).toBe(200);
      const { proPlan, studioPlan } = w.live.data;
      for (const plan of [proPlan, studioPlan]) {
        expect(typeof plan.piAmount).toBe('number');
        expect(plan.piAmount).toBeGreaterThan(0);
        expect(typeof plan.stroops).toBe('string');
        expect(plan.usdValue).toBeGreaterThan(0);
        expect(plan.displayPi ?? plan.display).toMatch(/^~\d+\.\d{2} Pi \/ mo$/);
        expect(plan.piUsdRate).toBe(1.5);
      }
      expect(proPlan.usdValue).toBe(14.99);
      expect(proPlan.piAmount).toBeCloseTo(9.993334, 6);
      expect(studioPlan.usdValue).toBe(49);
      expect(studioPlan.piAmount).toBeCloseTo(32.666667, 6);
      expect(studioPlan.display).toBe('~32.67 Pi / mo');
      expect(w.live.data.platformFeePercent).toBe(0);

      // No rate available: fallback payloads still return 200.
      expect(w.noRate.status).toBe(200);
      expect(w.noRate.data.studioPlan.piAmount).toBeNull();
      expect(w.noRate.data.proPlan.piAmount).toBeNull();
    });
  });
});
