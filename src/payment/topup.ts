import type Database from 'better-sqlite3';

export const STROOPS_PER_PI = 10_000_000n;

export interface ChargeTopUpMeta {
  checkoutLinkId: string;
  slug: string;
  shortfallStroops: string;
  shortfallPi: string;
  status: 'open' | 'settled';
  createdAt: number;
  topUpChargeId?: string;
  topUpPiPaymentId?: string;
  topUpPaidStroops?: string;
  completedAt?: number;
}

export interface FixedPiTopUpResolution {
  isFixedPiTopUp: true;
  unmatched?: boolean;
  errorCode?: string;
  errorMessage?: string;
  settled: boolean;
  originalChargeId: string;
  shortfallStroops: bigint;
  piAmount: number;
  piAmountStr: string;
  piUsdRate: number;
}

/** Expand scientific notation (e.g. 1e-7) into a plain decimal string. */
function expandDecimalString(value: number | string): string {
  const s = String(value).trim();
  if (!/[eE]/.test(s)) return s;
  const n = Number(s);
  if (!Number.isFinite(n)) return '';
  return n.toFixed(10).replace(/0+$/, '').replace(/\.$/, '');
}

/** Exact integer stroops (1 Pi = 10_000_000 stroops) without float multiplication drift. */
export function piToStroops(value: number | string | null | undefined): bigint {
  if (value === null || value === undefined) return 0n;
  const s = expandDecimalString(value);
  if (!s) return 0n;
  const m = s.match(/^(-?)(\d+)(?:\.(\d+))?$/);
  if (!m) return 0n;
  const neg = m[1] === '-';
  const whole = BigInt(m[2]);
  const fracRaw = m[3] ?? '';
  const fracPadded = (fracRaw + '0000000').slice(0, 7);
  let stroops = whole * STROOPS_PER_PI + BigInt(fracPadded);
  if (fracRaw.length > 7 && Number(fracRaw[7]) >= 5) stroops += 1n;
  return neg ? -stroops : stroops;
}

/** Format integer stroops as an exact Pi decimal string with trailing zeros trimmed. */
export function stroopsToPiString(stroops: bigint): string {
  const neg = stroops < 0n;
  const abs = neg ? -stroops : stroops;
  const whole = abs / STROOPS_PER_PI;
  const frac = (abs % STROOPS_PER_PI).toString().padStart(7, '0').replace(/0+$/, '');
  return (neg ? '-' : '') + (frac ? `${whole}.${frac}` : whole.toString());
}

export function stroopsToPiNumber(stroops: bigint): number {
  return Number(stroopsToPiString(stroops));
}

export const TOPUP_LINK_ID_PREFIX = 'topup_link_';

/** Stored ID marker tying a top-up checkout link 1:1 to its original short-paid charge without schema changes. */
export function topUpLinkIdForCharge(chargeId: string): string {
  return TOPUP_LINK_ID_PREFIX + String(chargeId ?? '');
}

export function parseTopUpChargeIdFromLinkId(linkId: string | null | undefined): string | null {
  if (typeof linkId !== 'string' || !linkId.startsWith(TOPUP_LINK_ID_PREFIX)) return null;
  const chargeId = linkId.slice(TOPUP_LINK_ID_PREFIX.length);
  return chargeId || null;
}

/** Deterministic slug tying a top-up checkout link 1:1 to its original short-paid charge. */
export function topUpSlugForCharge(chargeId: string): string {
  const clean = String(chargeId ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return 'topup-' + (clean || 'charge');
}

export function parseChargeMetadata(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch {
    return {};
  }
}

export function extractTopUpMeta(metadataJson: string | null | undefined): ChargeTopUpMeta | null {
  const meta = parseChargeMetadata(metadataJson);
  const raw = meta['topUp'];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj['slug'] !== 'string' || typeof obj['shortfallStroops'] !== 'string') return null;
  return {
    checkoutLinkId: typeof obj['checkoutLinkId'] === 'string' ? obj['checkoutLinkId'] : '',
    slug: obj['slug'],
    shortfallStroops: obj['shortfallStroops'],
    shortfallPi: typeof obj['shortfallPi'] === 'string'
      ? obj['shortfallPi']
      : stroopsToPiString(BigInt(obj['shortfallStroops'])),
    status: obj['status'] === 'settled' ? 'settled' : 'open',
    createdAt: typeof obj['createdAt'] === 'number' ? obj['createdAt'] : 0,
    ...(typeof obj['topUpChargeId'] === 'string' ? { topUpChargeId: obj['topUpChargeId'] } : {}),
    ...(typeof obj['topUpPiPaymentId'] === 'string' ? { topUpPiPaymentId: obj['topUpPiPaymentId'] } : {}),
    ...(typeof obj['topUpPaidStroops'] === 'string' ? { topUpPaidStroops: obj['topUpPaidStroops'] } : {}),
    ...(typeof obj['completedAt'] === 'number' ? { completedAt: obj['completedAt'] } : {}),
  };
}

/**
 * Derive the exact remaining Pi shortfall in integer stroops from a charge row.
 * Returns 0n if the charge is not short-paid or has already been settled via top-up.
 */
export function computeShortfallStroops(charge: {
  pi_amount_quoted: number;
  pi_amount_paid: number | null;
  status: string;
  metadata?: string | null;
}): bigint {
  if (
    charge.status === 'refunded' ||
    charge.status === 'failed' ||
    charge.status === 'expired' ||
    charge.status === 'rejected'
  ) {
    return 0n;
  }
  const existing = extractTopUpMeta(charge.metadata);
  if (existing?.status === 'settled') return 0n;
  if (charge.pi_amount_paid === null || charge.pi_amount_paid === undefined) return 0n;
  const quoted = piToStroops(charge.pi_amount_quoted);
  const paid = piToStroops(charge.pi_amount_paid);
  if (quoted <= 0n || paid <= 0n || paid >= quoted) return 0n;
  return quoted - paid;
}

/**
 * Resolve fixed-Pi top-up parameters for a checkout link by reading the original
 * charge's metadata. Returns null for regular USD-pegged checkout links.
 */
export function isUnreconciledTopUp(
  charge: { status: string; metadata?: string | null } | null | undefined,
): boolean {
  if (!charge || charge.status !== 'completed') return false;
  const meta = parseChargeMetadata(charge.metadata);
  return typeof meta['topUpForChargeId'] === 'string' && typeof meta['topUpReconciledAt'] !== 'number';
}

/**
 * Returns the id of a charge of this merchant whose stored top-up record points at this link
 * (by recorded checkout link id, or by recorded slug when no link id was stored), else null.
 */
export function findChargeRecordingTopUpLink(
  db: Database.Database,
  link: { id: string; merchant_id: string; slug: string },
): string | null {
  const rows = db
    .prepare(`SELECT id, metadata FROM charges WHERE merchant_id=? AND metadata LIKE '%"topUp"%'`)
    .all(link.merchant_id) as Array<{ id: string; metadata: string | null }>;
  for (const row of rows) {
    const topUp = extractTopUpMeta(row.metadata);
    if (!topUp) continue;
    const recorded =
      (topUp.checkoutLinkId && topUp.checkoutLinkId === link.id) ||
      (!topUp.checkoutLinkId && topUp.slug === link.slug);
    if (recorded) return row.id;
  }
  return null;
}

export function resolveFixedPiTopUpForLink(
  db: Database.Database,
  link: { id: string; merchant_id: string; slug: string },
): FixedPiTopUpResolution | null {
  const originalChargeId = parseTopUpChargeIdFromLinkId(link.id);
  if (!originalChargeId) {
    // Unmarked (legacy) link: never price it as an ordinary USD link when a charge records it as its top-up.
    const recordedBy = findChargeRecordingTopUpLink(db, link);
    if (!recordedBy) return null;
    return {
      isFixedPiTopUp: true,
      unmatched: true,
      errorCode: 'TOPUP_LINK_UNMATCHED',
      errorMessage: 'This shortfall top-up link could not be matched to its original payment.',
      settled: false,
      originalChargeId: recordedBy,
      shortfallStroops: 0n,
      piAmount: 0,
      piAmountStr: '0',
      piUsdRate: 0,
    };
  }
  const original = db
    .prepare(`SELECT id, pi_amount_quoted, pi_amount_paid, pi_usd_rate, status, metadata FROM charges WHERE id=? AND merchant_id=?`)
    .get(originalChargeId, link.merchant_id) as
    | {
        id: string;
        pi_amount_quoted: number;
        pi_amount_paid: number | null;
        pi_usd_rate: number;
        status: string;
        metadata: string | null;
      }
    | undefined;

  if (!original) {
    return {
      isFixedPiTopUp: true,
      unmatched: true,
      errorCode: 'TOPUP_LINK_UNMATCHED',
      errorMessage: 'This shortfall top-up link could not be matched to its original payment.',
      settled: false,
      originalChargeId,
      shortfallStroops: 0n,
      piAmount: 0,
      piAmountStr: '0',
      piUsdRate: 0,
    };
  }
  const topUp = extractTopUpMeta(original.metadata);
  if (
    !topUp ||
    (topUp.checkoutLinkId ? topUp.checkoutLinkId !== link.id : topUp.slug !== link.slug)
  ) {
    return {
      isFixedPiTopUp: true,
      unmatched: true,
      errorCode: 'TOPUP_LINK_UNMATCHED',
      errorMessage: 'This shortfall top-up link could not be matched to its original payment.',
      settled: false,
      originalChargeId: original.id,
      shortfallStroops: 0n,
      piAmount: 0,
      piAmountStr: '0',
      piUsdRate: 0,
    };
  }

  let shortfallStroops = 0n;
  try {
    shortfallStroops = BigInt(topUp.shortfallStroops);
  } catch {
    shortfallStroops = 0n;
  }
  const liveShortfall = computeShortfallStroops(original);
  const settled = topUp.status === 'settled' || liveShortfall <= 0n || shortfallStroops <= 0n;
  const effectiveStroops = settled ? 0n : shortfallStroops;

  return {
    isFixedPiTopUp: true,
    settled,
    originalChargeId: original.id,
    shortfallStroops: effectiveStroops,
    piAmount: stroopsToPiNumber(effectiveStroops),
    piAmountStr: stroopsToPiString(effectiveStroops),
    piUsdRate: Number(original.pi_usd_rate) || 0,
  };
}

/**
 * Reconcile a completed top-up charge against its original short-paid charge:
 * - Adds the verified top-up stroops to the original charge's pi_amount_paid
 * - Marks the original charge completed/settled in its metadata
 * - Deactivates the top-up checkout link so it cannot be paid twice
 */
export function reconcileTopUpCompletion(
  db: Database.Database,
  completedCharge: {
    id: string;
    merchant_id: string;
    pi_payment_id: string | null;
    pi_amount_quoted: number;
    pi_amount_paid: number | null;
    metadata: string | null;
  },
  paidPi: number,
  now: number,
): boolean {
  const meta = parseChargeMetadata(completedCharge.metadata);
  const originalChargeId = typeof meta['topUpForChargeId'] === 'string' ? meta['topUpForChargeId'] : null;
  if (!originalChargeId) return false;

  const original = db
    .prepare(`SELECT id, merchant_id, pi_amount_quoted, pi_amount_paid, status, metadata, completed_at FROM charges WHERE id=? AND merchant_id=?`)
    .get(originalChargeId, completedCharge.merchant_id) as
    | {
        id: string;
        merchant_id: string;
        pi_amount_quoted: number;
        pi_amount_paid: number | null;
        status: string;
        metadata: string | null;
        completed_at: number | null;
      }
    | undefined;

  if (!original) return false;
  const origMeta = parseChargeMetadata(original.metadata);
  const existingTopUp = extractTopUpMeta(original.metadata);
  if (existingTopUp?.status === 'settled') return false;

  const topUpPaidStroops = piToStroops(paidPi || completedCharge.pi_amount_paid || completedCharge.pi_amount_quoted);
  const origQuotedStroops = piToStroops(original.pi_amount_quoted);
  const origPaidStroops = piToStroops(original.pi_amount_paid ?? 0);
  const combinedPaidStroops = origPaidStroops + topUpPaidStroops;
  const isSettled = combinedPaidStroops >= origQuotedStroops;

  const updatedTopUp: ChargeTopUpMeta = {
    checkoutLinkId: existingTopUp?.checkoutLinkId ?? (typeof meta['checkoutLinkId'] === 'string' ? meta['checkoutLinkId'] : ''),
    slug: existingTopUp?.slug ?? (typeof meta['checkoutSlug'] === 'string' ? meta['checkoutSlug'] : topUpSlugForCharge(original.id)),
    shortfallStroops: isSettled ? '0' : (origQuotedStroops - combinedPaidStroops).toString(),
    shortfallPi: isSettled ? '0' : stroopsToPiString(origQuotedStroops - combinedPaidStroops),
    status: isSettled ? 'settled' : 'open',
    createdAt: existingTopUp?.createdAt ?? now,
    topUpChargeId: completedCharge.id,
    ...(completedCharge.pi_payment_id ? { topUpPiPaymentId: completedCharge.pi_payment_id } : {}),
    topUpPaidStroops: topUpPaidStroops.toString(),
    completedAt: now,
  };

  origMeta['topUp'] = updatedTopUp;

  db.prepare(
    `UPDATE charges
        SET pi_amount_paid = ?,
            status = CASE WHEN ? = 1 THEN 'completed' ELSE status END,
            entitlement_granted = CASE WHEN ? = 1 THEN 1 ELSE entitlement_granted END,
            completed_at = COALESCE(completed_at, ?),
            metadata = ?
      WHERE id = ? AND merchant_id = ?`,
  ).run(
    stroopsToPiNumber(combinedPaidStroops),
    isSettled ? 1 : 0,
    isSettled ? 1 : 0,
    now,
    JSON.stringify(origMeta),
    original.id,
    original.merchant_id,
  );

  meta['topUpReconciledAt'] = now;
  meta['topUpReconcileStatus'] = isSettled ? 'settled' : 'partial';
  db.prepare(`UPDATE charges SET metadata = ? WHERE id = ? AND merchant_id = ?`).run(
    JSON.stringify(meta),
    completedCharge.id,
    completedCharge.merchant_id,
  );

  if (isSettled) {
    if (updatedTopUp.checkoutLinkId) {
      db.prepare(`UPDATE checkout_links SET active = 0, updated_at = ? WHERE id = ? AND merchant_id = ?`).run(
        now,
        updatedTopUp.checkoutLinkId,
        original.merchant_id,
      );
    } else if (updatedTopUp.slug) {
      db.prepare(`UPDATE checkout_links SET active = 0, updated_at = ? WHERE slug = ? AND merchant_id = ?`).run(
        now,
        updatedTopUp.slug,
        original.merchant_id,
      );
    }
  }

  return isSettled;
}
