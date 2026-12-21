import request from 'supertest';
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { createApp } from '../../src/api/app';
import { getDb, resetDb } from '../../src/db';
import { createSession } from '../../src/auth/session-store';
import { createMerchant } from '../../src/merchants/service';
import { setPriceService, resetPriceService, PriceService } from '../../src/price/service';
import { MockPriceProvider } from '../../src/price/mock';
import {
  signPaidReceipt,
  encodeReceiptText,
  typedCode,
  gatewayJwks,
  verifyPaidReceiptSignature,
  base45Decode,
  normalizeReceiptText,
  shortVerificationCode,
} from '../../src/offline/paid-receipt';

describe('PegPay M1 Paid Receipt — offline verification', () => {
  const app = createApp();
  let sessionToken = '';
  let merchantId = '';

  beforeEach(() => {
    resetDb();
    resetPriceService();
    setPriceService(new PriceService(new MockPriceProvider()));
    const created = createMerchant({ name: 'Offline Shop', piPayeeUsername: 'offlineshop' });
    merchantId = created.merchant.id;
    sessionToken = createSession('pi-uid-offline', 'offlineshop', merchantId, 'free').id;
  });

  async function completedPosCharge(): Promise<string> {
    const pos = await request(app)
      .post('/v1/dashboard/pos/charges')
      .set('Authorization', 'Bearer ' + sessionToken)
      .send({ usdAmount: 12.5, note: 'Iced Coffee', mode: 'test' });
    expect(pos.status).toBe(201);
    const sim = await request(app)
      .post('/v1/dashboard/pos/charges/' + pos.body.posCharge.id + '/simulate')
      .set('Authorization', 'Bearer ' + sessionToken);
    expect(sim.status).toBe(200);
    return String(sim.body.receiptUrl).replace('/receipt/', '');
  }

  it('serves cacheable Ed25519 gateway public keys on /v1 and /api/v1 aliases', async () => {
    for (const p of ['/v1/offline/keys', '/api/v1/offline/keys']) {
      const res = await request(app).get(p);
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toContain('max-age');
      expect(res.body.keys[0]).toMatchObject({ kty: 'OKP', crv: 'Ed25519', alg: 'EdDSA', status: 'active' });
      expect(res.body.keys[0].x).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(res.body.replay_window_seconds).toBe(1800);
    }
  });

  it('supports kid rotation by publishing retired public keys', () => {
    const prev = gatewayJwks({ OFFLINE_RECEIPT_PREVIOUS_PUBLIC_KEYS: JSON.stringify([{ kid: 'gw-2026-06', x: 'A'.repeat(43) }]) } as NodeJS.ProcessEnv);
    expect(prev.keys.map((k) => k.kid)).toEqual([prev.active_kid, 'gw-2026-06']);
    expect(prev.keys[1]!.status).toBe('retired');
  });

  it('refuses the deterministic dev fallback in production without a signing key', () => {
    expect(() => gatewayJwks({ NODE_ENV: 'production' } as NodeJS.ProcessEnv)).toThrow(/required in production/);
    expect(gatewayJwks({ NODE_ENV: 'test' } as NodeJS.ProcessEnv).dev_fallback).toBe(true);
  });

  it('issues a signed PaidReceipt with QR + typed code for a completed payment (idempotent)', async () => {
    const chargeId = await completedPosCharge();
    const res = await request(app).post('/api/v1/receipts').send({ payment_id: chargeId });
    expect(res.status).toBe(200);
    expect(res.body.receipt).toMatchObject({ v: 1, payment_id: chargeId, merchant_id: merchantId });
    expect(res.body.receipt.amount_pi).toMatch(/^\d+\.\d{7}$/);
    expect(res.body.qr.startsWith('PPR1:')).toBe(true);
    expect(res.body.shortCode).toMatch(/^[0-9A-Z]{4}-[0-9A-Z]{4}$/);
    const again = await request(app).get('/v1/receipts/' + chargeId);
    expect(again.body.qr).toBe(res.body.qr);
    const rows = getDb().prepare('SELECT COUNT(*) AS c FROM paid_receipts').get() as { c: number };
    expect(rows.c).toBe(1);

    const keys = gatewayJwks().keys;
    const ok = verifyPaidReceiptSignature(base45Decode(normalizeReceiptText(res.body.qr)), keys);
    expect(ok.ok).toBe(true);
    // Typed-code fallback (dashed groups) decodes to the same receipt
    const typed = verifyPaidReceiptSignature(base45Decode(normalizeReceiptText(typedCode(res.body.qr).toLowerCase())), keys);
    expect(typed.ok).toBe(true);
  });

  it('rejects receipts for payments that are not completed', async () => {
    const pos = await request(app)
      .post('/v1/dashboard/pos/charges')
      .set('Authorization', 'Bearer ' + sessionToken)
      .send({ usdAmount: 5, mode: 'test' });
    const res = await request(app).post('/v1/receipts').send({ payment_id: pos.body.posCharge.chargeId ?? pos.body.posCharge.charge_id });
    expect([404, 409]).toContain(res.status);
    const missing = await request(app).post('/v1/receipts').send({});
    expect(missing.status).toBe(422);
  });

  it('rejects a tampered signature or tampered amount', async () => {
    const r = signPaidReceipt({ payment_id: 'pay_1', txid: 'tx_1', merchant_id: 'm_1', amount_pi: '40.0000000', paid_at: 1766310000 });
    const keys = gatewayJwks().keys;
    const bytes = base45Decode(normalizeReceiptText(encodeReceiptText(r)));
    expect(verifyPaidReceiptSignature(bytes, keys).ok).toBe(true);
    const tamperedSig = Uint8Array.from(bytes);
    tamperedSig[tamperedSig.length - 1] = tamperedSig[tamperedSig.length - 1]! ^ 0x01;
    expect(verifyPaidReceiptSignature(tamperedSig, keys)).toMatchObject({ ok: false, reason: 'BAD_SIGNATURE' });
    const tamperedAmount = base45Decode(normalizeReceiptText(encodeReceiptText({ ...r, amount_pi: '99.0000000' })));
    expect(verifyPaidReceiptSignature(tamperedAmount, keys).ok).toBe(false);
    expect(verifyPaidReceiptSignature(bytes, [{ kid: 'other', x: keys[0]!.x }])).toMatchObject({ ok: false, reason: 'UNKNOWN_KID' });
  });

  it('reconciles offline verification logs idempotently and flags bad receipts', async () => {
    const chargeId = await completedPosCharge();
    const issued = await request(app).post('/v1/receipts').send({ payment_id: chargeId });
    const verifiedAt = issued.body.receipt.paid_at + 60;
    const first = await request(app)
      .post('/v1/receipts/reconcile')
      .set('Authorization', 'Bearer ' + sessionToken)
      .send({ receipts: [{ payment_id: chargeId, qr: issued.body.typedCode, verified_at: verifiedAt }] });
    expect(first.status).toBe(200);
    expect(first.body.results[0]).toMatchObject({ payment_id: chargeId, status: 'synced', verified_offline_late: false });

    const second = await request(app)
      .post('/api/v1/receipts/reconcile')
      .send({ receipts: [{ payment_id: chargeId, qr: issued.body.qr, verified_at: verifiedAt }] });
    expect(second.body.results[0].status).toBe('already_synced');

    const forged = signPaidReceipt({ payment_id: chargeId, txid: 'x', merchant_id: merchantId, amount_pi: '1.0000000', paid_at: verifiedAt });
    const forgedBytes = base45Decode(normalizeReceiptText(encodeReceiptText(forged)));
    forgedBytes[forgedBytes.length - 2] = forgedBytes[forgedBytes.length - 2]! ^ 0xff;
    const bad = await request(app).post('/v1/receipts/reconcile').send({ receipts: [{ qr: 'PPR1:!!!' }, { qr: issued.body.qr, payment_id: 'someone-else' }] });
    expect(bad.body.results[0].status).toBe('rejected');
    expect(bad.body.results[1]).toMatchObject({ status: 'rejected', reason: 'PAYMENT_ID_MISMATCH' });

    const late = await request(app).post('/v1/receipts/reconcile').send({ receipts: [{ qr: issued.body.qr, verified_at: issued.body.receipt.paid_at + 3600 }] });
    expect(late.body.results[0].verified_offline_late).toBe(true);

    const log = await request(app).get('/v1/receipts/reconcile').set('Authorization', 'Bearer ' + sessionToken);
    expect(log.status).toBe(200);
    expect(log.body.receipts[0].payment_id).toBe(chargeId);
  });

  it('answers CORS preflight with 204 and serves the SDK and service worker as JavaScript', async () => {
    for (const p of ['/api/v1/quote', '/v1/quotes', '/api/v1/receipts/reconcile']) {
      const res = await request(app).options(p).set('Origin', 'https://merchant.example.com').set('Access-Control-Request-Method', 'POST');
      expect(res.status).toBe(204);
    }
    const sdk = await request(app).get('/sdk/v1/pipeg.js');
    expect(sdk.status).toBe(200);
    expect(sdk.headers['content-type']).toMatch(/application\/javascript/);
    const sw = await request(app).get('/pegpay-sw.js');
    expect(sw.status).toBe(200);
    expect(sw.headers['content-type']).toMatch(/application\/javascript/);
    expect(sw.text).toContain('pegpay-offline-v1');
  });

  it('adds an idempotent paid_receipts migration for D1', () => {
    const sql = fs.readFileSync(path.resolve(__dirname, '../../cloudflare/migrations/002_v3_platform_schema.sql'), 'utf8');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS paid_receipts');
    expect(sql).not.toMatch(/prepaid_balances|offline_vouchers/);
    const db = getDb();
    db.exec(sql.slice(sql.indexOf('-- ── PegPay M1')));
    db.exec(sql.slice(sql.indexOf('-- ── PegPay M1')));
  });

  it('short verification code is stable', () => {
    expect(shortVerificationCode('abc')).toBe(shortVerificationCode('abc'));
  });

  describe('Cloudflare Worker parity', () => {
    function runWorker(script: string): any {
      const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
        encoding: 'utf8',
        cwd: path.resolve(__dirname, '../..'),
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      return JSON.parse(out.trim().split('\n').pop() as string);
    }

    it('matches Express signatures, serves keys/SW, handles /api alias and OPTIONS', () => {
      const workerPath = path.resolve(__dirname, '../../cloudflare/worker.js');
      const res = runWorker(
        "import worker from '" + workerPath + "';\n" +
        "import { signPaidReceipt, encodeReceiptText } from '" + path.resolve(__dirname, '../../cloudflare/offline-receipts.js') + "';\n" +
        "const env = { PEGPAY_ALLOW_DEV_SIGNING_KEY: 'true', DB: { prepare() { throw new Error('no db'); } } };\n" +
        "const keys = await (await worker.fetch(new Request('https://x.dev/api/v1/offline/keys'), env)).json();\n" +
        "const r = await signPaidReceipt({ payment_id: 'p1', txid: 't1', merchant_id: 'm1', amount_pi: '40.0000000', paid_at: 1766310000 }, { PEGPAY_ALLOW_DEV_SIGNING_KEY: 'true' });\n" +
        "const opt = await worker.fetch(new Request('https://x.dev/api/v1/quote', { method: 'OPTIONS', headers: { Origin: 'https://m.example' } }), env);\n" +
        "const sdk = await worker.fetch(new Request('https://x.dev/sdk/v1/pipeg.js'), env);\n" +
        "const sw = await worker.fetch(new Request('https://x.dev/pegpay-sw.js'), env);\n" +
        "console.log(JSON.stringify({ x: keys.keys[0].x, qr: encodeReceiptText(r), sig: r.sig, opt: opt.status, sdk: sdk.headers.get('content-type'), sw: sw.status, swct: sw.headers.get('content-type') }));",
      );
      const expressReceipt = signPaidReceipt({ payment_id: 'p1', txid: 't1', merchant_id: 'm1', amount_pi: '40.0000000', paid_at: 1766310000 });
      expect(res.x).toBe(gatewayJwks().keys[0]!.x);
      expect(res.sig).toBe(expressReceipt.sig);
      expect(res.qr).toBe(encodeReceiptText(expressReceipt));
      expect(res.opt).toBe(204);
      expect(res.sdk).toMatch(/application\/javascript/);
      expect(res.sw).toBe(200);
      expect(res.swct).toMatch(/application\/javascript/);
    });
  });
});

describe('PegPay gap fixes — hardening', () => {
  const app = createApp();
  beforeEach(() => {
    resetDb();
    resetPriceService();
    setPriceService(new PriceService(new MockPriceProvider()));
  });

  it('returns server_time from the offline keys endpoint so POS can detect clock skew', async () => {
    const before = Date.now();
    const res = await request(app).get('/v1/offline/keys');
    expect(res.status).toBe(200);
    expect(typeof res.body.server_time_ms).toBe('number');
    expect(res.body.server_time_ms).toBeGreaterThanOrEqual(before - 1000);
    expect(Date.parse(res.body.server_time)).toBe(res.body.server_time_ms);
  });

  it('preserves the Base45 dash character and round-trips receipts whose encoding contains "-"', () => {
    expect(normalizeReceiptText('PPR1:AB-_CD\n')).toBe('PPR1:AB-CD'.slice(5));
    let found = false;
    for (let i = 0; i < 40 && !found; i++) {
      const r = signPaidReceipt({ payment_id: 'pay_' + i, txid: 'tx_' + i, merchant_id: 'm_' + i, amount_pi: '1.0000000', paid_at: 1766310000 + i });
      const text = encodeReceiptText(r);
      if (text.includes('-')) {
        found = true;
        expect(normalizeReceiptText(typedCode(text))).toBe(text.slice(5));
      }
    }
    expect(found).toBe(true);
  });

  it('refuses to issue a new offline receipt for a payment older than the 30-minute window', async () => {
    const created = createMerchant({ name: 'Old Shop', piPayeeUsername: 'oldshop' });
    const tok = createSession('pi-uid-old', 'oldshop', created.merchant.id, 'free').id;
    const pos = await request(app).post('/v1/dashboard/pos/charges').set('Authorization', 'Bearer ' + tok).send({ usdAmount: 5, mode: 'test' });
    const sim = await request(app).post('/v1/dashboard/pos/charges/' + pos.body.posCharge.id + '/simulate').set('Authorization', 'Bearer ' + tok);
    const id = String(sim.body.receiptUrl).replace('/receipt/', '');
    getDb().prepare('DELETE FROM paid_receipts WHERE payment_id = ?').run(id);
    getDb().prepare('UPDATE charges SET completed_at = ? WHERE id = ?').run(Date.now() - 45 * 60 * 1000, id);
    const res = await request(app).get('/v1/receipts/' + id);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('RECEIPT_WINDOW_EXPIRED');
  });

  it('derives charge mode from the API key scope instead of defaulting to live', async () => {
    const created = createMerchant({ name: 'Mode Shop', piPayeeUsername: 'modeshop', keyEnv: 'test' } as never);
    const sk = created.keys.secretKey;
    const q = await request(app).post('/v1/quotes').set('Authorization', 'Bearer ' + sk).send({ usdAmount: 10 });
    expect(q.status).toBe(201);
    const c = await request(app).post('/v1/charges').set('Authorization', 'Bearer ' + sk).set('Idempotency-Key', 'mode-1').send({ quoteId: q.body.quoteId });
    expect(c.status).toBe(201);
    const row = getDb().prepare('SELECT mode FROM charges WHERE id = ?').get(c.body.id) as { mode: string };
    expect(row.mode).toBe(sk.startsWith('sk_live_') ? 'live' : 'test');
  });
});

describe('PegPay browser offline verifier', () => {
  const store = new Map<string, string>();
  beforeAll(() => {
    (globalThis as any).localStorage = {
      getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
      setItem: (k: string, v: string) => void store.set(k, String(v)),
      removeItem: (k: string) => void store.delete(k),
    };
    (globalThis as any).btoa = (s: string) => Buffer.from(s, 'binary').toString('base64');
    (globalThis as any).atob = (s: string) => Buffer.from(s, 'base64').toString('binary');
  });
  beforeEach(() => store.clear());

  async function setup(merchantId = 'm_shop') {
    const mod = await import('../../client/src/utils/offlineReceipt');
    const keys = gatewayJwks();
    store.set('pegpay_offline_keys_v1', JSON.stringify({ keys: keys.keys, active_kid: keys.active_kid, cached_at: Date.now() }));
    store.set('pegpay_offline_merchant_v1', JSON.stringify({ id: merchantId, name: 'Shop' }));
    return mod;
  }

  const nowSec = () => Math.floor(Date.now() / 1000);

  it('verifies a genuine receipt completely offline and logs it as pending_sync', async () => {
    const mod = await setup();
    const r = signPaidReceipt({ payment_id: 'pay_ok', txid: 'tx', merchant_id: 'm_shop', amount_pi: '40.0000000', paid_at: nowSec() - 30 });
    const res = await mod.verifyReceiptOffline(encodeReceiptText(r), { expectedAmountPi: '40' });
    expect(res.ok).toBe(true);
    expect(res.shortCode).toBe(shortVerificationCode('pay_ok'));
    const log = mod.readVerificationLog();
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ payment_id: 'pay_ok', sync_status: 'pending_sync' });
  });

  it('accepts the dashed typed-code fallback', async () => {
    const mod = await setup();
    const r = signPaidReceipt({ payment_id: 'pay_typed', txid: 'tx', merchant_id: 'm_shop', amount_pi: '5.0000000', paid_at: nowSec() });
    const res = await mod.verifyReceiptOffline(typedCode(encodeReceiptText(r)).toLowerCase());
    expect(res.ok).toBe(true);
  });

  it('rejects tampered signatures', async () => {
    const mod = await setup();
    const r = signPaidReceipt({ payment_id: 'pay_t', txid: 'tx', merchant_id: 'm_shop', amount_pi: '5.0000000', paid_at: nowSec() });
    const forged = encodeReceiptText({ ...r, amount_pi: '500.0000000' });
    const res = await mod.verifyReceiptOffline(forged);
    expect(res).toMatchObject({ ok: false, reason: 'BAD_SIGNATURE' });
  });

  it('rejects expired receipts outside the 30 minute window', async () => {
    const mod = await setup();
    const r = signPaidReceipt({ payment_id: 'pay_old', txid: 'tx', merchant_id: 'm_shop', amount_pi: '5.0000000', paid_at: nowSec() - 31 * 60 });
    expect(await mod.verifyReceiptOffline(encodeReceiptText(r))).toMatchObject({ ok: false, reason: 'EXPIRED' });
  });

  it('rejects duplicate payment_id replays offline', async () => {
    const mod = await setup();
    const r = signPaidReceipt({ payment_id: 'pay_dup', txid: 'tx', merchant_id: 'm_shop', amount_pi: '5.0000000', paid_at: nowSec() });
    expect((await mod.verifyReceiptOffline(encodeReceiptText(r))).ok).toBe(true);
    expect(await mod.verifyReceiptOffline(encodeReceiptText(r))).toMatchObject({ ok: false, reason: 'DUPLICATE' });
    expect(mod.readVerificationLog()).toHaveLength(1);
  });

  it('rejects receipts for another merchant and amount mismatches', async () => {
    const mod = await setup();
    const other = signPaidReceipt({ payment_id: 'pay_other', txid: 'tx', merchant_id: 'm_other', amount_pi: '5.0000000', paid_at: nowSec() });
    expect(await mod.verifyReceiptOffline(encodeReceiptText(other))).toMatchObject({ ok: false, reason: 'MERCHANT_MISMATCH' });
    const mine = signPaidReceipt({ payment_id: 'pay_amt', txid: 'tx', merchant_id: 'm_shop', amount_pi: '5.0000000', paid_at: nowSec() });
    expect(await mod.verifyReceiptOffline(encodeReceiptText(mine), { expectedAmountPi: '6' })).toMatchObject({ ok: false, reason: 'AMOUNT_MISMATCH' });
  });

  it('fails safely when keys are not cached or the code is malformed', async () => {
    const mod = await import('../../client/src/utils/offlineReceipt');
    const r = signPaidReceipt({ payment_id: 'pay_nk', txid: 'tx', merchant_id: 'm_shop', amount_pi: '5.0000000', paid_at: nowSec() });
    expect(await mod.verifyReceiptOffline(encodeReceiptText(r))).toMatchObject({ ok: false, reason: 'NO_KEYS' });
    expect(await mod.verifyReceiptOffline('not a receipt!!')).toMatchObject({ ok: false, reason: 'MALFORMED' });
  });
});
