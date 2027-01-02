/**
 * PegPay Merchant Features v2:
 *
 * 1. Hosted Pi Checkout Link Builder (/v1/dashboard/checkout-links, /v1/public/checkout/:slug)
 * 2. Embeddable "Pay with Pi" Button & JS Snippet support (uses checkout links & catalog)
 * 3. Recurring Pi Subscriptions & Invoices (/v1/dashboard/invoices, /v1/public/invoices/:id)
 * 4. Real-Time Webhook Delivery Log, Retry & Signature Tester (/v1/dashboard/webhooks/*)
 * 5. Customer & Payment Search Ledger + RFC-4180 CSV Export (/v1/dashboard/ledger, /export.csv)
 * 6. Shareable Customer Receipt Links (/v1/public/receipts/:id)
 * 7. Test-Mode Sandbox Payment Simulator (/v1/dashboard/sandbox/simulate — strictly Test Mode ONLY)
 * 8. Merchant Analytics Dashboard (/v1/dashboard/analytics)
 */

import { Router } from 'express';
import { z } from 'zod';
import { v4 as uuidv4 } from 'uuid';
import { asyncHandler } from '../errors';
import { requireSession } from '../../auth/middleware';
import { getDb, nowMs } from '../../db';
import { getConfig } from '../../config';
import { getPriceService } from '../../price/service';
import { computePiAmount, sumPiExact, sumUsdExact, usdToCents, centsToUsd } from '../../pegging/compute';
import crypto from 'crypto';
import { createQuote, createFixedPiQuote, consumeQuote } from '../../pegging/quotes';
import {
  computeShortfallStroops,
  extractTopUpMeta,
  parseChargeMetadata,
  resolveFixedPiTopUpForLink,
  stroopsToPiNumber,
  stroopsToPiString,
  topUpLinkIdForCharge,
  topUpSlugForCharge,
} from '../../payment/topup';
import { createCharge } from '../../payment/service';
import { getEffectiveTier, isPaidTier } from '../../billing/pro-plan';
import { buildSignatureHeader, verifySignatureWithReplayProtection } from '../../webhooks/verify';
import { attemptDelivery } from '../../webhooks/delivery';
import { validateWebhookUrl } from '../../webhooks/ssrf';
import { ensureMerchantWebhookSecret } from '../../merchants/service';
import { audit } from '../../audit';

const router = Router();

// ── Helpers ───────────────────────────────────────────────────────────────────

function slugify(input: string): string {
  const base = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 42);
  return base || 'checkout';
}

/** Escape a single cell per RFC 4180 CSV specification. */

function getMerchantBrandingIfEntitled(merchantId: string): {
  isPaid: boolean;
  branding: { logoUrl: string | null; accentColor: string | null; thankYou: string | null };
} {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT subscription_tier, tier_expires_at, brand_logo_url, brand_accent_color, brand_thank_you
         FROM merchants WHERE id=?`,
    )
    .get(merchantId) as
    | {
        subscription_tier: string | null;
        tier_expires_at: number | null;
        brand_logo_url: string | null;
        brand_accent_color: string | null;
        brand_thank_you: string | null;
      }
    | undefined;
  const eff = getEffectiveTier(row?.subscription_tier ?? 'free', row?.tier_expires_at ?? null);
  const paid = isPaidTier(eff.tier);
  return {
    isPaid: paid,
    branding: paid
      ? {
          logoUrl: row?.brand_logo_url ?? null,
          accentColor: row?.brand_accent_color ?? null,
          thankYou: row?.brand_thank_you ?? null,
        }
      : { logoUrl: null, accentColor: null, thankYou: null },
  };
}

export function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  let str = String(value);
  // Neutralize spreadsheet formula injection while preserving readability
  if (/^[=+\-@]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function getMerchantRow(merchantId: string) {
  const db = getDb();
  return db
    .prepare(`SELECT id, name, pi_payee_username, webhook_url, buffer_override, fee_rate FROM merchants WHERE id=?`)
    .get(merchantId) as
    | {
        id: string;
        name: string;
        pi_payee_username: string;
        webhook_url: string | null;
        buffer_override: number | null;
        fee_rate: number;
      }
    | undefined;
}

function resolveBuffer(merchantBufferOverride: number | null | undefined): number {
  const cfg = getConfig();
  return typeof merchantBufferOverride === 'number' && isFinite(merchantBufferOverride)
    ? merchantBufferOverride
    : cfg.DEFAULT_BUFFER;
}

// ── Schemas ───────────────────────────────────────────────────────────────────

const checkoutLinkCreateSchema = z.object({
  title: z.string().min(1).max(120),
  description: z.string().max(400).optional(),
  displayName: z.string().min(1).max(100).optional(),
  brandColor: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/, 'brandColor must be a 6-digit hex color')
    .default('#0F6B70'),
  slug: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{1,58}[a-z0-9]$/, 'slug must be 3-60 lowercase alphanumeric/hyphen chars')
    .optional(),
  productId: z.string().optional(),
  usdAmount: z.number().positive().max(100_000),
  mode: z.enum(['test', 'live']).default('test'),
});

const checkoutLinkUpdateSchema = z.object({
  title: z.string().min(1).max(120).optional(),
  description: z.string().max(400).nullable().optional(),
  displayName: z.string().min(1).max(100).optional(),
  brandColor: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .optional(),
  usdAmount: z.number().positive().max(100_000).optional(),
  mode: z.enum(['test', 'live']).optional(),
  active: z.boolean().optional(),
});

const invoiceCreateSchema = z.object({
  customerHandle: z.string().min(1).max(80),
  title: z.string().min(1).max(140),
  description: z.string().max(400).optional(),
  usdAmount: z.number().positive().max(100_000),
  interval: z.enum(['one_time', 'weekly', 'monthly', 'yearly']).default('monthly'),
  dueDate: z.number().int().positive(),
  mode: z.enum(['test', 'live']).default('test'),
});

const invoiceUpdateSchema = z.object({
  status: z.enum(['open', 'paid', 'overdue', 'cancelled']).optional(),
  dueDate: z.number().int().positive().optional(),
});

const webhookConfigSchema = z.object({
  webhookUrl: z
    .string()
    .url()
    .refine((u) => u.startsWith('https://') || u.startsWith('http://localhost') || u.startsWith('http://127.0.0.1'), {
      message: 'Webhook URL must use https:// (or localhost for local testing)',
    })
    .nullable(),
});

const webhookVerifySchema = z.object({
  payload: z.string().min(1),
  signature: z.string().optional(),
  secret: z.string().min(1),
  timestampMs: z.number().int().optional(),
  maxSkewSeconds: z.number().int().min(1).max(86400).default(300),
  mode: z.enum(['verify', 'sign']).default('verify'),
});

const sandboxSimulateSchema = z.object({
  mode: z.enum(['test', 'live']).default('test'),
  usdAmount: z.number().positive().max(10_000).default(10),
  productRef: z.string().max(80).optional(),
  customerHandle: z.string().max(80).default('@sandbox_pioneer'),
  invoiceId: z.string().optional(),
  outcome: z.enum(['completed', 'failed', 'partial_refund', 'full_refund']).default('completed'),
  partialRefundUsd: z.number().positive().optional(),
});

// ═════════════════════════════════════════════════════════════════════════════
// 1. HOSTED CHECKOUT LINKS (Builder + Public /pay/:slug)
// ═════════════════════════════════════════════════════════════════════════════

router.get(
  '/v1/dashboard/checkout-links',
  requireSession,
  asyncHandler(async (req, res) => {
    const db = getDb();
    const merchantId = req.pipegSession!.merchantId ?? '';
    if (!merchantId) { res.status(403).json({ error: { code: 'NO_MERCHANT', message: 'No merchant linked to session' } }); return; }
    const mode = req.query['mode'] === 'test' || req.query['mode'] === 'live' ? req.query['mode'] : null;

    const rows = mode
      ? db
          .prepare(`SELECT * FROM checkout_links WHERE merchant_id=? AND mode=? ORDER BY created_at DESC`)
          .all(merchantId, mode)
      : db
          .prepare(`SELECT * FROM checkout_links WHERE merchant_id=? ORDER BY created_at DESC`)
          .all(merchantId);

    // Latest charge per link -> Paid / Pending / Expired (pending past the 90s quote TTL counts as Expired)
    const latest = db
      .prepare(
        `SELECT c.product_ref, c.status, c.created_at, q.expires_at AS quote_expires_at
           FROM charges c LEFT JOIN quotes q ON q.id = c.quote_id
          WHERE c.merchant_id=? AND c.product_ref LIKE 'checkout:%'
          ORDER BY c.created_at ASC`,
      )
      .all(merchantId) as Array<{ product_ref: string; status: string; created_at: number; quote_expires_at: number | null }>;
    const bySlug = new Map<string, { status: string; count: number; paid: number }>();
    for (const c of latest) {
      const slug = c.product_ref.slice('checkout:'.length);
      const prev = bySlug.get(slug) ?? { status: 'none', count: 0, paid: 0 };
      bySlug.set(slug, {
        status: computeEffectiveChargeStatus(c.status, c.created_at, c.quote_expires_at),
        count: prev.count + 1,
        paid: prev.paid + (c.status === 'completed' ? 1 : 0),
      });
    }
    const withStatus = (rows as Array<{ id: string; merchant_id: string; slug: string }>).map((l) => {
      const st = bySlug.get(l.slug);
      const topUp = resolveFixedPiTopUpForLink(db, l);
      return {
        ...l,
        paymentStatus: st ? st.status : 'none',
        paymentCount: st?.count ?? 0,
        paidCount: st?.paid ?? 0,
        ...(topUp
          ? topUp.unmatched
            ? {
                fixedPiTopUp: true,
                topUpUnmatched: true,
              }
            : {
                fixedPiTopUp: true,
                shortfallStroops: topUp.shortfallStroops.toString(),
                shortfallPi: topUp.piAmountStr,
                originalChargeId: topUp.originalChargeId,
                topUpSettled: topUp.settled,
              }
          : {}),
      };
    });
    res.json({ checkoutLinks: withStatus });
  }),
);

router.post(
  '/v1/dashboard/checkout-links',
  requireSession,
  asyncHandler(async (req, res) => {
    const body = checkoutLinkCreateSchema.parse(req.body ?? {});
    const db = getDb();
    const merchantId = req.pipegSession!.merchantId ?? '';
    if (!merchantId) { res.status(403).json({ error: { code: 'NO_MERCHANT', message: 'No merchant linked to session' } }); return; }
    const merchant = getMerchantRow(merchantId);
    if (!merchant) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Merchant not found' } });
      return;
    }

    const id = uuidv4();
    const now = nowMs();
    const slug = body.slug ?? `${slugify(body.title)}-${id.slice(0, 6)}`;

    const existing = db.prepare(`SELECT id FROM checkout_links WHERE slug=?`).get(slug);
    if (existing) {
      res.status(409).json({ error: { code: 'SLUG_TAKEN', message: `Checkout slug "${slug}" is already in use` } });
      return;
    }

    try {
      db.prepare(
        `INSERT INTO checkout_links
           (id, merchant_id, slug, title, description, display_name, brand_color, product_id, usd_amount, mode, active, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,1,?,?)`,
      ).run(
        id,
        merchantId,
        slug,
        body.title,
        body.description ?? null,
        body.displayName ?? merchant.name,
        body.brandColor,
        body.productId ?? null,
        body.usdAmount,
        body.mode,
        now,
        now,
      );
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/UNIQUE constraint failed|SQLITE_CONSTRAINT/i.test(msg)) {
        res.status(409).json({
          error: { code: 'SLUG_TAKEN', message: `Checkout slug "${slug}" is already in use; please retry.` },
        });
        return;
      }
      throw err;
    }

    const created = db.prepare(`SELECT * FROM checkout_links WHERE id=?`).get(id);
    res.status(201).json({ checkoutLink: created, sharePath: `/pay/${slug}` });
  }),
);

router.patch(
  '/v1/dashboard/checkout-links/:id',
  requireSession,
  asyncHandler(async (req, res) => {
    const body = checkoutLinkUpdateSchema.parse(req.body ?? {});
    const db = getDb();
    const merchantId = req.pipegSession!.merchantId ?? '';
    if (!merchantId) { res.status(403).json({ error: { code: 'NO_MERCHANT', message: 'No merchant linked to session' } }); return; }
    const existing = db
      .prepare(`SELECT * FROM checkout_links WHERE id=? AND merchant_id=?`)
      .get(req.params['id'], merchantId) as Record<string, unknown> | undefined;

    if (!existing) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Checkout link not found' } });
      return;
    }

    const now = nowMs();
    db.prepare(
      `UPDATE checkout_links
         SET title=?, description=?, display_name=?, brand_color=?, usd_amount=?, mode=?, active=?, updated_at=?
       WHERE id=? AND merchant_id=?`,
    ).run(
      body.title ?? existing['title'],
      body.description !== undefined ? body.description : existing['description'],
      body.displayName ?? existing['display_name'],
      body.brandColor ?? existing['brand_color'],
      body.usdAmount ?? existing['usd_amount'],
      body.mode ?? existing['mode'],
      body.active !== undefined ? (body.active ? 1 : 0) : existing['active'],
      now,
      req.params['id'],
      merchantId,
    );

    const updated = db.prepare(`SELECT * FROM checkout_links WHERE id=?`).get(req.params['id']);
    res.json({ checkoutLink: updated });
  }),
);

router.delete(
  '/v1/dashboard/checkout-links/:id',
  requireSession,
  asyncHandler(async (req, res) => {
    const db = getDb();
    const info = db
      .prepare(`DELETE FROM checkout_links WHERE id=? AND merchant_id=?`)
      .run(req.params['id'], req.pipegSession!.merchantId ?? '');
    if (info.changes === 0) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Checkout link not found' } });
      return;
    }
    res.json({ deleted: true, id: req.params['id'] });
  }),
);

/**
 * Server-derived fixed-Pi shortfall top-up link tied 1:1 to an original short-paid charge.
 * Idempotent: repeat taps or reloads reuse the existing open link instead of creating duplicates.
 */
router.post(
  '/v1/dashboard/charges/:id/top-up-link',
  requireSession,
  asyncHandler(async (req, res) => {
    const db = getDb();
    const merchantId = req.pipegSession!.merchantId ?? '';
    if (!merchantId) { res.status(403).json({ error: { code: 'NO_MERCHANT', message: 'No merchant linked to session' } }); return; }

    const charge = db
      .prepare(
        `SELECT c.*, cl.title AS link_title
           FROM charges c
           LEFT JOIN checkout_links cl ON cl.merchant_id = c.merchant_id AND c.product_ref = 'checkout:' || cl.slug
          WHERE c.id = ? AND c.merchant_id = ?`,
      )
      .get(req.params['id'], merchantId) as
      | {
          id: string;
          merchant_id: string;
          product_ref: string | null;
          link_title: string | null;
          pi_amount_quoted: number;
          pi_amount_paid: number | null;
          pi_usd_rate: number;
          status: string;
          mode: string | null;
          metadata: string | null;
        }
      | undefined;

    if (!charge) {
      res.status(404).json({ error: { code: 'CHARGE_NOT_FOUND', message: 'Charge not found' } });
      return;
    }

    const shortfallStroops = computeShortfallStroops(charge);
    if (shortfallStroops <= 0n) {
      res.status(409).json({
        error: { code: 'ALREADY_SETTLED', message: 'This payment has no remaining Pi shortfall.' },
      });
      return;
    }

    const shortfallPiStr = stroopsToPiString(shortfallStroops);
    const shortfallPiNum = stroopsToPiNumber(shortfallStroops);
    const existingMeta = parseChargeMetadata(charge.metadata);
    const existingTopUp = extractTopUpMeta(charge.metadata);
    const canonicalLinkId = topUpLinkIdForCharge(charge.id);

    let existingLink: Record<string, unknown> | undefined;
    if (existingTopUp?.checkoutLinkId) {
      existingLink = db
        .prepare(`SELECT * FROM checkout_links WHERE id = ? AND merchant_id = ?`)
        .get(existingTopUp.checkoutLinkId, merchantId) as Record<string, unknown> | undefined;
    }
    if (!existingLink) {
      existingLink = db
        .prepare(`SELECT * FROM checkout_links WHERE id = ? AND merchant_id = ?`)
        .get(canonicalLinkId, merchantId) as Record<string, unknown> | undefined;
    }

    if (
      existingLink &&
      existingLink['active'] === 1 &&
      existingTopUp &&
      existingTopUp.status === 'open' &&
      existingTopUp.shortfallStroops === shortfallStroops.toString()
    ) {
      const reusedSlug = String(existingLink['slug']);
      res.status(200).json({
        checkoutLink: {
          ...existingLink,
          fixedPiTopUp: true,
          shortfallStroops: shortfallStroops.toString(),
          shortfallPi: shortfallPiStr,
          originalChargeId: charge.id,
        },
        sharePath: `/pay/${reusedSlug}`,
        reused: true,
        topUp: {
          ...existingTopUp,
          slug: reusedSlug,
          sharePath: `/pay/${reusedSlug}`,
          originalChargeId: charge.id,
        },
      });
      return;
    }

    let slug = existingLink ? String(existingLink['slug']) : topUpSlugForCharge(charge.id);
    if (!existingLink) {
      const baseSlug = slug;
      let collision = db.prepare(`SELECT id FROM checkout_links WHERE slug = ?`).get(slug);
      for (let attempt = 0; collision && attempt < 5; attempt++) {
        const suffix = uuidv4().replace(/-/g, '').slice(0, 6);
        slug = `${baseSlug.slice(0, 53)}-${suffix}`;
        collision = db.prepare(`SELECT id FROM checkout_links WHERE slug = ?`).get(slug);
      }
      if (collision) {
        res.status(409).json({
          error: { code: 'SLUG_TAKEN', message: 'Could not allocate a unique top-up checkout slug; please retry.' },
        });
        return;
      }
    }

    const merchant = getMerchantRow(merchantId);
    if (!merchant) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Merchant not found' } });
      return;
    }

    const now = nowMs();
    const itemTitle = resolveItemTitle(charge.product_ref, charge.link_title, charge.metadata);
    const title = (`Top-up for ${itemTitle}`).slice(0, 120);
    const description = `Exact Pi shortfall top-up (${shortfallPiStr} Pi) for payment ${charge.id.slice(0, 8)}`;
    const refUsd = Math.max(0.01, Math.round(shortfallPiNum * (Number(charge.pi_usd_rate) || 0.05) * 100) / 100);
    const mode = charge.mode === 'live' ? 'live' : 'test';

    let linkId: string;
    if (existingLink) {
      linkId = String(existingLink['id']);
      db.prepare(
        `UPDATE checkout_links
            SET title = ?, description = ?, usd_amount = ?, mode = ?, active = 1, updated_at = ?
          WHERE id = ? AND merchant_id = ?`,
      ).run(title, description, refUsd, mode, now, linkId, merchantId);
    } else {
      linkId = canonicalLinkId;
      const baseSlug = topUpSlugForCharge(charge.id);
      let inserted = false;
      for (let insertAttempt = 0; insertAttempt < 3; insertAttempt++) {
        try {
          db.prepare(
            `INSERT INTO checkout_links
               (id, merchant_id, slug, title, description, display_name, brand_color, product_id, usd_amount, mode, active, created_at, updated_at)
             VALUES (?,?,?,?,?,?,?,?,?,?,1,?,?)`,
          ).run(linkId, merchantId, slug, title, description, merchant.name, '#0F6B70', null, refUsd, mode, now, now);
          inserted = true;
          break;
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!/UNIQUE constraint failed|SQLITE_CONSTRAINT/i.test(msg)) throw err;
          if (/checkout_links\.slug/i.test(msg) && insertAttempt < 2) {
            const suffix = uuidv4().replace(/-/g, '').slice(0, 6);
            slug = `${baseSlug.slice(0, 53)}-${suffix}`;
            continue;
          }
          res.status(409).json({
            error: { code: 'SLUG_TAKEN', message: 'Could not allocate a unique top-up checkout slug; please retry.' },
          });
          return;
        }
      }
      if (!inserted) {
        res.status(409).json({
          error: { code: 'SLUG_TAKEN', message: 'Could not allocate a unique top-up checkout slug; please retry.' },
        });
        return;
      }
    }

    const topUpRecord = {
      checkoutLinkId: linkId,
      slug,
      shortfallStroops: shortfallStroops.toString(),
      shortfallPi: shortfallPiStr,
      status: 'open' as const,
      createdAt: existingTopUp?.createdAt || now,
    };
    existingMeta['topUp'] = topUpRecord;
    db.prepare(`UPDATE charges SET metadata = ? WHERE id = ? AND merchant_id = ?`).run(
      JSON.stringify(existingMeta),
      charge.id,
      merchantId,
    );

    const created = db.prepare(`SELECT * FROM checkout_links WHERE id = ?`).get(linkId) as Record<string, unknown>;
    res.status(201).json({
      checkoutLink: {
        ...created,
        fixedPiTopUp: true,
        shortfallStroops: shortfallStroops.toString(),
        shortfallPi: shortfallPiStr,
        originalChargeId: charge.id,
      },
      sharePath: `/pay/${slug}`,
      reused: false,
      topUp: {
        ...topUpRecord,
        sharePath: `/pay/${slug}`,
        originalChargeId: charge.id,
      },
    });
  }),
);

/** Public: fetch hosted checkout link details + live Pi quote preview (fail-closed if price unavailable). */
router.get(
  '/v1/public/checkout/:slug',
  asyncHandler(async (req, res) => {
    const db = getDb();
    const link = db
      .prepare(
        `SELECT cl.*, m.pi_payee_username, m.buffer_override, m.fee_rate,
                m.pi_api_key_test_enc, m.pi_api_key_live_enc
           FROM checkout_links cl
           JOIN merchants m ON m.id = cl.merchant_id
          WHERE cl.slug=? AND cl.active=1`,
      )
      .get(req.params['slug']) as
      | {
          id: string;
          merchant_id: string;
          slug: string;
          title: string;
          description: string | null;
          display_name: string;
          brand_color: string;
          usd_amount: number;
          mode: string;
          pi_payee_username: string;
          buffer_override: number | null;
          fee_rate: number;
          pi_api_key_test_enc: string | null;
          pi_api_key_live_enc: string | null;
        }
      | undefined;

    if (!link) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Checkout link not found or inactive' } });
      return;
    }

    const linkBranding = getMerchantBrandingIfEntitled(link.merchant_id).branding;
    const fixedTopUp = resolveFixedPiTopUpForLink(db, link);
    if (fixedTopUp) {
      if (fixedTopUp.unmatched) {
        res.status(404).json({
          error: { code: 'TOPUP_LINK_UNMATCHED', message: fixedTopUp.errorMessage ?? 'This shortfall top-up link could not be matched to its original payment.' },
        });
        return;
      }
      if (fixedTopUp.settled) {
        res.status(409).json({
          error: { code: 'ALREADY_SETTLED', message: 'This shortfall top-up has already been paid.' },
        });
        return;
      }
      res.json({
        branding: linkBranding,
        checkout: {
          id: link.id,
          slug: link.slug,
          title: link.title,
          description: link.description,
          displayName: link.display_name,
          payeeUsername: link.pi_payee_username,
          brandColor: link.brand_color,
          usdAmount: link.usd_amount,
          mode: link.mode,
          merchantPiKeyConnected: Boolean(link.mode === 'test' ? link.pi_api_key_test_enc : link.pi_api_key_live_enc),
          fixedPiTopUp: true,
          originalChargeId: fixedTopUp.originalChargeId,
        },
        quotePreview: {
          basePi: fixedTopUp.piAmount,
          bufferPercent: 0,
          bufferPi: 0,
          networkFeePi: 0.01,
          totalPi: fixedTopUp.piAmount,
          exactPi: fixedTopUp.piAmountStr,
          fixedPiTopUp: true,
          shortfallStroops: fixedTopUp.shortfallStroops.toString(),
          originalChargeId: fixedTopUp.originalChargeId,
          piUsdRate: fixedTopUp.piUsdRate,
          source: 'fixed_pi_topup',
          fetchedAt: nowMs(),
          lockSeconds: getConfig().QUOTE_TTL_SECONDS,
        },
      });
      return;
    }

    const buffer = resolveBuffer(link.buffer_override);
    const price = await getPriceService().getPrice();
    const calc = computePiAmount(link.usd_amount, price.piUsdRate, buffer, price.source);
    const basePi = Math.ceil((link.usd_amount / price.piUsdRate) * 1_000_000) / 1_000_000;
    const bufferPi = Math.max(0, Math.round((calc.piAmount - basePi) * 1_000_000) / 1_000_000);

    res.json({
      branding: linkBranding,
      checkout: {
        id: link.id,
        slug: link.slug,
        title: link.title,
        description: link.description,
        displayName: link.display_name,
        payeeUsername: link.pi_payee_username,
        brandColor: link.brand_color,
        usdAmount: link.usd_amount,
        mode: link.mode,
        merchantPiKeyConnected: Boolean(link.mode === 'test' ? link.pi_api_key_test_enc : link.pi_api_key_live_enc),
      },
      quotePreview: {
        basePi,
        bufferPercent: Math.round(buffer * 10000) / 100,
        bufferPi,
        networkFeePi: 0.01,
        totalPi: calc.piAmount,
        piUsdRate: price.piUsdRate,
        source: price.source,
        fetchedAt: price.fetchedAt,
        lockSeconds: getConfig().QUOTE_TTL_SECONDS,
      },
    });
  }),
);

/** Public: lock a single-use quote for a hosted checkout link. */
router.post(
  '/v1/public/checkout/:slug/quote',
  asyncHandler(async (req, res) => {
    const db = getDb();
    const link = db
      .prepare(`SELECT * FROM checkout_links WHERE slug=? AND active=1`)
      .get(req.params['slug']) as { id: string; merchant_id: string; slug: string; usd_amount: number; product_id: string | null; mode?: string } | undefined;

    if (!link) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Checkout link not found or inactive' } });
      return;
    }

    const fixedTopUp = resolveFixedPiTopUpForLink(db, link);
    if (fixedTopUp?.unmatched) {
      res.status(404).json({
        error: { code: 'TOPUP_LINK_UNMATCHED', message: fixedTopUp.errorMessage ?? 'This shortfall top-up link could not be matched to its original payment.' },
      });
      return;
    }
    if (fixedTopUp?.settled) {
      res.status(409).json({
        error: { code: 'ALREADY_SETTLED', message: 'This shortfall top-up has already been paid.' },
      });
      return;
    }

    const quote = fixedTopUp
      ? createFixedPiQuote({
          merchantId: link.merchant_id,
          piAmount: fixedTopUp.piAmount,
          usdAmount: link.usd_amount,
          piUsdRate: fixedTopUp.piUsdRate,
          productId: link.product_id ?? undefined,
        })
      : await createQuote({
          merchantId: link.merchant_id,
          usdAmount: link.usd_amount,
          productId: link.product_id ?? undefined,
        });

    const charge = await createCharge({
      merchantId: link.merchant_id,
      quoteId: quote.id,
      idempotencyKey: uuidv4(),
      productRef: `checkout:${req.params['slug']}`,
      mode: link.mode === 'live' ? 'live' : 'test',
      metadata: fixedTopUp
        ? {
            checkoutLinkId: link.id,
            checkoutSlug: req.params['slug'],
            topUpForChargeId: fixedTopUp.originalChargeId,
            fixedPiStroops: fixedTopUp.shortfallStroops.toString(),
          }
        : { checkoutLinkId: link.id, checkoutSlug: req.params['slug'] },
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

// ═════════════════════════════════════════════════════════════════════════════
// 3. RECURRING SUBSCRIPTIONS & INVOICE BILLING LINKS
// ═════════════════════════════════════════════════════════════════════════════

router.get(
  '/v1/dashboard/invoices',
  requireSession,
  asyncHandler(async (req, res) => {
    const db = getDb();
    const merchantId = req.pipegSession!.merchantId ?? '';
    if (!merchantId) { res.status(403).json({ error: { code: 'NO_MERCHANT', message: 'No merchant linked to session' } }); return; }
    const now = nowMs();

    // Automatically mark past-due open invoices as overdue
    db.prepare(
      `UPDATE invoices SET status='overdue', updated_at=? WHERE merchant_id=? AND status='open' AND due_date < ?`,
    ).run(now, merchantId, now);

    const mode = req.query['mode'] === 'test' || req.query['mode'] === 'live' ? req.query['mode'] : null;
    const rows = mode
      ? db
          .prepare(`SELECT * FROM invoices WHERE merchant_id=? AND mode=? ORDER BY due_date ASC`)
          .all(merchantId, mode)
      : db
          .prepare(`SELECT * FROM invoices WHERE merchant_id=? ORDER BY due_date ASC`)
          .all(merchantId);

    res.json({ invoices: rows });
  }),
);

router.post(
  '/v1/dashboard/invoices',
  requireSession,
  asyncHandler(async (req, res) => {
    const body = invoiceCreateSchema.parse(req.body ?? {});
    const db = getDb();
    const merchantId = req.pipegSession!.merchantId ?? '';
    if (!merchantId) { res.status(403).json({ error: { code: 'NO_MERCHANT', message: 'No merchant linked to session' } }); return; }
    const id = uuidv4();
    const now = nowMs();
    const status = body.dueDate < now ? 'overdue' : 'open';

    db.prepare(
      `INSERT INTO invoices
         (id, merchant_id, customer_handle, title, description, usd_amount, interval, due_date, status, mode, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      id,
      merchantId,
      body.customerHandle,
      body.title,
      body.description ?? null,
      body.usdAmount,
      body.interval,
      body.dueDate,
      status,
      body.mode,
      now,
      now,
    );

    const created = db.prepare(`SELECT * FROM invoices WHERE id=?`).get(id);
    res.status(201).json({ invoice: created, sharePath: `/invoice/${id}` });
  }),
);

router.post(
  '/v1/dashboard/invoices/:id/remind',
  requireSession,
  asyncHandler(async (req, res) => {
    const db = getDb();
    const merchantId = req.pipegSession!.merchantId ?? '';
    if (!merchantId) { res.status(403).json({ error: { code: 'NO_MERCHANT', message: 'No merchant linked to session' } }); return; }
    const existing = db
      .prepare(`SELECT * FROM invoices WHERE id=? AND merchant_id=?`)
      .get(req.params['id'], merchantId) as
      | {
          id: string;
          status: string;
          mode: string;
          title: string;
          usd_amount: number;
          due_date: number;
          reminder_count: number;
          customer_handle: string;
        }
      | undefined;

    if (!existing) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Invoice not found' } });
      return;
    }
    if (existing.status === 'paid' || existing.status === 'cancelled') {
      res.status(409).json({
        error: { code: 'INVOICE_CLOSED', message: `Cannot send reminder for a ${existing.status} invoice` },
      });
      return;
    }
    if (existing.mode === 'live') {
      const ent = getMerchantBrandingIfEntitled(merchantId);
      if (!ent.isPaid) {
        res.status(402).json({
          error: {
            code: 'TIER_UPGRADE_REQUIRED',
            message: 'Shareable Live invoice reminders require PegPay Pro or Studio.',
            upgradeUrl: '/pricing',
          },
        });
        return;
      }
    }

    const now = nowMs();
    db.prepare(
      `UPDATE invoices SET reminder_sent_at=?, reminder_count=reminder_count+1, updated_at=? WHERE id=? AND merchant_id=?`,
    ).run(now, now, existing.id, merchantId);

    audit(db, {
      merchantId,
      entityType: 'invoice',
      entityId: existing.id,
      action: 'reminder_recorded',
      details: { customerHandle: existing.customer_handle, reminderCount: existing.reminder_count + 1 },
    });

    const updated = db.prepare(`SELECT * FROM invoices WHERE id=?`).get(existing.id) as Record<string, unknown>;
    const sharePath = `/invoice/${existing.id}`;
    const origin = req.headers.host ? `${req.protocol}://${req.headers.host}` : 'https://pi-gateway-app.pages.dev';
    const shareUrl = `${origin}${sharePath}`;
    const dueLabel = new Date(existing.due_date).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
    const shareText = `Hi ${existing.customer_handle} — quick reminder for "${existing.title}" (${Number(existing.usd_amount).toFixed(2)} USD, due ${dueLabel}). Pay securely in Pi with a 90s locked rate: ${shareUrl}`;

    res.json({
      invoice: { ...updated, last_reminded_at: now },
      reminderRecorded: true,
      reminderCount: existing.reminder_count + 1,
      lastRemindedAt: now,
      sharePath,
      shareUrl,
      shareText,
    });
  }),
);

router.patch(
  '/v1/dashboard/invoices/:id',
  requireSession,
  asyncHandler(async (req, res) => {
    const body = invoiceUpdateSchema.parse(req.body ?? {});
    const db = getDb();
    const merchantId = req.pipegSession!.merchantId ?? '';
    if (!merchantId) { res.status(403).json({ error: { code: 'NO_MERCHANT', message: 'No merchant linked to session' } }); return; }
    const existing = db
      .prepare(`SELECT * FROM invoices WHERE id=? AND merchant_id=?`)
      .get(req.params['id'], merchantId) as { id: string; status: string; due_date: number } | undefined;

    if (!existing) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Invoice not found' } });
      return;
    }

    const now = nowMs();
    db.prepare(`UPDATE invoices SET status=?, due_date=?, updated_at=? WHERE id=? AND merchant_id=?`).run(
      body.status ?? existing.status,
      body.dueDate ?? existing.due_date,
      now,
      existing.id,
      merchantId,
    );

    const updated = db.prepare(`SELECT * FROM invoices WHERE id=?`).get(existing.id);
    res.json({ invoice: updated });
  }),
);

/** Public: fetch invoice payment page data + live Pi quote preview. */
router.get(
  '/v1/public/invoices/:id',
  asyncHandler(async (req, res) => {
    const db = getDb();
    const inv = db
      .prepare(
        `SELECT i.*, m.name AS merchant_name, m.pi_payee_username, m.buffer_override
           FROM invoices i
           JOIN merchants m ON m.id = i.merchant_id
          WHERE i.id=?`,
      )
      .get(req.params['id']) as
      | {
          id: string;
          merchant_id: string;
          customer_handle: string;
          title: string;
          description: string | null;
          usd_amount: number;
          interval: string;
          due_date: number;
          status: string;
          charge_id: string | null;
          mode: string;
          merchant_name: string;
          pi_payee_username: string;
          buffer_override: number | null;
        }
      | undefined;

    if (!inv) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Invoice not found' } });
      return;
    }

    const buffer = resolveBuffer(inv.buffer_override);
    const price = await getPriceService().getPrice();
    const calc = computePiAmount(inv.usd_amount, price.piUsdRate, buffer, price.source);
    const basePi = Math.ceil((inv.usd_amount / price.piUsdRate) * 1_000_000) / 1_000_000;
    const bufferPi = Math.max(0, Math.round((calc.piAmount - basePi) * 1_000_000) / 1_000_000);

    const invBranding = getMerchantBrandingIfEntitled(inv.merchant_id).branding;
    res.json({
      branding: invBranding,
      invoice: {
        id: inv.id,
        title: inv.title,
        description: inv.description,
        customerHandle: inv.customer_handle,
        usdAmount: inv.usd_amount,
        interval: inv.interval,
        dueDate: inv.due_date,
        status: inv.status,
        chargeId: inv.charge_id,
        mode: inv.mode,
        merchantName: inv.merchant_name,
        payeeUsername: inv.pi_payee_username,
      },
      quotePreview: {
        basePi,
        bufferPercent: Math.round(buffer * 10000) / 100,
        bufferPi,
        networkFeePi: 0.01,
        totalPi: calc.piAmount,
        piUsdRate: price.piUsdRate,
        source: price.source,
        fetchedAt: price.fetchedAt,
      },
    });
  }),
);

// ═════════════════════════════════════════════════════════════════════════════
// 4. WEBHOOK DELIVERY LOG, ONE-CLICK RETRY & SIGNATURE TESTER
// ═════════════════════════════════════════════════════════════════════════════

router.get(
  '/v1/dashboard/webhooks',
  requireSession,
  asyncHandler(async (req, res) => {
    const db = getDb();
    const merchantId = req.pipegSession!.merchantId ?? '';
    if (!merchantId) { res.status(403).json({ error: { code: 'NO_MERCHANT', message: 'No merchant linked to session' } }); return; }
    const merchant = getMerchantRow(merchantId);
    const deliveries = db
      .prepare(
        `SELECT id, charge_id, event_type, payload, signature, status, attempt_count,
                last_attempt_at, last_error, created_at, delivered_at
           FROM webhook_deliveries
          WHERE merchant_id=?
          ORDER BY created_at DESC
          LIMIT 50`,
      )
      .all(merchantId);

    const webhookSecret = ensureMerchantWebhookSecret(merchantId);
    res.json({
      webhookUrl: merchant?.webhook_url ?? null,
      webhookSecret,
      deliveries,
    });
  }),
);

router.put(
  '/v1/dashboard/webhooks/config',
  requireSession,
  asyncHandler(async (req, res) => {
    const body = webhookConfigSchema.parse(req.body ?? {});
    const db = getDb();
    const merchantId = req.pipegSession!.merchantId ?? '';
    if (!merchantId) { res.status(403).json({ error: { code: 'NO_MERCHANT', message: 'No merchant linked to session' } }); return; }
    if (body.webhookUrl) {
      const ssrf = validateWebhookUrl(body.webhookUrl);
      if (!ssrf.ok) {
        res.status(400).json({ error: { code: 'INVALID_WEBHOOK_URL', message: ssrf.reason ?? 'Blocked webhook URL' } });
        return;
      }
    }
    const webhookSecret = ensureMerchantWebhookSecret(merchantId);
    db.prepare(`UPDATE merchants SET webhook_url=?, updated_at=? WHERE id=?`).run(
      body.webhookUrl,
      nowMs(),
      merchantId,
    );
    res.json({ webhookUrl: body.webhookUrl, webhookSecret });
  }),
);

router.post(
  '/v1/dashboard/webhooks/:id/retry',
  requireSession,
  asyncHandler(async (req, res) => {
    const db = getDb();
    const merchantId = req.pipegSession!.merchantId ?? '';
    if (!merchantId) { res.status(403).json({ error: { code: 'NO_MERCHANT', message: 'No merchant linked to session' } }); return; }
    const delivery = db
      .prepare(`SELECT * FROM webhook_deliveries WHERE id=? AND merchant_id=?`)
      .get(req.params['id'], merchantId) as
      | { id: string; payload: string; signature: string; status: string; attempt_count: number }
      | undefined;

    if (!delivery) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Webhook delivery not found' } });
      return;
    }

    const merchant = getMerchantRow(merchantId);
    if (!merchant?.webhook_url) {
      res.status(400).json({
        error: {
          code: 'WEBHOOK_URL_NOT_CONFIGURED',
          message: 'Configure a webhook URL before retrying deliveries.',
        },
      });
      return;
    }

    const delivered = await attemptDelivery(delivery.id, merchant.webhook_url, delivery.payload, delivery.signature);
    const updated = db.prepare(`SELECT * FROM webhook_deliveries WHERE id=?`).get(delivery.id);
    res.json({ delivered, delivery: updated });
  }),
);

router.post(
  '/v1/dashboard/webhooks/verify-signature',
  requireSession,
  asyncHandler(async (req, res) => {
    const body = webhookVerifySchema.parse(req.body ?? {});
    if (body.mode === 'sign') {
      const signature = buildSignatureHeader(body.payload, body.secret);
      res.json({ signature, timestampMs: body.timestampMs ?? nowMs() });
      return;
    }

    if (!body.signature) {
      res.status(400).json({
        error: { code: 'MISSING_SIGNATURE', message: 'signature is required when mode is "verify"' },
      });
      return;
    }

    const result = verifySignatureWithReplayProtection(
      body.payload,
      body.signature,
      body.secret,
      body.timestampMs ?? null,
      body.maxSkewSeconds * 1000,
    );
    res.json(result);
  }),
);

// ═════════════════════════════════════════════════════════════════════════════
// 5. CUSTOMER & PAYMENT SEARCH LEDGER + RFC-4180 CSV EXPORT
// ═════════════════════════════════════════════════════════════════════════════

interface LedgerRow {
  id: string;
  quote_id: string;
  pi_payment_id: string | null;
  product_ref: string | null;
  usd_amount: number;
  pi_amount_quoted: number;
  pi_amount_paid: number | null;
  pi_usd_rate: number;
  status: string;
  mode: string;
  metadata: string | null;
  entitlement_granted: number;
  created_at: number;
  completed_at: number | null;
  refunded_usd: number;
  refunded_pi: number;
  refund_count: number;
  quote_expires_at?: number | null;
  link_title?: string | null;
  item_title?: string;
}

/** Display-only title for a POS receipt: the merchant's item note, otherwise the POS default title. */
function posReceiptItemTitle(metadataJson: string | null): string {
  if (metadataJson) {
    try {
      const m = JSON.parse(metadataJson) as Record<string, unknown>;
      for (const key of ['note', 'title', 'itemTitle', 'memo', 'description']) {
        const v = m?.[key];
        if (typeof v === 'string' && v.trim()) return v.trim();
      }
    } catch {
      // ignore invalid json
    }
  }
  return 'Counter order';
}

function resolveItemTitle(
  productRef: string | null,
  linkTitle: string | null | undefined,
  metadataJson: string | null,
): string {
  if (linkTitle && linkTitle.trim()) return linkTitle.trim();
  if (metadataJson) {
    try {
      const m = JSON.parse(metadataJson) as Record<string, unknown>;
      const cand = m['title'] ?? m['itemTitle'] ?? m['memo'] ?? m['description'];
      if (typeof cand === 'string' && cand.trim()) return cand.trim();
    } catch {
      // ignore invalid json
    }
  }
  if (!productRef) return 'Pi Payment';
  if (productRef.startsWith('checkout:')) {
    const slug = productRef.slice('checkout:'.length).replace(/[-_]+/g, ' ').trim();
    return slug ? slug.charAt(0).toUpperCase() + slug.slice(1) : 'Checkout Payment';
  }
  return productRef;
}

function computeEffectiveChargeStatus(status: string, createdAt: number, quoteExpiresAt?: number | null): string {
  if (status === 'pending') {
    const ttlMs = (getConfig().QUOTE_TTL_SECONDS || 90) * 1000;
    const exp = typeof quoteExpiresAt === 'number' && quoteExpiresAt > 0 ? quoteExpiresAt : createdAt + ttlMs;
    if (nowMs() > exp) return 'expired';
  }
  return status;
}

function queryLedger(
  merchantId: string,
  opts: { q?: string; status?: string; mode?: string; limit?: number; offset?: number },
): LedgerRow[] {
  const db = getDb();
  const clauses: string[] = ['c.merchant_id = ?'];
  const params: unknown[] = [merchantId];

  const now = nowMs();
  const ttlMs = (getConfig().QUOTE_TTL_SECONDS || 90) * 1000;
  if (opts.status && opts.status !== 'all') {
    if (opts.status === 'expired') {
      clauses.push("(c.status = 'expired' OR (c.status = 'pending' AND COALESCE(q.expires_at, c.created_at + ?) < ?))");
      params.push(ttlMs, now);
    } else if (opts.status === 'pending') {
      clauses.push("(c.status = 'pending' AND COALESCE(q.expires_at, c.created_at + ?) >= ?)");
      params.push(ttlMs, now);
    } else {
      clauses.push('c.status = ?');
      params.push(opts.status);
    }
  }
  if (opts.mode === 'test' || opts.mode === 'live') {
    clauses.push('c.mode = ?');
    params.push(opts.mode);
  }
  if (opts.q && opts.q.trim()) {
    const like = `%${opts.q.trim().toLowerCase()}%`;
    clauses.push(
      `(LOWER(c.id) LIKE ? OR LOWER(COALESCE(c.pi_payment_id,'')) LIKE ? OR LOWER(COALESCE(c.product_ref,'')) LIKE ? OR LOWER(COALESCE(c.metadata,'')) LIKE ?)`,
    );
    params.push(like, like, like, like);
  }

  const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
  const offset = Math.max(opts.offset ?? 0, 0);

  const rawRows = db
    .prepare(
      `SELECT c.id, c.quote_id, c.pi_payment_id, c.product_ref, c.usd_amount,
              c.pi_amount_quoted, c.pi_amount_paid, c.pi_usd_rate, c.status, c.mode,
              c.metadata, c.entitlement_granted, c.created_at, c.completed_at,
              q.expires_at AS quote_expires_at,
              cl.title AS link_title,
              COALESCE(SUM(r.usd_amount), 0) AS refunded_usd,
              COALESCE(SUM(r.pi_amount), 0) AS refunded_pi,
              COUNT(r.id) AS refund_count
         FROM charges c
         LEFT JOIN quotes q ON q.id = c.quote_id
         LEFT JOIN checkout_links cl ON cl.merchant_id = c.merchant_id AND c.product_ref = 'checkout:' || cl.slug
         LEFT JOIN refunds r ON r.charge_id = c.id
        WHERE ${clauses.join(' AND ')}
        GROUP BY c.id
        ORDER BY c.created_at DESC
        LIMIT ? OFFSET ?`,
    )
    .all(...params, limit, offset) as LedgerRow[];
  return rawRows.map((r) => ({
    ...r,
    status: computeEffectiveChargeStatus(r.status, r.created_at, r.quote_expires_at),
    item_title: resolveItemTitle(r.product_ref, r.link_title, r.metadata),
  }));
}

function extractCustomerHandle(metadataJson: string | null): string {
  if (!metadataJson) return 'Anonymous Pioneer';
  try {
    const parsed = JSON.parse(metadataJson) as Record<string, unknown>;
    const raw = parsed['customerHandle'] ?? parsed['customer'] ?? parsed['piUsername'] ?? parsed['email'];
    return typeof raw === 'string' && raw.trim() ? raw.trim() : 'Anonymous Pioneer';
  } catch {
    return 'Anonymous Pioneer';
  }
}

router.get(
  '/v1/dashboard/ledger',
  requireSession,
  asyncHandler(async (req, res) => {
    const merchantId = req.pipegSession!.merchantId ?? '';
    if (!merchantId) { res.status(403).json({ error: { code: 'NO_MERCHANT', message: 'No merchant linked to session' } }); return; }
    const rows = queryLedger(merchantId, {
      q: typeof req.query['q'] === 'string' ? req.query['q'] : undefined,
      status: typeof req.query['status'] === 'string' ? req.query['status'] : undefined,
      mode: typeof req.query['mode'] === 'string' ? req.query['mode'] : undefined,
      limit: req.query['limit'] ? Number(req.query['limit']) : 100,
      offset: req.query['offset'] ? Number(req.query['offset']) : 0,
    });

    const entries = rows.map((r) => {
      const topUp = extractTopUpMeta(r.metadata);
      return {
        ...r,
        itemTitle: r.item_title ?? resolveItemTitle(r.product_ref, r.link_title, r.metadata),
        customerHandle: extractCustomerHandle(r.metadata),
        receiptPath: `/receipt/${r.id}`,
        topUp: topUp ? { ...topUp, sharePath: `/pay/${topUp.slug}` } : null,
      };
    });

    res.json({ entries, total: entries.length });
  }),
);

router.get(
  '/v1/dashboard/ledger/export.csv',
  requireSession,
  asyncHandler(async (req, res) => {
    const merchantId = req.pipegSession!.merchantId ?? '';
    if (!merchantId) { res.status(403).json({ error: { code: 'NO_MERCHANT', message: 'No merchant linked to session' } }); return; }
    const modeFilter = typeof req.query['mode'] === 'string' ? req.query['mode'] : undefined;
    const fromParam = typeof req.query['from'] === 'string' ? req.query['from'].trim() : '';
    const toParam = typeof req.query['to'] === 'string' ? req.query['to'].trim() : '';

    // Starter gets unlimited Test Mode preview; Live & date-range accounting exports require Pro/Studio
    const ent = getMerchantBrandingIfEntitled(merchantId);
    if (!ent.isPaid && (modeFilter !== 'test' || Boolean(fromParam) || Boolean(toParam))) {
      res.status(402).json({
        error: {
          code: 'TIER_UPGRADE_REQUIRED',
          message: 'Live accounting CSV export with date filters & monthly totals requires PegPay Pro or Studio.',
          upgradeUrl: '/pricing',
        },
      });
      return;
    }

    let fromMs: number | null = null;
    let toMs: number | null = null;
    if (fromParam) {
      const parsed = Date.parse(fromParam.length === 10 ? `${fromParam}T00:00:00.000Z` : fromParam);
      if (isNaN(parsed)) {
        res.status(400).json({ error: { code: 'INVALID_DATE', message: 'Invalid from date (use YYYY-MM-DD)' } });
        return;
      }
      fromMs = parsed;
    }
    if (toParam) {
      const parsed = Date.parse(toParam.length === 10 ? `${toParam}T23:59:59.999Z` : toParam);
      if (isNaN(parsed)) {
        res.status(400).json({ error: { code: 'INVALID_DATE', message: 'Invalid to date (use YYYY-MM-DD)' } });
        return;
      }
      toMs = parsed;
    }

    const allRows = queryLedger(merchantId, {
      q: typeof req.query['q'] === 'string' ? req.query['q'] : undefined,
      status: typeof req.query['status'] === 'string' ? req.query['status'] : undefined,
      mode: modeFilter,
      limit: 1000,
      offset: 0,
    });
    const rows = allRows.filter((r) => {
      if (fromMs !== null && r.created_at < fromMs) return false;
      if (toMs !== null && r.created_at > toMs) return false;
      return true;
    });

    const headers = [
      'charge_id',
      'created_at_iso',
      'mode',
      'status',
      'customer',
      'item_title',
      'product_ref',
      'usd_amount',
      'pi_amount_quoted',
      'pi_amount_paid',
      'pi_usd_rate',
      'refunded_usd',
      'refunded_pi',
      'txid',
      'pi_payment_id',
      'receipt_path',
    ];

    const lines = [headers.join(',')];
    const monthly = new Map<string, { count: number; usd: number; piPaid: number; refundedUsd: number }>();

    for (const r of rows) {
      let txid = '';
      let itemTitle = r.product_ref ?? '';
      if (r.metadata) {
        try {
          const parsed = JSON.parse(r.metadata) as Record<string, unknown>;
          if (typeof parsed['txid'] === 'string') txid = parsed['txid'];
          if (typeof parsed['title'] === 'string' && parsed['title']) itemTitle = parsed['title'];
          else if (typeof parsed['itemTitle'] === 'string' && parsed['itemTitle']) itemTitle = parsed['itemTitle'];
        } catch {
          // ignore
        }
      }
      const iso = new Date(r.created_at).toISOString();
      const monthKey = iso.slice(0, 7);
      const bucket = monthly.get(monthKey) ?? { count: 0, usd: 0, piPaid: 0, refundedUsd: 0 };
      if (r.status === 'completed' || r.status === 'partially_refunded' || r.status === 'refunded') {
        bucket.count += 1;
        bucket.usd += r.usd_amount;
        bucket.piPaid += r.pi_amount_paid ?? r.pi_amount_quoted;
        bucket.refundedUsd += r.refunded_usd;
        monthly.set(monthKey, bucket);
      }

      lines.push(
        [
          r.id,
          iso,
          r.mode,
          r.status,
          extractCustomerHandle(r.metadata),
          itemTitle,
          r.product_ref ?? '',
          r.usd_amount.toFixed(2),
          r.pi_amount_quoted.toFixed(6),
          r.pi_amount_paid !== null ? r.pi_amount_paid.toFixed(6) : '',
          r.pi_usd_rate.toFixed(6),
          r.refunded_usd.toFixed(2),
          r.refunded_pi.toFixed(6),
          txid,
          r.pi_payment_id ?? '',
          `/receipt/${r.id}`,
        ]
          .map(escapeCsvCell)
          .join(','),
      );
    }

    if (monthly.size > 0) {
      lines.push('');
      lines.push('MONTHLY_SUMMARY,month,completed_charges,gross_usd,gross_pi_paid,refunded_usd,net_usd');
      for (const [mKey, b] of Array.from(monthly.entries()).sort((a, b) => a[0].localeCompare(b[0]))) {
        lines.push(
          [
            'SUMMARY',
            mKey,
            String(b.count),
            b.usd.toFixed(2),
            b.piPaid.toFixed(6),
            b.refundedUsd.toFixed(2),
            Math.max(0, b.usd - b.refundedUsd).toFixed(2),
          ]
            .map(escapeCsvCell)
            .join(','),
        );
      }
    }

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="pegpay-ledger.csv"');
    res.send(lines.join('\r\n') + '\r\n');
  }),
);

// ═════════════════════════════════════════════════════════════════════════════
// 6. SHAREABLE CUSTOMER RECEIPT LINKS (/receipt/:id)
// ═════════════════════════════════════════════════════════════════════════════

router.get(
  '/v1/public/receipts/:id',
  asyncHandler(async (req, res) => {
    const db = getDb();
    const row = db
      .prepare(
        `SELECT c.id, c.pi_payment_id, c.product_ref, c.usd_amount, c.pi_amount_quoted, c.pi_amount_paid,
                c.pi_usd_rate, c.status, c.mode, c.entitlement_granted, c.created_at,
                c.completed_at, c.metadata, q.expires_at AS quote_expires_at,
                cl.title AS link_title,
                m.name AS merchant_name, m.pi_payee_username,
                m.pi_api_key_test_enc, m.pi_api_key_live_enc
           FROM charges c
           JOIN merchants m ON m.id = c.merchant_id
           LEFT JOIN quotes q ON q.id = c.quote_id
           LEFT JOIN checkout_links cl ON cl.merchant_id = c.merchant_id AND c.product_ref = 'checkout:' || cl.slug
          WHERE c.id=?`,
      )
      .get(req.params['id']) as
      | {
          id: string;
          pi_payment_id: string | null;
          product_ref: string | null;
          usd_amount: number;
          pi_amount_quoted: number;
          pi_amount_paid: number | null;
          pi_usd_rate: number;
          status: string;
          mode: string;
          entitlement_granted: number;
          created_at: number;
          completed_at: number | null;
          metadata: string | null;
          quote_expires_at: number | null;
          link_title: string | null;
          merchant_name: string;
          pi_payee_username: string;
          pi_api_key_test_enc: string | null;
          pi_api_key_live_enc: string | null;
        }
      | undefined;

    if (!row) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Receipt not found' } });
      return;
    }

    const refunds = db
      .prepare(
        `SELECT id, usd_amount, pi_amount, reason, status, created_at
           FROM refunds
          WHERE charge_id=?
          ORDER BY created_at DESC`,
      )
      .all(row.id) as Array<{
      id: string;
      usd_amount: number;
      pi_amount: number;
      reason: string | null;
      status: string;
      created_at: number;
    }>;

    const refundedUsd = sumUsdExact(refunds.map((r) => r.usd_amount));
    const refundedPi = sumPiExact(refunds.map((r) => r.pi_amount));

    res.json({
      receipt: {
        id: row.id,
        merchantName: row.merchant_name,
        payeeUsername: row.pi_payee_username,
        branding: getMerchantBrandingIfEntitled(
          (db.prepare('SELECT merchant_id FROM charges WHERE id=?').get(row.id) as { merchant_id: string } | undefined)?.merchant_id ?? ''
        ).branding,
        customerHandle: extractCustomerHandle(row.metadata),
        productRef: row.product_ref ?? 'Pi Checkout Payment',
        itemTitle: row.product_ref === 'pos' ? posReceiptItemTitle(row.metadata) : resolveItemTitle(row.product_ref, row.link_title, row.metadata),
        piPaymentId: row.pi_payment_id,
        usdAmount: row.usd_amount,
        piAmountQuoted: row.pi_amount_quoted,
        piAmountPaid: row.pi_amount_paid,
        piUsdRate: row.pi_usd_rate,
        status: computeEffectiveChargeStatus(row.status, row.created_at, row.quote_expires_at),
        mode: row.mode,
        merchantPiKeyConnected: Boolean(row.mode === 'test' ? row.pi_api_key_test_enc : row.pi_api_key_live_enc),
        entitlementGranted: row.entitlement_granted === 1,
        createdAt: row.created_at,
        completedAt: row.completed_at,
        refundedUsd,
        refundedPi,
        refunds: refunds.map((r) => ({
          id: r.id,
          usdAmount: r.usd_amount,
          piAmount: r.pi_amount,
          reason: r.reason,
          status: r.status,
          payoutNote: 'Recorded — manual Pi payout required',
          createdAt: r.created_at,
        })),
      },
    });
  }),
);

// ═════════════════════════════════════════════════════════════════════════════
// 7. TEST-MODE SANDBOX PAYMENT SIMULATOR (STRICTLY ISOLATED FROM LIVE MODE)
// ═════════════════════════════════════════════════════════════════════════════

router.post(
  '/v1/dashboard/sandbox/simulate',
  requireSession,
  asyncHandler(async (req, res) => {
    const body = sandboxSimulateSchema.parse(req.body ?? {});

    // Hard safety guard: NEVER allow sandbox simulation in live mode
    if (body.mode !== 'test') {
      res.status(403).json({
        error: {
          code: 'SANDBOX_TEST_MODE_ONLY',
          message: 'Sandbox payment simulation is strictly restricted to Test Mode and never runs on live charges.',
        },
      });
      return;
    }

    const db = getDb();
    const merchantId = req.pipegSession!.merchantId ?? '';
    if (!merchantId) { res.status(403).json({ error: { code: 'NO_MERCHANT', message: 'No merchant linked to session' } }); return; }
    const merchant = getMerchantRow(merchantId);
    if (!merchant) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Merchant not found' } });
      return;
    }

    // 1. Create and atomically consume a real single-use quote
    const quote = await createQuote({ merchantId, usdAmount: body.usdAmount });
    consumeQuote(quote.id, merchantId);

    const chargeId = uuidv4();
    const now = nowMs();
    const piPaymentId = `sim_test_${chargeId.slice(0, 12)}`;
    const isFailed = body.outcome === 'failed';
    const initialStatus = isFailed ? 'failed' : 'completed';

    db.prepare(
      `INSERT INTO charges
         (id, merchant_id, quote_id, idempotency_key, pi_payment_id, product_ref,
          usd_amount, pi_amount_quoted, pi_amount_paid, pi_usd_rate, status,
          failure_reason, metadata, entitlement_granted, mode, created_at, approved_at, completed_at, failed_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      chargeId,
      merchantId,
      quote.id,
      `sim-${chargeId}`,
      piPaymentId,
      body.productRef ?? 'sandbox-checkout',
      quote.usdAmount,
      quote.piAmount,
      isFailed ? null : quote.piAmount,
      quote.piUsdRate,
      initialStatus,
      isFailed ? 'Simulated sandbox cancellation' : null,
      JSON.stringify({ customerHandle: body.customerHandle, sandboxSimulated: true }),
      isFailed ? 0 : 1,
      'test',
      now,
      isFailed ? null : now,
      isFailed ? null : now,
      isFailed ? now : null,
    );

    // 2. Record a real HMAC-signed webhook delivery row for inspection/retry in the Webhook Log
    const deliveryId = uuidv4();
    const eventType = isFailed ? 'charge.failed' : 'charge.completed';
    const payloadObj = {
      event: eventType,
      chargeId,
      merchantId,
      mode: 'test',
      status: initialStatus,
      usdAmount: quote.usdAmount,
      piAmountQuoted: quote.piAmount,
      piAmountPaid: isFailed ? null : quote.piAmount,
      piUsdRate: quote.piUsdRate,
      productRef: body.productRef ?? 'sandbox-checkout',
      timestamp: now,
    };
    const payloadJson = JSON.stringify(payloadObj);
    const sig = buildSignatureHeader(payloadJson, `sandbox_secret_${merchantId}`);
    db.prepare(
      `INSERT INTO webhook_deliveries
         (id, merchant_id, charge_id, event_type, payload, signature, status,
          attempt_count, next_attempt_at, last_attempt_at, last_error, created_at, delivered_at)
       VALUES (?,?,?,?,?,?,'delivered',1,NULL,?,NULL,?,?)`,
    ).run(deliveryId, merchantId, chargeId, eventType, payloadJson, sig, now, now, now);

    // 3. Optional invoice linkage
    if (!isFailed && body.invoiceId) {
      db.prepare(`UPDATE invoices SET status='paid', charge_id=?, updated_at=? WHERE id=? AND merchant_id=? AND mode='test'`).run(
        chargeId,
        now,
        body.invoiceId,
        merchantId,
      );
    }

    // 4. Optional simulated refund
    let refundRecord: Record<string, unknown> | null = null;
    if (body.outcome === 'partial_refund' || body.outcome === 'full_refund') {
      const refundUsd =
        body.outcome === 'full_refund'
          ? quote.usdAmount
          : Math.min(body.partialRefundUsd ?? centsToUsd(Math.floor(usdToCents(quote.usdAmount) / 2)), quote.usdAmount);
      const refundPi = Math.round((refundUsd / quote.usdAmount) * quote.piAmount * 1_000_000) / 1_000_000;
      const refundId = uuidv4();
      const isFull = usdToCents(refundUsd) >= usdToCents(quote.usdAmount);

      db.prepare(
        `INSERT INTO refunds (id, charge_id, merchant_id, usd_amount, pi_amount, reason, status, created_at)
         VALUES (?,?,?,?,?,?,'recorded',?)`,
      ).run(refundId, chargeId, merchantId, refundUsd, refundPi, 'Sandbox simulated refund', now);

      db.prepare(`UPDATE charges SET status=?, entitlement_granted=? WHERE id=?`).run(
        isFull ? 'refunded' : 'partially_refunded',
        isFull ? 0 : 1,
        chargeId,
      );
      refundRecord = db.prepare(`SELECT * FROM refunds WHERE id=?`).get(refundId) as Record<string, unknown>;
    }

    const charge = db.prepare(`SELECT * FROM charges WHERE id=?`).get(chargeId);
    res.status(201).json({
      simulated: true,
      mode: 'test',
      quote,
      charge,
      webhookDeliveryId: deliveryId,
      refund: refundRecord,
      receiptPath: `/receipt/${chargeId}`,
    });
  }),
);

// ═════════════════════════════════════════════════════════════════════════════
// 8. MERCHANT ANALYTICS DASHBOARD
// ═════════════════════════════════════════════════════════════════════════════

router.get(
  '/v1/dashboard/analytics',
  requireSession,
  asyncHandler(async (req, res) => {
    const db = getDb();
    const merchantId = req.pipegSession!.merchantId ?? '';
    if (!merchantId) { res.status(403).json({ error: { code: 'NO_MERCHANT', message: 'No merchant linked to session' } }); return; }
    const mode = req.query['mode'] === 'test' || req.query['mode'] === 'live' ? req.query['mode'] : 'all';

    const charges = (
      mode === 'all'
        ? db
            .prepare(
              `SELECT id, product_ref, usd_amount, pi_amount_quoted, pi_amount_paid, status, mode, created_at
                 FROM charges WHERE merchant_id=?`,
            )
            .all(merchantId)
        : db
            .prepare(
              `SELECT id, product_ref, usd_amount, pi_amount_quoted, pi_amount_paid, status, mode, created_at
                 FROM charges WHERE merchant_id=? AND mode=?`,
            )
            .all(merchantId, mode)
    ) as Array<{
      id: string;
      product_ref: string | null;
      usd_amount: number;
      pi_amount_quoted: number;
      pi_amount_paid: number | null;
      status: string;
      mode: string;
      created_at: number;
    }>;

    const refunds = (
      mode === 'all'
        ? db
            .prepare(`SELECT r.charge_id, r.usd_amount, r.pi_amount FROM refunds r WHERE r.merchant_id=?`)
            .all(merchantId)
        : db
            .prepare(
              `SELECT r.charge_id, r.usd_amount, r.pi_amount
                 FROM refunds r
                 JOIN charges c ON c.id = r.charge_id
                WHERE r.merchant_id=? AND c.mode=?`,
            )
            .all(merchantId, mode)
    ) as Array<{ charge_id: string; usd_amount: number; pi_amount: number }>;

    const paidStatuses = new Set(['completed', 'partially_refunded', 'refunded']);
    const completedList = charges.filter((c) => paidStatuses.has(c.status));
    const failedCount = charges.filter((c) => c.status === 'failed' || c.status === 'rejected').length;
    const pendingCount = charges.filter((c) => c.status === 'pending' || c.status === 'approved').length;

    const grossUsdVolume = sumUsdExact(completedList.map((c) => c.usd_amount));
    const grossPiVolume = sumPiExact(completedList.map((c) => c.pi_amount_paid ?? c.pi_amount_quoted));
    const refundedUsd = sumUsdExact(refunds.map((r) => r.usd_amount));
    const refundedPi = sumPiExact(refunds.map((r) => r.pi_amount));

    const totalCharges = charges.length;
    const completedCharges = completedList.length;
    const conversionRate = totalCharges > 0 ? Math.round((completedCharges / totalCharges) * 1000) / 10 : 0;

    const refundedChargeIds = new Set(refunds.map((r) => r.charge_id));
    const refundRate =
      completedCharges > 0 ? Math.round((refundedChargeIds.size / completedCharges) * 1000) / 10 : 0;

    // Top products breakdown
    const productMap = new Map<string, { productRef: string; count: number; usdCents: number; piValues: number[] }>();
    for (const c of completedList) {
      const key = c.product_ref ?? 'Direct Pi Checkout';
      const entry = productMap.get(key) ?? { productRef: key, count: 0, usdCents: 0, piValues: [] };
      entry.count += 1;
      entry.usdCents += usdToCents(c.usd_amount);
      entry.piValues.push(c.pi_amount_paid ?? c.pi_amount_quoted);
      productMap.set(key, entry);
    }

    const topProducts = Array.from(productMap.values())
      .map((p) => ({
        productRef: p.productRef,
        count: p.count,
        usdVolume: centsToUsd(p.usdCents),
        piVolume: sumPiExact(p.piValues),
      }))
      .sort((a, b) => b.usdVolume - a.usdVolume)
      .slice(0, 5);

    res.json({
      mode,
      metrics: {
        grossPiVolume,
        grossUsdVolume,
        totalCharges,
        completedCharges,
        failedCharges: failedCount,
        pendingCharges: pendingCount,
        conversionRate,
        refundCount: refunds.length,
        refundedUsd,
        refundedPi,
        refundRate,
      },
      topProducts,
    });
  }),
);

export const featuresRouter = router;
