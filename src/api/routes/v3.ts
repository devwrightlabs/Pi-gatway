import crypto from 'crypto';
import { Router, Request, Response, NextFunction } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { z } from 'zod';
import { getDb, nowMs } from '../../db';
import { requireSession } from '../../auth/middleware';
import { requireMerchantAuth, requirePublicOrSecretAuth } from '../middleware/auth';
import { createQuote } from '../../pegging/quotes';
import { approveCharge, completeCharge, createCharge } from '../../payment/service';
import { isUnreconciledTopUp, parseChargeMetadata } from '../../payment/topup';
import { getPriceService } from '../../price/service';
import { computePiAmount } from '../../pegging/compute';
import { getConfig } from '../../config';
import { audit } from '../../audit';
import { PIPEG_BROWSER_SDK_JS } from '../../sdk/pipeg-browser-sdk';
import {
  checkMerchantAllowedOrigin,
  clearMerchantPiApiKey,
  getMerchantPiAppStatus,
  resolveMerchantPiApiKey,
  VaultKeyUnconfiguredError,
  saveMerchantPiAppConfig,
  type PiKeyMode,
} from '../../merchants/pi-vault';
import { dispatchMerchantAlert, formatDiscordPaymentAlert, formatTelegramPaymentAlert } from '../../alerts/service';
import { validateWebhookUrl } from '../../webhooks/ssrf';
import { alertChannelVaultAad, decryptVaultSecret, encryptVaultSecret, isEncryptedVaultValue, maskTelegramTarget } from '../../merchants/pi-vault';
import { enqueueWebhook } from '../../webhooks/delivery';
import {
  getRenewalAdapter,
  intervalToMs,
  LivePiRC2RenewalAdapter,
  type SubscriptionRow,
} from '../../billing/renewal-adapter';
import { createX402Challenge, pipegX402 } from '../../middleware/x402';
import type { Charge } from '../../payment/types';

export const v3Router = Router();

function asyncHandler(fn: (req: Request, res: Response, next: NextFunction) => Promise<void>) {
  return (req: Request, res: Response, next: NextFunction) => {
    fn(req, res, next).catch(next);
  };
}

function getMerchantIdOrFail(req: Request, res: Response): string | null {
  const merchantId = req.pipegSession?.merchantId ?? '';
  if (!merchantId) {
    res.status(403).json({ error: { code: 'NO_MERCHANT', message: 'No merchant linked to session' } });
    return null;
  }
  return merchantId;
}

function verifyChargeClientToken(chargeId: string, clientToken: unknown, expectedMerchantId?: string): {
  ok: boolean;
  merchantId?: string;
  reason?: string;
} {
  if (typeof clientToken !== 'string' || !clientToken.trim()) {
    return { ok: false, reason: 'clientToken is required for public charge settlement' };
  }
  const db = getDb();
  const row = db
    .prepare(`SELECT id, merchant_id, client_token FROM charges WHERE id=?`)
    .get(chargeId) as { id: string; merchant_id: string; client_token: string | null } | undefined;
  if (!row) return { ok: false, reason: 'Charge not found' };
  if (expectedMerchantId && row.merchant_id !== expectedMerchantId) {
    return { ok: false, reason: 'Charge does not belong to this merchant' };
  }
  if (!row.client_token || row.client_token !== clientToken.trim()) {
    return { ok: false, reason: 'Invalid clientToken for this charge' };
  }
  return { ok: true, merchantId: row.merchant_id };
}

// ═════════════════════════════════════════════════════════════════════════════
// 1. REAL DROP-IN EMBEDDABLE BROWSER SDK (NEVER HTML!)
// ═════════════════════════════════════════════════════════════════════════════

function serveBrowserSdk(_req: Request, res: Response): void {
  res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'public, max-age=300');
  res.status(200).send(PIPEG_BROWSER_SDK_JS);
}

v3Router.get('/sdk/v1/pegpay.js', serveBrowserSdk);
v3Router.get('/sdk/pegpay.js', serveBrowserSdk);
v3Router.get('/sdk/v1/pipeg.js', serveBrowserSdk);
v3Router.get('/sdk/pipeg.js', serveBrowserSdk);
v3Router.get('/pipeg-embed.js', serveBrowserSdk);

// ═════════════════════════════════════════════════════════════════════════════
// 2. PUBLIC QUOTE-BOUND APPROVE & COMPLETE (Checkout Links, Invoices, SDK, POS)
//    All go through real approveCharge / completeCharge (Pi API verify + amount check!)
// ═════════════════════════════════════════════════════════════════════════════

v3Router.post(
  '/v1/public/checkout/:slug/charges/:chargeId/approve',
  asyncHandler(async (req, res) => {
    const db = getDb();
    const link = db
      .prepare(`SELECT id, merchant_id FROM checkout_links WHERE slug=? AND active=1`)
      .get(req.params['slug']) as { id: string; merchant_id: string } | undefined;
    if (!link) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Checkout link not found' } });
      return;
    }
    const body = (req.body ?? {}) as { piPaymentId?: string; clientToken?: string };
    const tokenCheck = verifyChargeClientToken(req.params['chargeId']!, body.clientToken, link.merchant_id);
    if (!tokenCheck.ok) {
      res.status(403).json({ error: { code: 'INVALID_CLIENT_TOKEN', message: tokenCheck.reason } });
      return;
    }
    if (!body.piPaymentId || typeof body.piPaymentId !== 'string') {
      res.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'piPaymentId is required' } });
      return;
    }
    const charge = await approveCharge({
      chargeId: req.params['chargeId']!,
      merchantId: link.merchant_id,
      piPaymentId: body.piPaymentId,
    });
    res.json({ charge });
  }),
);

v3Router.post(
  '/v1/public/checkout/:slug/charges/:chargeId/complete',
  asyncHandler(async (req, res) => {
    const db = getDb();
    const link = db
      .prepare(`SELECT id, merchant_id, slug, title, active FROM checkout_links WHERE slug=?`)
      .get(req.params['slug']) as { id: string; merchant_id: string; slug: string; title: string; active: number } | undefined;
    if (!link) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Checkout link not found' } });
      return;
    }
    if (Number(link.active) !== 1) {
      const existingCharge = db
        .prepare(`SELECT id, status, product_ref, metadata FROM charges WHERE id=? AND merchant_id=?`)
        .get(req.params['chargeId']!, link.merchant_id) as
        | { id: string; status: string; product_ref: string | null; metadata: string | null }
        | undefined;
      if (!existingCharge) {
        res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Checkout link not found' } });
        return;
      }
      const chargeMeta = parseChargeMetadata(existingCharge.metadata);
      const belongsToLink =
        chargeMeta['checkoutLinkId'] === link.id ||
        chargeMeta['checkoutSlug'] === link.slug ||
        existingCharge.product_ref === `checkout:${link.slug}`;
      const needsFinishOrReconcile =
        existingCharge.status === 'approved' || isUnreconciledTopUp(existingCharge);
      if (!belongsToLink || !needsFinishOrReconcile) {
        res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Checkout link not found or inactive' } });
        return;
      }
    }
    const body = (req.body ?? {}) as { piPaymentId?: string; txid?: string; paidPi?: number; clientToken?: string };
    const tokenCheck = verifyChargeClientToken(req.params['chargeId']!, body.clientToken, link.merchant_id);
    if (!tokenCheck.ok) {
      res.status(403).json({ error: { code: 'INVALID_CLIENT_TOKEN', message: tokenCheck.reason } });
      return;
    }
    if (!body.piPaymentId || !body.txid) {
      res.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'piPaymentId and txid are required' } });
      return;
    }
    const chRow = db.prepare(`SELECT pi_amount_quoted FROM charges WHERE id=?`).get(req.params['chargeId']!) as { pi_amount_quoted: number } | undefined;
    const paidPiAmount = typeof body.paidPi === 'number' ? body.paidPi : (chRow?.pi_amount_quoted ?? 0);
    const charge = await completeCharge({
      chargeId: req.params['chargeId']!,
      merchantId: link.merchant_id,
      piPaymentId: body.piPaymentId,
      txid: body.txid,
      paidPiAmount,
    });
    await dispatchMerchantAlert(link.merchant_id, {
      eventType: 'charge.completed',
      title: `Payment received: ${link.title}`,
      message: `Hosted checkout payment settled via Pi Wallet.`,
      usdAmount: charge.usdAmount,
      piAmount: charge.piAmountPaid ?? charge.piAmountQuoted,
      chargeId: charge.id,
      mode: 'live',
    });
    res.json({ charge, receiptUrl: `/receipt/${charge.id}` });
  }),
);

// Public Invoice Quote + Approve + Complete
v3Router.post(
  '/v1/public/invoices/:id/quote',
  asyncHandler(async (req, res) => {
    const db = getDb();
    const inv = db
      .prepare(`SELECT * FROM invoices WHERE id=?`)
      .get(req.params['id']) as
      | { id: string; merchant_id: string; usd_amount: number; title: string; status: string }
      | undefined;
    if (!inv) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Invoice not found' } });
      return;
    }
    if (inv.status === 'paid') {
      res.status(409).json({ error: { code: 'INVOICE_ALREADY_PAID', message: 'Invoice has already been paid' } });
      return;
    }
    if (inv.status === 'cancelled') {
      res.status(409).json({ error: { code: 'INVOICE_CANCELLED', message: 'Invoice has been cancelled' } });
      return;
    }
    const quote = await createQuote({ merchantId: inv.merchant_id, usdAmount: inv.usd_amount });
    const charge = await createCharge({
      merchantId: inv.merchant_id,
      quoteId: quote.id,
      idempotencyKey: uuidv4(),
      metadata: { invoiceId: inv.id, invoiceTitle: inv.title },
    });
    const clientToken = `ctok_${crypto.randomBytes(16).toString('hex')}`;
    db.prepare(`UPDATE charges SET client_token=? WHERE id=?`).run(clientToken, charge.id);
    res.status(201).json({
      quote,
      charge: {
        id: charge.id,
        quoteId: charge.quoteId,
        status: charge.status,
        usdAmount: charge.usdAmount,
        piAmountQuoted: charge.piAmountQuoted,
        clientToken,
      },
      clientToken,
    });
  }),
);

v3Router.post(
  '/v1/public/invoices/:id/charges/:chargeId/approve',
  asyncHandler(async (req, res) => {
    const db = getDb();
    const inv = db.prepare(`SELECT id, merchant_id FROM invoices WHERE id=?`).get(req.params['id']) as
      | { id: string; merchant_id: string }
      | undefined;
    if (!inv) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Invoice not found' } });
      return;
    }
    const body = (req.body ?? {}) as { piPaymentId?: string; clientToken?: string };
    const tokenCheck = verifyChargeClientToken(req.params['chargeId']!, body.clientToken, inv.merchant_id);
    if (!tokenCheck.ok) {
      res.status(403).json({ error: { code: 'INVALID_CLIENT_TOKEN', message: tokenCheck.reason } });
      return;
    }
    if (!body.piPaymentId) {
      res.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'piPaymentId is required' } });
      return;
    }
    const charge = await approveCharge({
      chargeId: req.params['chargeId']!,
      merchantId: inv.merchant_id,
      piPaymentId: body.piPaymentId,
    });
    res.json({ charge });
  }),
);

v3Router.post(
  '/v1/public/invoices/:id/charges/:chargeId/complete',
  asyncHandler(async (req, res) => {
    const db = getDb();
    const inv = db.prepare(`SELECT id, merchant_id, title, customer_handle FROM invoices WHERE id=?`).get(req.params['id']) as
      | { id: string; merchant_id: string; title: string; customer_handle: string }
      | undefined;
    if (!inv) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Invoice not found' } });
      return;
    }
    const body = (req.body ?? {}) as { piPaymentId?: string; txid?: string; paidPi?: number; clientToken?: string };
    const tokenCheck = verifyChargeClientToken(req.params['chargeId']!, body.clientToken, inv.merchant_id);
    if (!tokenCheck.ok) {
      res.status(403).json({ error: { code: 'INVALID_CLIENT_TOKEN', message: tokenCheck.reason } });
      return;
    }
    if (!body.piPaymentId || !body.txid) {
      res.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'piPaymentId and txid are required' } });
      return;
    }
    const chRow = db.prepare(`SELECT pi_amount_quoted FROM charges WHERE id=?`).get(req.params['chargeId']!) as { pi_amount_quoted: number } | undefined;
    const paidPiAmount = typeof body.paidPi === 'number' ? body.paidPi : (chRow?.pi_amount_quoted ?? 0);
    const charge = await completeCharge({
      chargeId: req.params['chargeId']!,
      merchantId: inv.merchant_id,
      piPaymentId: body.piPaymentId,
      txid: body.txid,
      paidPiAmount,
    });
    db.prepare(`UPDATE invoices SET status='paid', charge_id=?, updated_at=? WHERE id=?`).run(
      charge.id,
      nowMs(),
      inv.id,
    );
    await dispatchMerchantAlert(inv.merchant_id, {
      eventType: 'charge.completed',
      title: `Invoice paid: ${inv.title}`,
      message: `${inv.customer_handle} settled invoice via Pi Wallet.`,
      usdAmount: charge.usdAmount,
      piAmount: charge.piAmountPaid ?? charge.piAmountQuoted,
      chargeId: charge.id,
      customerHandle: inv.customer_handle,
      mode: 'live',
    });
    res.json({ charge, invoiceStatus: 'paid', receiptUrl: `/receipt/${charge.id}` });
  }),
);

function applyMerchantSdkCors(
  req: Request,
  res: Response,
  merchantId: string,
  mode: PiKeyMode,
): boolean {
  const db = getDb();
  const row = db
    .prepare(`SELECT allowed_origins FROM merchants WHERE id=?`)
    .get(merchantId) as { allowed_origins: string | null } | undefined;
  const reqOrigin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
  const selfOrigin = `${req.protocol}://${req.get('host') ?? ''}`;
  const check = checkMerchantAllowedOrigin(row?.allowed_origins, reqOrigin, mode, selfOrigin);
  if (!check.allowed) {
    res.status(403).json({
      error: {
        code: 'ORIGIN_NOT_ALLOWED',
        message: 'Request origin is not in this merchant\'s allowed_origins allowlist.',
      },
    });
    return false;
  }
  if (check.allowOriginHeader) {
    res.setHeader('Access-Control-Allow-Origin', check.allowOriginHeader);
    res.setHeader('Vary', 'Origin');
  }
  return true;
}

v3Router.options('/v1/public/sdk/*', (req, res) => {
  const origin = typeof req.headers.origin === 'string' ? req.headers.origin : '*';
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Vary', 'Origin');
  res.status(204).end();
});

// Public SDK Checkout (pk_* or sk_* creates quote + pending charge + clientToken)
v3Router.post(
  '/v1/public/sdk/checkout',
  requirePublicOrSecretAuth,
  asyncHandler(async (req, res) => {
    const db = getDb();
    const merchantId = req.merchantId!;
    const authHeader = String(req.headers.authorization ?? '');
    const sdkMode: PiKeyMode = authHeader.includes('_test_') ? 'test' : 'live';
    if (!applyMerchantSdkCors(req, res, merchantId, sdkMode)) return;
    const body = (req.body ?? {}) as {
      productSlug?: string;
      usdAmount?: number;
      customerHandle?: string;
      memo?: string;
    };

    let usdAmount = Number(body.usdAmount);
    let productId: string | undefined;

    if (body.productSlug) {
      const link = db
        .prepare(`SELECT usd_amount, product_id FROM checkout_links WHERE merchant_id=? AND slug=? AND active=1`)
        .get(merchantId, body.productSlug) as { usd_amount: number; product_id: string | null } | undefined;
      if (link) {
        usdAmount = link.usd_amount;
        productId = link.product_id ?? undefined;
      } else {
        const prod = db
          .prepare(`SELECT id, usd_amount FROM products WHERE merchant_id=? AND ref=? AND active=1`)
          .get(merchantId, body.productSlug) as { id: string; usd_amount: number } | undefined;
        if (!prod) {
          res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Product or checkout link not found' } });
          return;
        }
        usdAmount = prod.usd_amount;
        productId = prod.id;
      }
    }

    if (!Number.isFinite(usdAmount) || usdAmount <= 0 || usdAmount > 100_000) {
      res.status(400).json({ error: { code: 'INVALID_AMOUNT', message: 'Valid usdAmount (0 < amount <= 100000) or productSlug required' } });
      return;
    }

    const quote = await createQuote({ merchantId, usdAmount, productId });
    const charge = await createCharge({
      merchantId,
      quoteId: quote.id,
      idempotencyKey: uuidv4(),
      metadata: { sdk: true, productSlug: body.productSlug, customerHandle: body.customerHandle, memo: body.memo },
    });
    const clientToken = `ctok_${crypto.randomBytes(16).toString('hex')}`;
    db.prepare(`UPDATE charges SET client_token=? WHERE id=?`).run(clientToken, charge.id);

    res.status(201).json({
      quote,
      charge: {
        id: charge.id,
        quoteId: charge.quoteId,
        status: charge.status,
        usdAmount: charge.usdAmount,
        piAmountQuoted: charge.piAmountQuoted,
      },
      clientToken,
      payUrl: body.productSlug ? `/pay/${encodeURIComponent(body.productSlug)}` : `/pay/pos/${charge.id}`,
    });
  }),
);

v3Router.post(
  '/v1/public/sdk/charges/:chargeId/approve',
  asyncHandler(async (req, res) => {
    const body = (req.body ?? {}) as { piPaymentId?: string; clientToken?: string };
    const tokenCheck = verifyChargeClientToken(req.params['chargeId']!, body.clientToken);
    if (!tokenCheck.ok || !tokenCheck.merchantId) {
      res.status(403).json({ error: { code: 'INVALID_CLIENT_TOKEN', message: tokenCheck.reason } });
      return;
    }
    const chModeRow = getDb().prepare(`SELECT mode FROM charges WHERE id=?`).get(req.params['chargeId']!) as { mode?: string } | undefined;
    const sdkMode: PiKeyMode = chModeRow?.mode === 'test' ? 'test' : 'live';
    if (!applyMerchantSdkCors(req, res, tokenCheck.merchantId, sdkMode)) return;
    if (!body.piPaymentId) {
      res.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'piPaymentId is required' } });
      return;
    }
    const charge = await approveCharge({
      chargeId: req.params['chargeId']!,
      merchantId: tokenCheck.merchantId,
      piPaymentId: body.piPaymentId,
    });
    res.json({ charge });
  }),
);

v3Router.post(
  '/v1/public/sdk/charges/:chargeId/complete',
  asyncHandler(async (req, res) => {
    const body = (req.body ?? {}) as { piPaymentId?: string; txid?: string; paidPi?: number; clientToken?: string };
    const tokenCheck = verifyChargeClientToken(req.params['chargeId']!, body.clientToken);
    if (!tokenCheck.ok || !tokenCheck.merchantId) {
      res.status(403).json({ error: { code: 'INVALID_CLIENT_TOKEN', message: tokenCheck.reason } });
      return;
    }
    if (!body.piPaymentId || !body.txid) {
      res.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'piPaymentId and txid are required' } });
      return;
    }
    const db = getDb();
    const chRow = db.prepare(`SELECT pi_amount_quoted, mode FROM charges WHERE id=?`).get(req.params['chargeId']!) as { pi_amount_quoted: number; mode?: string } | undefined;
    const sdkMode: PiKeyMode = chRow?.mode === 'test' ? 'test' : 'live';
    if (!applyMerchantSdkCors(req, res, tokenCheck.merchantId, sdkMode)) return;
    const paidPiAmount = typeof body.paidPi === 'number' ? body.paidPi : (chRow?.pi_amount_quoted ?? 0);
    const charge = await completeCharge({
      chargeId: req.params['chargeId']!,
      merchantId: tokenCheck.merchantId,
      piPaymentId: body.piPaymentId,
      txid: body.txid,
      paidPiAmount,
    });
    await dispatchMerchantAlert(tokenCheck.merchantId, {
      eventType: 'charge.completed',
      title: 'SDK payment received',
      message: 'Embedded PegPay SDK payment settled via Pi Wallet.',
      usdAmount: charge.usdAmount,
      piAmount: charge.piAmountPaid ?? charge.piAmountQuoted,
      chargeId: charge.id,
      mode: 'live',
    });
    res.json({ charge, receiptUrl: `/receipt/${charge.id}` });
  }),
);

// ═════════════════════════════════════════════════════════════════════════════
// 3. POS COUNTER / TABLET QR TERMINAL MODE
// ═════════════════════════════════════════════════════════════════════════════

const posCreateSchema = z.object({
  usdAmount: z.number().positive().max(100_000),
  note: z.string().trim().max(160).optional(),
  mode: z.enum(['test', 'live']).default('test'),
});

v3Router.post(
  '/v1/dashboard/pos/charges',
  requireSession,
  asyncHandler(async (req, res) => {
    const merchantId = getMerchantIdOrFail(req, res);
    if (!merchantId) return;
    const body = posCreateSchema.parse(req.body ?? {});
    const db = getDb();
    const cfg = getConfig();
    const now = nowMs();

    // Fail closed if live price feed is unavailable
    const price = await getPriceService().getPrice();
    const piAmount = computePiAmount(body.usdAmount, price.piUsdRate, cfg.DEFAULT_BUFFER, price.source).piAmount;
    const quoteId = uuidv4();
    const chargeId = uuidv4();
    const posId = uuidv4();
    const clientToken = `ctok_${crypto.randomBytes(16).toString('hex')}`;
    const expiresAt = now + cfg.QUOTE_TTL_SECONDS * 1000;

    db.transaction(() => {
      db.prepare(
        `INSERT INTO quotes
           (id, merchant_id, product_id, usd_amount, pi_amount, pi_usd_rate, buffer, source, status, expires_at, created_at, consumed_at)
         VALUES (?, ?, NULL, ?, ?, ?, ?, ?, 'consumed', ?, ?, ?)`,
      ).run(quoteId, merchantId, body.usdAmount, piAmount, price.piUsdRate, cfg.DEFAULT_BUFFER, price.source, expiresAt, now, now);

      db.prepare(
        `INSERT INTO charges
           (id, merchant_id, quote_id, idempotency_key, product_id, product_ref, usd_amount, pi_amount_quoted, pi_amount_paid,
            pi_usd_rate, pi_payment_id, status, entitlement_granted, metadata, mode, created_at, completed_at, client_token)
         VALUES (?, ?, ?, ?, NULL, 'pos', ?, ?, NULL, ?, NULL, 'pending', 0, ?, ?, ?, NULL, ?)`,
      ).run(
        chargeId,
        merchantId,
        quoteId,
        `pos-${posId}`,
        body.usdAmount,
        piAmount,
        price.piUsdRate,
        JSON.stringify({ posId, note: body.note ?? null }),
        body.mode,
        now,
        clientToken,
      );

      db.prepare(
        `INSERT INTO pos_charges
           (id, merchant_id, charge_id, quote_id, usd_amount, pi_amount, pi_usd_rate, note, mode, status, created_at, paid_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, NULL)`,
      ).run(posId, merchantId, chargeId, quoteId, body.usdAmount, piAmount, price.piUsdRate, body.note ?? null, body.mode, now);
    })();

    const payUrl = `/pay/pos/${posId}`;
    res.status(201).json({
      posCharge: {
        id: posId,
        chargeId,
        quoteId,
        usdAmount: body.usdAmount,
        piAmount,
        piUsdRate: price.piUsdRate,
        note: body.note ?? null,
        mode: body.mode,
        status: 'pending',
        expiresAt,
        createdAt: now,
        paidAt: null,
      },
      payUrl,
      qrPayload: payUrl,
    });
  }),
);

v3Router.get(
  '/v1/dashboard/pos/charges',
  requireSession,
  asyncHandler(async (req, res) => {
    const merchantId = getMerchantIdOrFail(req, res);
    if (!merchantId) return;
    const db = getDb();
    const mode = req.query['mode'] === 'live' ? 'live' : req.query['mode'] === 'test' ? 'test' : null;
    const rows = mode
      ? db.prepare(`SELECT * FROM pos_charges WHERE merchant_id=? AND mode=? ORDER BY created_at DESC LIMIT 25`).all(merchantId, mode)
      : db.prepare(`SELECT * FROM pos_charges WHERE merchant_id=? ORDER BY created_at DESC LIMIT 25`).all(merchantId);
    res.json({ posCharges: rows });
  }),
);

v3Router.get(
  '/v1/dashboard/pos/charges/:id',
  requireSession,
  asyncHandler(async (req, res) => {
    const merchantId = getMerchantIdOrFail(req, res);
    if (!merchantId) return;
    const db = getDb();
    const row = db
      .prepare(`SELECT * FROM pos_charges WHERE id=? AND merchant_id=?`)
      .get(req.params['id'], merchantId) as Record<string, unknown> | undefined;
    if (!row) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'POS charge not found' } });
      return;
    }
    res.json({ posCharge: row });
  }),
);

v3Router.post(
  '/v1/dashboard/pos/charges/:id/simulate',
  requireSession,
  asyncHandler(async (req, res) => {
    const merchantId = getMerchantIdOrFail(req, res);
    if (!merchantId) return;
    const db = getDb();
    const pos = db
      .prepare(`SELECT * FROM pos_charges WHERE id=? AND merchant_id=?`)
      .get(req.params['id'], merchantId) as
      | {
          id: string;
          charge_id: string;
          quote_id: string;
          usd_amount: number;
          pi_amount: number;
          pi_usd_rate: number;
          note: string | null;
          mode: string;
          status: string;
        }
      | undefined;

    if (!pos) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'POS charge not found' } });
      return;
    }
    // STRICT MONEY-SAFETY GUARD: Simulation is NEVER allowed in Live Mode!
    if (pos.mode !== 'test') {
      res.status(403).json({
        error: {
          code: 'SANDBOX_TEST_MODE_ONLY',
          message: 'POS payment simulation is strictly restricted to Test Mode and never runs in Live Mode.',
        },
      });
      return;
    }
    if (pos.status === 'completed') {
      res.json({ posCharge: pos, receiptUrl: `/receipt/${pos.charge_id}` });
      return;
    }

    const now = nowMs();
    const txid = `sim_pos_${pos.id.slice(0, 12)}`;
    const piPaymentId = `sim_pos_pay_${pos.id.slice(0, 8)}`;

    db.transaction(() => {
      db.prepare(
        `UPDATE charges
            SET status='completed', entitlement_granted=1, pi_amount_paid=?, pi_payment_id=?, completed_at=?
          WHERE id=?`,
      ).run(pos.pi_amount, piPaymentId, now, pos.charge_id);

      db.prepare(`UPDATE pos_charges SET status='completed', paid_at=? WHERE id=?`).run(now, pos.id);

      audit(db, {
        merchantId,
        entityType: 'charge',
        entityId: pos.charge_id,
        action: 'pos_sandbox_simulated',
        details: { posId: pos.id, usdAmount: pos.usd_amount, piAmount: pos.pi_amount },
      });
    })();

    const chargeObj: Charge = {
      id: pos.charge_id,
      merchantId,
      quoteId: pos.quote_id,
      idempotencyKey: pos.id,
      productId: null,
      productRef: 'pos',
      usdAmount: pos.usd_amount,
      piAmountQuoted: pos.pi_amount,
      piAmountPaid: pos.pi_amount,
      piUsdRate: pos.pi_usd_rate,
      piPaymentId,
      status: 'completed',
      failureReason: null,
      entitlementGranted: true,
      metadata: { posId: pos.id, note: pos.note, simulated: true, txid },
      createdAt: now,
      approvedAt: now,
      completedAt: now,
      failedAt: null,
    };
    enqueueWebhook(chargeObj, 'charge.completed').catch(() => null);
    await dispatchMerchantAlert(merchantId, {
      eventType: 'charge.completed',
      title: 'POS Sale Completed (Test)',
      message: pos.note ? `POS Counter: ${pos.note}` : 'In-person POS QR payment settled.',
      usdAmount: pos.usd_amount,
      piAmount: pos.pi_amount,
      chargeId: pos.charge_id,
      mode: 'test',
    });

    res.json({
      posCharge: {
        id: pos.id,
        chargeId: pos.charge_id,
        usdAmount: pos.usd_amount,
        piAmount: pos.pi_amount,
        note: pos.note,
        mode: pos.mode,
        status: 'completed',
        paidAt: now,
        txid,
      },
      receiptUrl: `/receipt/${pos.charge_id}`,
    });
  }),
);

/**
 * Display-only fee breakdown for the public POS page, using the same fields and math as /pay's quotePreview
 * (features.ts public checkout). Computed from the stored quote (usd, rate, buffer), never the live rate,
 * so it matches the locked charge.
 */
function posQuoteBreakdown(
  row: {
    usd_amount: number;
    pi_usd_rate: number;
    quote_buffer: number | null;
    quote_usd_amount: number | null;
    quote_pi_usd_rate: number | null;
  },
  totalPi: number,
) {
  const usd = typeof row.quote_usd_amount === 'number' ? row.quote_usd_amount : row.usd_amount;
  const rate =
    typeof row.quote_pi_usd_rate === 'number' && row.quote_pi_usd_rate > 0 ? row.quote_pi_usd_rate : row.pi_usd_rate;
  const buffer =
    typeof row.quote_buffer === 'number' && isFinite(row.quote_buffer) ? row.quote_buffer : getConfig().DEFAULT_BUFFER;
  // Seeded/legacy rows can store a Pi total that was not derived from usd/rate; never show a base above the charged total.
  const computedBasePi = Math.ceil((usd / rate) * 1_000_000) / 1_000_000;
  const basePi = computedBasePi > totalPi ? totalPi : computedBasePi;
  const bufferPi = Math.max(0, Math.round((totalPi - basePi) * 1_000_000) / 1_000_000);
  return {
    basePi,
    bufferPercent: Math.round(buffer * 10000) / 100,
    bufferPi,
    networkFeePi: 0.01,
    totalPi,
  };
}

// Public POS customer payment page data
v3Router.get(
  '/v1/public/pos/:id',
  asyncHandler(async (req, res) => {
    const db = getDb();
    const id = req.params['id']!;
    const pos = db
      .prepare(
        `SELECT p.*, m.name as merchant_name, c.client_token, q.expires_at,
                  q.buffer as quote_buffer, q.usd_amount as quote_usd_amount, q.pi_usd_rate as quote_pi_usd_rate
           FROM pos_charges p
           JOIN merchants m ON m.id = p.merchant_id
           JOIN charges c ON c.id = p.charge_id
           JOIN quotes q ON q.id = p.quote_id
          WHERE p.id=? OR p.charge_id=?`,
      )
      .get(id, id) as
      | {
          id: string;
          charge_id: string;
          merchant_name: string;
          usd_amount: number;
          pi_amount: number;
          pi_usd_rate: number;
          note: string | null;
          mode: string;
          status: string;
          paid_at: number | null;
          expires_at: number;
          client_token: string | null;
          quote_buffer: number | null;
          quote_usd_amount: number | null;
          quote_pi_usd_rate: number | null;
        }
      | undefined;

    if (pos) {
      res.json({
        pos: {
          id: pos.id,
          chargeId: pos.charge_id,
          merchantName: pos.merchant_name,
          usdAmount: pos.usd_amount,
          piAmount: pos.pi_amount,
          piUsdRate: pos.pi_usd_rate,
          note: pos.note,
          mode: pos.mode,
          status: pos.status,
          paidAt: pos.paid_at,
          expiresAt: pos.expires_at,
          clientToken: pos.client_token,
          quotePreview: posQuoteBreakdown(pos, pos.pi_amount),
        },
      });
      return;
    }

    // Fallback: direct charge lookup (e.g. from x402 payUrl or SDK checkout)
    const ch = db
      .prepare(
        `SELECT c.id, c.usd_amount, c.pi_amount_quoted, c.pi_usd_rate, c.status, c.mode, c.completed_at, c.client_token, m.name as merchant_name, q.expires_at,
                  q.buffer as quote_buffer, q.usd_amount as quote_usd_amount, q.pi_usd_rate as quote_pi_usd_rate
           FROM charges c
           JOIN merchants m ON m.id = c.merchant_id
           JOIN quotes q ON q.id = c.quote_id
          WHERE c.id=?`,
      )
      .get(id) as
      | {
          id: string;
          usd_amount: number;
          pi_amount_quoted: number;
          pi_usd_rate: number;
          status: string;
          mode: string;
          completed_at: number | null;
          client_token: string | null;
          merchant_name: string;
          expires_at: number;
          quote_buffer: number | null;
          quote_usd_amount: number | null;
          quote_pi_usd_rate: number | null;
        }
      | undefined;

    if (!ch) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'POS payment not found' } });
      return;
    }

    res.json({
      pos: {
        id: ch.id,
        chargeId: ch.id,
        merchantName: ch.merchant_name,
        usdAmount: ch.usd_amount,
        piAmount: ch.pi_amount_quoted,
        piUsdRate: ch.pi_usd_rate,
        note: null,
        mode: ch.mode,
        status: ch.status,
        paidAt: ch.completed_at,
        expiresAt: ch.expires_at,
        clientToken: ch.client_token,
        quotePreview: posQuoteBreakdown(ch, ch.pi_amount_quoted),
      },
    });
  }),
);

// ═════════════════════════════════════════════════════════════════════════════
// 4. x402 HTTP 402 PAYMENT REQUIRED DEMO & DASHBOARD TESTER
// ═════════════════════════════════════════════════════════════════════════════

v3Router.get(
  '/v1/x402/demo',
  requireMerchantAuth,
  pipegX402({ pricePi: 1, description: 'PegPay x402 AI-Agent Micro-Payment Demo' }),
  (_req, res) => {
    res.status(200).json({
      ok: true,
      protocol: 'PiPeg-x402',
      message: 'Payment verified! Protected AI-agent / programmatic API resource unlocked.',
      data: {
        feed: 'pipeg-premium-oracle',
        timestamp: Date.now(),
        signal: 'SETTLED_ON_PIPEG',
      },
    });
  },
);

v3Router.post(
  '/v1/dashboard/x402/test',
  requireSession,
  asyncHandler(async (req, res) => {
    const merchantId = getMerchantIdOrFail(req, res);
    if (!merchantId) return;
    const body = (req.body ?? {}) as {
      priceUsd?: number;
      description?: string;
      mode?: 'test' | 'live';
      action?: 'challenge' | 'simulate_and_verify';
      chargeId?: string;
    };
    const priceUsd = typeof body.priceUsd === 'number' && body.priceUsd > 0 ? Math.min(body.priceUsd, 100) : 0.25;
    const description = body.description?.trim() || 'PegPay x402 Programmatic API Call';
    const mode = body.mode === 'live' ? 'live' : 'test';

    if (body.action === 'simulate_and_verify') {
      if (mode !== 'test') {
        res.status(403).json({
          error: {
            code: 'SANDBOX_TEST_MODE_ONLY',
            message: 'x402 test settlement simulation is only allowed in Test Mode.',
          },
        });
        return;
      }
      const db = getDb();
      let chargeId = body.chargeId;
      let challenge = null;
      if (!chargeId) {
        challenge = await createX402Challenge({ merchantId, priceUsd, description, mode: 'test' });
        chargeId = challenge.chargeId;
      }
      const row = db
        .prepare(`SELECT id, pi_amount_quoted, usd_amount, mode FROM charges WHERE id=? AND merchant_id=?`)
        .get(chargeId, merchantId) as
        | { id: string; pi_amount_quoted: number; usd_amount: number; mode: string }
        | undefined;
      if (!row) {
        res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Charge not found' } });
        return;
      }
      if (row.mode !== 'test') {
        res.status(403).json({ error: { code: 'SANDBOX_TEST_MODE_ONLY', message: 'Cannot simulate live charge' } });
        return;
      }
      const now = nowMs();
      db.prepare(
        `UPDATE charges
            SET status='completed', entitlement_granted=1, pi_amount_paid=?, pi_payment_id=?, completed_at=?
          WHERE id=?`,
      ).run(row.pi_amount_quoted, `sim_x402_${row.id.slice(0, 8)}`, now, row.id);

      res.setHeader('X-Payment-Settled', 'true');
      res.status(200).json({
        status: 200,
        settled: true,
        chargeId: row.id,
        headers: { 'X-Payment-Settled': 'true', 'X-Payment-Proof': row.id },
        unlockedPayload: {
          ok: true,
          message: 'x402 proof verified — resource unlocked.',
          piAmountPaid: row.pi_amount_quoted,
        },
      });
      return;
    }

    const challenge = await createX402Challenge({ merchantId, priceUsd, description, mode });
    res.setHeader('WWW-Authenticate', 'PiPeg-x402');
    res.setHeader('X-Payment-Required', JSON.stringify(challenge));
    res.status(402).json({
      status: 402,
      headers: {
        'WWW-Authenticate': 'PiPeg-x402',
        'X-Payment-Required': challenge,
      },
      paymentRequired: challenge,
    });
  }),
);

// ═════════════════════════════════════════════════════════════════════════════
// 5. INSTANT MERCHANT PAYMENT ALERTS (Telegram, Discord, In-App / Push)
// ═════════════════════════════════════════════════════════════════════════════

const alertChannelSchema = z.object({
  type: z.enum(['telegram', 'discord', 'push']),
  label: z.string().trim().min(1).max(80),
  target: z.string().trim().min(1).max(500),
});

function formatAlertChannelForResponse(
  merchantId: string,
  row: { id: string; type: string; label: string; target: string; enabled: number; created_at: number; updated_at: number },
) {
  if (row.type !== 'telegram') return row;
  let masked = '••••';
  try {
    const raw = isEncryptedVaultValue(row.target)
      ? decryptVaultSecret(row.target, alertChannelVaultAad(merchantId, 'telegram'))
      : row.target;
    masked = maskTelegramTarget(raw);
  } catch {
    masked = '•••• (encrypted)';
  }
  return { ...row, target: masked, targetMasked: true };
}

v3Router.get(
  '/v1/dashboard/alerts/channels',
  requireSession,
  asyncHandler(async (req, res) => {
    const merchantId = getMerchantIdOrFail(req, res);
    if (!merchantId) return;
    const db = getDb();
    const rows = db
      .prepare(`SELECT id, type, label, target, enabled, created_at, updated_at FROM alert_channels WHERE merchant_id=? ORDER BY created_at DESC`)
      .all(merchantId) as Array<{ id: string; type: string; label: string; target: string; enabled: number; created_at: number; updated_at: number }>;
    const channels = rows.map((r) => formatAlertChannelForResponse(merchantId, r));
    res.json({ channels });
  }),
);

v3Router.post(
  '/v1/dashboard/alerts/channels',
  requireSession,
  asyncHandler(async (req, res) => {
    const merchantId = getMerchantIdOrFail(req, res);
    if (!merchantId) return;
    const body = alertChannelSchema.parse(req.body ?? {});

    if (body.type === 'discord') {
      const ssrf = validateWebhookUrl(body.target);
      if (!ssrf.ok) {
        res.status(400).json({ error: { code: 'INVALID_WEBHOOK_URL', message: ssrf.reason ?? 'Blocked Discord webhook URL' } });
        return;
      }
    }
    if (body.type === 'telegram' && body.target.startsWith('http')) {
      const ssrf = validateWebhookUrl(body.target);
      if (!ssrf.ok) {
        res.status(400).json({ error: { code: 'INVALID_WEBHOOK_URL', message: ssrf.reason ?? 'Blocked Telegram URL' } });
        return;
      }
    }

    let storedTarget = body.target;
    let responseTarget = body.target;
    if (body.type === 'telegram') {
      try {
        storedTarget = encryptVaultSecret(body.target, alertChannelVaultAad(merchantId, 'telegram'));
      } catch (err) {
        if (err instanceof VaultKeyUnconfiguredError) {
          res.status(503).json({ error: { code: err.code, message: err.message } });
          return;
        }
        throw err;
      }
      responseTarget = maskTelegramTarget(body.target);
    }

    const db = getDb();
    const id = uuidv4();
    const now = nowMs();
    db.prepare(
      `INSERT INTO alert_channels (id, merchant_id, type, label, target, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
    ).run(id, merchantId, body.type, body.label, storedTarget, now, now);

    res.status(201).json({
      channel: {
        id,
        type: body.type,
        label: body.label,
        target: responseTarget,
        ...(body.type === 'telegram' ? { targetMasked: true } : {}),
        enabled: 1,
        created_at: now,
        updated_at: now,
      },
    });
  }),
);

v3Router.delete(
  '/v1/dashboard/alerts/channels/:id',
  requireSession,
  asyncHandler(async (req, res) => {
    const merchantId = getMerchantIdOrFail(req, res);
    if (!merchantId) return;
    const db = getDb();
    const info = db
      .prepare(`DELETE FROM alert_channels WHERE id=? AND merchant_id=?`)
      .run(req.params['id'], merchantId);
    if (info.changes === 0) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Alert channel not found' } });
      return;
    }
    res.json({ deleted: true });
  }),
);

v3Router.post(
  '/v1/dashboard/alerts/test',
  requireSession,
  asyncHandler(async (req, res) => {
    const merchantId = getMerchantIdOrFail(req, res);
    if (!merchantId) return;
    const result = await dispatchMerchantAlert(merchantId, {
      eventType: 'alert.test',
      title: 'Test Payment Alert',
      message: 'Your PegPay instant payment alerts are connected and ready.',
      usdAmount: 19.99,
      piAmount: 375.12,
      chargeId: 'chg_test_preview',
      customerHandle: '@pioneer_demo',
      mode: 'test',
    });
    res.json({
      sent: true,
      ...result,
      templates: {
        telegram: formatTelegramPaymentAlert({
          eventType: 'charge.completed',
          title: 'Payment Received',
          message: 'Customer paid via PegPay Checkout',
          usdAmount: 19.99,
          piAmount: 375.12,
          mode: 'test',
        }, '<CHAT_ID>'),
        discord: formatDiscordPaymentAlert({
          eventType: 'charge.completed',
          title: 'Payment Received',
          message: 'Customer paid via PegPay Checkout',
          usdAmount: 19.99,
          piAmount: 375.12,
          mode: 'test',
        }),
      },
    });
  }),
);

v3Router.get(
  '/v1/dashboard/alerts/feed',
  requireSession,
  asyncHandler(async (req, res) => {
    const merchantId = getMerchantIdOrFail(req, res);
    if (!merchantId) return;
    const db = getDb();
    const events = db
      .prepare(
        `SELECT id, channel_id, channel_type, event_type, title, message, delivery_status, last_error, created_at
           FROM alert_events
          WHERE merchant_id=?
          ORDER BY created_at DESC
          LIMIT 40`,
      )
      .all(merchantId);
    res.json({ events });
  }),
);

// ═════════════════════════════════════════════════════════════════════════════
// 6. END-TO-END RECURRING SUBSCRIPTION RENEWALS (Simulated PiRC2 + Parked Mainnet)
// ═════════════════════════════════════════════════════════════════════════════

const createSubSchema = z.object({
  customerHandle: z.string().trim().min(2).max(60),
  planName: z.string().trim().min(2).max(100),
  usdAmount: z.number().positive().max(100_000),
  interval: z.enum(['weekly', 'monthly', 'yearly']).default('monthly'),
  mode: z.enum(['test', 'live']).default('test'),
  nextBillingAt: z.number().int().positive().optional(),
});

v3Router.post(
  '/v1/dashboard/subscriptions',
  requireSession,
  asyncHandler(async (req, res) => {
    const merchantId = getMerchantIdOrFail(req, res);
    if (!merchantId) return;
    const body = createSubSchema.parse(req.body ?? {});
    const db = getDb();
    const id = uuidv4();
    const now = nowMs();
    const nextBillingAt = body.nextBillingAt ?? now + intervalToMs(body.interval);
    // Always use simulated_pirc2 until PI_MAINNET_PIRC2_ENABLED=true
    const liveAdapter = new LivePiRC2RenewalAdapter();
    const adapter = body.mode === 'live' && liveAdapter.isEnabled() ? 'live_pirc2' : 'simulated_pirc2';

    db.prepare(
      `INSERT INTO subscriptions
         (id, merchant_id, customer_handle, plan_name, usd_amount, interval, status, adapter, mode, next_billing_at, last_billed_at, renewal_count, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, NULL, 0, ?, ?)`,
    ).run(id, merchantId, body.customerHandle, body.planName, body.usdAmount, body.interval, adapter, body.mode, nextBillingAt, now, now);

    const subscription = db.prepare(`SELECT * FROM subscriptions WHERE id=?`).get(id);
    res.status(201).json({ subscription });
  }),
);

v3Router.get(
  '/v1/dashboard/subscriptions',
  requireSession,
  asyncHandler(async (req, res) => {
    const merchantId = getMerchantIdOrFail(req, res);
    if (!merchantId) return;
    const db = getDb();
    const subs = db
      .prepare(`SELECT * FROM subscriptions WHERE merchant_id=? ORDER BY created_at DESC LIMIT 50`)
      .all(merchantId) as SubscriptionRow[];

    const renewals = db
      .prepare(`SELECT * FROM subscription_renewals WHERE merchant_id=? ORDER BY created_at DESC LIMIT 100`)
      .all(merchantId) as Array<Record<string, unknown>>;

    const bySub = new Map<string, Array<Record<string, unknown>>>();
    for (const r of renewals) {
      const sid = String(r['subscription_id']);
      if (!bySub.has(sid)) bySub.set(sid, []);
      bySub.get(sid)!.push(r);
    }

    const liveAdapter = new LivePiRC2RenewalAdapter();
    res.json({
      subscriptions: subs.map((s) => ({ ...s, renewals: (bySub.get(s.id) ?? []).slice(0, 10) })),
      mainnetHook: {
        adapter: liveAdapter.name,
        featureFlag: liveAdapter.featureFlag,
        enabled: liveAdapter.isEnabled(),
      },
    });
  }),
);

v3Router.post(
  '/v1/dashboard/subscriptions/:id/renew',
  requireSession,
  asyncHandler(async (req, res) => {
    const merchantId = getMerchantIdOrFail(req, res);
    if (!merchantId) return;
    const db = getDb();
    const sub = db
      .prepare(`SELECT * FROM subscriptions WHERE id=? AND merchant_id=?`)
      .get(req.params['id'], merchantId) as SubscriptionRow | undefined;
    if (!sub) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Subscription not found' } });
      return;
    }
    if (sub.status !== 'active') {
      res.status(409).json({
        error: { code: 'SUBSCRIPTION_NOT_ACTIVE', message: `Cannot renew subscription with status '${sub.status}'` },
      });
      return;
    }
    const adapter = getRenewalAdapter(sub.adapter);
    const renewal = await adapter.executeRenewal(sub);
    const updated = db.prepare(`SELECT * FROM subscriptions WHERE id=?`).get(sub.id);
    res.status(201).json({ renewal, subscription: updated });
  }),
);

v3Router.post(
  '/v1/dashboard/subscriptions/run-due',
  requireSession,
  asyncHandler(async (req, res) => {
    const merchantId = getMerchantIdOrFail(req, res);
    if (!merchantId) return;
    const db = getDb();
    const now = nowMs();
    const dueSubs = db
      .prepare(
        `SELECT * FROM subscriptions
          WHERE merchant_id=? AND status='active' AND next_billing_at <= ?
          ORDER BY next_billing_at ASC`,
      )
      .all(merchantId, now) as SubscriptionRow[];

    const results: Array<{ subscriptionId: string; status: 'succeeded' | 'failed'; renewal?: unknown; error?: string }> = [];
    for (const sub of dueSubs) {
      try {
        const adapter = getRenewalAdapter(sub.adapter);
        const renewal = await adapter.executeRenewal(sub);
        results.push({ subscriptionId: sub.id, status: 'succeeded', renewal });
      } catch (err) {
        results.push({
          subscriptionId: sub.id,
          status: 'failed',
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    res.json({ processed: results.length, results });
  }),
);

function setSubscriptionStatus(targetStatus: 'active' | 'paused' | 'cancelled') {
  return asyncHandler(async (req, res) => {
    const merchantId = getMerchantIdOrFail(req, res);
    if (!merchantId) return;
    const db = getDb();
    const sub = db
      .prepare(`SELECT * FROM subscriptions WHERE id=? AND merchant_id=?`)
      .get(req.params['id'], merchantId) as SubscriptionRow | undefined;
    if (!sub) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Subscription not found' } });
      return;
    }
    if (sub.status === 'cancelled' && targetStatus !== 'cancelled') {
      res.status(409).json({ error: { code: 'SUBSCRIPTION_CANCELLED', message: 'Cancelled subscriptions cannot be resumed' } });
      return;
    }
    db.prepare(`UPDATE subscriptions SET status=?, updated_at=? WHERE id=?`).run(targetStatus, nowMs(), sub.id);
    const updated = db.prepare(`SELECT * FROM subscriptions WHERE id=?`).get(sub.id);
    res.json({ subscription: updated });
  });
}

v3Router.post('/v1/dashboard/subscriptions/:id/pause', requireSession, setSubscriptionStatus('paused'));
v3Router.post('/v1/dashboard/subscriptions/:id/resume', requireSession, setSubscriptionStatus('active'));
v3Router.post('/v1/dashboard/subscriptions/:id/cancel', requireSession, setSubscriptionStatus('cancelled'));

// ═════════════════════════════════════════════════════════════════════════════
// 8. PER-MERCHANT ENCRYPTED PI API KEY VAULT & ALLOWED ORIGINS (/v1/dashboard/pi-app)
// ═════════════════════════════════════════════════════════════════════════════

v3Router.get(
  '/v1/dashboard/pi-app',
  requireSession,
  asyncHandler(async (req, res) => {
    const merchantId = req.pipegSession!.merchantId;
    if (!merchantId) {
      res.status(403).json({ error: { code: 'NO_MERCHANT', message: 'No merchant linked to session' } });
      return;
    }
    res.json({ piApp: getMerchantPiAppStatus(getDb(), merchantId) });
  }),
);

v3Router.put(
  '/v1/dashboard/pi-app',
  requireSession,
  asyncHandler(async (req, res) => {
    const merchantId = req.pipegSession!.merchantId;
    if (!merchantId) {
      res.status(403).json({ error: { code: 'NO_MERCHANT', message: 'No merchant linked to session' } });
      return;
    }
    const body = (req.body ?? {}) as {
      piAppId?: string | null;
      allowedOrigins?: string | string[] | null;
      mode?: string;
      piApiKey?: string;
    };
    const mode: PiKeyMode = body.mode === 'live' ? 'live' : 'test';
    try {
      const piApp = saveMerchantPiAppConfig(getDb(), merchantId, {
        piAppId: body.piAppId,
        allowedOrigins: body.allowedOrigins,
        mode,
        piApiKey: typeof body.piApiKey === 'string' ? body.piApiKey : undefined,
      });
      res.json({ piApp });
    } catch (err) {
      if (err instanceof VaultKeyUnconfiguredError) throw err;
      res.status(400).json({
        error: {
          code: 'INVALID_PI_APP_CONFIG',
          message: err instanceof Error ? err.message : 'Invalid Pi App configuration',
        },
      });
    }
  }),
);

v3Router.delete(
  '/v1/dashboard/pi-app',
  requireSession,
  asyncHandler(async (req, res) => {
    const merchantId = req.pipegSession!.merchantId;
    if (!merchantId) {
      res.status(403).json({ error: { code: 'NO_MERCHANT', message: 'No merchant linked to session' } });
      return;
    }
    const rawMode = String(req.query['mode'] ?? (req.body as { mode?: string } | undefined)?.mode ?? 'test');
    const mode: PiKeyMode = rawMode === 'live' ? 'live' : 'test';
    const piApp = clearMerchantPiApiKey(getDb(), merchantId, mode);
    res.json({ piApp });
  }),
);

v3Router.post(
  '/v1/dashboard/pi-app/verify',
  requireSession,
  asyncHandler(async (req, res) => {
    const merchantId = req.pipegSession!.merchantId;
    if (!merchantId) {
      res.status(403).json({ error: { code: 'NO_MERCHANT', message: 'No merchant linked to session' } });
      return;
    }
    const body = (req.body ?? {}) as { mode?: string };
    const mode: PiKeyMode = body.mode === 'live' ? 'live' : 'test';
    const status = getMerchantPiAppStatus(getDb(), merchantId);
    const resolved = resolveMerchantPiApiKey(getDb(), merchantId, mode);
    if (mode === 'live' && (resolved.source === 'none' || !resolved.apiKey)) {
      res.status(422).json({
        error: {
          code: 'MERCHANT_PI_KEY_REQUIRED',
          message: 'Merchant must connect a live Pi Developer Portal API key in Developers before accepting live Pi payments.',
        },
      });
      return;
    }
    if (!resolved.apiKey) {
      res.status(200).json({
        verified: false,
        mode,
        source: 'none',
        message: `No ${mode} Pi API key is configured. Add your Pi Developer Portal key to enable direct settlement.`,
        piApp: status,
      });
      return;
    }
    const looksValid = resolved.apiKey.length >= 16 && !/\s/.test(resolved.apiKey);
    res.status(200).json({
      verified: looksValid,
      mode,
      source: resolved.source,
      message: looksValid
        ? resolved.source === 'merchant_vault'
          ? `Encrypted ${mode} Pi API key verified in vault (direct settlement active).`
          : `Using PegPay platform fallback key for ${mode} mode.`
        : 'Saved Pi API key format looks invalid (must be at least 16 non-whitespace characters).',
      piApp: status,
    });
  }),
);

// ═════════════════════════════════════════════════════════════════════════════
// 9. INCOMPLETE PI PAYMENT RECOVERY & ISOLATED TEST-MODE SIMULATION
// ═════════════════════════════════════════════════════════════════════════════

v3Router.post(
  '/v1/public/pi/incomplete-payment',
  asyncHandler(async (req, res) => {
    const body = (req.body ?? {}) as {
      paymentId?: string;
      txid?: string;
      chargeId?: string;
    };
    const paymentId = typeof body.paymentId === 'string' ? body.paymentId.trim() : '';
    if (!paymentId) {
      res.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'paymentId is required' } });
      return;
    }
    const db = getDb();
    const row = (body.chargeId
      ? db.prepare(`SELECT id, merchant_id, status, pi_amount_quoted, pi_payment_id FROM charges WHERE id=?`).get(body.chargeId)
      : db.prepare(`SELECT id, merchant_id, status, pi_amount_quoted, pi_payment_id FROM charges WHERE pi_payment_id=?`).get(paymentId)) as
      | { id: string; merchant_id: string; status: string; pi_amount_quoted: number; pi_payment_id: string | null }
      | undefined;

    if (!row) {
      res.json({ recovered: false, reason: 'No matching PegPay charge found for this incomplete payment' });
      return;
    }
    if (row.status === 'completed') {
      res.json({ recovered: true, status: 'completed', chargeId: row.id, receiptUrl: `/receipt/${row.id}` });
      return;
    }
    if (body.txid && typeof body.txid === 'string' && body.txid.trim()) {
      if (row.status === 'pending') {
        await approveCharge({ chargeId: row.id, merchantId: row.merchant_id, piPaymentId: paymentId });
      }
      const completed = await completeCharge({
        chargeId: row.id,
        merchantId: row.merchant_id,
        piPaymentId: paymentId,
        txid: body.txid.trim(),
        paidPiAmount: row.pi_amount_quoted,
      });
      res.json({ recovered: true, status: completed.status, chargeId: completed.id, receiptUrl: `/receipt/${completed.id}` });
      return;
    }
    if (row.status === 'pending') {
      const approved = await approveCharge({ chargeId: row.id, merchantId: row.merchant_id, piPaymentId: paymentId });
      res.json({ recovered: true, status: approved.status, chargeId: approved.id });
      return;
    }
    res.json({ recovered: true, status: row.status, chargeId: row.id });
  }),
);

v3Router.post(
  '/v1/public/checkout/:slug/simulate-test',
  asyncHandler(async (req, res) => {
    const db = getDb();
    const link = db
      .prepare(`SELECT id, merchant_id, slug, title, usd_amount, mode FROM checkout_links WHERE slug=? AND active=1`)
      .get(req.params['slug']) as
      | { id: string; merchant_id: string; slug: string; title: string; usd_amount: number; mode: string }
      | undefined;
    if (!link) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Checkout link not found' } });
      return;
    }
    if (link.mode !== 'test') {
      res.status(403).json({
        error: {
          code: 'LIVE_MODE_ONLY',
          message: 'Simulated completion is only allowed for Test Mode checkout links.',
        },
      });
      return;
    }
    const quote = await createQuote({ merchantId: link.merchant_id, usdAmount: link.usd_amount });
    const charge = await createCharge({
      merchantId: link.merchant_id,
      quoteId: quote.id,
      idempotencyKey: uuidv4(),
      productRef: `checkout:${link.slug}`,
      metadata: { title: link.title, simulatedTest: true, checkoutSlug: link.slug },
    });
    const now = nowMs();
    const simPaymentId = `sim_pi_${uuidv4().slice(0, 12)}`;
    db.prepare(
      `UPDATE charges SET status='completed', mode='test', pi_payment_id=?, pi_amount_paid=?, entitlement_granted=1, approved_at=?, completed_at=? WHERE id=?`,
    ).run(simPaymentId, charge.piAmountQuoted, now, now, charge.id);
    res.status(201).json({
      simulated: true,
      mode: 'test',
      charge: {
        ...charge,
        status: 'completed',
        piPaymentId: simPaymentId,
        piAmountPaid: charge.piAmountQuoted,
        completedAt: now,
      },
      receiptUrl: `/receipt/${charge.id}`,
    });
  }),
);
