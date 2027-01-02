import { BROWSER_FORMAT_SOURCE, merchantSentenceEnd } from "./pi-format.js";
import { handleOfflineReceiptRoutes } from "./offline-receipts.js";
import { ASSETS } from "./assets.js";
import { encodeIdempotencyRecordId, parseIdempotencyRecordId } from "./idempotency-record-id.js";
import { WOOCOMMERCE_PLUGIN_PHP } from "./woocommerce-plugin.js";
import { DOCS_DROPIN_HTML, DOCS_DROPIN_JS } from "./docs-dropin.js";
import { handleFeatureFlagRoutes } from "./feature-flags.js";
import { handlePirc2Routes } from "./pirc2.js";

const EFFECTIVE_DATE = "December 18, 2026";
const DEFAULT_BUFFER = 0.02;
// Quote fields usdAmount and piUsdRate deprecated on 2027-01-02 00:00 UTC.
// Keep in sync with QUOTE_DEPRECATION_UNIX_SECONDS in src/api/quote-deprecation.ts.
const QUOTE_DEPRECATION_UNIX_SECONDS = 1798848000;
const WORKER_CORS_EXPOSED_HEADERS = "X-Payment-Required, X-Payment-Settled, WWW-Authenticate, Deprecation, Link, Warning";
const QUOTE_DEPRECATION_HEADERS = {
  Deprecation: "@" + String(QUOTE_DEPRECATION_UNIX_SECONDS),
  Link: '<https://pi-gateway-app.pages.dev/docs#quotes>; rel="deprecation"',
  Warning: '299 - "usdAmount and piUsdRate are deprecated; piAmount is the source of truth."',
  "Access-Control-Expose-Headers": WORKER_CORS_EXPOSED_HEADERS,
};
// Pi App Studio Pi Auth spec: framing controlled only via CSP frame-ancestors (no X-Frame-Options).
const CONTENT_SECURITY_POLICY =
  "default-src 'self'; script-src 'self' https://sdk.minepi.com; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; connect-src 'self' https://socialchain.app; frame-ancestors 'self' https://*.pinet.com https://*.minepi.com https://*.piappengine.com https://*.staging.piappengine.com; base-uri 'self'; form-action 'self'";
const PERMISSIONS_POLICY = "camera=(), microphone=(), geolocation=(), payment=()";
const SESSION_COOKIE_NAME = "pipeg_session";

function sessionCookie(token) {
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=None; Max-Age=${7 * 24 * 60 * 60}`;
}
function clearSessionCookie() {
  return `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; Secure; SameSite=None; Max-Age=0`;
}
function readSessionCookie(req) {
  const header = req.headers.get("Cookie") || "";
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === SESSION_COOKIE_NAME) {
      const raw = part.slice(idx + 1).trim();
      try { return decodeURIComponent(raw) || null; } catch { return raw || null; }
    }
  }
  return null;
}

async function ensurePiIdentityTable(env) {
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS pi_identities (pi_uid TEXT PRIMARY KEY, merchant_id TEXT NOT NULL, pi_username TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)"
  ).run();
}

// Verify a Pi access token server-side with the Pi Platform API: GET https://api.minepi.com/v2/me
// (Pi Developer Portal / sandbox.minepi.com path). Trusts ONLY the uid/username Pi returns.
const PI_PLATFORM_ME_URL = "https://api.minepi.com/v2/me";
async function verifyWithPiPlatformMe(accessToken) {
  let res;
  try {
    res = await fetch(PI_PLATFORM_ME_URL, {
      method: "GET",
      headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
    });
  } catch {
    return { error: "Pi identity verification failed (Pi /v2/me unreachable)" };
  }
  if (res.status !== 200) return { error: `Pi identity verification failed (Pi /v2/me HTTP ${res.status})` };
  let body;
  try { body = await res.json(); } catch { return { error: "Pi identity verification failed (Pi /v2/me returned invalid JSON)" }; }
  const uid = body?.uid;
  const username = body?.username;
  if (typeof uid !== "string" || !uid.trim() || typeof username !== "string" || !username.trim()) {
    return { error: `Pi identity verification failed (Pi /v2/me HTTP ${res.status} response missing uid/username)` };
  }
  return { uid: uid.trim(), username: username.trim() };
}
const QUOTE_TTL_MS = 90_000;
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

// ── P0 + v3 Helpers: Integer Stroops/Cents, Scoped CORS, SSRF, whsec_, Rate Limiting, Browser SDK ──
const STROOPS_PER_PI = 10_000_000;
function piToStroops(pi) { return BigInt(Math.round(Number(pi) * STROOPS_PER_PI)); }
function stroopsToPi(s) { const n = s < 0n; const a = n ? -s : s; const num = Number(a / BigInt(STROOPS_PER_PI)) + Number(a % BigInt(STROOPS_PER_PI)) / STROOPS_PER_PI; return n ? -num : num; }
function usdToCents(u) { return Math.round(Number(u) * 100); }
function centsToUsd(c) { return Math.round(c) / 100; }
// Exact decimal -> scaled BigInt (no float multiplication). Rounds half-up at the scale boundary.
function decimalToScaled(value, scale) {
  let s = typeof value === "string" ? value.trim() : String(value);
  if (/e/i.test(s)) s = Number(value).toFixed(scale + 6);
  let neg = false;
  if (s.startsWith("-")) { neg = true; s = s.slice(1); }
  if (!/^\d*(\.\d*)?$/.test(s) || s === "" || s === ".") throw new RangeError("Invalid decimal: " + value);
  const parts = s.split(".");
  const w = parts[0];
  const f = parts[1] || "";
  const frac = (f + "0".repeat(scale)).slice(0, scale);
  let n = BigInt(w || "0") * 10n ** BigInt(scale) + BigInt(frac || "0");
  if (f.length > scale && Number(f[scale]) >= 5) n += 1n;
  return neg ? -n : n;
}
function ceilDivBig(a, b) { return (a + b - 1n) / b; }
const PRO_PLAN_USD_VALUE = 14.99;
const PRO_PLAN_SUBTITLE = "Paid in Pi";
const PRO_PLAN_FALLBACK = "Live Pi price / mo";
// Integer cents/stroops conversion. Buffer 0 bills the USD value itself; checkout quotes pass DEFAULT_BUFFER.
function quoteUsdInPi(usdAmount, piUsdRate, buffer = 0) {
  const cents = decimalToScaled(usdAmount, 2);
  const rate = decimalToScaled(piUsdRate, 12);
  const buf = decimalToScaled(buffer, 6);
  if (rate <= 0n) throw new RangeError("piUsdRate must be positive");
  const numerator = cents * (1_000_000n + buf) * 1_000_000_000_000n;
  const denominator = 100n * rate;
  const microPi = ceilDivBig(numerator, denominator);
  return { piAmount: scaledToNumber(microPi, 6), stroops: microPi * 10n };
}
function proPlanPayload(piUsdRate, source) {
  const base = {
    usdValue: PRO_PLAN_USD_VALUE,
    currency: "PI",
    paidIn: "PI",
    interval: "month",
    buffer: 0,
    subtitle: PRO_PLAN_SUBTITLE,
    fallbackLabel: PRO_PLAN_FALLBACK,
  };
  if (!(piUsdRate > 0)) {
    return { ...base, piAmount: null, stroops: null, piUsdRate: null, source: null, display: PRO_PLAN_FALLBACK };
  }
  const quoted = quoteUsdInPi(PRO_PLAN_USD_VALUE, piUsdRate, 0);
  return {
    ...base,
    piAmount: quoted.piAmount,
    stroops: quoted.stroops.toString(),
    piUsdRate,
    source,
    display: "~" + quoted.piAmount.toFixed(2) + " Pi / mo",
  };
}
function scaledToNumber(n, scale) {
  const neg = n < 0n; const a = neg ? -n : n; const base = 10n ** BigInt(scale);
  const v = Number(a / base) + Number(a % base) / Number(base);
  return neg ? -v : v;
}
// piAmount = ceil6( (usdAmount / piUsdRate) * (1 + buffer) ), computed entirely in integer cents/stroops.
function computePiAmountStroops(usdAmount, piUsdRate, buffer = DEFAULT_BUFFER) {
  return quoteUsdInPi(usdAmount, piUsdRate, buffer).piAmount;
}
// Proportional refund in Pi, rounded half-up to 6 dp, exact integer math.
function proportionalRefundPi(refundUsd, chargeUsd, paidPi) {
  const rc = decimalToScaled(refundUsd, 2);
  const cc = decimalToScaled(chargeUsd, 2);
  const paidStroops = decimalToScaled(paidPi, 7);
  if (cc <= 0n) return 0;
  if (rc >= cc) return scaledToNumber(paidStroops, 7);
  const micro = (rc * paidStroops * 2n + cc * 10n) / (cc * 20n);
  return scaledToNumber(micro, 6);
}
const WORKER_STROOPS_PER_PI = 10_000_000n;
function workerExpandDecimal(v) {
  const s = String(v ?? "").trim();
  if (!/[eE]/.test(s)) return s;
  const n = Number(s);
  if (!Number.isFinite(n)) return "";
  return n.toFixed(10).replace(/0+$/, "").replace(/\.$/, "");
}
function workerPiToStroops(v) {
  if (v === null || v === undefined) return 0n;
  const s = workerExpandDecimal(v);
  if (!s) return 0n;
  const m = s.match(/^(-?)(\d+)(?:\.(\d+))?$/);
  if (!m) return 0n;
  const neg = m[1] === "-";
  const whole = BigInt(m[2]);
  const fracRaw = m[3] || "";
  let stroops = whole * WORKER_STROOPS_PER_PI + BigInt((fracRaw + "0000000").slice(0, 7));
  if (fracRaw.length > 7 && Number(fracRaw[7]) >= 5) stroops += 1n;
  return neg ? -stroops : stroops;
}
function workerStroopsToPiString(stroops) {
  const neg = stroops < 0n;
  const abs = neg ? -stroops : stroops;
  const whole = abs / WORKER_STROOPS_PER_PI;
  const frac = (abs % WORKER_STROOPS_PER_PI).toString().padStart(7, "0").replace(/0+$/, "");
  return (neg ? "-" : "") + (frac ? whole.toString() + "." + frac : whole.toString());
}
function workerStroopsToPiNumber(stroops) { return Number(workerStroopsToPiString(stroops)); }
const WORKER_TOPUP_LINK_ID_PREFIX = "topup_link_";
function workerTopUpLinkIdForCharge(chargeId) {
  return WORKER_TOPUP_LINK_ID_PREFIX + String(chargeId || "");
}
function workerParseTopUpChargeIdFromLinkId(linkId) {
  if (typeof linkId !== "string" || !linkId.startsWith(WORKER_TOPUP_LINK_ID_PREFIX)) return null;
  const chargeId = linkId.slice(WORKER_TOPUP_LINK_ID_PREFIX.length);
  return chargeId || null;
}
function workerTopUpSlugForCharge(chargeId) {
  const clean = String(chargeId || "").toLowerCase().replace(/[^a-z0-9-]+/g, "").replace(/^-+|-+$/g, "").slice(0, 48);
  return "topup-" + (clean || "charge");
}
function workerParseChargeMetadata(raw) {
  if (!raw) return {};
  try {
    const p = JSON.parse(raw);
    return p && typeof p === "object" && !Array.isArray(p) ? p : {};
  } catch { return {}; }
}
function workerExtractTopUpMeta(raw) {
  const meta = workerParseChargeMetadata(raw);
  const t = meta.topUp;
  if (!t || typeof t !== "object" || Array.isArray(t)) return null;
  if (typeof t.slug !== "string" || typeof t.shortfallStroops !== "string") return null;
  return {
    checkoutLinkId: typeof t.checkoutLinkId === "string" ? t.checkoutLinkId : "",
    slug: t.slug,
    shortfallStroops: t.shortfallStroops,
    shortfallPi: typeof t.shortfallPi === "string" ? t.shortfallPi : workerStroopsToPiString(BigInt(t.shortfallStroops)),
    status: t.status === "settled" ? "settled" : "open",
    createdAt: typeof t.createdAt === "number" ? t.createdAt : 0,
    ...(typeof t.topUpChargeId === "string" ? { topUpChargeId: t.topUpChargeId } : {}),
    ...(typeof t.topUpPiPaymentId === "string" ? { topUpPiPaymentId: t.topUpPiPaymentId } : {}),
    ...(typeof t.topUpPaidStroops === "string" ? { topUpPaidStroops: t.topUpPaidStroops } : {}),
    ...(typeof t.completedAt === "number" ? { completedAt: t.completedAt } : {}),
  };
}
function workerComputeShortfallStroops(charge) {
  if (!charge) return 0n;
  if (["refunded", "failed", "expired", "rejected"].includes(charge.status)) return 0n;
  const existing = workerExtractTopUpMeta(charge.metadata);
  if (existing && existing.status === "settled") return 0n;
  if (charge.pi_amount_paid === null || charge.pi_amount_paid === undefined) return 0n;
  const quoted = workerPiToStroops(charge.pi_amount_quoted);
  const paid = workerPiToStroops(charge.pi_amount_paid);
  if (quoted <= 0n || paid <= 0n || paid >= quoted) return 0n;
  return quoted - paid;
}
const WORKER_SAFE_META_SQL = "CASE WHEN json_valid(metadata) AND json_type(metadata) = 'object' THEN metadata ELSE '{}' END";
function workerIsUnreconciledTopUp(charge) {
  if (!charge || charge.status !== "completed") return false;
  const meta = workerParseChargeMetadata(charge.metadata);
  return typeof meta.topUpForChargeId === "string" && typeof meta.topUpReconciledAt !== "number";
}
// Returns the id of a charge of this merchant whose stored top-up record points at this link
// (by recorded checkout link id, or by recorded slug when no link id was stored), else null.
async function workerFindChargeRecordingTopUpLink(env, link) {
  const rows = await env.DB.prepare(
    "SELECT id, metadata FROM charges WHERE merchant_id = ? AND metadata LIKE '%\"topUp\"%'"
  ).bind(link.merchant_id).all();
  for (const row of rows?.results || []) {
    const topUp = workerExtractTopUpMeta(row.metadata);
    if (!topUp) continue;
    const recorded =
      (topUp.checkoutLinkId && topUp.checkoutLinkId === link.id) ||
      (!topUp.checkoutLinkId && topUp.slug === link.slug);
    if (recorded) return row.id;
  }
  return null;
}
async function workerResolveFixedPiTopUpForLink(env, link) {
  if (!link) return null;
  const originalChargeId = workerParseTopUpChargeIdFromLinkId(link.id);
  if (!originalChargeId) {
    // Unmarked (legacy) link: never price it as an ordinary USD link when a charge records it as its top-up.
    const recordedBy = await workerFindChargeRecordingTopUpLink(env, link);
    if (!recordedBy) return null;
    return {
      isFixedPiTopUp: true,
      unmatched: true,
      settled: false,
      errorCode: "TOPUP_LINK_UNMATCHED",
      errorMessage: "This shortfall top-up link could not be matched to its original payment.",
    };
  }
  const original = await env.DB.prepare(
    "SELECT id, pi_amount_quoted, pi_amount_paid, pi_usd_rate, status, metadata FROM charges WHERE id = ? AND merchant_id = ?"
  ).bind(originalChargeId, link.merchant_id).first();
  if (!original) {
    return {
      isFixedPiTopUp: true,
      unmatched: true,
      settled: false,
      errorCode: "TOPUP_LINK_UNMATCHED",
      errorMessage: "This shortfall top-up link could not be matched to its original payment.",
    };
  }
  const topUp = workerExtractTopUpMeta(original.metadata);
  const matchesRecordedLink = Boolean(
    topUp && (
      (topUp.checkoutLinkId && topUp.checkoutLinkId === link.id) ||
      (!topUp.checkoutLinkId && topUp.slug === link.slug)
    )
  );
  if (!matchesRecordedLink) {
    return {
      isFixedPiTopUp: true,
      unmatched: true,
      settled: false,
      errorCode: "TOPUP_LINK_UNMATCHED",
      errorMessage: "This shortfall top-up link could not be matched to its original payment.",
    };
  }
  let shortfallStroops = 0n;
  try { shortfallStroops = BigInt(topUp.shortfallStroops); } catch { shortfallStroops = 0n; }
  const liveShortfall = workerComputeShortfallStroops(original);
  const settled = topUp.status === "settled" || liveShortfall <= 0n || shortfallStroops <= 0n;
  const effectiveStroops = settled ? 0n : shortfallStroops;
  return {
    isFixedPiTopUp: true,
    unmatched: false,
    settled,
    originalChargeId: original.id,
    shortfallStroops: effectiveStroops,
    piAmount: workerStroopsToPiNumber(effectiveStroops),
    piAmountStr: workerStroopsToPiString(effectiveStroops),
    piUsdRate: Number(original.pi_usd_rate) || 0,
  };
}
async function workerCheckTopUpApprovalAllowed(env, charge) {
  const meta = workerParseChargeMetadata(charge?.metadata);
  const originalChargeId = typeof meta.topUpForChargeId === "string" ? meta.topUpForChargeId : null;
  if (!originalChargeId) return null;
  const original = await env.DB.prepare(
    "SELECT id, merchant_id, pi_amount_quoted, pi_amount_paid, status, metadata FROM charges WHERE id = ? AND merchant_id = ?"
  ).bind(originalChargeId, charge.merchant_id).first();
  if (!original) {
    return errJson("TOPUP_LINK_UNMATCHED", "This shortfall top-up could not be matched to its original payment.", 404);
  }
  const existingTopUp = workerExtractTopUpMeta(original.metadata);
  const liveShortfall = workerComputeShortfallStroops(original);
  if ((existingTopUp && existingTopUp.status === "settled") || liveShortfall <= 0n) {
    return errJson("ALREADY_SETTLED", "This shortfall top-up has already been settled; duplicate approval blocked.", 409);
  }
  return null;
}
async function workerFlagDuplicateTopUpPayment(env, original, completedCharge, topUpPaidStroops, now) {
  const dupEntry = {
    chargeId: completedCharge.id,
    ...(completedCharge.pi_payment_id ? { piPaymentId: completedCharge.pi_payment_id } : {}),
    paidStroops: topUpPaidStroops.toString(),
    paidPi: workerStroopsToPiString(topUpPaidStroops),
    detectedAt: now,
    status: "merchant_review_required",
  };
  const completedMeta = workerParseChargeMetadata(completedCharge.metadata);
  let currentOrig = original;
  let alreadyFlagged = false;
  let casUpdated = false;
  for (let attempt = 0; attempt < 5; attempt++) {
    if (attempt > 0) {
      const fresh = await env.DB.prepare(
        "SELECT id, merchant_id, metadata FROM charges WHERE id = ? AND merchant_id = ?"
      ).bind(original.id, original.merchant_id).first();
      if (!fresh) break;
      currentOrig = fresh;
    }
    const origMeta = workerParseChargeMetadata(currentOrig.metadata);
    const existingDups = Array.isArray(origMeta.duplicateTopUpPayments) ? origMeta.duplicateTopUpPayments : [];
    alreadyFlagged = existingDups.some((d) => d && d.chargeId === completedCharge.id);
    if (alreadyFlagged) {
      casUpdated = true;
      break;
    }
    const nextDups = [...existingDups, dupEntry];
    const expectedRawMeta = currentOrig.metadata === undefined ? null : currentOrig.metadata;
    const casRes = await env.DB.prepare(
      "UPDATE charges SET metadata = json_set(" + WORKER_SAFE_META_SQL + ", '$.duplicateTopUpPayments', json(?), '$.hasDuplicateTopUp', json('true')) WHERE id = ? AND merchant_id = ? AND metadata IS ?"
    ).bind(JSON.stringify(nextDups), original.id, original.merchant_id, expectedRawMeta).run();
    if (Number(casRes?.meta?.changes ?? 0) > 0) {
      casUpdated = true;
      break;
    }
  }
  const existingTopUp = workerExtractTopUpMeta(currentOrig.metadata);
  const linkId = existingTopUp?.checkoutLinkId || (typeof completedMeta.checkoutLinkId === "string" ? completedMeta.checkoutLinkId : "");
  const slug = existingTopUp?.slug || (typeof completedMeta.checkoutSlug === "string" ? completedMeta.checkoutSlug : workerTopUpSlugForCharge(original.id));

  if (!casUpdated) {
    console.error("[pegpay] duplicate top-up CAS exhausted after 5 attempts; leaving charge unreconciled for retry", {
      originalChargeId: original.id,
      completedChargeId: completedCharge.id,
      merchantId: original.merchant_id,
      paidPi: workerStroopsToPiString(topUpPaidStroops),
    });
    try {
      const deactivateStmts = [];
      if (linkId) {
        deactivateStmts.push(
          env.DB.prepare("UPDATE checkout_links SET active = 0, updated_at = ? WHERE id = ? AND merchant_id = ?")
            .bind(now, linkId, original.merchant_id)
        );
      } else if (slug) {
        deactivateStmts.push(
          env.DB.prepare("UPDATE checkout_links SET active = 0, updated_at = ? WHERE slug = ? AND merchant_id = ?")
            .bind(now, slug, original.merchant_id)
        );
      }
      deactivateStmts.push(
        env.DB.prepare("INSERT INTO audit_log (id, merchant_id, entity_type, entity_id, action, details, created_at) VALUES (?, ?, 'charge', ?, 'topup_duplicate_cas_exhausted', ?, ?)")
          .bind(
            crypto.randomUUID(),
            original.merchant_id,
            completedCharge.id,
            JSON.stringify({ originalChargeId: original.id, paidPi: workerStroopsToPiString(topUpPaidStroops), attempts: 5 }),
            now
          )
      );
      await env.DB.batch(deactivateStmts);
    } catch (err) {
      console.error("[pegpay] failed to write duplicate-payment audit row (topup_duplicate_cas_exhausted) or deactivate top-up link", {
        originalChargeId: original.id,
        completedChargeId: completedCharge.id,
        merchantId: original.merchant_id,
        error: String(err?.message || err),
      });
    }
    return { reconciled: false, casExhausted: true, settled: false, duplicate: true, isTopUp: true, originalChargeId: original.id };
  }

  const finishStmts = [
    env.DB.prepare(
      "UPDATE charges SET metadata = json_set(" + WORKER_SAFE_META_SQL + ", '$.duplicateTopUpPayment', json('true'), '$.duplicateOfChargeId', ?, '$.duplicateDetectedAt', ?, '$.merchantActionRequired', 'refund_or_credit_duplicate_topup', '$.topUpReconciledAt', ?, '$.topUpReconcileStatus', 'duplicate') WHERE id = ? AND merchant_id = ?"
    ).bind(original.id, now, now, completedCharge.id, completedCharge.merchant_id),
  ];
  if (linkId) {
    finishStmts.push(
      env.DB.prepare("UPDATE checkout_links SET active = 0, updated_at = ? WHERE id = ? AND merchant_id = ?")
        .bind(now, linkId, original.merchant_id)
    );
  } else if (slug) {
    finishStmts.push(
      env.DB.prepare("UPDATE checkout_links SET active = 0, updated_at = ? WHERE slug = ? AND merchant_id = ?")
        .bind(now, slug, original.merchant_id)
    );
  }
  await env.DB.batch(finishStmts);

  if (casUpdated && !alreadyFlagged) {
    try {
      await dispatchWorkerMerchantAlert(env, original.merchant_id, {
        eventType: "charge.topup_duplicate",
        title: "Duplicate top-up payment received",
        message: "Duplicate top-up payment (" + workerStroopsToPiString(topUpPaidStroops) + " Pi, charge " + String(completedCharge.id).slice(0, 8) + ") completed after original charge " + String(original.id).slice(0, 8) + " was already settled. Review and refund or credit the buyer.",
        usdAmount: Number(completedCharge.usd_amount),
        piAmount: workerStroopsToPiNumber(topUpPaidStroops),
        chargeId: completedCharge.id,
        customerHandle: extractCustomerHandle(completedCharge.metadata) || extractCustomerHandle(original.metadata) || undefined,
        mode: completedCharge.mode === "live" ? "live" : "test",
      });
    } catch {}
    try {
      await enqueueWorkerWebhook(env, original.merchant_id, completedCharge, "charge.topup_duplicate");
    } catch {}
  }
  return { reconciled: true, settled: false, duplicate: true, isTopUp: true, originalChargeId: original.id };
}
async function workerReconcileTopUpCompletion(env, completedCharge, paidPi, now) {
  const meta = workerParseChargeMetadata(completedCharge?.metadata);
  const originalChargeId = typeof meta.topUpForChargeId === "string" ? meta.topUpForChargeId : null;
  if (!originalChargeId) return { reconciled: false, settled: false, duplicate: false, isTopUp: false };
  if (typeof meta.topUpReconciledAt === "number") {
    return {
      reconciled: true,
      alreadyReconciled: true,
      settled: meta.topUpReconcileStatus === "settled",
      duplicate: meta.topUpReconcileStatus === "duplicate",
      isTopUp: true,
      originalChargeId,
    };
  }
  const topUpPaidStroops = workerPiToStroops(paidPi || completedCharge.pi_amount_paid || completedCharge.pi_amount_quoted);
  for (let attempt = 0; attempt < 2; attempt++) {
    const original = await env.DB.prepare(
      "SELECT id, merchant_id, pi_amount_quoted, pi_amount_paid, status, metadata, completed_at, mode, usd_amount FROM charges WHERE id = ? AND merchant_id = ?"
    ).bind(originalChargeId, completedCharge.merchant_id).first();
    if (!original) {
      return { reconciled: false, unmatched: true, settled: false, duplicate: false, isTopUp: true, originalChargeId };
    }
    const existingTopUp = workerExtractTopUpMeta(original.metadata);
    const liveShortfall = workerComputeShortfallStroops(original);
    if (existingTopUp && existingTopUp.topUpChargeId === completedCharge.id) {
      const wasSettled = existingTopUp.status === "settled" || liveShortfall <= 0n;
      const fixupStmts = [
        env.DB.prepare(
          "UPDATE charges SET metadata = json_set(" + WORKER_SAFE_META_SQL + ", '$.topUpReconciledAt', ?, '$.topUpReconcileStatus', ?) WHERE id = ? AND merchant_id = ?"
        ).bind(now, wasSettled ? "settled" : "partial", completedCharge.id, completedCharge.merchant_id),
      ];
      if (wasSettled) {
        if (existingTopUp.checkoutLinkId) {
          fixupStmts.push(env.DB.prepare("UPDATE checkout_links SET active = 0, updated_at = ? WHERE id = ? AND merchant_id = ?").bind(now, existingTopUp.checkoutLinkId, original.merchant_id));
        } else if (existingTopUp.slug) {
          fixupStmts.push(env.DB.prepare("UPDATE checkout_links SET active = 0, updated_at = ? WHERE slug = ? AND merchant_id = ?").bind(now, existingTopUp.slug, original.merchant_id));
        }
      }
      await env.DB.batch(fixupStmts);
      return { reconciled: true, alreadyReconciled: true, settled: wasSettled, duplicate: false, isTopUp: true, originalChargeId: original.id };
    }
    if ((existingTopUp && existingTopUp.status === "settled") || liveShortfall <= 0n) {
      return workerFlagDuplicateTopUpPayment(env, original, completedCharge, topUpPaidStroops, now);
    }
    const origQuotedStroops = workerPiToStroops(original.pi_amount_quoted);
    const origPaidStroops = workerPiToStroops(original.pi_amount_paid ?? 0);
    const combinedPaidStroops = origPaidStroops + topUpPaidStroops;
    const isSettled = combinedPaidStroops >= origQuotedStroops;
    const updatedTopUp = {
      checkoutLinkId: existingTopUp?.checkoutLinkId || (typeof meta.checkoutLinkId === "string" ? meta.checkoutLinkId : ""),
      slug: existingTopUp?.slug || (typeof meta.checkoutSlug === "string" ? meta.checkoutSlug : workerTopUpSlugForCharge(original.id)),
      shortfallStroops: isSettled ? "0" : (origQuotedStroops - combinedPaidStroops).toString(),
      shortfallPi: isSettled ? "0" : workerStroopsToPiString(origQuotedStroops - combinedPaidStroops),
      status: isSettled ? "settled" : "open",
      createdAt: existingTopUp?.createdAt || now,
      topUpChargeId: completedCharge.id,
      ...(completedCharge.pi_payment_id ? { topUpPiPaymentId: completedCharge.pi_payment_id } : {}),
      topUpPaidStroops: topUpPaidStroops.toString(),
      completedAt: now,
    };
    const origSafeMetaSub = "CASE WHEN json_valid(o.metadata) AND json_type(o.metadata) = 'object' THEN o.metadata ELSE '{}' END";
    const batchStmts = [
      env.DB.prepare(
        "UPDATE charges SET pi_amount_paid = ?, status = CASE WHEN ? = 1 THEN 'completed' ELSE status END, entitlement_granted = CASE WHEN ? = 1 THEN 1 ELSE entitlement_granted END, completed_at = COALESCE(completed_at, ?), metadata = json_set(" + WORKER_SAFE_META_SQL + ", '$.topUp', json(?)) WHERE id = ? AND merchant_id = ? AND COALESCE(json_extract(" + WORKER_SAFE_META_SQL + ", '$.topUp.status'), 'open') != 'settled' AND COALESCE(pi_amount_paid, 0) = ?"
      ).bind(
        workerStroopsToPiNumber(combinedPaidStroops),
        isSettled ? 1 : 0,
        isSettled ? 1 : 0,
        now,
        JSON.stringify(updatedTopUp),
        original.id,
        original.merchant_id,
        original.pi_amount_paid ?? 0
      ),
    ];
    if (isSettled) {
      if (updatedTopUp.checkoutLinkId) {
        batchStmts.push(
          env.DB.prepare(
            "UPDATE checkout_links SET active = 0, updated_at = ? WHERE id = ? AND merchant_id = ? AND EXISTS (SELECT 1 FROM charges o WHERE o.id = ? AND o.merchant_id = ? AND json_extract(" + origSafeMetaSub + ", '$.topUp.topUpChargeId') = ?)"
          ).bind(now, updatedTopUp.checkoutLinkId, original.merchant_id, original.id, original.merchant_id, completedCharge.id)
        );
      } else if (updatedTopUp.slug) {
        batchStmts.push(
          env.DB.prepare(
            "UPDATE checkout_links SET active = 0, updated_at = ? WHERE slug = ? AND merchant_id = ? AND EXISTS (SELECT 1 FROM charges o WHERE o.id = ? AND o.merchant_id = ? AND json_extract(" + origSafeMetaSub + ", '$.topUp.topUpChargeId') = ?)"
          ).bind(now, updatedTopUp.slug, original.merchant_id, original.id, original.merchant_id, completedCharge.id)
        );
      }
    }
    batchStmts.push(
      env.DB.prepare(
        "UPDATE charges SET metadata = json_set(" + WORKER_SAFE_META_SQL + ", '$.topUpReconciledAt', ?, '$.topUpReconcileStatus', ?) WHERE id = ? AND merchant_id = ? AND EXISTS (SELECT 1 FROM charges o WHERE o.id = ? AND o.merchant_id = ? AND json_extract(" + origSafeMetaSub + ", '$.topUp.topUpChargeId') = ?)"
      ).bind(now, isSettled ? "settled" : "partial", completedCharge.id, completedCharge.merchant_id, original.id, original.merchant_id, completedCharge.id)
    );
    const batchRes = await env.DB.batch(batchStmts);
    const origChanges = Number(batchRes?.[0]?.meta?.changes ?? 0);
    if (origChanges > 0) {
      return { reconciled: true, settled: isSettled, duplicate: false, isTopUp: true, originalChargeId: original.id };
    }
  }
  const latestOrig = await env.DB.prepare(
    "SELECT id, merchant_id, pi_amount_quoted, pi_amount_paid, status, metadata, completed_at, mode, usd_amount FROM charges WHERE id = ? AND merchant_id = ?"
  ).bind(originalChargeId, completedCharge.merchant_id).first();
  if (latestOrig) {
    return workerFlagDuplicateTopUpPayment(env, latestOrig, completedCharge, topUpPaidStroops, now);
  }
  return { reconciled: false, settled: false, duplicate: false, isTopUp: true, originalChargeId };
}
function workerCheckUnderpayment(charge, amountPi) {
  const meta = workerParseChargeMetadata(charge?.metadata);
  if (typeof meta.fixedPiStroops === "string") {
    return workerPiToStroops(amountPi) < BigInt(meta.fixedPiStroops);
  }
  return amountPi < charge.pi_amount_quoted * 0.9999;
}

const PIPEG_BROWSER_SDK_JS = "(function (root, factory) {\n  if (typeof module === 'object' && module.exports) {\n    module.exports = factory();\n  } else {\n    var __pp = factory(); root.PegPay = __pp; root.PiPeg = __pp;\n  }\n}(typeof self !== 'undefined' ? self : this, function () {\n  'use strict';\n\n  var _config = {\n    publishableKey: null,\n    apiBase: (typeof window !== 'undefined' && window.location && window.location.origin) ? window.location.origin : 'https://pi-gateway-app.pages.dev'\n  };\n\n  function assertInit() {\n    if (!_config.publishableKey) {\n      throw new Error('PiPeg: call PiPeg.init({ publishableKey }) before using PiPeg.');\n    }\n  }\n\n  function init(opts) {\n    opts = opts || {};\n    if (!opts.publishableKey || typeof opts.publishableKey !== 'string' || !opts.publishableKey.startsWith('pk_')) {\n      throw new Error('PiPeg.init requires a publishableKey starting with pk_test_ or pk_live_. Never pass a secret key in browser code.');\n    }\n    _config.publishableKey = opts.publishableKey.trim();\n    if (opts.apiBase && typeof opts.apiBase === 'string') {\n      _config.apiBase = opts.apiBase.replace(/\\/+$/, '');\n    }\n    return { publishableKey: _config.publishableKey, apiBase: _config.apiBase };\n  }\n\n  function apiPost(path, body, extraHeaders) {\n    var headers = Object.assign({\n      'Content-Type': 'application/json',\n      'Authorization': 'Bearer ' + _config.publishableKey\n    }, extraHeaders || {});\n    return fetch(_config.apiBase + path, {\n      method: 'POST',\n      headers: headers,\n      body: JSON.stringify(body || {})\n    }).then(function (res) {\n      return res.json().catch(function () { return {}; }).then(function (data) {\n        if (!res.ok) {\n          var msg = (data && data.error && data.error.message) || ('PegPay request failed (HTTP ' + res.status + ')');\n          var err = new Error(msg);\n          err.status = res.status;\n          err.code = data && data.error && data.error.code;\n          throw err;\n        }\n        return data;\n      });\n    });\n  }\n\n  function pay(opts) {\n    opts = opts || {};\n    assertInit();\n    var onSuccess = typeof opts.onSuccess === 'function' ? opts.onSuccess : function () {};\n    var onCancel = typeof opts.onCancel === 'function' ? opts.onCancel : function () {};\n    var onError = typeof opts.onError === 'function' ? opts.onError : function () {};\n\n    return apiPost('/v1/public/sdk/checkout', {\n      productSlug: opts.productSlug || undefined,\n      usdAmount: opts.usdAmount || undefined,\n      customerHandle: opts.customerHandle || undefined,\n      memo: opts.memo || undefined\n    }).then(function (checkout) {\n      var charge = checkout.charge;\n      var quote = checkout.quote;\n      var clientToken = checkout.clientToken;\n\n      if (typeof window !== 'undefined' && window.Pi && typeof window.Pi.createPayment === 'function') {\n        return new Promise(function (resolve, reject) {\n          window.Pi.createPayment({\n            amount: quote.piAmount,\n            memo: opts.memo || ('PegPay payment $' + Number(quote.usdAmount).toFixed(2)),\n            metadata: { chargeId: charge.id, quoteId: quote.id }\n          }, {\n            onReadyForServerApproval: function (paymentId) {\n              apiPost('/v1/public/sdk/charges/' + encodeURIComponent(charge.id) + '/approve', {\n                piPaymentId: paymentId,\n                clientToken: clientToken\n              }).catch(function (err) {\n                onError(err);\n                reject(err);\n              });\n            },\n            onReadyForServerCompletion: function (paymentId, txid) {\n              apiPost('/v1/public/sdk/charges/' + encodeURIComponent(charge.id) + '/complete', {\n                piPaymentId: paymentId,\n                txid: txid,\n                clientToken: clientToken\n              }).then(function (res) {\n                onSuccess(res);\n                resolve(res);\n              }).catch(function (err) {\n                onError(err);\n                reject(err);\n              });\n            },\n            onCancel: function (paymentId) {\n              var payload = { chargeId: charge.id, paymentId: paymentId };\n              onCancel(payload);\n              resolve({ cancelled: true, chargeId: charge.id });\n            },\n            onError: function (err) {\n              onError(err);\n              reject(err);\n            }\n          });\n        });\n      }\n\n      // Outside Pi Browser: open hosted PegPay checkout URL or return checkout session\n      if (opts.redirect !== false && typeof window !== 'undefined' && checkout.payUrl) {\n        window.open(_config.apiBase + checkout.payUrl, '_blank', 'noopener,noreferrer');\n      }\n      return checkout;\n    }).catch(function (err) {\n      onError(err);\n      throw err;\n    });\n  }\n\n  function mountButton(selector, opts) {\n    opts = opts || {};\n    var el = typeof selector === 'string' ? document.querySelector(selector) : selector;\n    if (!el) throw new Error('PiPeg.mountButton: target element not found for ' + selector);\n    var btn = document.createElement('button');\n    btn.type = 'button';\n    btn.textContent = opts.label || (opts.usdAmount ? ('Pay $' + Number(opts.usdAmount).toFixed(2) + ' with Pi') : 'Pay with Pi');\n    btn.style.cssText = 'display:inline-flex;align-items:center;justify-content:center;gap:8px;min-height:48px;padding:12px 20px;border:none;border-radius:14px;background:#0F6B70;color:#FFFFFF;font-family:system-ui,-apple-system,sans-serif;font-size:15px;font-weight:600;cursor:pointer;box-shadow:0 1px 2px rgba(15,23,42,0.08);';\n    btn.addEventListener('click', function () {\n      btn.disabled = true;\n      var orig = btn.textContent;\n      btn.textContent = 'Opening Pi Wallet...';\n      Promise.resolve(pay(opts)).finally(function () {\n        btn.disabled = false;\n        btn.textContent = orig;\n      });\n    });\n    el.innerHTML = '';\n    el.appendChild(btn);\n    return btn;\n  }\n\n  return {\n    version: '1.0.0',\n    init: init,\n    pay: pay,\n    mountButton: mountButton\n  };\n}));\n";

function buildCorsHeaders(req) {
  const origin = req?.headers?.get?.("Origin") || "";
  const allowedOrigin = origin && (origin.startsWith("https://") || origin.startsWith("http://localhost")) ? origin : "*";
  return {
    "Access-Control-Allow-Origin": allowedOrigin,
    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-API-Key, Idempotency-Key, X-Payment-Proof, X-Admin-Token",
    "Access-Control-Expose-Headers": WORKER_CORS_EXPOSED_HEADERS,
    "Vary": "Origin",
  };
}

// Per-isolate sliding window rate limiter (120 req/min per IP or key prefix)
const _rateBuckets = new Map();
function checkWorkerRateLimit(req, limit = 120, windowMs = 60_000) {
  const ip = req.headers.get("CF-Connecting-IP") || req.headers.get("X-Forwarded-For") || "local";
  const now = Date.now();
  const bucket = _rateBuckets.get(ip) || [];
  const fresh = bucket.filter((ts) => now - ts < windowMs);
  if (fresh.length >= limit) {
    _rateBuckets.set(ip, fresh);
    return false;
  }
  fresh.push(now);
  _rateBuckets.set(ip, fresh);
  if (_rateBuckets.size > 1000) {
    const firstKey = _rateBuckets.keys().next().value;
    if (firstKey) _rateBuckets.delete(firstKey);
  }
  return true;
}

// D1-backed sliding window (shared across isolates) used whenever DB is bound.
async function checkWorkerRateLimitD1(env, req, limit = 120, windowMs = 60_000) {
  if (!env?.DB) return checkWorkerRateLimit(req, limit, windowMs);
  const ip = req.headers.get("CF-Connecting-IP") || req.headers.get("X-Forwarded-For") || "local";
  const key = "ip:" + ip;
  const now = Date.now();
  try {
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS rate_limit_hits (id TEXT PRIMARY KEY, key TEXT NOT NULL, endpoint TEXT, hit_at INTEGER NOT NULL)").run();
    const row = await env.DB.prepare("SELECT COUNT(*) AS cnt FROM rate_limit_hits WHERE key = ? AND hit_at >= ?").bind(key, now - windowMs).first();
    if (Number(row?.cnt || 0) >= limit) return false;
    await env.DB.prepare("INSERT INTO rate_limit_hits (id, key, endpoint, hit_at) VALUES (?, ?, ?, ?)")
      .bind(crypto.randomUUID(), key, new URL(req.url).pathname, now).run();
    if (Math.random() < 0.02) await env.DB.prepare("DELETE FROM rate_limit_hits WHERE hit_at < ?").bind(now - 2 * windowMs).run();
    return true;
  } catch {
    return checkWorkerRateLimit(req, limit, windowMs);
  }
}

const BLOCKED_SSRF_HOSTS = new Set([
  "localhost", "localhost.localdomain", "ip6-localhost", "ip6-loopback",
  "metadata.google.internal", "metadata", "instance-data",
]);
function isPrivateIpv4Worker(host) {
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  const nums = parts.map(Number);
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = nums;
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}
function isPrivateIpv6Worker(rawHost) {
  const host = rawHost.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host.includes(":")) return false;
  if (host === "::1" || host === "::" || host.startsWith("fc") || host.startsWith("fd") || /^fe[89ab]/.test(host)) return true;
  if (host.startsWith("::ffff:")) {
    const tail = host.slice(7);
    if (isPrivateIpv4Worker(tail)) return true;
  }
  return false;
}
function validateWorkerWebhookUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return { ok: false, reason: "Webhook URL is required" };
  let parsed;
  try { parsed = new URL(rawUrl.trim()); } catch { return { ok: false, reason: "Webhook URL must be a valid URL" }; }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return { ok: false, reason: "Webhook URL must use https:// or http://" };
  if (parsed.username || parsed.password) return { ok: false, reason: "Webhook URL must not embed credentials" };
  const host = parsed.hostname.toLowerCase();
  if (!host || BLOCKED_SSRF_HOSTS.has(host) || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    return { ok: false, reason: "Private or internal webhook hostnames are blocked (SSRF protection)" };
  }
  if (/^(0x[0-9a-f]+|\d+)$/i.test(host) || isPrivateIpv4Worker(host) || isPrivateIpv6Worker(host)) {
    return { ok: false, reason: "Private or loopback IP addresses are blocked (SSRF protection)" };
  }
  return { ok: true };
}

async function ensureV3WorkerTables(env) {
  const stmts = [
    "CREATE TABLE IF NOT EXISTS pos_charges (id TEXT PRIMARY KEY, merchant_id TEXT NOT NULL, charge_id TEXT NOT NULL, quote_id TEXT NOT NULL, usd_amount REAL NOT NULL, pi_amount REAL NOT NULL, pi_usd_rate REAL NOT NULL, note TEXT, mode TEXT NOT NULL DEFAULT 'test', status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL, paid_at INTEGER)",
    "CREATE TABLE IF NOT EXISTS alert_channels (id TEXT PRIMARY KEY, merchant_id TEXT NOT NULL, type TEXT NOT NULL, label TEXT NOT NULL, target TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
    "CREATE TABLE IF NOT EXISTS alert_events (id TEXT PRIMARY KEY, merchant_id TEXT NOT NULL, channel_id TEXT, channel_type TEXT NOT NULL, event_type TEXT NOT NULL, title TEXT NOT NULL, message TEXT NOT NULL, payload TEXT, delivery_status TEXT NOT NULL DEFAULT 'in_app', last_error TEXT, created_at INTEGER NOT NULL)",
    "CREATE TABLE IF NOT EXISTS subscriptions (id TEXT PRIMARY KEY, merchant_id TEXT NOT NULL, customer_handle TEXT NOT NULL, plan_name TEXT NOT NULL, usd_amount REAL NOT NULL, interval TEXT NOT NULL DEFAULT 'monthly', status TEXT NOT NULL DEFAULT 'active', adapter TEXT NOT NULL DEFAULT 'simulated_pirc2', mode TEXT NOT NULL DEFAULT 'test', next_billing_at INTEGER NOT NULL, last_billed_at INTEGER, renewal_count INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
    "CREATE TABLE IF NOT EXISTS subscription_renewals (id TEXT PRIMARY KEY, subscription_id TEXT NOT NULL, merchant_id TEXT NOT NULL, charge_id TEXT, invoice_id TEXT, usd_amount REAL NOT NULL, pi_amount REAL NOT NULL, adapter TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'succeeded', tx_ref TEXT, error_message TEXT, created_at INTEGER NOT NULL)",
  ];
  for (const s of stmts) {
    try { await env.DB.prepare(s).run(); } catch {}
  }
  // Safe additive columns on existing D1 tables
  const alters = [
    "ALTER TABLE merchants ADD COLUMN webhook_secret TEXT",
    "ALTER TABLE api_keys ADD COLUMN label TEXT",
    "ALTER TABLE api_keys ADD COLUMN env TEXT NOT NULL DEFAULT 'test'",
    "ALTER TABLE api_keys ADD COLUMN last_used_at INTEGER",
    "ALTER TABLE charges ADD COLUMN client_token TEXT",
  ];
  for (const a of alters) {
    try { await env.DB.prepare(a).run(); } catch {}
  }
}

async function ensureWorkerWebhookSecret(env, merchantId) {
  await ensureV3WorkerTables(env);
  const row = await env.DB.prepare("SELECT webhook_secret FROM merchants WHERE id = ? LIMIT 1").bind(merchantId).first();
  if (row?.webhook_secret && String(row.webhook_secret).startsWith("whsec_")) return String(row.webhook_secret);
  const secret = "whsec_" + randomHex(24);
  await env.DB.prepare("UPDATE merchants SET webhook_secret = ?, updated_at = ? WHERE id = ?").bind(secret, Date.now(), merchantId).run();
  return secret;
}

async function signWorkerTimestamped(payloadJson, secret, timestampSec = Math.floor(Date.now() / 1000)) {
  const t = Math.floor(timestampSec);
  const legacy = await signWorkerHmac(t + "." + payloadJson, secret);
  return "t=" + t + ",v1=" + legacy.slice("sha256=".length);
}

async function signWorkerHmac(payloadJson, secret) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sigBuf = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payloadJson));
  const hex = Array.from(new Uint8Array(sigBuf)).map((b) => b.toString(16).padStart(2, "0")).join("");
  return "sha256=" + hex;
}

async function enqueueWorkerWebhook(env, merchantId, chargeRow, eventType) {
  const merchant = await env.DB.prepare("SELECT webhook_url FROM merchants WHERE id = ? LIMIT 1").bind(merchantId).first();
  if (!merchant?.webhook_url) return null;
  const ssrf = validateWorkerWebhookUrl(merchant.webhook_url);
  if (!ssrf.ok) return null;
  const secret = await ensureWorkerWebhookSecret(env, merchantId);
  const now = Date.now();
  const payload = {
    event: eventType,
    chargeId: chargeRow.id,
    merchantId,
    status: chargeRow.status,
    usdAmount: chargeRow.usd_amount,
    piAmountQuoted: chargeRow.pi_amount_quoted,
    piAmountPaid: chargeRow.pi_amount_paid ?? null,
    piUsdRate: chargeRow.pi_usd_rate,
    timestamp: now,
  };
  const payloadJson = JSON.stringify(payload);
  const sig = await signWorkerTimestamped(payloadJson, secret);
  const deliveryId = crypto.randomUUID();
  let status = "pending";
  let lastError = null;
  let deliveredAt = null;
  try {
    const res = await fetch(merchant.webhook_url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-PiPeg-Signature": sig,
        "X-PiPeg-Delivery": deliveryId,
      },
      body: payloadJson,
    });
    if (res.ok) {
      status = "delivered";
      deliveredAt = now;
    } else {
      status = "pending";
      lastError = "HTTP " + res.status;
    }
  } catch (err) {
    status = "pending";
    lastError = err instanceof Error ? err.message : String(err);
  }
  await env.DB.prepare(
    "INSERT INTO webhook_deliveries (id, merchant_id, charge_id, event_type, payload, signature, status, attempt_count, last_attempt_at, last_error, created_at, delivered_at) VALUES (?,?,?,?,?,?,?,1,?,?,?,?)"
  ).bind(deliveryId, merchantId, chargeRow.id, eventType, payloadJson, sig, status, now, lastError, now, deliveredAt).run();
  return deliveryId;
}

async function createScopedWorkerKey(env, merchantId, { label, envScope = "test", keyType = "public" }) {
  await ensureV3WorkerTables(env);
  const scope = envScope === "live" ? "live" : "test";
  const type = keyType === "secret" ? "secret" : "public";
  const rawKey = (type === "public" ? "pk_" : "sk_") + scope + "_" + randomHex(24);
  const id = crypto.randomUUID();
  const keyHash = await sha256Hex(rawKey);
  const prefix = rawKey.slice(0, 12);
  const cleanLabel = (label && String(label).trim()) || ((scope === "live" ? "Live " : "Test ") + (type === "public" ? "Publishable Key" : "Secret Key"));
  const now = Date.now();
  await env.DB.prepare(
    "INSERT INTO api_keys (id, merchant_id, key_hash, key_prefix, key_type, label, env, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?)"
  ).bind(id, merchantId, keyHash, prefix, type, cleanLabel.slice(0, 64), scope, now).run();
  return { id, rawKey, keyPrefix: prefix, keyType: type, env: scope, label: cleanLabel.slice(0, 64), status: "active", createdAt: now };
}


function renderLegalHtml(title, bodyHtml, currentPath) {
  return renderPublicShell(title, bodyHtml, undefined, undefined, currentPath);
}
// ── Public pages (pricing, docs, checkout sandbox preview, refund policy, 404) — mirrors src/api/routes/public-pages.ts ──
/**
 * Public, unauthenticated phone-native pages for PegPay:
 *   /pricing, /docs, /checkout (Sandbox Preview), /refund, and the styled 404 view.
 * Also exports the shared page shell + route classifier used by app.ts so that
 * unknown paths return a real HTTP 404 instead of silently serving the homepage.
 *
 * The Cloudflare Worker (cloudflare/worker.js) carries an identical copy of this
 * markup; tests/phase7 compare the two.
 */
const PUBLIC_PAGES_EFFECTIVE_DATE = 'December 18, 2026';
const PUBLIC_FOOTER_LINKS = [
    ['/pricing', 'Pricing'],
    ['/docs', 'Docs'],
    ['/playground', 'Playground'],
    ['/checkout', 'Sandbox Preview'],
    ['/terms', 'Terms'],
    ['/privacy', 'Privacy'],
    ['/refund', 'Refunds'],
];
const PAGE_CSS = [
    "*,*::before,*::after{box-sizing:border-box}",
    "html,body{margin:0;padding:0;max-width:100%;overflow-x:hidden}",
    "body{background:#F8FAFC;color:#0F172A;font-family:-apple-system,BlinkMacSystemFont,\"SF Pro Text\",\"Segoe UI\",Roboto,Helvetica,Arial,sans-serif;-webkit-font-smoothing:antialiased;line-height:1.55}",
    ".wrap{width:100%;max-width:430px;margin:0 auto;padding:max(12px,env(safe-area-inset-top)) 16px max(24px,env(safe-area-inset-bottom));min-height:100vh;display:flex;flex-direction:column}",
    "header.top{display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:48px}",
    "a.brand{display:inline-flex;align-items:center;gap:8px;font-weight:700;font-size:17px;color:#0F172A;text-decoration:none;min-height:44px}",
    ".mark{width:30px;height:30px;border-radius:8px;object-fit:cover;background:#084C4E;color:#fff;display:inline-flex;align-items:center;justify-content:center;font-weight:700;font-size:16px}",
    "a.back{display:inline-flex;align-items:center;min-height:44px;font-size:16px;font-weight:600;color:#0F172A;text-decoration:none}",
    "main{flex:1;padding:16px 0 24px}",
    "h1{font-size:26px;line-height:1.2;letter-spacing:-0.01em;margin:0 0 8px}",
    "h2{font-size:17px;margin:24px 0 8px}",
    "p,li{font-size:15px;color:#475569}",
    "p{margin:0 0 12px}",
    ".lead{font-size:15px;color:#475569}",
    ".card{background:#fff;border:1px solid #E2E8F0;border-radius:16px;padding:16px;margin:12px 0}",
    ".sand{background:#F5EFE6;border:1px solid #E6DAC8;border-radius:16px;padding:20px;margin:12px 0}",
    ".row{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;font-size:14px;padding:8px 0}",
    ".row + .row{border-top:1px solid #E6DAC8}",
    ".row .k{color:#475569;flex:1;min-width:0}",
    ".row .v{font-weight:600;color:#0F172A;text-align:right;white-space:nowrap}",
    ".row .v.stack{white-space:nowrap;line-height:1.35;flex-shrink:0;min-width:7rem}",
    ".row .v.stack .muted{display:block;font-weight:500;margin-top:2px}",
    ".row.total .k,.row.total .v{font-size:17px;font-weight:700;color:#0F172A}",
    ".muted{color:#475569;font-size:13px}",
    ".pill{display:inline-block;padding:4px 10px;border-radius:999px;background:#FEF3C7;color:#92400E;font-size:12px;font-weight:700;white-space:nowrap}",
    "pre{background:#0F172A;color:#E2E8F0;border-radius:12px;padding:12px;font-size:12.5px;line-height:1.5;overflow-x:auto;white-space:pre-wrap;overflow-wrap:anywhere;margin:8px 0 12px}",
    "code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:0.9em;overflow-wrap:anywhere}",
    "p code,li code{background:#F1F5F9;padding:1px 5px;border-radius:4px;color:#0F172A}",
    "a{color:#0F6B70}",
  "p a,li a,section a:not(.cta):not(.quiet){display:inline-flex;align-items:center;min-height:44px;padding:0 2px}",
    ".cta{display:flex;align-items:center;justify-content:center;width:100%;min-height:52px;border:0;border-radius:16px;background:#0F6B70;color:#fff;font-size:16px;font-weight:600;text-decoration:none;cursor:pointer;margin-top:8px;font-family:inherit}",
    ".cta:hover{background:#0D5C63}",
    ".quiet{display:flex;align-items:center;justify-content:center;width:100%;min-height:44px;color:#475569;font-size:15px;font-weight:500;text-decoration:none;background:none;border:0}",
    "a,button,input,select,textarea,summary,[role=button]{touch-action:manipulation;-webkit-tap-highlight-color:rgba(15,107,112,0.12)}",
    "a:focus-visible,button:focus-visible,input:focus-visible,select:focus-visible,textarea:focus-visible,summary:focus-visible,[tabindex]:focus-visible{outline:2px solid #0F6B70;outline-offset:2px}",
    "button,.cta,.quiet{transition:transform 120ms ease,background-color 120ms ease,border-color 120ms ease,color 120ms ease}",
    "button:active:not(:disabled),.cta:active,.quiet:active{transform:scale(0.98)}",
    ".row .v,.sand .v,[data-sandbox-total],[data-sandbox-rate],[data-pro-pi],[data-studio-pi]{font-variant-numeric:tabular-nums}",
    "pre{font-variant-ligatures:none}",
    ".cta:disabled,.cta[disabled]{background:#E2E8F0;color:#475569;cursor:not-allowed;box-shadow:none}",
    ".cta:disabled:active{transform:none}",
    "[data-sandbox-quote][data-state=loading] [data-sandbox-lock]{visibility:hidden}",
    "[data-sandbox-quote][data-state=unavailable] [data-sandbox-lock]{display:none!important}",
    "@keyframes pp-quote-pulse{0%,100%{opacity:.45}50%{opacity:1}}",
    "[data-sandbox-quote][data-state=loading] [data-sandbox-base],[data-sandbox-quote][data-state=loading] [data-sandbox-protection],[data-sandbox-quote][data-state=loading] [data-sandbox-total],[data-sandbox-quote][data-state=loading] [data-sandbox-rate]{animation:pp-quote-pulse 1.2s ease-in-out infinite}",
    "@media (prefers-reduced-motion:reduce){[data-sandbox-quote] [data-sandbox-base],[data-sandbox-quote] [data-sandbox-protection],[data-sandbox-quote] [data-sandbox-total],[data-sandbox-quote] [data-sandbox-rate]{animation:none!important}button,.cta,.quiet{transition:none}button:active,.cta:active,.quiet:active{transform:none}}",
    ".feedback{margin-top:12px;padding:12px;border-radius:12px;background:#fff;border:1px solid #E6DAC8;font-size:14px;color:#0F172A}",
    "footer.site{border-top:1px solid #E2E8F0;padding-top:12px;text-align:center}",
    "footer.site nav{display:flex;flex-wrap:wrap;justify-content:center;gap:0 4px}",
    "footer.site nav a{display:inline-flex;align-items:center;min-height:44px;padding:0 8px;font-size:13px;font-weight:500;color:#475569;text-decoration:none}",
    "footer.site p{font-size:12px;color:#475569;margin:4px 0 0}",
    ".skip-to-content{position:fixed;top:8px;left:-10000px;z-index:50;display:inline-flex;align-items:center;min-height:44px;padding:8px 16px;border-radius:12px;background:#0F6B70;color:#fff;font-size:15px;font-weight:600;text-decoration:none;box-shadow:0 4px 12px rgba(15,23,42,0.18)}",
    ".skip-to-content:focus,.skip-to-content:focus-visible{left:12px;outline:3px solid #0F172A;outline-offset:2px}",
  "main:focus{outline:none}",
    ".steps{list-style:none;display:flex;align-items:center;gap:6px;margin:0 0 12px;padding:0}.steps .step{flex:1;display:flex;align-items:center;justify-content:center;gap:6px;min-height:36px;padding:6px 4px;border-radius:999px;background:#fff;border:1px solid #E2E8F0;color:#475569;font-size:13px;font-weight:600;white-space:nowrap}.steps .step .n{display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;border-radius:999px;background:#F1F5F9;color:#475569;font-size:12px;font-weight:700}.steps .step.active{background:#F5EFE6;border-color:#0F6B70;color:#0F172A}.steps .step.active .n{background:#0F6B70;color:#fff}",
].join('\n');
const SITE_ORIGIN = 'https://pi-gateway-app.pages.dev';

/** Per-page SEO descriptions for the static shell pages (keyed by the shell title). */
const PUBLIC_PAGE_SEO = {
  'Pricing': { path: '/pricing', description: 'PegPay pricing for Pi Network merchants: Pi quotes locked at checkout, with a 0% PegPay transaction fee and payments that settle directly to the merchant app wallet.' },
  'Docs & Quickstart': { path: '/docs', description: 'PegPay docs and quickstart: Pi quotes locked at checkout, with integration through the REST API, SDK drop-in, webhooks, and sandbox preview.' },
  'Sandbox Checkout Preview': { path: '/checkout', description: 'Preview the PegPay sandbox checkout: see Pi quotes locked at checkout with a 0% PegPay transaction fee before going live.' },
  'Refund Policy': { path: '/refund', description: 'PegPay refund policy for Pi Network merchant payments.' },
  'Terms of Service': { path: '/terms', description: 'PegPay terms of service for merchants using dollar-pegged Pi checkout.' },
  'Privacy Policy': { path: '/privacy', description: 'PegPay privacy policy for merchants and customers using dollar-pegged Pi checkout.' },
  'Page not found': { path: null, description: 'The requested PegPay page could not be found. Head back to the PegPay home, pricing, or docs.' },
};

/** Description, Open Graph, Twitter card, canonical, and manifest tags for a static shell page. */
function publicPageSeoTags(title) {
  const seo = PUBLIC_PAGE_SEO[title] ?? { path: null, description: '' };
  const fullTitle = escapeHtml(title + ' — PegPay (DevWright Labs)');
  const desc = escapeHtml(seo.description);
  const image = SITE_ORIGIN + '/og-pegpay-v2.png';
  const tags = [
    '  <meta name="description" content="' + desc + '" />',
    '  <meta property="og:title" content="' + fullTitle + '" />',
    '  <meta property="og:description" content="' + desc + '" />',
    '  <meta property="og:type" content="website" />',
    '  <meta property="og:site_name" content="PegPay" />',
  ];
  if (seo.path) tags.push('  <meta property="og:url" content="' + SITE_ORIGIN + seo.path + '" />');
  tags.push(
    '  <meta property="og:image" content="' + image + '" />',
    '  <meta property="og:image:type" content="image/png" />',
    '  <meta property="og:image:width" content="1200" />',
    '  <meta property="og:image:height" content="630" />',
    '  <meta property="og:image:alt" content="PegPay — 0% fee Pi checkout &amp; SDK for merchants" />',
    '  <meta name="twitter:card" content="summary_large_image" />',
    '  <meta name="twitter:title" content="' + fullTitle + '" />',
    '  <meta name="twitter:description" content="' + desc + '" />',
    '  <meta name="twitter:image" content="' + image + '" />',
    '  <meta name="twitter:image:alt" content="PegPay — 0% fee Pi checkout &amp; SDK for merchants" />',
  );
  if (seo.path) tags.push('  <link rel="canonical" href="' + SITE_ORIGIN + seo.path + '" />');
  else tags.push('  <meta name="robots" content="noindex, nofollow" />');
  tags.push('  <link rel="manifest" href="/manifest.json" />');
  return tags;
}

/** Public routes listed in /sitemap.xml. */
const SITEMAP_PATHS = ['/', '/pricing', '/docs', '/playground', '/checkout', '/support', '/pos'];

function renderSitemapXml() {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...SITEMAP_PATHS.map((p) => '  <url><loc>' + SITE_ORIGIN + p + '</loc></url>'),
    '</urlset>',
    '',
  ].join('\n');
}

/** Canonical path for an SPA route (dynamic ids keep their own path). */
function spaCanonicalPath(pathname) {
  const p = normalizePath(pathname);
  if (p === '/' || p === '/index.html') return '/';
  return p;
}

/** Normalize a route path for aria-current matching (trailing slashes ignored, query/hash ignored). */
function normalizeNavPath(pathname) {
    const bare = String(pathname || '/').split(/[?#]/)[0] || '/';
    const p = bare.length > 1 ? bare.replace(/\/+$/, '') || '/' : bare;
    return p === '/index.html' ? '/' : p;
}
/** ' aria-current="page"' when a nav/footer link targets the current route, otherwise ''. */
function ariaCurrentAttr(href, currentPath) {
    if (!currentPath)
        return '';
    return normalizeNavPath(href) === normalizeNavPath(currentPath) ? ' aria-current="page"' : '';
}
function renderPublicShell(title, bodyHtml, headerBack, variant, currentPath) {
    const cur = (href) => ariaCurrentAttr(href, currentPath);
    const header = headerBack
        ? '<a class="back" href="/"' + cur('/') + '>' + headerBack + '</a>' + (currentPath && normalizeNavPath(currentPath) === '/checkout' ? '<a class="quiet" style="width:auto;padding:0 4px" href="/checkout" aria-current="page">Sandbox Preview</a>' : '')
        : '<a class="brand" href="/"' + cur('/') + '><img class="mark" src="/pegpay-logo-64.png" alt="" aria-hidden="true" width="30" height="30" />PegPay</a>' + (variant === 'pricing' ? '<a class="quiet" style="width:auto;padding:0 8px" href="/"' + cur('/') + '>&larr; Back</a>' : '<a class="quiet" style="width:auto;padding:0 4px" href="/pricing"' + cur('/pricing') + '>Pricing</a>');
    const isCheckout = variant === 'checkout' || Boolean(headerBack);
    const links = isCheckout
        ? '<a href="/terms"' + cur('/terms') + '>Terms</a>\n        <a href="/privacy"' + cur('/privacy') + '>Privacy</a>'
        : '<a href="/"' + cur('/') + '>Home</a>\n        ' + PUBLIC_FOOTER_LINKS.map(([href, label]) => '<a href="' + href + '"' + cur(href) + '>' + label + '</a>').join('\n        ');
    return [
        '<!doctype html>',
        '<html lang="en">',
        '<head>',
        '  <meta charset="utf-8" />',
        '  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />',
        '  <meta name="theme-color" content="#F8FAFC" />',
        '<link rel="icon" type="image/svg+xml" href="/favicon.svg" />',
        '  <title>' + title + ' — PegPay (DevWright Labs)</title>',
        ...publicPageSeoTags(title),
        '  <style>' + PAGE_CSS + '</style>',
        '</head>',
        '<body>',
        '  <a href="#main" class="skip-to-content">Skip to content</a>',
        '  <div class="wrap">',
        '    <header class="top">' + header + '</header>',
        '    <main id="main" tabindex="-1">',
        bodyHtml,
        '    </main>',
        '    <footer class="site">',
        '      <nav aria-label="Footer">',
        '        ' + links,
        '      </nav>',
        '      <p>PegPay by DevWright Labs. Effective ' + PUBLIC_PAGES_EFFECTIVE_DATE + '.</p>',
        '    </footer>',
        '  </div>',
        '</body>',
        '</html>',
    ].join('\n');
}
const PRICING_BODY = [
  '<h1>Simple, upfront pricing</h1>',
  '<p class="lead">Every fee is shown here before you sign up. No hidden charges.</p>',
  '<section class="sand" aria-label="Pricing and fees">',
  '  <div class="row"><span class="k"><strong>Transaction fee</strong><br /><span class="muted">0% PegPay transaction fee — funds settle directly from customer Pi Wallet to your Pi Developer Portal app wallet</span></span><span class="v">0%</span></div>',
  '  <div class="row"><span class="k"><strong>Starter</strong><br /><span class="muted">Unlimited Test Mode (sandbox.minepi.com), up to 25 Live checkouts/mo, hosted links, 1 webhook</span></span><span class="v">Free</span></div>',
  '  <div class="row"><span class="k"><strong>Pro</strong><br /><span class="muted">Unlimited Live checkouts, custom branding, POS QR, WooCommerce/Shopify plugins, alerts &amp; retry log</span></span><span class="v stack"><span data-pro-pi>Live Pi price / mo</span><span class="muted">Paid in Pi</span></span></div>',
  '  <div class="row"><span class="k"><strong>Studio</strong><br /><span class="muted">Multi-app workspaces (5+ apps), x402 AI-agent middleware, team seats &amp; priority webhook SLA</span></span><span class="v stack"><span data-studio-pi>Live Pi price / mo</span><span class="muted">Paid in Pi</span></span></div>',
  '  <div class="row"><span class="k"><strong>Quote Protection</strong><br /><span class="muted">Volatility buffer applied to lock the Pi rate for 90s (1:30) during checkout</span></span><span class="v">+2%</span></div>',
  '</section>',
  '<section class="card">',
  '  <h2>Pure SaaS Pricing — 0% PegPay transaction fee</h2>',
  '  <p>PegPay is a non-custodial SaaS developer tool. You keep 100% of every Pi payment — 0% PegPay transaction fee, with funds settling directly from customer Pi Wallet to your Pi Developer Portal app wallet. Start free on Starter (up to 25 Live checkouts/mo), upgrade to Pro (paid in Pi), or scale with Studio (paid in Pi).</p>',
  '  <h2>Pro Plan — <span data-pro-pi>Live Pi price / mo</span></h2>',
  '  <p>An optional monthly plan priced and billed in Pi. <strong>Paid in Pi</strong>. The Pi amount follows the live median exchange rate. Manage it from the dashboard after signing in.</p>',
  '  <h2>Quote Protection — +2% volatility buffer</h2>',
  '  <p>Each quote converts the item price to Pi at the live median exchange rate (Gate.io, OKX, Bitget) and adds a +2% volatility buffer so the locked Pi amount holds while the customer confirms in Pi Wallet. Quotes are single-use and expire after a short TTL (default 90 seconds).</p>',
  '  <h2>Refunds</h2>',
  '  <p>Refunds are recorded by the merchant and paid out manually in Pi. Read the <a href="/refund">Refund Policy</a> or the full <a href="/terms">Terms of Service</a>.</p>',
  '</section>',
  '<a class="cta" href="/">Sign in with Pi</a>',
  '<a class="quiet" href="/checkout">See a sandbox checkout preview</a>',
  '<script src="/pro-plan-price.js" defer></script>',
].join('\n');
const DOCS_BODY = [
  '<h1>Quickstart &amp; SDK docs</h1>',
  '<p class="lead">Pi quotes locked at checkout: accept payments from your site or app in a few steps.</p>',
  '<p><a href="/playground">Open the PegPay Playground</a> — build a live checkout link and printable POS QR, copy an embed snippet, and test webhook signatures without signing in.</p>',
  DOCS_DROPIN_HTML,
  '<section class="card">',
  '  <h2>1. Get your API keys</h2>',
  '  <p>Sign in with Pi on the <a href="/">PegPay dashboard</a> and open the <strong>Dev</strong> tab to create labeled test (<code>pk_test_</code> / <code>sk_test_</code>) or live (<code>pk_live_</code> / <code>sk_live_</code>) keys. Publishable keys (<code>pk_*</code>) are safe in browser code; secret keys (<code>sk_*</code>) must stay on your server.</p>',
  '  <h2>2. Browser SDK — <code>/sdk/v1/pegpay.js</code></h2>',
  '  <pre>&lt;script src="https://pi-gateway-app.pages.dev/sdk/v1/pegpay.js"&gt;&lt;/script&gt;',
  '&lt;script&gt;',
  "  PegPay.init({ publishableKey: 'pk_test_...' });",
  '  PegPay.pay({',
  '    usdAmount: 10,',
  "    memo: 'Order #1234',",
  "    onSuccess: function (res) { console.log('paid', res); },",
  "    onCancel: function () { console.log('cancelled'); }",
  '  });',
  '&lt;/script&gt;</pre>',
  "  <p class=\"muted\"><code>PegPay.mountButton('#pay', { usdAmount: 10 })</code> renders a ready-made Pay with Pi button. <code>/sdk/v1/pipeg.js</code> and <code>window.PiPeg</code> remain supported as backward-compatible aliases.</p>",
  '  <h2 id="quotes">3. Lock a quote — <code>POST /v1/quotes</code></h2>',
  '  <pre>curl -X POST https://pi-gateway-app.pages.dev/v1/quotes \\',
  '  -H "Authorization: Bearer sk_test_..." \\',
  '  -H "Content-Type: application/json" \\',
  "  -d '{ \"usdAmount\": 10.00 }'</pre>",
  '  <p>Returns the Pi amount at the live median rate with the +2% volatility buffer applied, plus an expiry time.</p>',
  '  <p>Deprecated: the <code>usdAmount</code> and <code>piUsdRate</code> fields in the <code>POST /v1/quotes</code> response stay for one minor version and will be removed in the next major version. The Pi fields, including <code>piAmount</code>, are the source of truth.</p>',
  '  <h2>4. Create a charge — <code>POST /v1/charges</code></h2>',
  '  <pre>curl -X POST https://pi-gateway-app.pages.dev/v1/charges \\',
  '  -H "Authorization: Bearer sk_test_..." \\',
  '  -H "Content-Type: application/json" \\',
  "  -d '{ \"quoteId\": \"QUOTE_ID\" }'</pre>",
  '  <p>Approve and complete the Pi payment server-side with <code>POST /v1/charges/:id/approve</code> and <code>POST /v1/charges/:id/complete</code>. PegPay verifies every payment with Pi Network before marking it complete.</p>',
  '  <h2>5. Verify webhooks</h2>',
  '  <p>Add your HTTPS endpoint in Dev → Webhooks and copy your dedicated <code>whsec_</code> signing secret. Each delivery carries an <code>X-PegPay-Signature</code> header. The header looks like <code>t=&lt;unix seconds&gt;,v1=&lt;hex&gt;</code>. Recompute the HMAC-SHA256 of <code>t + "." + raw request body</code> with your <code>whsec_</code> secret, compare it in constant time, and reject deliveries whose <code>t</code> is more than 5 minutes old (replay protection).</p>',
  "  <pre>const [tPart, v1Part] = signatureHeader.split(',');\nconst t = tPart.slice(2);\nconst expected = 'v1=' + crypto",
  "  .createHmac('sha256', whsecSecret)",
  "  .update(t + '.' + rawBody).digest('hex');",
  'const ok = crypto.timingSafeEqual(',
  '  Buffer.from(v1Part),',
  '  Buffer.from(expected));</pre>',
  "  <h2 id=\"x402-docs\">6. x402 micro-payments</h2>",
  "  <p>Set the price of the x402 middleware with <code>pricePi</code>. The buyer pays exactly that amount in Pi.</p>",
  "  <pre>pipegX402({ secretKey: process.env.PIPEG_SECRET_KEY, pricePi: 1 })</pre>",
  "  <p>An unpaid x402 request returns HTTP 402. The <code>paymentRequired</code> object in the response body and the <code>X-Payment-Required</code> header contain the same challenge. Read <code>amountPi</code> for the exact amount to pay, then retry with <code>X-Payment-Proof</code> set to the charge ID after payment.</p>",
  "  <pre>{\n  \"protocol\": \"PiPeg-x402\",\n  \"amountPi\": 0.51,\n  \"quoteId\": \"QUOTE_ID\",\n  \"chargeId\": \"CHARGE_ID\",\n  \"payUrl\": \"/pay/pos/CHARGE_ID\",\n  \"expiresAt\": 1800000000000\n}</pre>",
  '  <p>See <a href="/pricing">pricing</a> for Pure SaaS tiers (Starter Free, Pro paid in Pi, Studio paid in Pi — 0% PegPay transaction fee) and the +2% 90s quote buffer.</p>',
  '</section>',
].join('\n');
const SANDBOX_DEFAULT_MERCHANT = 'Demo Merchant';
const SANDBOX_DEFAULT_ITEM = 'Handwoven straw bag';
const SANDBOX_DEFAULT_USD = 10;

/** Trim, drop control/bidi characters, collapse whitespace, clamp length. Empty -> fallback. */
function cleanSandboxPreviewText(raw, max, fallback) {
  const first = Array.isArray(raw) ? raw[0] : raw;
  if (typeof first !== 'string') return fallback;
  const cleaned = first
    .replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2066-\u2069]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return fallback;
  return Array.from(cleaned).slice(0, max).join('').trim() || fallback;
}

/**
 * Playground checkout links carry ?merchant=&item=&usd=&preview=playground.
 * Each value is validated independently; absent/invalid values fall back to the demo defaults.
 * usd must be a positive finite decimal within the Playground bounds ($0.01-$10,000).
 */
function parseSandboxPreviewQuery(query) {
  const get = (k) => {
    if (!query) return undefined;
    if (typeof query.get === 'function') return query.get(k);
    return query[k];
  };
  const merchant = cleanSandboxPreviewText(get('merchant'), 60, SANDBOX_DEFAULT_MERCHANT);
  const item = cleanSandboxPreviewText(get('item'), 80, SANDBOX_DEFAULT_ITEM);
  let usd = SANDBOX_DEFAULT_USD;
  let usdInvalid = false;
  const rawUsd = get('usd');
  if (rawUsd !== undefined && rawUsd !== null) {
    const usdStr = Array.isArray(rawUsd) ? rawUsd[0] : rawUsd;
    let valid = false;
    if (typeof usdStr === 'string' && /^\s*\d+(\.\d+)?\s*$/.test(usdStr)) {
      const n = Number(usdStr.trim());
      if (Number.isFinite(n) && n >= 0.01 && n <= 10000) { usd = Math.round(n * 100) / 100; valid = true; }
    }
    usdInvalid = !valid;
  }
  return { merchant, item, usd, usdText: usd.toFixed(2), usdInvalid };
}

const SANDBOX_INVALID_AMOUNT_NOTICE = 'This link\'s amount was invalid, so a demo amount is shown.';

// Sandbox preview: $10.00 USD demo checkout. The Pi amounts are filled in on the client by
// SANDBOX_PREVIEW_JS from the live /v1/dashboard/price feed (same math as the homepage quote
// preview). No hardcoded demo rate is rendered; if the feed is unavailable the page shows a
// clearly labeled unavailable state instead.
function checkoutPreviewBody(details) {
    const d = details || parseSandboxPreviewQuery(null);
    const merchant = escapeHtml(d.merchant);
    const item = escapeHtml(d.item);
    return [
    '<ol class="steps" aria-label="Checkout steps" data-checkout-steps><li class="step active" aria-current="step"><span class="n">1.</span> Review</li><li class="step"><span class="n">2.</span> Pi Wallet</li><li class="step"><span class="n">3.</span> Receipt</li></ol>',
    '<h1 style="font-size:22px">Checkout preview</h1>',
    '<p class="lead"><span class="pill">Sandbox Preview</span> &nbsp;Demo only — no Pi is sent and no live funds move.</p>',
    ...(d.usdInvalid ? ['<p id="sandbox-amount-notice" data-amount-invalid-notice role="status" style="margin:8px 0 0;padding:8px 10px;border-radius:10px;background:#FEF3C7;color:#92400E;font-size:13px;font-weight:600">' + SANDBOX_INVALID_AMOUNT_NOTICE + '</p>'] : []),
    '<section data-checkout-price-hero data-lock-phase="idle" style="min-height:118px;display:flex;flex-direction:column;justify-content:center;margin:12px 0 10px">',
    '  <div id="sandbox-hero-live">',
    '    <p style="margin:0;font-size:30px;line-height:1.15;font-weight:700;color:#14181F;font-variant-numeric:tabular-nums" data-sandbox-total>— Pi</p>',
    '    <p style="margin:4px 0 6px;font-size:13px;font-weight:600;color:#475569">' + merchant + ' · ' + item + '</p>',
    '    <span data-sandbox-lock data-lock-countdown data-lock-phase="locked" hidden style="display:none;padding:4px 10px;border-radius:999px;background:#ECFDF5;color:#0D6E6E;font-size:12px;font-weight:600;border:1px solid #D6CFC4;white-space:nowrap;flex-shrink:0;font-variant-numeric:tabular-nums">Rate locked 1:30</span>',
    '  </div>',
    '  <div id="sandbox-hero-expired" data-expired-lock-card role="status" hidden style="border-radius:16px;background:#FEF3C7;border:1px solid #D97706;padding:14px">',
    '    <p style="margin:0 0 6px;font-size:14px;font-weight:600;color:#92400E">This rate lock expired. Refresh to see the current Pi amount.</p>',
    '    <p data-expired-old-total style="margin:0;font-size:22px;font-weight:700;color:#475569;text-decoration:line-through;font-variant-numeric:tabular-nums">— Pi</p>',
    '    <button type="button" data-refresh-quote-cta style="display:block;width:100%;min-height:48px;margin-top:10px;padding:10px 16px;border:0;border-radius:12px;background:#0D6E6E;color:#FFFFFF;font:600 16px/1.2 inherit;cursor:pointer">Refresh quote</button>',
    '  </div>',
    '  <div id="sandbox-hero-error" data-refresh-error role="alert" hidden style="border-radius:16px;background:#FEF2F2;border:1px solid #FCA5A5;padding:14px">',
    '    <p style="margin:0 0 8px;font-size:14px;font-weight:600;color:#DC2626">Couldn&#39;t refresh the rate. Your previous amount is no longer valid.</p>',
    '    <button type="button" id="sandbox-try-again" style="min-height:44px;padding:0 16px;border-radius:12px;background:#FFFFFF;border:1px solid #FCA5A5;color:#DC2626;font-size:14px;font-weight:600;cursor:pointer">Try again</button>',
    '  </div>',
    '  <div id="sandbox-hero-shimmer" data-refresh-shimmer aria-busy="true" hidden style="padding:8px 0">',
    '    <div style="height:34px;width:170px;border-radius:10px;background:#E2E8F0;margin-bottom:8px"></div>',
    '    <div style="height:16px;width:140px;border-radius:6px;background:#E2E8F0;margin-bottom:8px"></div>',
    '    <div style="height:24px;width:128px;border-radius:999px;background:#E2E8F0"></div>',
    '  </div>',
    '</section>',
    '<section class="sand" aria-label="Payment summary" data-sandbox-quote data-state="loading">',
    '  <p class="muted" data-sandbox-rate style="margin:0 0 8px">Fetching live Pi rate…</p>',
    '  <button type="button" id="sandbox-retry-initial" data-retry-quote hidden style="display:none;width:100%;min-height:44px;margin:0 0 10px;padding:0 16px;border-radius:12px;background:#FFFFFF;border:1px solid #0D6E6E;color:#0D6E6E;font-size:14px;font-weight:600;cursor:pointer;font-family:inherit">Try again</button>',
    '  <p id="sandbox-fallback" data-sandbox-fallback role="status" hidden style="margin:0 0 8px;padding:8px 10px;border-radius:10px;background:#FEF3C7;color:#92400E;font-size:13px;font-weight:600">Live Pi feed unavailable · Pi quote not shown. No estimated rate is substituted — please refresh in a moment.</p>',
    '  <div class="row"><span class="k" data-sandbox-item-label>Item price</span><span class="v" data-sandbox-base>— Pi</span></div>',
    '  <div class="row"><span class="k">Price protection (2%)<br /><span class="muted">Locks the Pi rate during checkout</span></span><span class="v" data-sandbox-protection>— Pi</span></div>',
    '  <div class="row"><span class="k">PegPay transaction fee<br /><span class="muted">Pure SaaS pricing — 0% per-transaction cut</span></span><span class="v">0%</span></div>',
    '  <div class="row total"><span class="k">Total</span><span class="v" data-sandbox-total>— Pi</span></div>',
    '  <p class="muted" data-sandbox-network-fee style="margin:8px 0 0">Network fee (~0.01 Pi) · Paid separately to Pi Network</p>',
    '</section>',
    '<div data-exact-amount-row style="border-radius:16px;background:#FFFFFF;border:1px solid #D6CFC4;padding:10px 14px;margin:12px 0">',
    '  <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:48px">',
    '    <p style="margin:0;font-size:14px;font-weight:600;color:#14181F;font-variant-numeric:tabular-nums">Send exactly <span data-exact-amount-value>—</span> Pi</p>',
    '    <button type="button" id="sandbox-copy-exact" data-copy-exact-amount disabled aria-disabled="true" style="min-height:44px;min-width:44px;padding:0 12px;border-radius:12px;border:1px solid #D6CFC4;background:#FAF8F5;color:#0D6E6E;font-size:13px;font-weight:600;white-space:nowrap;cursor:pointer">Copy exact amount</button>',
    '  </div>',
    '  <p data-network-fee-helper style="margin:6px 0 0;font-size:12px;line-height:1.4;color:#475569">Pi network fee 0.01 Pi is paid separately in Pi Wallet. Do not subtract it from the total.</p>',
    '</div>',
    '<p>You\'re sending <span data-sandbox-total>— Pi</span> to ' + merchant + merchantSentenceEnd(details.merchant) + ' You\'ll confirm it in your Pi Wallet.</p>',
    '<p data-biometrics-tip style="margin:6px 0 12px;font-size:13px;line-height:1.45;color:#475569">Tip: Turn on Face ID or Fingerprint in Pi Wallet → Settings for one-tap approval without typing your passphrase.</p>',
    '<div style="position:sticky;bottom:0;padding:8px 0 max(8px,env(safe-area-inset-bottom));background:#FAF8F5">',
    '  <button type="button" class="cta" id="sandbox-send" data-total="" style="background:#0D6E6E">Send — Pi</button>',
    '  <button type="button" id="sandbox-refresh-cta" data-refresh-rate-cta hidden style="display:none;width:100%;min-height:52px;padding:12px 16px;border:0;border-radius:16px;background:#0D6E6E;color:#fff;font:600 16px/1.2 inherit;cursor:pointer">Refresh quote</button>',
    '  <div id="sandbox-already-approved" data-already-approved-guard hidden style="margin-top:8px;border-radius:16px;background:#FFFFFF;border:1px solid #D6CFC4;padding:12px">',
    '    <p style="margin:0 0 8px;font-size:13px;color:#475569">If you already approved in Pi Wallet, don&#39;t pay again — check status</p>',
    '    <button type="button" id="sandbox-check-status" data-check-status-btn style="width:100%;min-height:44px;border-radius:12px;background:#FAF8F5;border:1px solid #D6CFC4;color:#0D6E6E;font-size:14px;font-weight:600;cursor:pointer">Check status</button>',
    '    <p id="sandbox-status-note" role="status" hidden style="margin:8px 0 0;font-size:12px;color:#475569"></p>',
    '  </div>',
    '  <a class="quiet" href="/">Cancel</a>',
    '</div>',
    '<p class="feedback" id="sandbox-feedback" role="status" aria-live="polite" hidden></p>',
    '<noscript><p class="muted">Enable JavaScript to load the live Pi quote for this preview.</p></noscript>',
    '<script src="/sandbox-preview.js" defer><\/script>',
    ].join('\n');
}
const PRO_PLAN_PRICE_JS = [
    "(function () {",
    "  'use strict';",
    "  var nodes = document.querySelectorAll('[data-pro-pi]');",
    "  var studioNodes = document.querySelectorAll('[data-studio-pi]');",
    "  if (!nodes.length && !studioNodes.length) return;",
    "  function toPi(label) { return label ? String(label).split('π').join('Pi') : ''; }",
    "  function apply(list, label) {",
    "    label = toPi(label);",
    "    if (!label || label.indexOf('Pi') === -1) return;",
    "    for (var i = 0; i < list.length; i++) list[i].textContent = label;",
    "  }",
    "  fetch('/v1/pricing', { headers: { Accept: 'application/json' } })",
    "    .then(function (res) { return res.ok ? res.json() : null; })",
    "    .then(function (data) {",
    "      apply(nodes, data && data.proPlan && data.proPlan.display);",
    "      apply(studioNodes, data && data.studioPlan && data.studioPlan.display);",
    "    })",
    "    .catch(function () {});",
    "}());",
    "",
].join("\n");
const SANDBOX_PREVIEW_JS = [
  "(function () {",
  "  'use strict';",
  "  var USD = 10;",
  "  var MERCHANT = 'Demo Merchant';",
  "  var retryInitialBtn = document.getElementById('sandbox-retry-initial');",
  "  function cleanPreviewText(raw, max, fallback) {",
  "    if (typeof raw !== 'string') return fallback;",
  "    var cleaned = raw.replace(/[\\u0000-\\u001F\\u007F-\\u009F\\u200B-\\u200F\\u202A-\\u202E\\u2066-\\u2069]/g, '').replace(/\\s+/g, ' ').trim();",
  "    if (!cleaned) return fallback;",
  "    return Array.from(cleaned).slice(0, max).join('').trim() || fallback;",
  "  }",
  "  function applyPreviewParams() {",
  "    var item = 'Handwoven straw bag';",
  "    try {",
  "      var sp = new URLSearchParams(window.location.search);",
  "      if (sp.has('merchant')) MERCHANT = cleanPreviewText(sp.get('merchant'), 60, 'Demo Merchant');",
  "      if (sp.has('item')) item = cleanPreviewText(sp.get('item'), 80, 'Handwoven straw bag');",
  "      var u = sp.get('usd');",
  "      if (typeof u === 'string' && /^\\s*\\d+(\\.\\d+)?\\s*$/.test(u)) {",
  "        var n = Number(u.trim());",
  "        if (isFinite(n) && n >= 0.01 && n <= 10000) USD = Math.round(n * 100) / 100;",
  "      }",
  "    } catch (e) {}",
  "    var heroLine = heroLive ? heroLive.querySelectorAll('p')[1] : null;",
  "    if (heroLine) heroLine.textContent = MERCHANT + ' \\u00b7 ' + item;",
  "    var itemLabel = document.querySelector('[data-sandbox-item-label]');",
  "    var back = document.querySelector('header.top a.back');",
  "    if (back) back.textContent = '\\u2039 Pay ' + MERCHANT;",
  "    var sentence = document.querySelector('p > [data-sandbox-total]');",
  "    if (sentence && sentence.parentElement) {",
  "      var sp2 = sentence.parentElement;",
  "      for (var k = 0; k < sp2.childNodes.length; k++) {",
  "        var node = sp2.childNodes[k];",
  "        if (node.nodeType === 3 && /Demo Merchant/.test(node.nodeValue || '')) node.nodeValue = (node.nodeValue || '').replace('Demo Merchant', function () { return MERCHANT; });",
  "      }",
  "    }",
  "  }",
  "  var TIMEOUT_MS = 8000;",
  "  var STROOPS_PER_PI = 10000000;",
  "  var QUANTUM = 100000;",
  "  var root = document.querySelector('[data-sandbox-quote]');",
  "  var hero = document.querySelector('[data-checkout-price-hero]');",
  "  var heroLive = document.getElementById('sandbox-hero-live');",
  "  var heroExp = document.getElementById('sandbox-hero-expired');",
  "  var heroErr = document.getElementById('sandbox-hero-error');",
  "  var heroShim = document.getElementById('sandbox-hero-shimmer');",
  "  var btn = document.getElementById('sandbox-send');",
  "  var refreshBtn = document.getElementById('sandbox-refresh-cta');",
  "  var tryAgainBtn = document.getElementById('sandbox-try-again');",
  "  var guard = document.getElementById('sandbox-already-approved');",
  "  var checkStatusBtn = document.getElementById('sandbox-check-status');",
  "  var statusNote = document.getElementById('sandbox-status-note');",
  "  var copyExactBtn = document.getElementById('sandbox-copy-exact');\n  var quoteRefreshBtns = Array.prototype.slice.call(document.querySelectorAll('[data-refresh-quote-cta]'));\n  var exactRow = document.querySelector('[data-exact-amount-row]');\n  var copyResetTimer = null;\n  function setCopyLocked(locked, expiredNow) {\n    if (!copyExactBtn) return;\n    if (copyResetTimer) { clearTimeout(copyResetTimer); copyResetTimer = null; }\n    copyExactBtn.disabled = !!locked;\n    copyExactBtn.setAttribute('aria-disabled', locked ? 'true' : 'false');\n    if (expiredNow) {\n      copyExactBtn.setAttribute('data-copy-locked', 'true');\n      copyExactBtn.textContent = 'Quote expired';\n      copyExactBtn.setAttribute('aria-label', 'Quote expired. Copy exact amount is locked. Refresh the quote to copy the current Pi amount.');\n      copyExactBtn.style.background = '#F1F5F9';\n      copyExactBtn.style.color = '#475569';\n      copyExactBtn.style.cursor = 'not-allowed';\n      copyExactBtn.style.opacity = '1';\n      if (exactRow) { exactRow.style.opacity = '0.55'; exactRow.setAttribute('data-quote-expired', 'true'); }\n    } else {\n      copyExactBtn.removeAttribute('data-copy-locked');\n      copyExactBtn.textContent = 'Copy exact amount';\n      copyExactBtn.removeAttribute('aria-label');\n      copyExactBtn.style.background = '#FAF8F5';\n      copyExactBtn.style.color = '#0D6E6E';\n      copyExactBtn.style.cursor = locked ? 'not-allowed' : 'pointer';\n      copyExactBtn.style.opacity = locked ? '0.5' : '1';\n      if (exactRow) { exactRow.style.opacity = ''; exactRow.removeAttribute('data-quote-expired'); }\n    }\n  }",
  "  var out = document.getElementById('sandbox-feedback');",
  "  var note = document.getElementById('sandbox-fallback');",
  "  if (!root) return;",
  "  var lockSec = 90;",
  "  var lockTimer = null;",
  "  var currentTotal = '';",
  "  var expired = false;",
  "  function getInitialLock() {",
  "    try {",
  "      var p = Number(new URLSearchParams(window.location.search).get('lock'));",
  "      if (isFinite(p) && p >= 1 && p <= 90) return Math.floor(p);",
  "    } catch (e) {}",
  "    return 90;",
  "  }",
  "  function fmtCountdown(s) {",
  "    var c = Math.max(0, Math.floor(s));",
  "    var m = Math.floor(c / 60);",
  "    var r = c % 60;",
  "    return m + ':' + (r < 10 ? '0' + r : String(r));",
  "  }",
  "  function ceilMicroPi(usd, rate, buffer) {",
  "    var cents = Math.round(usd * 100);",
  "    var micro = (cents / 100) * (1 + buffer) / rate * 1000000;",
  "    return Math.ceil(Math.round(micro * 1e6) / 1e6) / 1000000;",
  "  }",
  "  function toStroops(pi) { return Math.round(pi * STROOPS_PER_PI); }",
  "  function fmtStroops(st) { var n = Math.round(st); var whole = Math.floor(Math.abs(n) / STROOPS_PER_PI); var frac = String(Math.abs(n) % STROOPS_PER_PI).padStart(7, '0').replace(/0+$/, ''); var text = frac ? String(whole) + '.' + frac : String(whole); return n < 0 && text !== '0' ? '-' + text : text; }",
  "  function reconcile(basePi, totalPi) {",
  "    var totalSt = toStroops(totalPi);",
  "    var baseSt = toStroops(basePi);",
  "    var protSt = Math.max(0, totalSt - baseSt);",
  "    return { base: fmtStroops(baseSt), protection: fmtStroops(protSt), total: fmtStroops(totalSt) };",
  "  }",
  "  function setAll(sel, text) {",
  "    var nodes = document.querySelectorAll(sel);",
  "    for (var i = 0; i < nodes.length; i++) nodes[i].textContent = text;",
  "  }",
  BROWSER_FORMAT_SOURCE,
  "  function updateBadge() {",
  "    var badge = document.querySelector('[data-sandbox-lock]');",
  "    if (!badge) return;",
  "    if (lockSec <= 30) {",
  "      badge.textContent = 'Lock ends in ' + fmtCountdown(lockSec);",
  "      badge.setAttribute('data-lock-phase', 'warning');",
  "      badge.style.background = '#FEF3C7';",
  "      badge.style.color = '#92400E';",
  "      badge.style.borderColor = '#D97706';",
  "      if (hero) hero.setAttribute('data-lock-phase', 'warning');",
  "    } else {",
  "      badge.textContent = 'Rate locked ' + fmtCountdown(lockSec);",
  "      badge.setAttribute('data-lock-phase', 'locked');",
  "      badge.style.background = '#ECFDF5';",
  "      badge.style.color = '#0D6E6E';",
  "      badge.style.borderColor = '#D6CFC4';",
  "      if (hero) hero.setAttribute('data-lock-phase', 'locked');",
  "    }",
  "  }",
  "  function setStaleAmounts(stale) {",
  "    var nodes = Array.prototype.slice.call(document.querySelectorAll('[data-sandbox-quote] [data-sandbox-total], [data-sandbox-quote] [data-sandbox-base], [data-sandbox-quote] [data-sandbox-protection]'));",
  "    Array.prototype.push.apply(nodes, Array.prototype.slice.call(document.querySelectorAll('p > [data-sandbox-total]')));",
  "    var exactVal = document.querySelector('[data-exact-amount-value]');",
  "    if (exactVal && exactVal.parentElement) nodes.push(exactVal.parentElement);",
  "    nodes.forEach(function (el) {",
  "      if (stale) { el.style.textDecoration = 'line-through'; el.setAttribute('data-stale-quote', 'expired'); }",
  "      else { el.style.textDecoration = ''; el.removeAttribute('data-stale-quote'); }",
  "    });",
  "  }",
  "  function setLockBadgeVisible(visible) {",
  "    var badge = document.querySelector('[data-sandbox-lock]');",
  "    if (!badge) return;\n    badge.hidden = !visible;\n    badge.style.display = visible ? 'inline-block' : 'none';",
  "  }",
  "  function setInitialRetryVisible(visible) {",
  "    if (!retryInitialBtn) return;",
  "    retryInitialBtn.hidden = !visible;",
  "    retryInitialBtn.style.display = visible ? 'block' : 'none';",
  "    retryInitialBtn.disabled = false;",
  "  }",
  "  function enterExpired() {",
  "    expired = true;",
  "    if (lockTimer) { clearInterval(lockTimer); lockTimer = null; }",
  "    if (hero) hero.setAttribute('data-lock-phase', 'expired');",
  "    if (heroLive) heroLive.hidden = true;",
  "    if (heroShim) heroShim.hidden = true;",
  "    if (heroErr) heroErr.hidden = true;",
  "    if (heroExp) heroExp.hidden = false;",
  "    setAll('[data-expired-old-total]', currentTotal ? currentTotal + ' Pi' : '\u2014 Pi');",
  "    if (btn) { btn.disabled = true; btn.hidden = true; btn.style.display = 'none'; }",
  "    if (refreshBtn) { refreshBtn.hidden = false; refreshBtn.disabled = false; refreshBtn.style.display = 'block'; }\n  quoteRefreshBtns.forEach(function (b) { b.disabled = false; b.textContent = 'Refresh quote'; });",
  "    if (guard) guard.hidden = false;",
  "    setCopyLocked(true, true);",
  "    setStaleAmounts(true);",
  "  }",
  "  var deadlineMs = 0;",
  "  function deadlinePassed() { return deadlineMs > 0 && Date.now() >= deadlineMs; }",
  "  function tickLock() {",
  "    if (!deadlineMs || expired) return;",
  "    lockSec = Math.max(0, Math.ceil((deadlineMs - Date.now()) / 1000));",
  "    if (deadlinePassed()) { lockSec = 0; enterExpired(); } else { updateBadge(); }",
  "  }",
  "  function startCountdown() {",
  "    if (lockTimer) clearInterval(lockTimer);",
  "    var secs = getInitialLock();",
  "    deadlineMs = Date.now() + secs * 1000;",
  "    lockSec = secs;",
  "    expired = false;",
  "    updateBadge();",
  "    lockTimer = setInterval(function () {",
  "      tickLock();",
  "    }, 1000);",
  "  }",
  "  function showQuote(rate, source) {",
  "    var q = reconcile(ceilMicroPi(USD, rate, 0), ceilMicroPi(USD, rate, 0.02));",
  "    currentTotal = q.total;",
  "    root.setAttribute('data-state', 'live');",
  "    setAll('[data-sandbox-base]', q.base + ' Pi');",
  "    setAll('[data-sandbox-protection]', '+' + q.protection + ' Pi');",
  "    setAll('[data-sandbox-total]', q.total + ' Pi');",
  "    setAll('[data-exact-amount-value]', q.total);",
  "    var src = formatSource(source);",
  "    setAll('[data-sandbox-rate]', 'Live Pi rate' + (src ? ' \\u00b7 ' + src : ''));",
  "    if (note) note.hidden = true;",
  "    if (heroShim) heroShim.hidden = true;",
  "    if (heroExp) heroExp.hidden = true;",
  "    if (heroErr) heroErr.hidden = true;",
  "    if (heroLive) heroLive.hidden = false;",
  "    if (refreshBtn) { refreshBtn.hidden = true; refreshBtn.style.display = 'none'; }\n  quoteRefreshBtns.forEach(function (b) { b.disabled = false; b.textContent = 'Refresh quote'; });",
  "    if (guard) guard.hidden = true;",
  "    if (statusNote) statusNote.hidden = true;",
  "    setCopyLocked(false, false);",
  "    if (btn) { btn.hidden = false; btn.style.removeProperty('display'); btn.disabled = false; btn.removeAttribute('aria-busy'); btn.style.background = '#0D6E6E'; btn.style.color = '#FFFFFF'; btn.style.removeProperty('border'); btn.setAttribute('data-total', q.total); btn.textContent = 'Pay ' + q.total + ' Pi with Pi'; }\n    setStaleAmounts(false);\n    setLockBadgeVisible(true);\n    setInitialRetryVisible(false);",
  "    startCountdown();",
  "  }",
  "  function showUnavailable(isRefresh) {",
  "    if (isRefresh) {",
  "      if (heroShim) heroShim.hidden = true;",
  "      if (heroLive) heroLive.hidden = true;",
  "      if (heroExp) heroExp.hidden = true;",
  "      if (heroErr) heroErr.hidden = false;",
  "      if (refreshBtn) { refreshBtn.hidden = false; refreshBtn.disabled = false; }\n  quoteRefreshBtns.forEach(function (b) { b.disabled = false; b.textContent = 'Refresh quote'; });",
  "      if (guard) guard.hidden = false;",
  "      return;",
  "    }",
  "    root.setAttribute('data-state', 'unavailable');",
  "    setAll('[data-sandbox-base]', '\u2014 Pi');",
  "    setAll('[data-sandbox-protection]', '\u2014 Pi');",
  "    setAll('[data-sandbox-total]', '\u2014 Pi');",
  "    setAll('[data-exact-amount-value]', '\u2014');",
  "    setAll('[data-sandbox-rate]', 'Live Pi rate temporarily unavailable');",
  "    if (note) note.hidden = false;",
  "    setCopyLocked(true, false);",
  "    if (lockTimer) { clearInterval(lockTimer); lockTimer = null; }",
  "    setLockBadgeVisible(false);",
  "    if (hero) hero.setAttribute('data-lock-phase', 'unavailable');",
  "    setInitialRetryVisible(true);",
  "    if (btn) { btn.disabled = true; btn.removeAttribute('aria-busy'); btn.setAttribute('data-total', ''); btn.textContent = 'Quote unavailable'; btn.style.background = '#FEF2F2'; btn.style.color = '#991B1B'; btn.style.border = '1px solid #FCA5A5'; }",
  "  }",
  "  function fetchLive(isRefresh) {",
  "    if (isRefresh) {",
  "      if (heroLive) heroLive.hidden = true;",
  "      if (heroExp) heroExp.hidden = true;",
  "      if (heroErr) heroErr.hidden = true;",
  "      if (heroShim) heroShim.hidden = false;",
  "      if (refreshBtn) refreshBtn.disabled = true;\n      quoteRefreshBtns.forEach(function (b) { b.disabled = true; b.textContent = 'Refreshing quote…'; });",
  "    }",
  "    var ctrl = typeof AbortController === 'function' ? new AbortController() : null;",
  "    var timedOut = false;",
  "    var timer = setTimeout(function () { timedOut = true; if (ctrl) { try { ctrl.abort(); } catch (e) {} } showUnavailable(isRefresh); }, TIMEOUT_MS);",
  "    var opts = { headers: { Accept: 'application/json' } };",
  "    if (ctrl) opts.signal = ctrl.signal;",
  "    fetch('/v1/dashboard/price', opts)",
  "      .then(function (res) { return res.ok ? res.json() : null; })",
  "      .then(function (data) {",
  "        if (timedOut) return;",
  "        clearTimeout(timer);",
  "        var r = data ? Number(data.piUsdRate || data.priceUsd) : NaN;",
  "        if (isFinite(r) && r > 0) showQuote(r, data.source || null); else showUnavailable(isRefresh);",
  "      })",
  "      .catch(function () { if (timedOut) return; clearTimeout(timer); showUnavailable(isRefresh); });",
  "  }",
  "  if (copyExactBtn) {",
  "    copyExactBtn.addEventListener('click', function () {",
  "      if (copyExactBtn.disabled || expired || !currentTotal) return;",
  "      if (deadlinePassed()) { lockSec = 0; enterExpired(); return; }",
  "      if (navigator.clipboard && navigator.clipboard.writeText) {",
  "        navigator.clipboard.writeText(currentTotal).then(function () {",
  "          copyExactBtn.textContent = 'Copied';",
  "          copyResetTimer = setTimeout(function () { copyResetTimer = null; if (!expired && !copyExactBtn.disabled) copyExactBtn.textContent = 'Copy exact amount'; }, 2000);",
  "        }).catch(function () {});",
  "      }",
  "    });",
  "  }",
  "  if (refreshBtn) refreshBtn.addEventListener('click', function () { fetchLive(true); });\n  quoteRefreshBtns.forEach(function (b) { b.addEventListener('click', function () { if (b.disabled) return; fetchLive(true); }); });",
  "  if (tryAgainBtn) tryAgainBtn.addEventListener('click', function () { fetchLive(true); });",
  "  if (retryInitialBtn) retryInitialBtn.addEventListener('click', function () { if (retryInitialBtn.disabled) return; retryInitialBtn.disabled = true; fetchLive(false); });",
  "  if (checkStatusBtn && statusNote) {",
  "    checkStatusBtn.addEventListener('click', function () {",
  "      statusNote.hidden = false;",
  "      statusNote.textContent = 'Sandbox Preview: no live Pi Wallet payment was sent. In a live checkout, this checks your existing payment status without charging twice.';",
  "    });",
  "  }",
  "  if (btn && out) {",
  "    btn.addEventListener('click', function () {",
  "      if (btn.disabled || expired || root.getAttribute('data-state') !== 'live') return;",
  "      if (deadlinePassed()) { lockSec = 0; enterExpired(); return; }",
  "      out.hidden = false;",
  "      var total = btn.getAttribute('data-total');",
  "      out.textContent = total",
  "        ? 'Sandbox Preview: this is where Pi Wallet would open to confirm ' + total + ' Pi to ' + MERCHANT + (String(MERCHANT).slice(-1) === '.' ? '' : '.') + ' No payment was created and no Pi was sent.'",
  "        : 'Sandbox Preview: the live Pi quote is unavailable right now, so no Pi amount is shown. No payment was created and no Pi was sent.';",
  "    });",
  "  }",
  "  if (btn && root.getAttribute('data-state') === 'loading') { btn.disabled = true; btn.setAttribute('aria-busy', 'true'); btn.textContent = 'Loading quote\u2026'; }",
  "  if (typeof document.addEventListener === 'function') document.addEventListener('visibilitychange', function () { if (!document.hidden) tickLock(); });",
  "  applyPreviewParams();",
  "  fetchLive(false);",
  "}());",
  "",
].join('\n');
const REFUND_BODY = [
  '<h1>Refund Policy</h1>',
  '<p class="lead"><strong>Effective Date:</strong> ' + EFFECTIVE_DATE + '</p>',
  '<section class="card">',
  '  <h2>Who handles refunds</h2>',
  '  <p>Merchants set and honor their own refund policies with their customers. PegPay, operated by DevWright Labs, records refunds against the original charge and keeps an audit trail, but does not take custody of Pi. Buyers should contact the merchant they paid first.</p>',
  '  <h2>Partial refunds</h2>',
  '  <p>A merchant can refund part of a completed charge by specifying a USD amount (<code>usdAmount</code>) up to the remaining refundable balance. The charge becomes <code>partially_refunded</code>, the equivalent Pi amount is calculated from the original charge, and a <code>charge.refunded</code> webhook plus merchant alert are sent. Access granted by the purchase stays active unless the merchant decides otherwise.</p>',
  '  <h2>Full refunds &amp; entitlement revocation</h2>',
  '  <p>A full refund (<code>fullRefund: true</code>, or partial refunds that add up to the full amount) marks the charge <code>refunded</code> and automatically revokes the entitlement granted by that payment (<code>entitlementGranted: false</code>). A charge that is already fully refunded cannot be refunded again.</p>',
  '  <h2>Manual Pi payout recording</h2>',
  '  <p>Pi Network payments settle directly between wallets, so PegPay records each refund with status <code>recorded</code> — it does not move Pi automatically. The merchant sends the Pi back to the buyer manually from their own Pi wallet, and the recorded refund, its Pi amount, and the ledger export serve as the record of what is owed and paid.</p>',
  '  <h2>Platform fees</h2>',
  '  <p>Pricing is listed upfront on the <a href="/pricing">Pricing</a> page: 0% PegPay transaction fee on all Pure SaaS plans — Starter (Free), Pro ($14.99 USD value · paid in Pi), and Studio ($49/mo) — plus the +2% 90s quote volatility buffer.</p>',
  '  <h2>Questions</h2>',
  '  <p>Contact DevWright Labs at <a href="mailto:support@devwrightlabs.io">support@devwrightlabs.io</a>. See also the <a href="/terms">Terms of Service</a> and <a href="/privacy">Privacy Policy</a>.</p>',
  '</section>',
].join('\n');
function escapeHtml(s) {
    return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function notFoundBody(pathname) {
    const safe = escapeHtml(pathname.slice(0, 120));
    return [
        '<div style="text-align:center;padding:32px 0 8px">',
        '  <p class="muted" style="font-weight:700;letter-spacing:0.08em">ERROR 404</p>',
        '  <h1>Page not found</h1>',
        '  <p class="lead">We couldn\'t find <code>' + safe + '</code>. The link may be wrong or the page may have moved.</p>',
        '</div>',
        '<a class="cta" href="/">Back to home</a>',
        '<a class="quiet" href="/pricing">View pricing</a>',
    ].join('\n');
}
function renderNotFoundHtml(pathname) {
    return renderPublicShell('Page not found', notFoundBody(pathname));
}
function normalizePath(pathname) {
    return pathname.length > 1 ? pathname.replace(/\/+$/, '') || '/' : pathname;
}
/** Paths that the React SPA renders (served index.html with HTTP 200). */
function isSpaRoute(pathname) {
  if (pathname === "/support" || pathname === "/support/") return true;
    const p = normalizePath(pathname);
    if (p === "/admin/features") return true;
    if (p === '/' || p === '/index.html' || p === '/pos' || p === '/playground' || p === '/pi-debug')
        return true;
    return /^\/pay\/pos\/[^/]+$/.test(p) || /^\/pay\/[^/]+$/.test(p) || /^\/subscribe\/[^/]+$/.test(p) || /^\/invoice\/[^/]+$/.test(p) || /^\/receipt\/[^/]+$/.test(p);
}
/** Unique <title> for each SPA route, applied to index.html when it is served. */
function spaRouteTitle(pathname) {
    const p = normalizePath(pathname);
    if (p === '/support') return 'Help & Support — PegPay';
    if (p === '/pos') return 'Point of Sale — PegPay';
    if (p === '/playground') return 'PegPay Playground — Checkout QR & Webhook Verifier';
    if (p === '/admin/features') return 'Feature flags · PegPay';
    if (p === '/pi-debug') return 'Pi SDK Debug — PegPay';
    if (/^\/pay\/pos\/[^/]+$/.test(p)) return 'POS Payment — PegPay';
    if (/^\/pay\/[^/]+$/.test(p)) return 'Checkout — PegPay';
    if (/^\/subscribe\/[^/]+$/.test(p)) return 'Subscribe with Pi — PegPay';
    if (/^\/invoice\/[^/]+$/.test(p)) return 'Invoice — PegPay';
    if (/^\/receipt\/[^/]+$/.test(p)) return 'Payment Receipt — PegPay';
    return 'PegPay — Pi quotes locked at checkout';
}
/** Route-specific description + social meta for the SPA routes /pos and /support. */
const SPA_ROUTE_SEO = {
  '/docs': { description: 'PegPay docs and quickstart: Pi quotes locked at checkout, with integration through the REST API, SDK drop-in, webhooks, and sandbox preview.' },
  '/playground': { description: 'PegPay Playground: build a live Pi checkout link and printable POS QR card, copy a Drop-in SDK embed snippet, and simulate and verify PegPay webhook HMAC signatures — no sign-in required.' },
  '/pos': { description: 'PegPay Point of Sale: sign in with Pi to take counter payments with a live price-locked Pi QR code and check offline receipts for your shop.' },
  '/support': { description: 'PegPay Help & Support: open a support ticket about a Pi payment, report a bug, track your tickets, or suggest and upvote features on the feature board.' },
};

/** Swap the SPA shell's homepage description / Open Graph / Twitter tags for route-specific ones. */
function withSpaRouteSeo(html, pathname) {
  const p = normalizePath(pathname);
  const seo = SPA_ROUTE_SEO[p];
  if (!seo) return html;
  const desc = escapeHtml(seo.description);
  const title = escapeHtml(spaRouteTitle(p));
  const url = SITE_ORIGIN + p;
  const swaps = [
    [/<meta name="description" content="[^"]*" \/>/, '<meta name="description" content="' + desc + '" />'],
    [/<meta property="og:title" content="[^"]*" \/>/, '<meta property="og:title" content="' + title + '" />'],
    [/<meta property="og:description" content="[^"]*" \/>/, '<meta property="og:description" content="' + desc + '" />'],
    [/<meta property="og:url" content="[^"]*" \/>/, '<meta property="og:url" content="' + url + '" />'],
    [/<meta name="twitter:title" content="[^"]*" \/>/, '<meta name="twitter:title" content="' + title + '" />'],
    [/<meta name="twitter:description" content="[^"]*" \/>/, '<meta name="twitter:description" content="' + desc + '" />'],
  ];
  let out = html;
  for (const [re, tag] of swaps) out = out.replace(re, tag);
  return out;
}

const DEFAULT_SPA_TITLE = '<title>PegPay — Pi quotes locked at checkout</title>';
/** Replace the SPA shell's default <title> with the route-specific title. */
function withSpaRouteTitle(html, pathname) {
    const title = spaRouteTitle(pathname);
    if (!html.includes(DEFAULT_SPA_TITLE)) return html;
    const canonical = '<link rel="canonical" href="' + SITE_ORIGIN + escapeHtml(spaCanonicalPath(pathname)) + '" />';
    const manifest = '<link rel="manifest" href="/manifest.json" />';
    let out = html.replace(DEFAULT_SPA_TITLE, '<title>' + escapeHtml(title) + '</title>');
    const existingCanonical = /<link rel="canonical" href="[^"]*" \/>/;
    out = existingCanonical.test(out) ? out.replace(existingCanonical, canonical) : out.replace('</title>', '</title>\n    ' + canonical);
    if (!out.includes('rel="manifest"')) out = out.replace('</title>', '</title>\n    ' + manifest);
    return withSpaRouteSeo(out, pathname);
}
const NOT_FOUND_ROBOTS = 'noindex, nofollow';
function publicResourceRoute(pathname) {
    const p = normalizePath(pathname);
    if (/^\/pay\/pos\/[^/]+$/.test(p)) return null;
    let m = p.match(/^\/pay\/([^/]+)$/);
    let kind = 'checkout';
    if (!m) {
        m = p.match(/^\/receipt\/([^/]+)$/);
        kind = 'receipt';
    }
    if (!m) {
        m = p.match(/^\/subscribe\/([^/]+)$/);
        kind = 'subscribe';
    }
    if (!m) return null;
    let id = m[1];
    try {
        id = decodeURIComponent(id);
    } catch {}
    return { kind, id };
}
/** Read-only existence check (D1). True only when the DB answered and the item is definitely missing; fail-safe false when DB is unavailable. */
async function isMissingPublicResource(env, pathname) {
    const target = publicResourceRoute(pathname);
    if (!target) return false;
    if (!env || !env.DB || typeof env.DB.prepare !== 'function') return false;
    try {
        const stmt = target.kind === 'checkout'
            ? env.DB.prepare('SELECT 1 AS ok FROM checkout_links WHERE slug = ? AND active = 1')
            : target.kind === 'subscribe'
              ? env.DB.prepare('SELECT 1 AS ok FROM pirc2_plans WHERE slug = ? AND active = 1')
              : env.DB.prepare('SELECT 1 AS ok FROM charges WHERE id = ?');
        const row = await stmt.bind(target.id).first();
        return !row;
    } catch (e) {
        const msg = String((e && e.message) || '') + ' ' + String((e && e.cause && e.cause.message) || '') + ' ' + String(e);
        if (/no such table/i.test(msg)) return true;
        return false;
    }
}
function withMissingSpaResource(html, pathname) {
    let out = withSpaRouteTitle(html, pathname);
    out = out.replace(/\s*<link rel="canonical" href="[^"]*" \/>/g, '');
    const robots = '<meta name="robots" content="' + NOT_FOUND_ROBOTS + '" />';
    if (/<meta name="robots" content="[^"]*" \/>/.test(out)) out = out.replace(/<meta name="robots" content="[^"]*" \/>/, robots);
    else out = out.replace('</title>', '</title>\n    ' + robots);
    return out;
}
function notFoundHtml(body) {
    return new Response(body, {
        status: 404,
        headers: {
            "Content-Security-Policy": CONTENT_SECURITY_POLICY,
            "Content-Type": "text/html; charset=utf-8",
            "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "no-referrer",
            "X-Robots-Tag": NOT_FOUND_ROBOTS,
        },
    });
}

function isAssetPath(pathname) {
    return pathname.startsWith('/assets/') || pathname === '/favicon.svg' || pathname === '/icons.svg' || pathname === '/favicon.ico';
}

const TERMS_HTML = `
<h1>Terms of Service</h1>
<p><strong>Effective Date:</strong> ${EFFECTIVE_DATE}</p>
<p>These Terms of Service ("Terms") govern your access to and use of PegPay, a USD-pegged Pi Network payment gateway operated by DevWright Labs ("DevWright Labs", "we", "us"). By creating a merchant account, generating API keys, or integrating the PegPay API, you agree to these Terms.</p>
<section>
  <h2>1. Merchant Gateway Usage</h2>
  <p>PegPay provides REST APIs and developer tooling for locking short-lived USD-to-Pi price quotes, creating and verifying Pi Network payment charges, delivering signed webhooks, and issuing refunds. You are responsible for your integration, your end-user checkout experience, and compliance with all applicable laws and Pi Network developer policies.</p>
</section>
<section>
  <h2>2. Account Registration &amp; API Key Security</h2>
  <p>You may register a merchant account via self-serve onboarding. Upon registration, you receive test API keys (<code>pk_test_...</code> and <code>sk_test_...</code>). You are solely responsible for safeguarding your secret API keys (<code>sk_*</code>), session tokens, and account credentials. Never embed secret keys in client-side code or public repositories. If you suspect a key has been compromised, rotate or revoke it immediately through the developer dashboard.</p>
</section>
<section>
  <h2>3. Pi Payment Processing, Pricing, Fees &amp; Volatility Buffer</h2>
  <p>Price quotes convert USD amounts into Pi using live external market feeds plus a <strong>2% quote volatility buffer</strong> (default) and expire after the stated TTL (default 90 seconds). If all live market price feeds are unavailable, PegPay fails closed and returns HTTP 503 rather than guessing a rate.</p>
  <ul>
    <li><strong>Pure SaaS Pricing (0% Transaction Fee):</strong> Starter is Free (up to 25 Live checkouts/mo), Pro is $14.99/mo ($14.99 USD value · paid in Pi), and Studio is $49/mo. PegPay charges 0% per-transaction cut.</li>
    <li><strong>Pro Plan Subscription:</strong> <span data-pro-pi>$14.99 value in Pi / mo</span> — $14.99 USD value · paid in Pi. Billed in Pi at the live median rate, not as a USD charge.</li>
    <li><strong>Quote Volatility Buffer:</strong> 2% buffer applied to live Pi/USD exchange quotes.</li>
  </ul>
  <p>Charges are settled directly on the Pi Network according to Pi Network verification rules. DevWright Labs does not take custody of customer Pi funds and is not a bank, money transmitter, or escrow agent.</p>
</section>
<section>
  <h2>4. Refunds &amp; Disputes</h2>
  <p>Merchants are solely responsible for setting and honoring refund policies with their customers. PegPay provides full and partial refund APIs (<code>POST /v1/charges/:id/refund</code>) and dashboard controls to record refunds, update charge status (<code>partially_refunded</code> or <code>refunded</code>), emit <code>charge.refunded</code> webhooks, and maintain an audit trail. Merchants must resolve customer disputes directly with their buyers.</p>
</section>
<section>
  <h2>5. Acceptable Use</h2>
  <p>You agree not to use PegPay for unlawful transactions, fraud, money laundering, sanctions evasion, abusive rate-limit bypassing, credential stuffing, or unauthorized access attempts. We may suspend or terminate merchant accounts that violate these Terms or threaten platform stability.</p>
</section>
<section>
  <h2>6. Service Availability &amp; Disclaimers</h2>
  <p>PegPay is provided "as is" and "as available" without warranties of any kind. We do not guarantee uninterrupted uptime of third-party services including Pi Network APIs or market price providers. To the maximum extent permitted by law, DevWright Labs is not liable for indirect, incidental, or consequential damages arising from your use of the service.</p>
</section>
<section>
  <h2>7. Contact</h2>
  <p>Questions about these Terms may be directed to DevWright Labs at <a href="mailto:support@devwrightlabs.io">support@devwrightlabs.io</a>.</p>
</section>
<script src="/pro-plan-price.js" defer></script>
`;

const PRIVACY_HTML = `
<h1>Privacy Policy</h1>
<p><strong>Effective Date:</strong> ${EFFECTIVE_DATE}</p>
<p>This Privacy Policy explains how DevWright Labs ("we", "us") collects, uses, retains, and protects information when you use PegPay.</p>
<section>
  <h2>1. Information We Collect</h2>
  <ul>
    <li><strong>Merchant Account Data:</strong> Business name and Pi uid / Pi username returned by the Pi App Studio Pi Auth exchange during Pi sign-in.</li>
    <li><strong>API &amp; Transaction Metadata:</strong> Hashed API keys (SHA-256; raw secret keys are never stored in plaintext), quote rates, charge amounts (USD and Pi), Pi payment identifiers, refund records, webhook delivery logs, and audit logs.</li>
    <li><strong>Operational &amp; Security Data:</strong> Request IDs, rate-limit counters, and basic HTTP access logs used to prevent abuse and diagnose errors.</li>
  </ul>
</section>
<section>
  <h2>2. How We Use Information</h2>
  <p>We use collected information solely to authenticate merchants, generate and verify API keys, compute USD-pegged Pi quotes, process charge and refund records, deliver signed webhooks, enforce rate limits, and maintain auditability and platform security. We do not sell merchant or customer data.</p>
</section>
<section>
  <h2>3. Cookies, Local Storage &amp; Sessions</h2>
  <p>The PegPay developer portal stores your dashboard session token (<code>pipeg_token</code>) in browser local storage to keep you signed in across page loads. Sessions expire automatically and can be invalidated at any time via Sign Out (<code>POST /v1/auth/signout</code>). We do not use third-party advertising trackers or behavioral ad cookies.</p>
</section>
<section>
  <h2>4. Data Sharing &amp; Third-Party Services</h2>
  <p>We interact with third-party providers only as required to operate the gateway: Pi Network APIs (to verify Pi identities and payments), market price providers such as CoinGecko (to fetch public Pi/USD rates), and merchant-configured webhook endpoints (to deliver signed payment and refund events).</p>
</section>
<section>
  <h2>5. Data Retention &amp; Security</h2>
  <p>Sign-in uses Pi Auth only; PegPay never stores login credentials. API keys are stored as SHA-256 hashes. Transaction, refund, and audit records are retained as needed for merchant accounting, dispute resolution, and security compliance. You may request account deletion or data export by contacting us.</p>
</section>
<section>
  <h2>6. Contact</h2>
  <p>For privacy inquiries, data access, or deletion requests, contact DevWright Labs at <a href="mailto:privacy@devwrightlabs.io">privacy@devwrightlabs.io</a>.</p>
</section>
`;

// ── Helpers ──────────────────────────────────────────────────────────────────

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Security-Policy": CONTENT_SECURITY_POLICY,
      ...extraHeaders,
      "Content-Type": "application/json; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Content-Type, Authorization, X-API-Key, Idempotency-Key",
      "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    },
  });
}

function errJson(code, message, status = 400, details = undefined) {
  return json({ error: { code, message, ...(details !== undefined ? { details } : {}) } }, status);
}

function html(body, status = 200) {
  return new Response(body, {
    status,
    headers: {
      "Content-Security-Policy": CONTENT_SECURITY_POLICY,
      "Content-Type": "text/html; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    },
  });
}

function toHex(buf) {
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function fromHex(hex) {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function randomHex(byteLen) {
  const arr = new Uint8Array(byteLen);
  crypto.getRandomValues(arr);
  return toHex(arr);
}

async function sha256Hex(str) {
  const data = new TextEncoder().encode(str);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return toHex(digest);
}


function canonicalQuoteRequest(value) {
  if (Array.isArray(value)) return value.map(canonicalQuoteRequest);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalQuoteRequest(value[key])]));
  }
  return value;
}

async function quoteRequestFingerprint(body) {
  const bytes = new TextEncoder().encode(JSON.stringify(canonicalQuoteRequest(body ?? null)));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function parseBody(req) {
  try {
    const text = await req.text();
    if (!text) return {};
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function round6(n) {
  return Math.round(n * 1_000_000) / 1_000_000;
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

async function fetchJsonWithTimeout(url, headers = {}, timeoutMs = 4500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers, signal: controller.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function computeMedian(values) {
  const clean = values.filter((v) => typeof v === "number" && Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  if (clean.length === 0) return null;
  const mid = Math.floor(clean.length / 2);
  return clean.length % 2 === 1 ? clean[mid] : (clean[mid - 1] + clean[mid]) / 2;
}

async function getPiUsdPrice(env) {
  const now = Date.now();
  try {
    const cached = await env.DB.prepare(
      "SELECT provider, pi_usd_rate, fetched_at FROM price_snapshots WHERE provider != 'reference-fallback' ORDER BY fetched_at DESC LIMIT 1"
    ).first();
    if (cached && cached.pi_usd_rate > 0 && now - cached.fetched_at < 60_000) {
      return { piUsdRate: cached.pi_usd_rate, source: cached.provider, fetchedAt: cached.fetched_at, isLive: true };
    }
  } catch {}

  // 1. Primary: median of Gate.io, OKX, and Bitget
  const [gateData, okxData, bitgetData] = await Promise.all([
    fetchJsonWithTimeout("https://api.gateio.ws/api/v4/spot/tickers?currency_pair=PI_USDT", { Accept: "application/json", "User-Agent": "PiGateway/2.0" }),
    fetchJsonWithTimeout("https://www.okx.com/api/v5/market/ticker?instId=PI-USDT", { Accept: "application/json", "User-Agent": "PiGateway/2.0" }),
    fetchJsonWithTimeout("https://api.bitget.com/api/v2/spot/market/tickers?symbol=PIUSDT", { Accept: "application/json", "User-Agent": "PiGateway/2.0" }),
  ]);

  const samples = [];
  const gateRate = Number(gateData?.[0]?.last);
  if (Number.isFinite(gateRate) && gateRate > 0) samples.push({ name: "gateio", rate: gateRate });
  const okxRate = Number(okxData?.data?.[0]?.last);
  if (Number.isFinite(okxRate) && okxRate > 0) samples.push({ name: "okx", rate: okxRate });
  const bitgetRate = Number(bitgetData?.data?.[0]?.lastPr);
  if (Number.isFinite(bitgetRate) && bitgetRate > 0) samples.push({ name: "bitget", rate: bitgetRate });

  if (samples.length > 0) {
    const medianRate = computeMedian(samples.map((s) => s.rate));
    const source = `median(${samples.map((s) => s.name).join(",")})`;
    try {
      await env.DB.prepare(
        "INSERT INTO price_snapshots (id, provider, pi_usd_rate, fetched_at) VALUES (?, ?, ?, ?)"
      ).bind(crypto.randomUUID(), source, medianRate, now).run();
    } catch {}
    return { piUsdRate: medianRate, source, fetchedAt: now, isLive: true };
  }

  // 2. Fallback: CoinGecko
  const cgData = await fetchJsonWithTimeout(
    "https://api.coingecko.com/api/v3/simple/price?ids=pi-network&vs_currencies=usd",
    { Accept: "application/json", "User-Agent": "PiGateway/2.0" }
  );
  const cgRate = cgData?.["pi-network"]?.usd;
  if (typeof cgRate === "number" && Number.isFinite(cgRate) && cgRate > 0) {
    try {
      await env.DB.prepare(
        "INSERT INTO price_snapshots (id, provider, pi_usd_rate, fetched_at) VALUES (?, ?, ?, ?)"
      ).bind(crypto.randomUUID(), "coingecko-fallback", cgRate, now).run();
    } catch {}
    return { piUsdRate: cgRate, source: "coingecko-fallback", fetchedAt: now, isLive: true };
  }

  // 3. Fail closed — NEVER return a hardcoded fallback rate
  return null;
}

async function ensureV2Tables(env) {
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS checkout_links (id TEXT PRIMARY KEY, merchant_id TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, title TEXT NOT NULL, description TEXT, display_name TEXT NOT NULL, brand_color TEXT NOT NULL DEFAULT '#0F6B70', product_id TEXT, usd_amount REAL NOT NULL, mode TEXT NOT NULL DEFAULT 'test', active INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)"
  ).run();
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS invoices (id TEXT PRIMARY KEY, merchant_id TEXT NOT NULL, customer_handle TEXT NOT NULL, title TEXT NOT NULL, description TEXT, usd_amount REAL NOT NULL, interval TEXT NOT NULL DEFAULT 'monthly', due_date INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'open', charge_id TEXT, reminder_sent_at INTEGER, reminder_count INTEGER NOT NULL DEFAULT 0, mode TEXT NOT NULL DEFAULT 'test', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)"
  ).run();
  try {
    await env.DB.prepare("ALTER TABLE charges ADD COLUMN mode TEXT NOT NULL DEFAULT 'live'").run();
  } catch {}
}

async function hmacSha256Hex(payload, secret) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
  return toHex(sig);
}

function escapeCsvCell(value) {
  if (value === null || value === undefined) return "";
  let str = String(value);
  if (/^[=+\-@]/.test(str)) str = "'" + str;
  if (/[",\r\n]/.test(str)) return '"' + str.replace(/"/g, '""') + '"';
  return str;
}

function extractCustomerHandle(metadataJson) {
  if (!metadataJson) return "Anonymous Pioneer";
  try {
    const p = JSON.parse(metadataJson);
    const raw = p?.customerHandle ?? p?.customer ?? p?.piUsername ?? p?.email;
    return typeof raw === "string" && raw.trim() ? raw.trim() : "Anonymous Pioneer";
  } catch {
    return "Anonymous Pioneer";
  }
}


// ── Per-Merchant Encrypted Pi API Key Vault (Web Crypto AES-256-GCM) ─────────
function workerVaultError(code, message, status) {
  const e = new Error(message);
  e.vaultCode = code;
  e.vaultStatus = status;
  return e;
}

function workerVaultErrorResponse(e) {
  if (e && e.vaultCode === "VAULT_KEY_UNCONFIGURED") return errJson("VAULT_KEY_UNCONFIGURED", e.message, 503);
  if (e && e.vaultCode === "MERCHANT_PI_KEY_REQUIRED") return errJson("MERCHANT_PI_KEY_REQUIRED", e.message, 422);
  return null;
}

async function workerImportVaultKey(secret) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("pegpay-vault-key-v1:" + secret));
  return crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

// Fail closed: PEGPAY_VAULT_KEY is required. A dev fallback exists ONLY when PEGPAY_ALLOW_DEV_VAULT === "true".
async function workerVaultKeyMaterial(env) {
  const explicit = String(env.PEGPAY_VAULT_KEY || "").trim();
  const prev = String(env.PEGPAY_VAULT_KEY_PREV || "").trim();
  if (explicit) {
    return { current: await workerImportVaultKey(explicit), previous: prev ? await workerImportVaultKey(prev) : null };
  }
  if (String(env.PEGPAY_ALLOW_DEV_VAULT || "") === "true") {
    return { current: await workerImportVaultKey("pegpay-dev-vault-allowed"), previous: prev ? await workerImportVaultKey(prev) : null };
  }
  throw workerVaultError("VAULT_KEY_UNCONFIGURED", "VAULT_KEY_UNCONFIGURED: PEGPAY_VAULT_KEY is not configured; the merchant Pi API key vault fails closed.", 503);
}

async function workerDeriveVaultKey(env) {
  return (await workerVaultKeyMaterial(env)).current;
}

function workerVaultAad(merchantId, mode) {
  if (!merchantId || !String(merchantId).trim()) throw new Error("merchantId is required to encrypt or decrypt a merchant Pi API key");
  return new TextEncoder().encode(mode ? "pegpay:pi-key:" + merchantId + ":" + mode : "pegpay:pi-key:" + merchantId);
}

function workerBytesToB64(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function workerB64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function workerEncryptPiApiKey(env, plaintext, merchantId, mode) {
  const clean = String(plaintext || "").trim();
  if (!clean) throw new Error("Pi API key cannot be empty");
  const additionalData = workerVaultAad(merchantId, mode);
  const key = await workerDeriveVaultKey(env);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ctBuf = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData }, key, new TextEncoder().encode(clean));
  return "v1:" + workerBytesToB64(iv) + ":" + workerBytesToB64(new Uint8Array(ctBuf));
}

async function workerDecryptPiApiKey(env, encoded, merchantId, mode) {
  const parts = String(encoded || "").split(":");
  if (parts.length !== 3 || parts[0] !== "v1") throw new Error("Invalid encrypted Pi API key format");
  const iv = workerB64ToBytes(parts[1]);
  const ct = workerB64ToBytes(parts[2]);
  if (iv.length !== 12 || ct.length <= 16) throw new Error("Invalid encrypted Pi API key payload");
  const additionalData = workerVaultAad(merchantId, mode);
  const keys = await workerVaultKeyMaterial(env);
  let ptBuf;
  try {
    ptBuf = await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData }, keys.current, ct);
  } catch (err) {
    if (!keys.previous) throw err;
    ptBuf = await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData }, keys.previous, ct);
  }
  return new TextDecoder().decode(ptBuf);
}


function workerIsEncryptedVaultValue(value) {
  if (!value || typeof value !== "string") return false;
  const parts = value.split(":");
  return parts.length === 3 && parts[0] === "v1";
}

function workerAlertChannelVaultAad(merchantId, channelType = "telegram") {
  if (!merchantId || !String(merchantId).trim()) throw new Error("merchantId is required for alert channel AAD");
  return new TextEncoder().encode("pegpay:alert-channel:" + merchantId + ":" + channelType);
}

async function workerEncryptSecret(env, plaintext, aadBytes) {
  const clean = String(plaintext || "").trim();
  if (!clean) throw new Error("Secret cannot be empty");
  const key = await workerDeriveVaultKey(env);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ctBuf = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aadBytes }, key, new TextEncoder().encode(clean));
  return "v1:" + workerBytesToB64(iv) + ":" + workerBytesToB64(new Uint8Array(ctBuf));
}

async function workerDecryptSecret(env, encoded, aadBytes) {
  const parts = String(encoded || "").split(":");
  if (parts.length !== 3 || parts[0] !== "v1") throw new Error("Invalid encrypted secret format");
  const iv = workerB64ToBytes(parts[1]);
  const ct = workerB64ToBytes(parts[2]);
  if (iv.length !== 12 || ct.length <= 16) throw new Error("Invalid encrypted secret payload");
  const keys = await workerVaultKeyMaterial(env);
  let ptBuf;
  try {
    ptBuf = await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: aadBytes }, keys.current, ct);
  } catch (err) {
    if (!keys.previous) throw err;
    ptBuf = await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: aadBytes }, keys.previous, ct);
  }
  return new TextDecoder().decode(ptBuf);
}

function workerMaskTelegramTarget(rawTarget) {
  const clean = String(rawTarget || "").trim();
  if (!clean) return "••••";
  if (clean.startsWith("https://api.telegram.org/")) {
    try {
      const u = new URL(clean);
      const m = u.pathname.match(/^\/bot([^/]+)(\/.*)?$/);
      const tok = m && m[1] ? m[1] : "";
      const last4 = tok.length > 4 ? tok.slice(-4) : tok;
      const chatId = u.searchParams.get("chat_id") || "";
      return chatId ? "••••" + last4 + ":" + chatId : "••••" + last4;
    } catch {
      return "••••";
    }
  }
  const lastColon = clean.lastIndexOf(":");
  if (lastColon > 0) {
    const botToken = clean.slice(0, lastColon);
    const chatId = clean.slice(lastColon + 1);
    const last4 = botToken.length > 4 ? botToken.slice(-4) : botToken;
    return "••••" + last4 + ":" + chatId;
  }
  const last4 = clean.length > 4 ? clean.slice(-4) : clean;
  return "••••" + last4;
}

const WORKER_PLAN_CYCLE_MS = 30 * 24 * 60 * 60 * 1000;
const WORKER_STUDIO_PLAN_USD_VALUE = 49;
const WORKER_TIER_LIMITS = {
  free: { name: "Starter", rpm: 60, liveCheckoutsPerMonth: 25, maxWebhooks: 1, branding: false, accountingExport: false, invoiceReminders: false, x402: false, multiApp: false, prioritySupport: false },
  pro: { name: "Pro", rpm: 300, liveCheckoutsPerMonth: null, maxWebhooks: 10, branding: true, accountingExport: true, invoiceReminders: true, x402: false, multiApp: false, prioritySupport: false },
  studio: { name: "Studio", rpm: 1000, liveCheckoutsPerMonth: null, maxWebhooks: 50, branding: true, accountingExport: true, invoiceReminders: true, x402: true, multiApp: true, prioritySupport: true },
};

function workerGetEffectiveTier(rawTier, tierExpiresAt, now = Date.now()) {
  const normalized = rawTier === "studio" ? "studio" : rawTier === "pro" ? "pro" : "free";
  if (normalized === "free") return { tier: "free", isExpired: false, daysRemaining: null, tierExpiresAt: null };
  if (typeof tierExpiresAt === "number" && tierExpiresAt > 0) {
    if (tierExpiresAt <= now) return { tier: "free", isExpired: true, daysRemaining: 0, tierExpiresAt };
    return { tier: normalized, isExpired: false, daysRemaining: Math.max(1, Math.ceil((tierExpiresAt - now) / (24 * 60 * 60 * 1000))), tierExpiresAt };
  }
  return { tier: normalized, isExpired: false, daysRemaining: null, tierExpiresAt: null };
}

function workerIsPaidTier(tier) {
  return tier === "pro" || tier === "studio";
}

function workerStudioPlanPayload(piUsdRate, source) {
  const base = {
    usdValue: WORKER_STUDIO_PLAN_USD_VALUE,
    currency: "PI",
    paidIn: "PI",
    interval: "month",
    buffer: 0,
    subtitle: "Paid in Pi",
    fallbackLabel: "Live Pi price / mo",
  };
  if (!piUsdRate || !isFinite(piUsdRate) || piUsdRate <= 0) {
    return { ...base, piAmount: null, stroops: null, piUsdRate: null, source: null, display: base.fallbackLabel };
  }
  const denom = quoteUsdInPi(WORKER_STUDIO_PLAN_USD_VALUE, piUsdRate, 0);
  const fixed = denom.piAmount.toFixed(2);
  return { ...base, piAmount: denom.piAmount, stroops: String(denom.stroops), piUsdRate, source, display: "~" + fixed + " Pi / mo" };
}

async function workerGetMerchantBrandingIfEntitled(env, merchantId) {
  if (!merchantId) return { isPaid: false, effective: workerGetEffectiveTier("free", null), branding: { logoUrl: null, accentColor: null, thankYou: null } };
  await ensureWorkerMerchantVaultColumns(env);
  const row = await env.DB.prepare("SELECT subscription_tier, tier_expires_at, brand_logo_url, brand_accent_color, brand_thank_you FROM merchants WHERE id = ?").bind(merchantId).first();
  const effective = workerGetEffectiveTier(row?.subscription_tier || "free", row?.tier_expires_at ? Number(row.tier_expires_at) : null);
  const isPaid = workerIsPaidTier(effective.tier);
  return {
    isPaid,
    effective,
    branding: isPaid
      ? { logoUrl: row?.brand_logo_url || null, accentColor: row?.brand_accent_color || null, thankYou: row?.brand_thank_you || null }
      : { logoUrl: null, accentColor: null, thankYou: null },
  };
}

async function workerCheckLiveCheckoutLimit(env, merchantId, mode) {
  if (mode !== "live") return null;
  await ensureWorkerMerchantVaultColumns(env);
  const row = await env.DB.prepare("SELECT subscription_tier, tier_expires_at FROM merchants WHERE id = ?").bind(merchantId).first();
  const eff = workerGetEffectiveTier(row?.subscription_tier || "free", row?.tier_expires_at ? Number(row.tier_expires_at) : null);
  const limit = WORKER_TIER_LIMITS[eff.tier].liveCheckoutsPerMonth;
  if (limit == null) return null;
  const now = new Date();
  const monthStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
  const cntRow = await env.DB.prepare("SELECT COUNT(*) AS cnt FROM charges WHERE merchant_id = ? AND mode = 'live' AND created_at >= ?").bind(merchantId, monthStart).first();
  const used = Number(cntRow?.cnt ?? 0);
  if (used >= limit) {
    return errJson("TIER_LIMIT_REACHED", "Starter plan includes up to " + limit + " Live checkouts per month (" + used + "/" + limit + " used). Upgrade to Pro for unlimited Live checkouts.", 402);
  }
  return null;
}

function workerValidateBrandingInput(input) {
  let logoUrl = null;
  if (input && input.logoUrl != null && String(input.logoUrl).trim() !== "") {
    const raw = String(input.logoUrl).trim();
    if (raw.length > 500) throw new Error("Brand logo URL must be 500 characters or fewer");
    let parsed;
    try { parsed = new URL(raw); } catch { throw new Error("Brand logo URL must be a valid https:// URL"); }
    if (parsed.protocol !== "https:") throw new Error("Brand logo URL must start with https://");
    logoUrl = parsed.toString();
  }
  let accentColor = null;
  if (input && input.accentColor != null && String(input.accentColor).trim() !== "") {
    const raw = String(input.accentColor).trim();
    if (!/^#[0-9a-fA-F]{6}$/.test(raw)) throw new Error("Brand accent color must be a 6-digit hex color (e.g. #0F6B70)");
    accentColor = raw.toUpperCase();
  }
  let thankYou = null;
  if (input && input.thankYou != null && String(input.thankYou).trim() !== "") {
    const raw = String(input.thankYou).trim();
    if (raw.length > 240) throw new Error("Custom thank-you message must be 240 characters or fewer");
    thankYou = raw;
  }
  return { logoUrl, accentColor, thankYou };
}

let _workerSupportTablesReady = false;
async function ensureSupportWorkerTables(env) {
  if (_workerSupportTablesReady) return;
  const stmts = [
    "CREATE TABLE IF NOT EXISTS support_tickets (id TEXT PRIMARY KEY, app TEXT NOT NULL DEFAULT 'pegpay', merchant_id TEXT, pi_uid TEXT, pi_username TEXT, category TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL, linked_charge_id TEXT, context_json TEXT, status TEXT NOT NULL DEFAULT 'open', priority TEXT NOT NULL DEFAULT 'normal', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
    "CREATE INDEX IF NOT EXISTS idx_support_tickets_app_status ON support_tickets(app, status, created_at DESC)",
    "CREATE TABLE IF NOT EXISTS ticket_messages (id TEXT PRIMARY KEY, ticket_id TEXT NOT NULL, author_role TEXT NOT NULL, body TEXT NOT NULL, attachment_data TEXT, created_at INTEGER NOT NULL)",
    "CREATE INDEX IF NOT EXISTS idx_ticket_messages_ticket ON ticket_messages(ticket_id, created_at ASC)",
    "CREATE TABLE IF NOT EXISTS feedback_posts (id TEXT PRIMARY KEY, app TEXT NOT NULL DEFAULT 'pegpay', title TEXT NOT NULL, description TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'planned', created_by TEXT, created_at INTEGER NOT NULL)",
    "CREATE TABLE IF NOT EXISTS feedback_votes (post_id TEXT NOT NULL, voter_key TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE(post_id, voter_key))",
  ];
  for (const sql of stmts) {
    try { await env.DB.prepare(sql).run(); } catch {}
  }
  _workerSupportTablesReady = true;
}

function workerConstantTimeEqual(a, b) {
  const sa = String(a || "");
  const sb = String(b || "");
  if (sa.length !== sb.length) return false;
  let diff = 0;
  for (let i = 0; i < sa.length; i++) diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  return diff === 0;
}

function workerValidateSupportAttachment(raw) {
  if (raw == null || raw === "") return { ok: true, value: null };
  if (typeof raw !== "string") return { ok: false, error: "Attachment must be a base64 data URL string" };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: null };
  const match = trimmed.match(/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=\s]+)$/);
  if (!match) return { ok: false, error: "Attachment must be a base64 PNG, JPEG, or WebP data URL" };
  const b64 = match[2].replace(/\s+/g, "");
  const approxBytes = Math.floor((b64.length * 3) / 4);
  if (approxBytes > 250 * 1024) return { ok: false, error: "Screenshot attachment exceeds 250KB limit" };
  return { ok: true, value: "data:" + match[1] + ";base64," + b64 };
}

function workerRequireSupportAdmin(request, env) {
  const configured = String(env.SUPPORT_ADMIN_TOKEN || "").trim();
  if (!configured) {
    return errJson("SUPPORT_ADMIN_UNCONFIGURED", "SUPPORT_ADMIN_TOKEN is not configured; admin support triage fails closed.", 503);
  }
  const auth = request.headers.get("Authorization") || "";
  const bearer = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  const headerTok = (request.headers.get("X-Support-Admin-Token") || "").trim();
  const supplied = bearer || headerTok;
  if (!supplied) return errJson("UNAUTHORIZED", "Missing support admin token", 401);
  if (!workerConstantTimeEqual(supplied, configured)) return errJson("FORBIDDEN", "Invalid support admin token", 403);
  return null;
}

let _workerVaultColsChecked = false;
async function ensureWorkerMerchantVaultColumns(env) {
  if (_workerVaultColsChecked) return;
  const cols = [
    ["pi_app_id", "TEXT"],
    ["pi_api_key_test_enc", "TEXT"],
    ["pi_api_key_live_enc", "TEXT"],
    ["pi_api_key_test_last4", "TEXT"],
    ["pi_api_key_live_last4", "TEXT"],
    ["pi_api_key_updated_at", "INTEGER"],
    ["allowed_origins", "TEXT"],
    ["tier_expires_at", "INTEGER"],
    ["brand_logo_url", "TEXT"],
    ["brand_accent_color", "TEXT"],
    ["brand_thank_you", "TEXT"],
  ];
  for (const [col, type] of cols) {
    try { await env.DB.prepare(`ALTER TABLE merchants ADD COLUMN ${col} ${type}`).run(); } catch {}
  }
  _workerVaultColsChecked = true;
}

function workerParseStoredAllowedOrigins(raw) {
  if (!raw || !String(raw).trim()) return [];
  const t = String(raw).trim();
  if (t.startsWith("[")) {
    try {
      const arr = JSON.parse(t);
      if (Array.isArray(arr)) return arr.map((x) => String(x).trim().toLowerCase()).filter(Boolean);
    } catch {}
  }
  return t.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
}

function workerParseAllowedOriginsInput(input) {
  if (input == null) return [];
  const rawList = Array.isArray(input) ? input : typeof input === "string" ? input.split(/[\n,]/g) : [];
  const seen = new Set();
  const out = [];
  for (const item of rawList) {
    const trimmed = String(item || "").trim();
    if (!trimmed) continue;
    let parsed;
    try { parsed = new URL(trimmed); } catch { throw new Error(`Invalid origin URL: "${trimmed}"`); }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error(`Unsupported origin protocol for "${trimmed}"`);
    const origin = parsed.origin.toLowerCase();
    if (!seen.has(origin)) { seen.add(origin); out.push(origin); }
  }
  return out;
}

function workerCheckMerchantAllowedOrigin(allowedOriginsRaw, reqOrigin, mode, selfOrigin) {
  const configured = workerParseStoredAllowedOrigins(allowedOriginsRaw);
  const origin = String(reqOrigin || "").trim();
  if (configured.length === 0) return { allowed: true, allowOriginHeader: origin || "*" };
  if (!origin) return { allowed: true, allowOriginHeader: null };
  let norm;
  try { norm = new URL(origin).origin.toLowerCase(); } catch { return { allowed: false, allowOriginHeader: null }; }
  if (selfOrigin) {
    try { if (new URL(selfOrigin).origin.toLowerCase() === norm) return { allowed: true, allowOriginHeader: origin }; } catch {}
  }
  if (mode === "test" && norm === "https://sandbox.minepi.com") return { allowed: true, allowOriginHeader: origin };
  if (configured.includes(norm)) return { allowed: true, allowOriginHeader: origin };
  return { allowed: false, allowOriginHeader: null };
}

async function workerGetMerchantPiAppStatus(env, merchantId) {
  await ensureWorkerMerchantVaultColumns(env);
  const row = await env.DB.prepare(
    "SELECT pi_app_id, pi_api_key_test_enc, pi_api_key_live_enc, pi_api_key_test_last4, pi_api_key_live_last4, pi_api_key_updated_at, allowed_origins FROM merchants WHERE id = ?"
  ).bind(merchantId).first();
  const testConfigured = Boolean(row?.pi_api_key_test_enc);
  const liveConfigured = Boolean(row?.pi_api_key_live_enc);
  return {
    piAppId: row?.pi_app_id || null,
    allowedOrigins: workerParseStoredAllowedOrigins(row?.allowed_origins),
    testKeyConfigured: testConfigured,
    testKeyMasked: testConfigured && row?.pi_api_key_test_last4 ? "••••" + row.pi_api_key_test_last4 : null,
    liveKeyConfigured: liveConfigured,
    liveKeyMasked: liveConfigured && row?.pi_api_key_live_last4 ? "••••" + row.pi_api_key_live_last4 : null,
    updatedAt: row?.pi_api_key_updated_at || null,
    usingPlatformFallback: !testConfigured && !liveConfigured,
  };
}

async function workerResolveMerchantPiApiKey(env, merchantId, mode = "live") {
  await ensureWorkerMerchantVaultColumns(env);
  const row = await env.DB.prepare("SELECT pi_api_key_test_enc, pi_api_key_live_enc FROM merchants WHERE id = ?").bind(merchantId).first();
  const enc = mode === "test" ? row?.pi_api_key_test_enc : row?.pi_api_key_live_enc;
  if (enc) {
    return { apiKey: await workerDecryptPiApiKey(env, enc, merchantId, mode), source: "merchant_vault", mode };
  }
  const fallback = String(env.PI_API_KEY || "").trim();
  if (mode === "test") {
    if (fallback) return { apiKey: fallback, source: "platform_env", mode };
    return { apiKey: null, source: "none", mode };
  }
  // Live mode fails closed unless this merchant IS the explicitly configured platform workspace.
  const platformMerchantId = String(env.PEGPAY_PLATFORM_MERCHANT_ID || "").trim();
  if (platformMerchantId && platformMerchantId === merchantId && fallback) {
    return { apiKey: fallback, source: "platform_env", mode };
  }
  return { apiKey: null, source: "none", mode };
}

const WORKER_MERCHANT_PI_KEY_REQUIRED_MESSAGE = "Merchant must connect a live Pi Developer Portal API key in Developers before accepting live Pi payments.";

// Resolve the merchant key for a charge settlement call. Returns { error } (422) for live mode with source 'none'.
// Callers MUST check .error BEFORE any Pi Network API call.
async function workerRequireChargePiApiKey(env, merchantId, chargeMode) {
  const mode = chargeMode === "test" ? "test" : "live";
  let resolved;
  try {
    resolved = await workerResolveMerchantPiApiKey(env, merchantId, mode);
  } catch (e) {
    const r = workerVaultErrorResponse(e);
    if (r) return { error: r };
    throw e;
  }
  if (mode === "live" && (resolved.source === "none" || !resolved.apiKey)) {
    return { error: errJson("MERCHANT_PI_KEY_REQUIRED", WORKER_MERCHANT_PI_KEY_REQUIRED_MESSAGE, 422) };
  }
  return { apiKey: resolved.apiKey || undefined, source: resolved.source };
}

function workerComputeEffectiveStatus(status, createdAt, quoteExpiresAt) {
  if (status === "pending") {
    const exp = typeof quoteExpiresAt === "number" && quoteExpiresAt > 0 ? quoteExpiresAt : Number(createdAt || 0) + QUOTE_TTL_MS;
    if (Date.now() > exp) return "expired";
  }
  return status;
}

function workerResolveItemTitle(productRef, linkTitle, metadataJson) {
  if (linkTitle && String(linkTitle).trim()) return String(linkTitle).trim();
  if (metadataJson) {
    try {
      const m = JSON.parse(metadataJson);
      const c = m?.title ?? m?.itemTitle ?? m?.memo ?? m?.description;
      if (typeof c === "string" && c.trim()) return c.trim();
    } catch {}
  }
  if (!productRef) return "Pi Payment";
  if (String(productRef).startsWith("checkout:")) {
    const slug = String(productRef).slice("checkout:".length).replace(/[-_]+/g, " ").trim();
    return slug ? slug.charAt(0).toUpperCase() + slug.slice(1) : "Checkout Payment";
  }
  return String(productRef);
}

const WORKER_SAAS_TIERS = [
  { id: "starter", name: "Starter", priceLabel: "Free", usdValue: 0, transactionFeePercent: 0, highlights: ["0% PegPay transaction fee", "Unlimited Test Mode (sandbox.minepi.com)", "Up to 25 Live checkouts / month", "Hosted payment links & 1 webhook endpoint"] },
  { id: "pro", name: "Pro", priceLabel: "Paid in Pi / mo", usdValue: 14.99, transactionFeePercent: 0, highlights: ["0% PegPay transaction fee", "Unlimited Live checkouts & custom branding", "POS QR terminal, WooCommerce & Shopify plugins", "Telegram/Discord alerts & full webhook retry log"] },
  { id: "studio", name: "Studio", priceLabel: "Paid in Pi / mo", usdValue: 49, transactionFeePercent: 0, highlights: ["0% PegPay transaction fee", "Multi-app workspaces (5+ apps) & team seats", "x402 AI-agent micro-payment middleware", "Higher rate limits & priority webhook SLA"] },
];

async function verifyPiNetworkApi(env, apiPath, method = "GET", body = undefined, apiKeyOverride = undefined, allowPlatformFallback = true) {
  const apiKey = String(apiKeyOverride || (allowPlatformFallback ? env.PI_API_KEY : "") || "").trim();
  if (!apiKey) {
    return {
      error: errJson(
        "PI_API_UNCONFIGURED",
        "Pi Network API key (PI_API_KEY) is not configured on this server; cannot verify Pi payment.",
        503
      ),
    };
  }
  const baseUrl = (env.PI_API_BASE_URL || "https://api.minepi.com").replace(/\/$/, "");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await fetch(`${baseUrl}${apiPath}`, {
      method,
      headers: {
        Authorization: `Key ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      return {
        error: errJson(
          "PAYMENT_VERIFICATION_FAILED",
          `Pi Network API rejected payment (${res.status}): ${text.slice(0, 200)}`,
          422
        ),
      };
    }
    const payment = await res.json();
    return { payment };
  } catch (err) {
    return {
      error: errJson(
        "PAYMENT_VERIFICATION_FAILED",
        `Pi Network API verification failed: ${err instanceof Error ? err.message : String(err)}`,
        422
      ),
    };
  } finally {
    clearTimeout(timer);
  }
}

function getBearerToken(req) {
  const auth = req.headers.get("Authorization") || "";
  if (auth.startsWith("Bearer ")) return auth.slice(7).trim();
  return null;
}

async function requireSession(req, env) {
  const token = getBearerToken(req) || readSessionCookie(req);
  if (!token) return { error: errJson("UNAUTHORIZED", "Missing Bearer session token", 401) };
  const row = await env.DB.prepare(
    "SELECT * FROM pi_sessions WHERE token = ? LIMIT 1"
  ).bind(token).first();
  if (!row) return { error: errJson("UNAUTHORIZED", "Invalid or expired session token", 401) };
  if (row.expires_at < Date.now()) {
    await env.DB.prepare("DELETE FROM pi_sessions WHERE id = ?").bind(row.id).run();
    return { error: errJson("SESSION_EXPIRED", "Session expired. Please sign in again.", 401) };
  }
  return { session: row };
}

async function requireMerchantApiKey(req, env, { requireSecret = false } = {}) {
  const rawKey = getBearerToken(req) || req.headers.get("X-API-Key");
  if (!rawKey) return { error: errJson("UNAUTHORIZED", "Missing API key in Authorization Bearer or X-API-Key header", 401) };
  const keyHash = await sha256Hex(rawKey);
  const keyRow = await env.DB.prepare(
    "SELECT * FROM api_keys WHERE key_hash = ? AND status = 'active' LIMIT 1"
  ).bind(keyHash).first();
  if (!keyRow) return { error: errJson("INVALID_API_KEY", "Invalid or revoked API key", 401) };
  if (requireSecret && (keyRow.key_type !== "secret" || rawKey.startsWith("pk_"))) {
    return {
      error: errJson(
        "SECRET_KEY_REQUIRED",
        "This endpoint requires a secret API key (sk_*). Publishable keys (pk_*) are not permitted.",
        403
      ),
    };
  }
  const merchant = await env.DB.prepare(
    "SELECT * FROM merchants WHERE id = ? LIMIT 1"
  ).bind(keyRow.merchant_id).first();
  if (!merchant || merchant.status !== "active") {
    return { error: errJson("MERCHANT_INACTIVE", "Merchant account is not active", 403) };
  }
  try { await env.DB.prepare("UPDATE api_keys SET last_used_at = ? WHERE id = ?").bind(Date.now(), keyRow.id).run(); } catch {}
  return { merchant, apiKey: keyRow };
}

async function generateKeyPair(env, merchantId) {
  const now = Date.now();
  const publicKey = "pk_test_" + randomHex(24);
  const secretKey = "sk_test_" + randomHex(24);
  const publicKeyId = crypto.randomUUID();
  const secretKeyId = crypto.randomUUID();
  const [pubHash, secHash] = await Promise.all([sha256Hex(publicKey), sha256Hex(secretKey)]);

  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO api_keys (id, merchant_id, key_hash, key_prefix, key_type, status, created_at) VALUES (?, ?, ?, ?, 'public', 'active', ?)"
    ).bind(publicKeyId, merchantId, pubHash, publicKey.slice(0, 12), now),
    env.DB.prepare(
      "INSERT INTO api_keys (id, merchant_id, key_hash, key_prefix, key_type, status, created_at) VALUES (?, ?, ?, ?, 'secret', 'active', ?)"
    ).bind(secretKeyId, merchantId, secHash, secretKey.slice(0, 12), now),
  ]);

  return { publicKey, secretKey, publicKeyId, secretKeyId };
}

async function createSessionRow(env, { piUid, piUsername, merchantId, tier = "free" }) {
  const now = Date.now();
  const id = crypto.randomUUID();
  const token = "ppsg_" + randomHex(32);
  const expiresAt = now + SESSION_TTL_MS;
  await env.DB.prepare(
    "INSERT INTO pi_sessions (id, token, pi_uid, pi_username, merchant_id, tier, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
  ).bind(id, token, piUid, piUsername, merchantId, tier, now, expiresAt).run();
  return { id, token, piUid, piUsername, merchantId, tier, createdAt: now, expiresAt };
}

function serializeCharge(row, refundedUsdAmount = 0) {
  return {
    id: row.id,
    status: row.status,
    quoteId: row.quote_id,
    usdAmount: row.usd_amount,
    piAmountQuoted: row.pi_amount_quoted,
    piAmountPaid: row.pi_amount_paid,
    piUsdRate: row.pi_usd_rate,
    refundedUsdAmount: round2(refundedUsdAmount),
    productId: row.product_id,
    productRef: row.product_ref,
    metadata: row.metadata ? JSON.parse(row.metadata) : null,
    entitlementGranted: Boolean(row.entitlement_granted),
    failureReason: row.failure_reason,
    createdAt: row.created_at,
    approvedAt: row.approved_at,
    completedAt: row.completed_at,
    failedAt: row.failed_at,
  };
}

function serializeRefund(row) {
  return {
    id: row.id,
    chargeId: row.charge_id,
    usdAmount: row.usd_amount,
    piAmount: row.pi_amount,
    reason: row.reason,
    status: row.status,
    createdAt: row.created_at,
  };
}

// Strict refund request validation: allowlisted keys only, and require either
// usdAmount (partial) or fullRefund: true (full). Prevents typos like
// "amountUsd" from silently triggering a full refund.
const REFUND_ALLOWED_KEYS = ["usdAmount", "reason", "fullRefund"];
function validateRefundBody(body) {
  const missing = () =>
    errJson(
      "MISSING_REFUND_AMOUNT",
      "Provide usdAmount for a partial refund or fullRefund: true for a full refund.",
      400
    );
  if (body === null || body === undefined || typeof body !== "object" || Array.isArray(body)) {
    return missing();
  }
  const unknown = Object.keys(body).filter((k) => !REFUND_ALLOWED_KEYS.includes(k));
  if (unknown.length > 0) {
    return errJson("UNKNOWN_FIELD", "Unknown field(s): " + unknown.join(", "), 400);
  }
  if (body.usdAmount !== undefined && body.usdAmount !== null) {
    if (typeof body.usdAmount !== "number" || !Number.isFinite(body.usdAmount) || body.usdAmount <= 0) {
      return errJson("INVALID_REFUND_AMOUNT", "usdAmount must be a positive number", 422);
    }
    return null;
  }
  if (body.fullRefund === true) return null;
  return missing();
}

async function processRefund(env, merchantId, chargeId, { usdAmount, reason }) {
  const charge = await env.DB.prepare(
    "SELECT * FROM charges WHERE id = ? AND merchant_id = ? LIMIT 1"
  ).bind(chargeId, merchantId).first();
  if (!charge) {
    return { error: errJson("CHARGE_NOT_FOUND", "Charge not found", 404) };
  }
  if (charge.status !== "completed" && charge.status !== "partially_refunded") {
    return {
      error: errJson(
        "CHARGE_NOT_REFUNDABLE",
        `Charge in status '${charge.status}' cannot be refunded. Only completed or partially_refunded charges can be refunded.`,
        409
      ),
    };
  }

  const agg = await env.DB.prepare(
    "SELECT COALESCE(SUM(usd_amount), 0) AS total_refunded FROM refunds WHERE charge_id = ? AND status IN ('recorded', 'completed')"
  ).bind(chargeId).first();
  const alreadyRefunded = scaledToNumber(decimalToScaled(agg?.total_refunded ?? 0, 2), 2);
  const remaining = scaledToNumber(decimalToScaled(charge.usd_amount, 2) - decimalToScaled(alreadyRefunded, 2), 2);

  if (remaining <= 0) {
    return { error: errJson("ALREADY_FULLY_REFUNDED", "Charge has already been fully refunded", 409) };
  }

  const refundUsd = usdAmount !== undefined ? scaledToNumber(decimalToScaled(Number(usdAmount), 2), 2) : remaining;
  if (!Number.isFinite(refundUsd) || refundUsd <= 0) {
    return { error: errJson("VALIDATION_ERROR", "usdAmount must be a positive number", 422) };
  }
  if (decimalToScaled(refundUsd, 2) > decimalToScaled(remaining, 2)) {
    return {
      error: errJson(
        "REFUND_EXCEEDS_REMAINING",
        "Requested refund exceeds remaining refundable amount",
        422
      ),
    };
  }

  const paidPi = charge.pi_amount_paid ?? charge.pi_amount_quoted;
  const refundPi = proportionalRefundPi(refundUsd, charge.usd_amount, paidPi);
  const now = Date.now();
  const refundId = crypto.randomUUID();
  const newTotalRefunded = scaledToNumber(decimalToScaled(alreadyRefunded, 2) + decimalToScaled(refundUsd, 2), 2);
  const newStatus = decimalToScaled(newTotalRefunded, 2) >= decimalToScaled(charge.usd_amount, 2) ? "refunded" : "partially_refunded";

  const chargeUpdateStmt =
    newStatus === "refunded"
      ? env.DB.prepare("UPDATE charges SET status = ?, entitlement_granted = 0 WHERE id = ?").bind(newStatus, chargeId)
      : env.DB.prepare("UPDATE charges SET status = ? WHERE id = ?").bind(newStatus, chargeId);

  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO refunds (id, charge_id, merchant_id, usd_amount, pi_amount, reason, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 'recorded', ?)"
    ).bind(refundId, chargeId, merchantId, refundUsd, refundPi, reason ?? null, now),
    chargeUpdateStmt,
    env.DB.prepare(
      "INSERT INTO audit_log (id, merchant_id, entity_type, entity_id, action, details, created_at) VALUES (?, ?, 'charge', ?, 'charge.refunded', ?, ?)"
    ).bind(crypto.randomUUID(), merchantId, chargeId, JSON.stringify({ refundId, refundUsd, refundPi, reason: reason ?? null }), now),
  ]);

  const updatedCharge = await env.DB.prepare("SELECT * FROM charges WHERE id = ?").bind(chargeId).first();
  const refundRow = await env.DB.prepare("SELECT * FROM refunds WHERE id = ?").bind(refundId).first();

  await dispatchWorkerMerchantAlert(env, merchantId, {
    eventType: "refund.recorded",
    title: "Refund recorded",
    message: "Refund recorded for charge " + chargeId.slice(0, 8) + " (manual Pi payout required).",
    usdAmount: Number(refundUsd),
    piAmount: Number(refundPi),
    chargeId,
    mode: updatedCharge?.mode === "live" ? "live" : "test",
  });

  return {
    refund: serializeRefund(refundRow),
    charge: serializeCharge(updatedCharge, newTotalRefunded),
  };
}

// ── Main Fetch Handler ───────────────────────────────────────────────────────


// ── v3: Instant merchant alerts (in-app feed + best-effort Telegram/Discord) ──
function formatWorkerTelegramAlert(event, chatId = "") {
  const badge = event.mode === "live" ? "LIVE" : "TEST";
  const lines = ["*PegPay [" + badge + "] — " + event.title + "*", event.message];
  if (typeof event.usdAmount === "number") {
    lines.push("Amount: *$" + event.usdAmount.toFixed(2) + " USD*" + (typeof event.piAmount === "number" ? " (" + event.piAmount.toFixed(4) + " π)" : ""));
  }
  if (event.customerHandle) lines.push("Customer: \`" + event.customerHandle + "\`");
  if (event.chargeId) lines.push("Charge: \`" + event.chargeId + "\`");
  return { chat_id: chatId, text: lines.join("\n"), parse_mode: "Markdown" };
}

function formatWorkerDiscordAlert(event) {
  const color = event.eventType === "refund.recorded" ? 0xd97706 : event.eventType === "subscription.renewed" ? 0x0f6b70 : 0x047857;
  const fields = [];
  if (typeof event.usdAmount === "number") fields.push({ name: "USD Amount", value: "$" + event.usdAmount.toFixed(2), inline: true });
  if (typeof event.piAmount === "number") fields.push({ name: "Pi Amount", value: event.piAmount.toFixed(4) + " π", inline: true });
  fields.push({ name: "Mode", value: (event.mode ?? "test").toUpperCase(), inline: true });
  if (event.customerHandle) fields.push({ name: "Customer", value: event.customerHandle, inline: true });
  if (event.chargeId) fields.push({ name: "Charge ID", value: event.chargeId, inline: false });
  return {
    username: "PegPay Payment Alerts",
    embeds: [{ title: event.title, description: event.message, color, fields, timestamp: new Date().toISOString() }],
  };
}

async function postWorkerAlertJson(url, payload) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    return res.ok ? { status: "delivered", error: null } : { status: "failed", error: "HTTP " + res.status };
  } catch (err) {
    return { status: "failed", error: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Record an in-app alert_events row immediately, then best-effort deliver to every
 * enabled Telegram / Discord channel (SSRF-checked). Never throws.
 */
async function dispatchWorkerMerchantAlert(env, merchantId, event) {
  const channelResults = [];
  let inAppEventId = null;
  try {
    await ensureV3WorkerTables(env);
    const now = Date.now();
    const telegramPreview = formatWorkerTelegramAlert(event);
    const discordPreview = formatWorkerDiscordAlert(event);
    inAppEventId = crypto.randomUUID();
    const insertSql = "INSERT INTO alert_events (id, merchant_id, channel_id, channel_type, event_type, title, message, payload, delivery_status, last_error, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)";
    await env.DB.prepare(insertSql)
      .bind(inAppEventId, merchantId, null, "in_app", event.eventType, event.title, event.message, JSON.stringify({ ...event, telegramPreview, discordPreview }), "in_app", null, now)
      .run();

    const channels = ((await env.DB.prepare("SELECT id, type, label, target FROM alert_channels WHERE merchant_id = ? AND enabled = 1").bind(merchantId).all()).results) || [];
    for (const ch of channels) {
      let deliveryStatus = "queued";
      let lastError = null;
      let payload = event;
      let url = "";
      if (ch.type === "push") {
        deliveryStatus = "queued";
      } else if (ch.type === "discord") {
        const ssrf = validateWorkerWebhookUrl(ch.target);
        if (!ssrf.ok) {
          deliveryStatus = "failed";
          lastError = "SSRF blocked: " + ssrf.reason;
        } else {
          url = ch.target;
          payload = discordPreview;
        }
      } else if (ch.type === "telegram") {
        let target = String(ch.target || "");
        if (workerIsEncryptedVaultValue(target)) {
          try {
            target = await workerDecryptSecret(env, target, workerAlertChannelVaultAad(merchantId, "telegram"));
          } catch {
            deliveryStatus = "failed";
            lastError = "decrypt_failed";
            target = "";
          }
        }
        const lastColon = target.lastIndexOf(":");
        const botToken = lastColon > 0 ? target.slice(0, lastColon) : "";
        const chatId = lastColon > 0 ? target.slice(lastColon + 1) : "";
        if (!botToken || !chatId || !/^[A-Za-z0-9:_-]+$/.test(botToken)) {
          deliveryStatus = "failed";
          lastError = "invalid_target";
        } else {
          url = "https://api.telegram.org/bot" + botToken + "/sendMessage";
          payload = formatWorkerTelegramAlert(event, chatId);
        }
      } else {
        continue;
      }
      if (url) {
        const r = await postWorkerAlertJson(url, payload);
        deliveryStatus = r.status;
        lastError = r.error;
      }
      await env.DB.prepare(insertSql)
        .bind(crypto.randomUUID(), merchantId, ch.id, ch.type, event.eventType, event.title, event.message, JSON.stringify(payload), deliveryStatus, lastError, Date.now())
        .run();
      channelResults.push({ channelId: ch.id, type: ch.type, status: deliveryStatus });
    }
    return { inAppEventId, telegramPreview, discordPreview, channelResults };
  } catch (err) {
    return { inAppEventId, channelResults, error: err instanceof Error ? err.message : String(err) };
  }
}

async function dispatchWorkerChargeCompletedAlert(env, merchantId, charge, title, message) {
  if (!charge || !merchantId) return null;
  return dispatchWorkerMerchantAlert(env, merchantId, {
    eventType: "charge.completed",
    title: title || "Payment received",
    message: message || "PegPay payment settled via Pi Wallet.",
    usdAmount: Number(charge.usd_amount),
    piAmount: Number(charge.pi_amount_paid ?? charge.pi_amount_quoted),
    chargeId: charge.id,
    customerHandle: extractCustomerHandle(charge.metadata) || undefined,
    mode: charge.mode === "live" ? "live" : "test",
  });
}

// ── Public quote-bound settlement (checkout links, invoices, SDK, POS) ────────
async function verifyWorkerChargeClientToken(env, chargeId, clientToken, expectedMerchantId) {
  if (typeof clientToken !== "string" || !clientToken.trim()) return { ok: false, reason: "clientToken is required for public charge settlement" };
  await ensureV2Tables(env);
  const row = await env.DB.prepare("SELECT id, merchant_id, client_token FROM charges WHERE id = ?").bind(chargeId).first();
  if (!row) return { ok: false, reason: "Charge not found" };
  if (expectedMerchantId && row.merchant_id !== expectedMerchantId) return { ok: false, reason: "Charge does not belong to this merchant" };
  if (!row.client_token || row.client_token !== clientToken.trim()) return { ok: false, reason: "Invalid clientToken for this charge" };
  return { ok: true, merchantId: row.merchant_id };
}

async function createWorkerPublicCharge(env, { merchantId, usdAmount, productId = null, metadata = {}, mode = null, productRef = null, fixedPiAmount = null, fixedPiUsdRate = null }) {
  await ensureV2Tables(env);
  await ensureV3WorkerTables(env);
  {
    const limitErr = await workerCheckLiveCheckoutLimit(env, merchantId, (mode || "live") === "live" ? "live" : "test");
    if (limitErr) return { error: limitErr };
  }
  const now = Date.now();
  const quoteId = crypto.randomUUID();
  const chargeId = crypto.randomUUID();
  const clientToken = "ctok_" + randomHex(16);
  let piAmount;
  let piUsdRate;
  let buffer;
  let source;
  if (typeof fixedPiAmount === "number" && Number.isFinite(fixedPiAmount) && fixedPiAmount > 0) {
    piAmount = fixedPiAmount;
    piUsdRate = (typeof fixedPiUsdRate === "number" && fixedPiUsdRate > 0) ? fixedPiUsdRate : 0.05;
    buffer = 0;
    source = "fixed_pi_topup";
  } else {
    const price = await getPiUsdPrice(env);
    if (!price) return { error: errJson("PRICE_FEED_UNAVAILABLE", "Live Pi price feeds unavailable; quoting paused.", 503) };
    piAmount = computePiAmountStroops(usdAmount, price.piUsdRate, DEFAULT_BUFFER);
    piUsdRate = price.piUsdRate;
    buffer = DEFAULT_BUFFER;
    source = price.source;
  }
  await env.DB.batch([
    env.DB.prepare("INSERT INTO quotes (id, merchant_id, product_id, usd_amount, pi_amount, pi_usd_rate, buffer, source, status, expires_at, created_at) VALUES (?,?,?,?,?,?,?,?,'pending',?,?)")
      .bind(quoteId, merchantId, productId, usdAmount, piAmount, piUsdRate, buffer, source, now + QUOTE_TTL_MS, now),
    env.DB.prepare("INSERT INTO charges (id, merchant_id, quote_id, idempotency_key, product_id, product_ref, usd_amount, pi_amount_quoted, pi_usd_rate, status, metadata, mode, created_at, client_token) VALUES (?,?,?,?,?,?,?,?,?,'pending',?,?,?,?)")
      .bind(chargeId, merchantId, quoteId, crypto.randomUUID(), productId, productRef, usdAmount, piAmount, piUsdRate, JSON.stringify(metadata), mode || "live", now, clientToken),
  ]);
  const quote = {
    id: quoteId, merchantId, productId, usdAmount, piAmount, piUsdRate, buffer,
    source, status: "pending", expiresAt: now + QUOTE_TTL_MS, createdAt: now,
  };
  return { quote, chargeId, clientToken, piAmount, usdAmount };
}

/** Approve a pending charge after real Pi Network verification (fail closed). */
async function approveWorkerChargeCore(env, merchantId, chargeId, body) {
  if (!body?.piPaymentId) return { error: errJson("VALIDATION_ERROR", "piPaymentId is required", 422) };
  const charge = await env.DB.prepare("SELECT * FROM charges WHERE id = ? AND merchant_id = ?").bind(chargeId, merchantId).first();
  if (!charge) return { error: errJson("CHARGE_NOT_FOUND", "Charge not found", 404) };
  if (charge.status !== "pending") return { error: errJson("INVALID_STATE", "Cannot approve charge in status '" + charge.status + "'", 409) };
  const topUpApprovalErr = await workerCheckTopUpApprovalAllowed(env, charge);
  if (topUpApprovalErr) return { error: topUpApprovalErr };
  // Quote expiry is enforced at public settlement (checkout links, invoices, SDK, POS).
  {
    const quoteRow = await env.DB.prepare("SELECT expires_at FROM quotes WHERE id = ?").bind(charge.quote_id).first();
    if (quoteRow && Number(quoteRow.expires_at) < Date.now()) {
      return { error: errJson("QUOTE_EXPIRED", "This rate lock expired — tap below to lock a fresh rate.", 409) };
    }
  }
  const suppliedPaidPi = body.paidPiAmount ?? body.paidPi ?? body.amount;
  if (suppliedPaidPi !== undefined) {
    const parsedPaid = Number(suppliedPaidPi);
    if (!Number.isFinite(parsedPaid) || workerCheckUnderpayment(charge, parsedPaid)) {
      return { error: json({ error: { code: "UNDERPAYMENT", message: "Paid amount (" + parsedPaid + " Pi) is less than quoted amount (" + charge.pi_amount_quoted + " Pi)", quotedPi: charge.pi_amount_quoted, paidPi: parsedPaid } }, 422) };
    }
  }
  const piPaymentId = String(body.piPaymentId);
  const __resolvedKey = await workerRequireChargePiApiKey(env, merchantId, charge.mode);
  if (__resolvedKey.error) return { error: __resolvedKey.error };
  const __chargeIsTest = charge.mode === "test";
  const getCheck = await verifyPiNetworkApi(env, "/v2/payments/" + encodeURIComponent(piPaymentId), "GET", undefined, __resolvedKey.apiKey || undefined, __chargeIsTest);
  if (getCheck.error) return { error: getCheck.error };
  const verifiedAmount = Number(getCheck.payment?.amount);
  if (!Number.isFinite(verifiedAmount) || workerCheckUnderpayment(charge, verifiedAmount)) {
    return { error: json({ error: { code: "UNDERPAYMENT", message: "Pi Network payment amount (" + verifiedAmount + " Pi) is less than quoted amount (" + charge.pi_amount_quoted + " Pi)", quotedPi: charge.pi_amount_quoted, paidPi: verifiedAmount } }, 422) };
  }
  const approveCheck = await verifyPiNetworkApi(env, "/v2/payments/" + encodeURIComponent(piPaymentId) + "/approve", "POST", undefined, __resolvedKey.apiKey || undefined, __chargeIsTest);
  if (approveCheck.error) return { error: approveCheck.error };
  const now = Date.now();
  await env.DB.prepare("UPDATE charges SET status = 'approved', pi_payment_id = ?, approved_at = ? WHERE id = ? AND status = 'pending'").bind(piPaymentId, now, charge.id).run();
  const updated = await env.DB.prepare("SELECT * FROM charges WHERE id = ?").bind(charge.id).first();
  return { charge: updated };
}

/** Complete an approved charge after real Pi Network verification (fail closed). */
async function completeWorkerChargeCore(env, merchantId, chargeId, body, { requirePaidField = false } = {}) {
  const rawPaid = body?.paidPiAmount ?? body?.paidPi;
  // If the charge was approved after its quote expired, refuse completion (settlement after expiry).
  {
    const ch = await env.DB.prepare("SELECT quote_id, approved_at FROM charges WHERE id = ? AND merchant_id = ?").bind(chargeId, merchantId).first();
    if (ch) {
      const quoteRow = await env.DB.prepare("SELECT expires_at FROM quotes WHERE id = ?").bind(ch.quote_id).first();
      if (quoteRow && ch.approved_at && Number(ch.approved_at) > Number(quoteRow.expires_at)) {
        return { error: errJson("QUOTE_EXPIRED", "The price quote for this charge expired before approval.", 409) };
      }
    }
  }
  const charge = await env.DB.prepare("SELECT * FROM charges WHERE id = ? AND merchant_id = ?").bind(chargeId, merchantId).first();
  if (!charge) return { error: errJson("CHARGE_NOT_FOUND", "Charge not found", 404) };
  let paidPi = Number(rawPaid);
  if (requirePaidField) {
    if (!body?.piPaymentId || !body?.txid || !Number.isFinite(paidPi) || paidPi <= 0) {
      return { error: errJson("VALIDATION_ERROR", "piPaymentId, txid, and positive paidPiAmount (or paidPi) are required", 422) };
    }
  } else {
    if (!body?.piPaymentId || !body?.txid) return { error: errJson("INVALID_REQUEST", "piPaymentId and txid are required", 400) };
    if (!Number.isFinite(paidPi) || paidPi <= 0) paidPi = Number(charge.pi_amount_quoted);
  }
  if (workerCheckUnderpayment(charge, paidPi)) {
    return { error: json({ error: { code: "UNDERPAYMENT", message: "Paid amount (" + paidPi + " Pi) is less than quoted amount (" + charge.pi_amount_quoted + " Pi)", quotedPi: charge.pi_amount_quoted, paidPi } }, 422) };
  }
  const piPaymentId = String(body.piPaymentId);
  if (charge.status === "completed" && workerIsUnreconciledTopUp(charge)) {
    if (charge.pi_payment_id && charge.pi_payment_id !== piPaymentId) {
      return { error: errJson("PAYMENT_VERIFICATION_FAILED", "piPaymentId does not match completed payment", 422) };
    }
    await workerReconcileTopUpCompletion(env, charge, Number(charge.pi_amount_paid ?? paidPi), Date.now());
    const retried = await env.DB.prepare("SELECT * FROM charges WHERE id = ?").bind(charge.id).first();
    return { charge: retried };
  }
  if (charge.status !== "approved") {
    return { error: errJson("INVALID_STATE", "Cannot complete charge in status '" + charge.status + "' (must be approved via Pi Network first)", 409) };
  }
  const txid = String(body.txid);
  if (charge.pi_payment_id && charge.pi_payment_id !== piPaymentId) {
    return { error: errJson("PAYMENT_VERIFICATION_FAILED", "piPaymentId does not match approved payment", 422) };
  }
  const __resolvedKey = await workerRequireChargePiApiKey(env, merchantId, charge.mode);
  if (__resolvedKey.error) return { error: __resolvedKey.error };
  const __chargeIsTest = charge.mode === "test";
  const getCheck = await verifyPiNetworkApi(env, "/v2/payments/" + encodeURIComponent(piPaymentId), "GET", undefined, __resolvedKey.apiKey || undefined, __chargeIsTest);
  if (getCheck.error) return { error: getCheck.error };
  const verifiedAmount = Number(getCheck.payment?.amount);
  if (!Number.isFinite(verifiedAmount) || workerCheckUnderpayment(charge, verifiedAmount)) {
    return { error: json({ error: { code: "UNDERPAYMENT", message: "Pi Network payment amount (" + verifiedAmount + " Pi) is less than quoted amount (" + charge.pi_amount_quoted + " Pi)", quotedPi: charge.pi_amount_quoted, paidPi: verifiedAmount } }, 422) };
  }
  const remoteTxid = getCheck.payment?.transaction?.txid;
  if (remoteTxid && remoteTxid !== txid) {
    return { error: errJson("PAYMENT_VERIFICATION_FAILED", "txid does not match Pi Network transaction", 422) };
  }
  const completeCheck = await verifyPiNetworkApi(env, "/v2/payments/" + encodeURIComponent(piPaymentId) + "/complete", "POST", { txid }, __resolvedKey.apiKey || undefined, __chargeIsTest);
  if (completeCheck.error) return { error: completeCheck.error };
  const effectivePaidPi = Math.min(paidPi, verifiedAmount);
  const now = Date.now();
  await env.DB.prepare("UPDATE charges SET status = 'completed', pi_payment_id = ?, pi_amount_paid = ?, entitlement_granted = 1, completed_at = ? WHERE id = ? AND status = 'approved'")
    .bind(piPaymentId, effectivePaidPi, now, charge.id).run();
  let updated = await env.DB.prepare("SELECT * FROM charges WHERE id = ?").bind(charge.id).first();
  if (updated) {
    await workerReconcileTopUpCompletion(env, updated, effectivePaidPi, now);
    updated = await env.DB.prepare("SELECT * FROM charges WHERE id = ?").bind(charge.id).first();
  }
  return { charge: updated };
}

async function settleWorkerPublicCharge(env, request, merchantId, chargeId, action) {
  const body = (await parseBody(request)) || {};
  const tokenCheck = await verifyWorkerChargeClientToken(env, chargeId, body.clientToken, merchantId);
  if (!tokenCheck.ok) return { error: errJson("INVALID_CLIENT_TOKEN", tokenCheck.reason, 403) };
  if (action === "approve") return approveWorkerChargeCore(env, merchantId, chargeId, body);
  return completeWorkerChargeCore(env, merchantId, chargeId, body, { requirePaidField: false });
}

// ── v3: Subscription renewals (simulated PiRC2 today; Mainnet hook parked) ───
function workerIntervalToMs(interval) {
  if (interval === "weekly") return 7 * 86400000;
  if (interval === "yearly") return 365 * 86400000;
  return 30 * 86400000;
}

function isWorkerMainnetPiRC2Enabled(env) {
  return String(env?.PI_MAINNET_PIRC2_ENABLED ?? "") === "true";
}

/**
 * PARKED MAINNET HOOK — DO NOT DELETE. Mirrors LivePiRC2RenewalAdapter in
 * src/billing/renewal-adapter.ts. Gated behind PI_MAINNET_PIRC2_ENABLED=true.
 */
const LivePiRC2WorkerRenewalHook = {
  name: "live_pirc2",
  featureFlag: "PI_MAINNET_PIRC2_ENABLED",
  isEnabled(env) { return isWorkerMainnetPiRC2Enabled(env); },
  async executeRenewal(env, sub) {
    if (!isWorkerMainnetPiRC2Enabled(env)) {
      throw new Error("PIRC2_MAINNET_NOT_ACTIVE: LivePiRC2RenewalAdapter is parked until PiRC2 Mainnet launches (PI_MAINNET_PIRC2_ENABLED=true).");
    }
    // Future Mainnet hook: verify PiRC2 recurring allowance, execute on-chain pull, settle.
    throw new Error("PiRC2 Mainnet settlement handler pending Mainnet launch");
  },
};

async function executeWorkerSimulatedRenewal(env, sub) {
  if (sub.status !== "active") throw new Error("Subscription " + sub.id + " is " + sub.status + " and cannot renew");
  await ensureV2Tables(env);
  await ensureV3WorkerTables(env);
  const price = await getPiUsdPrice(env);
  if (!price) throw new Error("PRICE_FEED_UNAVAILABLE: Live Pi price feeds unavailable; renewal paused.");
  const now = Date.now();
  const piAmount = computePiAmountStroops(sub.usd_amount, price.piUsdRate, DEFAULT_BUFFER);
  const quoteId = crypto.randomUUID();
  const chargeId = crypto.randomUUID();
  const invoiceId = crypto.randomUUID();
  const renewalId = crypto.randomUUID();
  const txRef = "sim_pirc2_" + renewalId.slice(0, 12);
  const nextBillingAt = Math.max(now, Number(sub.next_billing_at) || now) + workerIntervalToMs(sub.interval);
  const renewalNo = Number(sub.renewal_count || 0) + 1;

  await env.DB.batch([
    env.DB.prepare("INSERT INTO quotes (id, merchant_id, product_id, usd_amount, pi_amount, pi_usd_rate, buffer, source, status, expires_at, created_at, consumed_at) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, 'consumed', ?, ?, ?)")
      .bind(quoteId, sub.merchant_id, sub.usd_amount, piAmount, price.piUsdRate, DEFAULT_BUFFER, price.source, now + QUOTE_TTL_MS, now, now),
    // Strictly mode='test' because this adapter is simulated_pirc2 (never fakes live Mainnet funds)
    env.DB.prepare("INSERT INTO charges (id, merchant_id, quote_id, idempotency_key, product_id, product_ref, usd_amount, pi_amount_quoted, pi_amount_paid, pi_usd_rate, pi_payment_id, status, entitlement_granted, metadata, mode, created_at, approved_at, completed_at) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, 'completed', 1, ?, 'test', ?, ?, ?)")
      .bind(chargeId, sub.merchant_id, quoteId, "sub-renew-" + renewalId, "sub:" + sub.plan_name, sub.usd_amount, piAmount, piAmount, price.piUsdRate, "sim_pirc2_pay_" + renewalId.slice(0, 8),
        JSON.stringify({ subscriptionId: sub.id, customerHandle: sub.customer_handle, adapter: "simulated_pirc2", simulated: true, txRef }), now, now, now),
    env.DB.prepare("INSERT INTO invoices (id, merchant_id, customer_handle, title, description, usd_amount, interval, due_date, status, charge_id, reminder_sent_at, reminder_count, mode, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'paid', ?, NULL, 0, 'test', ?, ?)")
      .bind(invoiceId, sub.merchant_id, sub.customer_handle, sub.plan_name + " (Renewal #" + renewalNo + ")", "Automated recurring renewal via Simulated PiRC2 adapter", sub.usd_amount, sub.interval, now, chargeId, now, now),
    env.DB.prepare("INSERT INTO subscription_renewals (id, subscription_id, merchant_id, charge_id, invoice_id, usd_amount, pi_amount, adapter, status, tx_ref, error_message, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'simulated_pirc2', 'succeeded', ?, NULL, ?)")
      .bind(renewalId, sub.id, sub.merchant_id, chargeId, invoiceId, sub.usd_amount, piAmount, txRef, now),
    env.DB.prepare("UPDATE subscriptions SET last_billed_at = ?, next_billing_at = ?, renewal_count = renewal_count + 1, updated_at = ? WHERE id = ? AND status = 'active'")
      .bind(now, nextBillingAt, now, sub.id),
    env.DB.prepare("INSERT INTO audit_log (id, merchant_id, entity_type, entity_id, action, details, created_at) VALUES (?, ?, 'charge', ?, 'subscription_renewed', ?, ?)")
      .bind(crypto.randomUUID(), sub.merchant_id, chargeId, JSON.stringify({ subscriptionId: sub.id, renewalId, adapter: "simulated_pirc2", usdAmount: sub.usd_amount, piAmount }), now),
  ]);

  const chargeRow = await env.DB.prepare("SELECT * FROM charges WHERE id = ?").bind(chargeId).first();
  try { if (chargeRow) await enqueueWorkerWebhook(env, sub.merchant_id, chargeRow, "charge.completed"); } catch {}
  await dispatchWorkerMerchantAlert(env, sub.merchant_id, {
    eventType: "subscription.renewed",
    title: "Subscription renewed: " + sub.plan_name,
    message: sub.customer_handle + " renewed via Simulated PiRC2 adapter.",
    usdAmount: Number(sub.usd_amount),
    piAmount,
    chargeId,
    customerHandle: sub.customer_handle,
    mode: "test",
  });

  return {
    renewalId, subscriptionId: sub.id, chargeId, invoiceId,
    usdAmount: sub.usd_amount, piAmount, piUsdRate: price.piUsdRate,
    adapter: "simulated_pirc2", isSimulated: true, txRef, nextBillingAt,
    receiptUrl: "/receipt/" + chargeId,
  };
}

async function executeWorkerRenewal(env, sub) {
  if (sub.adapter === "live_pirc2") return LivePiRC2WorkerRenewalHook.executeRenewal(env, sub);
  return executeWorkerSimulatedRenewal(env, sub);
}

// ── Pi Payments: incomplete payments + Pro upgrade confirmation ──────────────
async function ensureProUpgradeTables(env) {
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS pro_upgrades (id TEXT PRIMARY KEY, pi_uid TEXT NOT NULL, merchant_id TEXT, pi_payment_id TEXT NOT NULL UNIQUE, quote_id TEXT, pi_amount REAL NOT NULL, txid TEXT, status TEXT NOT NULL DEFAULT 'approved', created_at INTEGER NOT NULL, completed_at INTEGER)"
  ).run();
}

function piApiConfigured(env) {
  return Boolean((env.PI_API_KEY || "").trim());
}

function piApiUnconfiguredJson(extra = {}) {
  return json({
    ok: false,
    configured: false,
    code: "PI_API_UNCONFIGURED",
    message: "Pi Network API key (PI_API_KEY) is not configured on this server yet. Nothing was changed; the payment stays pending until the key is added.",
    ...extra,
  }, 200);
}

/**
 * Resolve the requested paid tier from Pi payment metadata and/or the confirm body.
 * Accepts pipeg_pro_upgrade (with plan/targetTier) and pipeg_studio_upgrade.
 */
function workerRequestedUpgradeTier(meta, body) {
  const m = meta && typeof meta === "object" ? meta : {};
  const b = body && typeof body === "object" ? body : {};
  if (m.type === "pipeg_studio_upgrade") return "studio";
  const plan = String(m.plan || m.targetTier || b.plan || b.targetTier || "").toLowerCase();
  return plan === "studio" ? "studio" : "pro";
}

function workerIsUpgradeMetadataType(meta) {
  return Boolean(meta && (meta.type === "pipeg_pro_upgrade" || meta.type === "pipeg_studio_upgrade"));
}

/**
 * Bind the granted tier to the SERVER-LOCKED quote: a $14.99 Pro quote can never grant Studio.
 * Returns { tier } or { error }.
 */
/**
 * The client does not forward quoteId in Pi metadata, so fall back to the merchant's most recent
 * server-locked plan quote whose Pi amount matches what was actually paid.
 */
async function workerFindLockedPlanQuote(env, session, paidPi) {
  if (!session || !session.merchant_id || !Number.isFinite(Number(paidPi)) || Number(paidPi) <= 0) return null;
  try {
    const rows = await env.DB.prepare(
      "SELECT id, usd_amount, pi_amount, merchant_id, created_at FROM quotes WHERE merchant_id = ? AND usd_amount IN (?, ?) ORDER BY created_at DESC LIMIT 50"
    ).bind(session.merchant_id, PRO_PLAN_USD_VALUE, WORKER_STUDIO_PLAN_USD_VALUE).all();
    for (const r of rows.results ?? []) {
      const qp = Number(r.pi_amount);
      if (qp > 0 && Math.abs(qp - Number(paidPi)) <= qp * 0.0001 + 1e-9) return r;
    }
  } catch {}
  return null;
}

async function workerResolveUpgradeTierFromQuote(env, session, quoteId, requestedTier, paidPi) {
  let q = null;
  if (quoteId) {
    try {
      q = await env.DB.prepare("SELECT id, usd_amount, pi_amount, merchant_id FROM quotes WHERE id = ?").bind(quoteId).first();
    } catch { q = null; }
  } else {
    q = await workerFindLockedPlanQuote(env, session, paidPi);
  }
  if (!q) {
    if (requestedTier === "studio") {
      return { error: errJson("TIER_MISMATCH", "Studio upgrades require a server-locked Studio quote matching the Pi amount paid.", 422) };
    }
    return { tier: "pro" };
  }
  if (session && session.merchant_id && q.merchant_id && q.merchant_id !== session.merchant_id) {
    return { error: errJson("PAYMENT_VERIFICATION_FAILED", "This plan quote belongs to another merchant", 403) };
  }
  const usd = Number(q.usd_amount);
  const quoteTier = Math.abs(usd - WORKER_STUDIO_PLAN_USD_VALUE) < 0.005 ? "studio" : Math.abs(usd - PRO_PLAN_USD_VALUE) < 0.005 ? "pro" : null;
  if (!quoteTier) {
    return { error: errJson("TIER_MISMATCH", "The amount paid doesn't match the plan price.", 422) };
  }
  if (requestedTier === "studio" && quoteTier !== "studio") {
    return { error: errJson("TIER_MISMATCH", "The amount paid doesn't match the plan price. A Pro payment cannot claim Studio.", 422) };
  }
  const expectedPi = Number(q.pi_amount);
  if (Number.isFinite(expectedPi) && expectedPi > 0 && Number(paidPi) < expectedPi * 0.9999) {
    return { error: json({ error: { code: "UNDERPAYMENT", message: "Pi Network payment amount (" + paidPi + " Pi) is less than the " + quoteTier + " quote (" + expectedPi + " Pi)", quotedPi: expectedPi, paidPi } }, 422) };
  }
  return { tier: quoteTier };
}

/** Grant Pro or Studio for a 30-day cycle (extends an unexpired paid cycle). */
async function grantWorkerTier(env, session, piPaymentId, quoteId, piAmount, txid, targetTier = "pro") {
  const tier = targetTier === "studio" ? "studio" : "pro";
  const now = Date.now();
  await ensureProUpgradeTables(env);
  await ensureWorkerMerchantVaultColumns(env);
  await env.DB.prepare(
    "INSERT INTO pro_upgrades (id, pi_uid, merchant_id, pi_payment_id, quote_id, pi_amount, txid, status, created_at, completed_at) VALUES (?,?,?,?,?,?,?,'completed',?,?) ON CONFLICT(pi_payment_id) DO UPDATE SET status = 'completed', txid = excluded.txid, completed_at = excluded.completed_at"
  ).bind(crypto.randomUUID(), session.pi_uid, session.merchant_id || null, piPaymentId, quoteId || null, Number(piAmount) || 0, txid || null, now, now).run();
  let tierExpiresAt = now + WORKER_PLAN_CYCLE_MS;
  if (session.merchant_id) {
    const cur = await env.DB.prepare("SELECT tier_expires_at FROM merchants WHERE id = ?").bind(session.merchant_id).first();
    tierExpiresAt = Math.max(Number((cur && cur.tier_expires_at) || 0), now) + 30 * 86400_000;
    await env.DB.prepare("UPDATE merchants SET subscription_tier = ?, rate_limit_tier = ?, tier_expires_at = ?, updated_at = ? WHERE id = ?")
      .bind(tier, tier === "studio" ? "enterprise" : "premium", tierExpiresAt, now, session.merchant_id).run();
  }
  await env.DB.prepare("UPDATE pi_sessions SET tier = ? WHERE pi_uid = ?").bind(tier, session.pi_uid).run();
  return { tier, tierExpiresAt };
}

async function grantWorkerProTier(env, session, piPaymentId, quoteId, piAmount, txid) {
  return grantWorkerTier(env, session, piPaymentId, quoteId, piAmount, txid, "pro");
}

/**
 * POST /v1/payments/incomplete (alias /api/v1/payments/incomplete)
 * Body: { identifier, txid? } or the Pi SDK payment object { identifier, transaction: { txid }, metadata }.
 * Resolves a stuck incomplete Pi payment so Pi SDK can start new payments.
 */
async function handleWorkerIncompletePayment(request, env) {
  const body = await parseBody(request);
  if (!body || typeof body !== "object") return errJson("VALIDATION_ERROR", "JSON body with identifier is required", 400);
  const src = body.payment && typeof body.payment === "object" ? body.payment : body;
  const identifier = String(src.identifier || src.paymentId || src.piPaymentId || "").trim();
  if (!identifier || identifier.length > 200) return errJson("VALIDATION_ERROR", "identifier (Pi payment id) is required", 400);
  let txid = src.txid || src.transaction?.txid || body.txid || null;
  txid = txid ? String(txid).trim() : null;

  // Locate the merchant charge locally first so recovery uses the merchant's own Pi API key.
  let charge = null;
  try {
    charge = await env.DB.prepare("SELECT * FROM charges WHERE pi_payment_id = ? LIMIT 1").bind(identifier).first();
    const bodyChargeId = src.chargeId || body.chargeId || (src.metadata && src.metadata.chargeId) || null;
    if (!charge && bodyChargeId) {
      charge = await env.DB.prepare("SELECT * FROM charges WHERE id = ? LIMIT 1").bind(String(bodyChargeId)).first();
    }
  } catch { charge = null; }

  let __recKey = { apiKey: undefined, isTest: true };
  if (charge) {
    const rk = await workerRequireChargePiApiKey(env, charge.merchant_id, charge.mode);
    if (rk.error) return rk.error;
    __recKey = { apiKey: rk.apiKey, isTest: charge.mode === "test" };
  } else if (!piApiConfigured(env)) {
    return piApiUnconfiguredJson({ identifier, resolved: false });
  }

  const got = await verifyPiNetworkApi(env, "/v2/payments/" + encodeURIComponent(identifier), "GET", undefined, __recKey.apiKey, __recKey.isTest);
  if (got.error) return got.error;
  const payment = got.payment || {};
  const st = payment.status || {};
  const meta = payment.metadata && typeof payment.metadata === "object" ? payment.metadata : {};
  const remoteTxid = payment.transaction?.txid || null;
  if (txid && remoteTxid && txid !== remoteTxid) {
    return errJson("PAYMENT_VERIFICATION_FAILED", "txid does not match Pi Network transaction", 422);
  }
  txid = remoteTxid || txid;

  if (st.cancelled || st.user_cancelled) {
    return json({ ok: true, identifier, resolved: true, status: "cancelled", message: "This Pi payment was cancelled; nothing to complete." });
  }
  if (st.developer_completed) {
    return json({ ok: true, identifier, resolved: true, status: "completed", message: "This Pi payment was already completed." });
  }

  // Match the payment to a PegPay record using server-side data only.
  try {
    if (!charge && meta.chargeId) {
      charge = await env.DB.prepare("SELECT * FROM charges WHERE id = ? LIMIT 1").bind(String(meta.chargeId)).first();
      if (charge) {
        const rk = await workerRequireChargePiApiKey(env, charge.merchant_id, charge.mode);
        if (rk.error) return rk.error;
        __recKey = { apiKey: rk.apiKey, isTest: charge.mode === "test" };
      }
    }
  } catch { /* keep charge as resolved above */ }
  let upgrade = null;
  if (!charge && workerIsUpgradeMetadataType(meta)) {
    try {
      await ensureProUpgradeTables(env);
      upgrade = await env.DB.prepare("SELECT * FROM pro_upgrades WHERE pi_payment_id = ? LIMIT 1").bind(identifier).first();
    } catch { upgrade = null; }
  }

  if (!txid) {
    // Buyer never submitted the blockchain transaction: approve only if it matches a known record.
    if (charge && !st.developer_approved) {
      const topUpApprovalErr = await workerCheckTopUpApprovalAllowed(env, charge);
      if (topUpApprovalErr) return topUpApprovalErr;
    }
    if ((charge || upgrade) && !st.developer_approved) {
      const ap = charge
        ? await verifyPiNetworkApi(env, "/v2/payments/" + encodeURIComponent(identifier) + "/approve", "POST", undefined, __recKey.apiKey, __recKey.isTest)
        : await verifyPiNetworkApi(env, "/v2/payments/" + encodeURIComponent(identifier) + "/approve", "POST");
      if (ap.error) return ap.error;
    }
    return json({ ok: true, identifier, resolved: false, status: "awaiting_transaction", message: "No blockchain transaction yet for this Pi payment; it cannot be completed until the buyer submits it." });
  }

  if (charge) {
    if (charge.status === "completed") {
      // Recorded locally but Pi still lists it as incomplete: finish it on Pi.
      const c = await verifyPiNetworkApi(env, "/v2/payments/" + encodeURIComponent(identifier) + "/complete", "POST", { txid }, __recKey.apiKey, __recKey.isTest);
      if (c.error) return c.error;
      if (workerIsUnreconciledTopUp(charge)) {
        await workerReconcileTopUpCompletion(env, charge, Number(charge.pi_amount_paid ?? payment.amount), Date.now());
      }
      return json({ ok: true, identifier, resolved: true, status: "completed", chargeId: charge.id });
    }
    if (charge.pi_payment_id && charge.pi_payment_id !== identifier) {
      return errJson("PAYMENT_VERIFICATION_FAILED", "Charge is bound to a different Pi payment", 409);
    }
    const verifiedAmount = Number(payment.amount);
    if (!Number.isFinite(verifiedAmount) || workerCheckUnderpayment(charge, verifiedAmount)) {
      return json({ error: { code: "UNDERPAYMENT", message: "Pi Network payment amount is less than quoted amount", quotedPi: charge.pi_amount_quoted, paidPi: verifiedAmount } }, 422);
    }
    if (!st.developer_approved) {
      const ap = await verifyPiNetworkApi(env, "/v2/payments/" + encodeURIComponent(identifier) + "/approve", "POST", undefined, __recKey.apiKey, __recKey.isTest);
      if (ap.error) return ap.error;
    }
    const c = await verifyPiNetworkApi(env, "/v2/payments/" + encodeURIComponent(identifier) + "/complete", "POST", { txid }, __recKey.apiKey, __recKey.isTest);
    if (c.error) return c.error;
    const now = Date.now();
    await env.DB.prepare("UPDATE charges SET status = 'completed', pi_payment_id = ?, pi_amount_paid = ?, entitlement_granted = 1, approved_at = COALESCE(approved_at, ?), completed_at = ? WHERE id = ? AND status IN ('pending','approved')")
      .bind(identifier, verifiedAmount, now, now, charge.id).run();
    let updated = await env.DB.prepare("SELECT * FROM charges WHERE id = ?").bind(charge.id).first();
    if (updated) {
      await workerReconcileTopUpCompletion(env, updated, verifiedAmount, now);
      updated = await env.DB.prepare("SELECT * FROM charges WHERE id = ?").bind(charge.id).first();
    }
    try { await enqueueWorkerWebhook(env, charge.merchant_id, updated, "charge.completed"); } catch {}
    return json({ ok: true, identifier, resolved: true, status: "completed", chargeId: charge.id, receiptUrl: "/receipt/" + charge.id });
  }

  if (upgrade && upgrade.status !== "completed") {
    const c = await verifyPiNetworkApi(env, "/v2/payments/" + encodeURIComponent(identifier) + "/complete", "POST", { txid });
    if (c.error) return c.error;
    const upSession = { pi_uid: upgrade.pi_uid, merchant_id: upgrade.merchant_id };
    const resolvedTier = await workerResolveUpgradeTierFromQuote(env, upSession, upgrade.quote_id || (meta.quoteId ? String(meta.quoteId) : null), workerRequestedUpgradeTier(meta, null), Number(payment.amount));
    if (resolvedTier.error) return resolvedTier.error;
    const granted = await grantWorkerTier(env, upSession, identifier, upgrade.quote_id, upgrade.pi_amount, txid, resolvedTier.tier);
    return json({ ok: true, identifier, resolved: true, status: "completed", kind: granted.tier === "studio" ? "studio_upgrade" : "pro_upgrade", newTier: granted.tier, tierExpiresAt: granted.tierExpiresAt });
  }

  // Unknown payment: do not complete on Pi (would mark an unverified order as delivered).
  return json({ ok: true, identifier, resolved: false, status: "unmatched", message: "This Pi payment does not match a PegPay charge or Pro upgrade on record, so it was not completed automatically." });
}

/**
 * POST /v1/dashboard/upgrade/confirm  Body: { piPaymentId, txid? }
 * Without txid (onReadyForServerApproval): verify + approve on Pi, record pending upgrade.
 * With txid (onReadyForServerCompletion): verify txid + amount, complete on Pi, grant Pro.
 */
async function handleWorkerProUpgradeConfirm(request, env) {
  const auth = await requireSession(request, env);
  if (auth.error) return auth.error;
  const session = auth.session;
  const body = await parseBody(request);
  const piPaymentId = String(body?.piPaymentId || "").trim();
  const txid = body?.txid ? String(body.txid).trim() : null;
  if (!piPaymentId) return errJson("VALIDATION_ERROR", "piPaymentId is required", 422);
  if (piPaymentId.startsWith("mock_")) return errJson("UNAUTHORIZED", "Mock payment confirmation is disabled in production", 401);
  if (!piApiConfigured(env)) {
    return errJson("PI_API_UNCONFIGURED", "Pi Network API key (PI_API_KEY) is not configured on this server; cannot verify Pi payment.", 503);
  }
  await ensureProUpgradeTables(env);

  const existing = await env.DB.prepare("SELECT * FROM pro_upgrades WHERE pi_payment_id = ? LIMIT 1").bind(piPaymentId).first();
  if (existing && existing.pi_uid !== session.pi_uid) return errJson("PAYMENT_VERIFICATION_FAILED", "This Pi payment belongs to another account", 403);
  if (existing && existing.status === "completed") {
    await ensureWorkerMerchantVaultColumns(env);
    const m = session.merchant_id ? await env.DB.prepare("SELECT subscription_tier, tier_expires_at FROM merchants WHERE id = ?").bind(session.merchant_id).first() : null;
    return json({ success: true, newTier: m && m.subscription_tier === "studio" ? "studio" : "pro", tierExpiresAt: m && m.tier_expires_at ? Number(m.tier_expires_at) : null, paymentId: piPaymentId });
  }

  const got = await verifyPiNetworkApi(env, "/v2/payments/" + encodeURIComponent(piPaymentId), "GET");
  if (got.error) return got.error;
  const payment = got.payment || {};
  const meta = payment.metadata && typeof payment.metadata === "object" ? payment.metadata : {};
  if (!workerIsUpgradeMetadataType(meta)) return errJson("PAYMENT_VERIFICATION_FAILED", "This Pi payment is not a PegPay Pro or Studio upgrade", 422);
  if (payment.status?.cancelled || payment.status?.user_cancelled) return errJson("PAYMENT_CANCELLED", "This Pi payment was cancelled. You were not charged.", 409);

  // Amount check against the locked quote (stroops precision, 0.01% tolerance like charges).
  const quoteId = meta.quoteId ? String(meta.quoteId) : null;
  let expectedPi = null;
  if (quoteId) {
    try {
      const q = await env.DB.prepare("SELECT pi_amount, merchant_id FROM quotes WHERE id = ?").bind(quoteId).first();
      if (q) {
        if (session.merchant_id && q.merchant_id && q.merchant_id !== session.merchant_id) return errJson("PAYMENT_VERIFICATION_FAILED", "This Pro quote belongs to another merchant", 403);
        expectedPi = Number(q.pi_amount);
      }
    } catch { expectedPi = null; }
  }
  const paidPi = Number(payment.amount);
  if (!Number.isFinite(paidPi) || paidPi <= 0) return errJson("PAYMENT_VERIFICATION_FAILED", "Pi Network returned no payment amount", 422);
  if (expectedPi !== null && paidPi < expectedPi * 0.9999) {
    return json({ error: { code: "UNDERPAYMENT", message: "Pi Network payment amount (" + paidPi + " Pi) is less than the Pro quote (" + expectedPi + " Pi)", quotedPi: expectedPi, paidPi } }, 422);
  }
  const tierResolution = await workerResolveUpgradeTierFromQuote(env, session, quoteId || (existing && existing.quote_id) || null, workerRequestedUpgradeTier(meta, body), paidPi);
  if (tierResolution.error) return tierResolution.error;
  const targetTier = tierResolution.tier;

  if (!txid) {
    if (!payment.status?.developer_approved) {
      const ap = await verifyPiNetworkApi(env, "/v2/payments/" + encodeURIComponent(piPaymentId) + "/approve", "POST");
      if (ap.error) return ap.error;
    }
    if (!existing) {
      await env.DB.prepare("INSERT INTO pro_upgrades (id, pi_uid, merchant_id, pi_payment_id, quote_id, pi_amount, status, created_at) VALUES (?,?,?,?,?,?,'approved',?)")
        .bind(crypto.randomUUID(), session.pi_uid, session.merchant_id || null, piPaymentId, quoteId, paidPi, Date.now()).run();
    }
    return json({ success: true, approved: true, paymentId: piPaymentId });
  }

  const remoteTxid = payment.transaction?.txid;
  if (!remoteTxid) return errJson("PAYMENT_VERIFICATION_FAILED", "Pi Network has not recorded a blockchain transaction for this payment yet", 422);
  if (remoteTxid !== txid) return errJson("PAYMENT_VERIFICATION_FAILED", "txid does not match Pi Network transaction", 422);
  if (!payment.status?.developer_approved) {
    const ap = await verifyPiNetworkApi(env, "/v2/payments/" + encodeURIComponent(piPaymentId) + "/approve", "POST");
    if (ap.error) return ap.error;
  }
  if (!payment.status?.developer_completed) {
    const c = await verifyPiNetworkApi(env, "/v2/payments/" + encodeURIComponent(piPaymentId) + "/complete", "POST", { txid });
    if (c.error) return c.error;
  }
  const granted = await grantWorkerTier(env, session, piPaymentId, quoteId, paidPi, txid, targetTier);
  return json({ success: true, newTier: granted.tier, tierExpiresAt: granted.tierExpiresAt, paymentId: piPaymentId });
}

export default {
  async scheduled(event, env, ctx) {
    const run = (async () => {
      const webhooks = await retryDueWorkerWebhooks(env);
      let renewals = { due: 0, succeeded: 0 };
      try {
        renewals = await runDueWorkerSubscriptions(env);
      } catch {}
      return { webhooks, renewals };
    })();
    if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(run);
    return run;
  },
  async fetch(request, env, ctx) {
    const response = await this.route(request, env, ctx);
    // Wave 2 P2: Permissions-Policy on every Worker response (including feature-flag routes).
    if (!response || response.status === 101 || response.webSocket) return response;
    const headers = new Headers(response.headers);
    if (!headers.has("Permissions-Policy")) headers.set("Permissions-Policy", PERMISSIONS_POLICY);
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  },
  async route(request, env) {
    const url = new URL(request.url);
    // Wave 1A fail-closed feature flags (/api/features, /api/admin/features). Handled on the raw
    // pathname before the /api/v1 alias rewrite so the canonical /api/features paths match exactly.
    {
      const rawPath = url.pathname;
      if (request.method.toUpperCase() !== "OPTIONS" && (rawPath === "/api/features" || rawPath.startsWith("/api/features/") || rawPath === "/api/admin/features" || rawPath.startsWith("/api/admin/features/"))) {
        const flagRes = await handleFeatureFlagRoutes(request, env, rawPath, request.method.toUpperCase());
        if (flagRes) return flagRes;
      }
    }

    // /api/v1/* is an alias of /v1/* (external clients and SDK docs use both).
    if (url.pathname === "/api/v1" || url.pathname.startsWith("/api/v1/")) {
      url.pathname = url.pathname.slice("/api".length);
    }
    const path = url.pathname;
    const method = request.method.toUpperCase();

    // CORS preflight: always 204, never throws.
    if (method === "OPTIONS") {
      try {
        return new Response(null, { status: 204, headers: buildCorsHeaders(request) });
      } catch {
        return new Response(null, { status: 204, headers: { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS", "Access-Control-Allow-Headers": "Content-Type, Authorization, X-API-Key, Idempotency-Key, X-Payment-Proof, X-Admin-Token" } });
      }
    }

    // PiRC2 Smart-Contract Subscriptions (100% non-custodial, Testnet v1 safe, zero runtime DDL).
    if (path.startsWith("/v1/pirc2/") || path.startsWith("/v1/public/pirc2/")) {
      const pirc2Res = await handlePirc2Routes(request, env, path, method, { json, errJson, parseBody, requireSession });
      if (pirc2Res) return pirc2Res;
    }

    // PegPay M1 offline Paid Receipt routes (keys, signed receipts, reconcile) + offline service worker.
    if (path === "/pegpay-sw.js" || path === "/v1/offline/keys" || path === "/v1/receipts" || path.startsWith("/v1/receipts/")) {
      try {
        const offlineRes = await handleOfflineReceiptRoutes(request, env, path, method, { json, errJson, parseBody, requireSession });
        if (offlineRes) return offlineRes;
      } catch (e) {
        return errJson("OFFLINE_RECEIPT_ERROR", e instanceof Error ? e.message : "Offline receipt error", 500);
      }
    }

    // Real drop-in JS SDK (NEVER text/html!)
    if (method === "GET" && (path === "/sdk/v1/pegpay.js" || path === "/sdk/pegpay.js" || path === "/sdk/v1/pipeg.js" || path === "/sdk/pipeg.js" || path === "/pipeg-embed.js")) {
      return new Response(PIPEG_BROWSER_SDK_JS, {
        status: 200,
        headers: {
          "Content-Type": "application/javascript; charset=utf-8",
          "Cache-Control": "public, max-age=300",
          ...buildCorsHeaders(request),
        },
      });
    }

    if (path.startsWith("/v1/") && !(await checkWorkerRateLimitD1(env, request))) {
      return errJson("RATE_LIMIT_EXCEEDED", "Too many requests. Please slow down.", 429);
    }

    // ── Health ────────────────────────────────────────────────────────────────
    // Pi Developer Portal domain validation key (only when PI_VALIDATION_KEY is configured).
    if ((method === "GET" || method === "HEAD") && path === "/validation-key.txt") {
      const key = typeof env.PI_VALIDATION_KEY === "string" ? env.PI_VALIDATION_KEY.trim() : "";
      if (!key) return new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
      return new Response(method === "HEAD" ? null : key, {
        status: 200,
        headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
      });
    }

    if (method === "GET" && path === "/health") {
      return json({ status: "ok", ts: Date.now() });
    }
    if (method === "GET" && path === "/health/live") {
      return json({ status: "alive", ts: Date.now() });
    }
    if (method === "GET" && path === "/health/ready") {
      let dbStatus = "ok";
      try {
        await env.DB.prepare("SELECT 1 AS ok").first();
      } catch {
        dbStatus = "fail";
      }
      const healthy = dbStatus === "ok";
      return json(
        { status: healthy ? "ready" : "degraded", checks: { db: dbStatus, price_circuit: "CLOSED" } },
        healthy ? 200 : 503
      );
    }

    // ── Legal pages ───────────────────────────────────────────────────────────
    if (method === "GET" && path === "/terms") {
      return html(renderLegalHtml("Terms of Service", TERMS_HTML, "/terms"));
    }
    if (method === "GET" && path === "/privacy") {
      return html(renderLegalHtml("Privacy Policy", PRIVACY_HTML, "/privacy"));
    }

    // ── Public pricing / docs / sandbox checkout preview / refund policy ─────
    if (method === "GET" || method === "HEAD") {
      const pub = normalizePath(path);
      if (pub === "/sitemap.xml") {
        return new Response(method === "HEAD" ? null : renderSitemapXml(), {
          status: 200,
          headers: { "Content-Type": "application/xml; charset=utf-8", "Cache-Control": "public, max-age=300", "X-Content-Type-Options": "nosniff" },
        });
      }
      if (pub === "/pricing") return html(renderPublicShell("Pricing", PRICING_BODY, undefined, "pricing", "/pricing"));
      if (pub === "/docs") return html(renderPublicShell("Docs & Quickstart", DOCS_BODY, undefined, undefined, "/docs"));
      if (pub === "/checkout") {
        const d = parseSandboxPreviewQuery(url.searchParams);
        return html(renderPublicShell("Sandbox Checkout Preview", checkoutPreviewBody(d), "\u2039 Pay " + escapeHtml(d.merchant), "checkout", "/checkout"));
      }
      if (pub === "/refund") return html(renderPublicShell("Refund Policy", REFUND_BODY, undefined, undefined, "/refund"));
      if (path === "/sandbox-preview.js") {
        return new Response(method === "HEAD" ? null : SANDBOX_PREVIEW_JS, {
          status: 200,
          headers: { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "public, max-age=300", "X-Content-Type-Options": "nosniff" },
        });
      }
      if (path === "/docs-dropin.js") {
        return new Response(method === "HEAD" ? null : DOCS_DROPIN_JS, {
          status: 200,
          headers: { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "public, max-age=300", "X-Content-Type-Options": "nosniff" },
        });
      }
      if (path === "/pro-plan-price.js") {
        return new Response(method === "HEAD" ? null : PRO_PLAN_PRICE_JS, {
          status: 200,
          headers: { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "public, max-age=300", "X-Content-Type-Options": "nosniff" },
        });
      }
      // Pi-only auth: no separate login page — send /login and /signup to the Pi sign-in home.
      if (pub === "/login" || pub === "/signup") {
        return new Response(null, { status: 302, headers: { Location: "/", "Cache-Control": "no-cache" } });
      }
    }

    // ── Auth Routes ───────────────────────────────────────────────────────────
    if (method === "POST" && path === "/v1/auth/signin") {
      // Pi Auth is the ONLY sign-in method.
      const body = await parseBody(request);
      const accessToken = String(body?.accessToken ?? "");
      if (!accessToken) {
        return errJson("VALIDATION_ERROR", "accessToken is required", 422);
      }
      if (accessToken.startsWith("mock_")) {
        return errJson(
          "MOCK_AUTH_DISABLED",
          "Mock Pi authentication is disabled in production. Sign in with Pi Auth via the Pi Browser.",
          401
        );
      }
      // Identity comes ONLY from Pi Platform's /v2/me response;
      // browser-supplied uid/username/user fields are ignored.
      const identity = await verifyWithPiPlatformMe(accessToken);
      if (!identity || identity.error) {
        return errJson("INVALID_PI_TOKEN", identity?.error || "Pi identity verification failed", 401);
      }
      const piUid = identity.uid;
      const piUsername = identity.username;

      await ensurePiIdentityTable(env);
      let merchant = null;
      let isNewMerchant = false;
      let issuedKeys = null;

      const linked = await env.DB.prepare(
        "SELECT merchant_id FROM pi_identities WHERE pi_uid = ? LIMIT 1"
      ).bind(piUid).first();
      if (linked) {
        merchant = await env.DB.prepare("SELECT * FROM merchants WHERE id = ? LIMIT 1").bind(linked.merchant_id).first();
      }
      if (!merchant) {
        merchant = await env.DB.prepare(
          "SELECT m.* FROM merchants m LEFT JOIN pi_identities i ON i.merchant_id = m.id WHERE m.pi_payee_username = ? AND i.pi_uid IS NULL ORDER BY m.created_at ASC LIMIT 1"
        ).bind(piUsername).first();
      }
      if (!merchant) {
        const now = Date.now();
        const mid = crypto.randomUUID();
        await env.DB.prepare(
          "INSERT INTO merchants (id, name, pi_payee_username, rate_limit_tier, fee_model, fee_rate, status, created_at, updated_at) VALUES (?, ?, ?, 'standard', 'percentage', 0, 'active', ?, ?)"
        ).bind(mid, `${piUsername}'s PegPay Account`, piUsername, now, now).run();
        issuedKeys = await generateKeyPair(env, mid);
        isNewMerchant = true;
        merchant = await env.DB.prepare("SELECT * FROM merchants WHERE id = ?").bind(mid).first();
      }
      if (merchant.status === "suspended") {
        return errJson("MERCHANT_SUSPENDED", "This merchant account is suspended", 403);
      }
      const nowTs = Date.now();
      await env.DB.prepare(
        "INSERT INTO pi_identities (pi_uid, merchant_id, pi_username, created_at, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(pi_uid) DO UPDATE SET merchant_id = excluded.merchant_id, pi_username = excluded.pi_username, updated_at = excluded.updated_at"
      ).bind(piUid, merchant.id, piUsername, nowTs, nowTs).run();

      // One active session per Pi user
      await env.DB.prepare("DELETE FROM pi_sessions WHERE pi_uid = ?").bind(piUid).run();

      const session = await createSessionRow(env, {
        piUid,
        piUsername,
        merchantId: merchant.id,
        tier: merchant.subscription_tier === "pro" ? "pro" : "free",
      });
      return json({
        sessionToken: session.token,
        token: session.token,
        isNewMerchant,
        session: { id: session.id, piUid, piUsername, tier: session.tier, expiresAt: session.expiresAt },
        merchant: {
          id: merchant.id,
          name: merchant.name,
          piPayeeUsername: merchant.pi_payee_username,
          rateLimitTier: merchant.rate_limit_tier,
          status: merchant.status,
        },
        ...(issuedKeys
          ? { keys: issuedKeys, warning: "Save your secret key (sk_test_...) now — it will not be shown again." }
          : {}),
      }, 200, { "Set-Cookie": sessionCookie(session.token) });
    }

    if (method === "POST" && (path === "/v1/auth/signout" || path === "/v1/auth/logout")) {
      const token = getBearerToken(request) || readSessionCookie(request);
      if (token) {
        await env.DB.prepare("DELETE FROM pi_sessions WHERE token = ?").bind(token).run();
      }
      return json({ success: true }, 200, { "Set-Cookie": clearSessionCookie() });
    }

    // ── Dashboard Quote Preview (server integer stroops, no client float math) ─
    if (method === "GET" && path === "/v1/dashboard/quote-preview") {
      const rawUsd = (url.searchParams.get("usd") || "").trim();
      const usdAmount = Number(rawUsd);
      if (!rawUsd || !isFinite(usdAmount) || usdAmount <= 0 || usdAmount > 1_000_000) {
        return errJson("INVALID_AMOUNT", "Enter a valid amount greater than 0.", 400);
      }
      const p = await getPiUsdPrice(env);
      if (!p) return errJson("PRICE_FEED_UNAVAILABLE", "Live Pi price feed is temporarily unavailable.", 503);
      const base = quoteUsdInPi(usdAmount, p.piUsdRate, 0);
      const protectedDenom = quoteUsdInPi(usdAmount, p.piUsdRate, 0.02);
      const protectionStroops = protectedDenom.stroops > base.stroops ? protectedDenom.stroops - base.stroops : 0n;
      const networkFeeStroops = 100_000n;
      const totalStroops = protectedDenom.stroops;
      return json({
        usdAmount: Math.round(usdAmount * 100) / 100,
        usdCents: Math.round(usdAmount * 100),
        piUsdRate: p.piUsdRate,
        source: p.source,
        isLive: true,
        bufferPercent: 2,
        basePi: base.piAmount,
        baseStroops: base.stroops.toString(),
        protectionPi: Number(protectionStroops) / 10_000_000,
        protectionStroops: protectionStroops.toString(),
        networkFeePi: 0.01,
        networkFeeStroops: networkFeeStroops.toString(),
        totalPi: Number(totalStroops) / 10_000_000,
        totalStroops: totalStroops.toString(),
        lockSeconds: Math.round(QUOTE_TTL_MS / 1000),
      });
    }

    // ── Dashboard Price (public) ──────────────────────────────────────────────
    if (method === "GET" && (path === "/v1/dashboard/price" || path === "/v1/rate")) {
      const p = await getPiUsdPrice(env);
      if (!p) {
        return json({
          priceUsd: null,
          piUsdRate: null,
          isLive: false,
          source: "unavailable",
          fetchedAt: null,
          proPlan: proPlanPayload(null, null),
          examples: null,
        });
      }
      return json({
        priceUsd: p.piUsdRate,
        piUsdRate: p.piUsdRate,
        isLive: Boolean(p.isLive),
        source: p.source,
        fetchedAt: p.fetchedAt,
        proPlan: proPlanPayload(p.piUsdRate, p.source),
        examples: {
          "10 USD in Pi": computePiAmountStroops(10, p.piUsdRate, DEFAULT_BUFFER),
          "1 Pi in USD": round6(p.piUsdRate),
        },
      });
    }

    if (method === "GET" && path === "/v1/pricing") {
      const p = await getPiUsdPrice(env);
      return json({
        platformFeePercent: 0,
        quoteBufferPercent: 2,
        quoteLockSeconds: Math.round(QUOTE_TTL_MS / 1000),
        proPlan: proPlanPayload(p ? p.piUsdRate : null, p ? p.source : null),
        studioPlan: workerStudioPlanPayload(p ? p.piUsdRate : null, p ? p.source : null),
        tiers: WORKER_SAAS_TIERS,
      });
    }

    // ── Authenticated Dashboard Routes ────────────────────────────────────────
    if (method === "GET" && (path === "/v1/dashboard/me" || path === "/v1/auth/me")) {
      const auth = await requireSession(request, env);
      if (auth.error) return auth.error;
      const { session } = auth;
      await ensureWorkerMerchantVaultColumns(env);
      const merchant = session.merchant_id
        ? await env.DB.prepare("SELECT * FROM merchants WHERE id = ?").bind(session.merchant_id).first()
        : null;
      const piApp = session.merchant_id ? await workerGetMerchantPiAppStatus(env, session.merchant_id) : null;
      const eff = workerGetEffectiveTier(merchant?.subscription_tier || session.tier, merchant?.tier_expires_at ? Number(merchant.tier_expires_at) : null);
      const nowD = new Date();
      const mStart = Date.UTC(nowD.getUTCFullYear(), nowD.getUTCMonth(), 1);
      const liveCntRow = session.merchant_id
        ? await env.DB.prepare("SELECT COUNT(*) AS cnt FROM charges WHERE merchant_id = ? AND mode = 'live' AND created_at >= ?").bind(session.merchant_id, mStart).first()
        : null;
      return json({
        piUsername: session.pi_username,
        tier: eff.tier,
        tierExpiresAt: eff.tierExpiresAt,
        daysRemaining: eff.daysRemaining,
        isExpired: eff.isExpired,
        limits: WORKER_TIER_LIMITS[eff.tier],
        liveCheckoutsThisMonth: Number(liveCntRow?.cnt ?? 0),
        branding: {
          logoUrl: merchant?.brand_logo_url || null,
          accentColor: merchant?.brand_accent_color || null,
          thankYou: merchant?.brand_thank_you || null,
        },
        expiresAt: session.expires_at,
        piApp,
        merchant: merchant
          ? {
              id: merchant.id,
              name: merchant.name,
              piPayeeUsername: merchant.pi_payee_username,
              rateLimitTier: merchant.rate_limit_tier,
              subscriptionTier: merchant.subscription_tier,
              status: merchant.status,
            }
          : null,
      });
    }

    if (method === "GET" && path === "/v1/dashboard/overview") {
      const auth = await requireSession(request, env);
      if (auth.error) return auth.error;
      const { session } = auth;
      const mid = session.merchant_id;
      const [merchant, keysCount, prodCount, chargeCount, refundCount, price] = await Promise.all([
        env.DB.prepare("SELECT * FROM merchants WHERE id = ?").bind(mid).first(),
        env.DB.prepare("SELECT COUNT(*) AS c FROM api_keys WHERE merchant_id = ? AND status = 'active'").bind(mid).first(),
        env.DB.prepare("SELECT COUNT(*) AS c FROM products WHERE merchant_id = ? AND active = 1").bind(mid).first(),
        env.DB.prepare("SELECT COUNT(*) AS c FROM charges WHERE merchant_id = ?").bind(mid).first(),
        env.DB.prepare("SELECT COUNT(*) AS c FROM refunds WHERE merchant_id = ?").bind(mid).first(),
        getPiUsdPrice(env),
      ]);
      return json({
        merchant: merchant
          ? {
              id: merchant.id,
              name: merchant.name,
              piPayeeUsername: merchant.pi_payee_username,
              rateLimitTier: merchant.rate_limit_tier,
              subscriptionTier: merchant.subscription_tier,
              status: merchant.status,
            }
          : null,
        tier: session.tier,
        counts: {
          activeKeys: Number(keysCount?.c ?? 0),
          products: Number(prodCount?.c ?? 0),
          charges: Number(chargeCount?.c ?? 0),
          refunds: Number(refundCount?.c ?? 0),
        },
        price,
      });
    }

    if (method === "GET" && path === "/v1/dashboard/keys") {
      const auth = await requireSession(request, env);
      if (auth.error) return auth.error;
      await ensureV3WorkerTables(env);
      const rows = await env.DB.prepare(
        "SELECT id, key_prefix, key_type, label, env, status, created_at, last_used_at, revoked_at FROM api_keys WHERE merchant_id = ? ORDER BY created_at DESC"
      ).bind(auth.session.merchant_id).all();
      return json({ keys: rows.results ?? [] });
    }

    if (method === "POST" && path === "/v1/dashboard/keys") {
      const auth = await requireSession(request, env);
      if (auth.error) return auth.error;
      const body = (await parseBody(request)) || {};
      if (body.env && body.env !== "test" && body.env !== "live") {
        return errJson("INVALID_ENV", "env must be 'test' or 'live'", 400);
      }
      const envScope = body.env === "live" ? "live" : "test";
      const rawType = String(body.keyType || "pair").toLowerCase();
      if (rawType === "publishable" || rawType === "public" || rawType === "secret") {
        const key = await createScopedWorkerKey(env, auth.session.merchant_id, {
          label: body.label,
          envScope,
          keyType: rawType === "secret" ? "secret" : "public",
        });
        return json({ key, warning: "Copy this key now — it is hashed with SHA-256 and will never be shown again." }, 201);
      }
      // Non-destructive pair creation (NEVER revokes existing keys!)
      const pub = await createScopedWorkerKey(env, auth.session.merchant_id, {
        label: body.label ? `${body.label} (Publishable)` : undefined,
        envScope,
        keyType: "public",
      });
      const sec = await createScopedWorkerKey(env, auth.session.merchant_id, {
        label: body.label ? `${body.label} (Secret)` : undefined,
        envScope,
        keyType: "secret",
      });
      return json(
        {
          keys: { publicKey: pub.rawKey, secretKey: sec.rawKey, publicKeyId: pub.id, secretKeyId: sec.id, env: envScope, label: body.label || null },
          warning: "Save your new secret key now — it will not be shown again.",
        },
        201
      );
    }

    const rotKeyMatch = path.match(/^\/v1\/dashboard\/keys\/([^/]+)\/rotate$/);
    if (method === "POST" && rotKeyMatch) {
      const auth = await requireSession(request, env);
      if (auth.error) return auth.error;
      await ensureV3WorkerTables(env);
      const existing = await env.DB.prepare("SELECT * FROM api_keys WHERE id = ? AND merchant_id = ? LIMIT 1").bind(rotKeyMatch[1], auth.session.merchant_id).first();
      if (!existing) return errJson("NOT_FOUND", "Key not found", 404);
      await env.DB.prepare("UPDATE api_keys SET status = 'revoked', revoked_at = ? WHERE id = ?").bind(Date.now(), existing.id).run();
      const key = await createScopedWorkerKey(env, auth.session.merchant_id, {
        label: existing.label,
        envScope: existing.env === "live" ? "live" : "test",
        keyType: existing.key_type === "secret" ? "secret" : "public",
      });
      return json({ key: { ...key, rotatedFromId: existing.id }, rotatedFromId: existing.id, warning: "Old key revoked. Copy this replacement key now." }, 201);
    }

    const delKeyMatch = path.match(/^\/v1\/dashboard\/keys\/([^/]+)$/);
    if (method === "DELETE" && delKeyMatch) {
      const auth = await requireSession(request, env);
      if (auth.error) return auth.error;
      const keyId = delKeyMatch[1];
      const existing = await env.DB.prepare(
        "SELECT id FROM api_keys WHERE id = ? AND merchant_id = ?"
      ).bind(keyId, auth.session.merchant_id).first();
      if (!existing) return errJson("KEY_NOT_FOUND", "API key not found", 404);
      await env.DB.prepare(
        "UPDATE api_keys SET status = 'revoked', revoked_at = ? WHERE id = ?"
      ).bind(Date.now(), keyId).run();
      return json({ success: true });
    }

    if (method === "GET" && path === "/v1/dashboard/usage") {
      const auth = await requireSession(request, env);
      if (auth.error) return auth.error;
      const mid = auth.session.merchant_id;
      const agg = await env.DB.prepare(
        "SELECT COUNT(*) AS charge_count, COALESCE(SUM(usd_amount), 0) AS volume_usd, COALESCE(SUM(COALESCE(pi_amount_paid, pi_amount_quoted)), 0) AS volume_pi FROM charges WHERE merchant_id = ? AND status IN ('completed', 'partially_refunded', 'refunded')"
      ).bind(mid).first();
      const now = new Date();
      const cycleStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
      const cycleEnd = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1) - 1;
      const volUsd = round2(Number(agg?.volume_usd ?? 0));
      const isPro = auth.session.tier === "pro";
      return json({
        usage: {
          chargeCount: Number(agg?.charge_count ?? 0),
          volumeUsd: volUsd,
          volumePi: round6(Number(agg?.volume_pi ?? 0)),
          feeUsd: 0,
          cycleStart,
          cycleEnd,
        },
        sessionTier: auth.session.tier,
        tierLimits: isPro
          ? { rpm: 300, webhooks: true, priceLockTtl: true }
          : { rpm: 60, webhooks: false, priceLockTtl: false },
      });
    }

    if (method === "POST" && path === "/v1/payments/incomplete") {
      try {
        return await handleWorkerIncompletePayment(request, env);
      } catch (e) {
        return errJson("INCOMPLETE_PAYMENT_ERROR", e instanceof Error ? e.message : "Could not resolve incomplete payment", 500);
      }
    }

    if (method === "POST" && path === "/v1/dashboard/upgrade/confirm") {
      return handleWorkerProUpgradeConfirm(request, env);
    }

    if (method === "POST" && path === "/v1/dashboard/upgrade") {
      const auth = await requireSession(request, env);
      if (auth.error) return auth.error;
      const body = (await parseBody(request)) || {};
      const requestedPlan = body.plan === "studio" ? "studio" : "pro";
      const isRenew = Boolean(body.renew);
      const { effective } = await workerGetMerchantBrandingIfEntitled(env, auth.session.merchant_id);
      if (!isRenew && effective.tier === requestedPlan && !effective.isExpired) {
        return json({ success: false, message: "Already on " + (requestedPlan === "studio" ? "Studio" : "Pro") + " tier" });
      }
      const p = await getPiUsdPrice(env);
      if (!p) return errJson("PRICE_FEED_UNAVAILABLE", "Live Pi price feeds are currently unavailable.", 503);
      const planUsd = requestedPlan === "studio" ? WORKER_STUDIO_PLAN_USD_VALUE : PRO_PLAN_USD_VALUE;
      const planLabel = requestedPlan === "studio" ? "Studio" : "Pro";
      const quoted = quoteUsdInPi(planUsd, p.piUsdRate, 0);
      const now = Date.now();
      const quoteId = crypto.randomUUID();
      let quoteSaved = false;
      if (auth.session.merchant_id) {
        try {
          await env.DB.prepare(
            "INSERT INTO quotes (id, merchant_id, product_id, usd_amount, pi_amount, pi_usd_rate, buffer, source, status, expires_at, created_at) VALUES (?,?,?,?,?,?,?,?,'pending',?,?)"
          ).bind(quoteId, auth.session.merchant_id, null, planUsd, quoted.piAmount, p.piUsdRate, 0, p.source, now + QUOTE_TTL_MS, now).run();
          quoteSaved = true;
        } catch { /* best-effort */ }
      }
      const stroops = quoted.stroops.toString();
      const quote = {
        id: quoteSaved ? quoteId : null,
        plan: requestedPlan,
        piAmount: quoted.piAmount,
        stroops,
        currency: "PI",
        usdValue: planUsd,
        buffer: 0,
        piUsdRate: p.piUsdRate,
        expiresAt: now + QUOTE_TTL_MS,
      };
      return json({
        success: false,
        mock: false,
        plan: requestedPlan,
        message: "Live Pi Network SDK checkout is required to complete " + planLabel + " upgrades in production.",
        piAmount: quoted.piAmount,
        stroops,
        currency: "PI",
        usdValue: planUsd,
        usdAmount: planUsd,
        quote,
        paymentDescriptor: {
          amount: quoted.piAmount,
          memo: "PegPay " + planLabel + " subscription (30 days)",
          metadata: { type: "pipeg_pro_upgrade", plan: requestedPlan, currency: "PI", quoteId: quote.id },
        },
      });
    }

    if (method === "GET" && path === "/v1/dashboard/products") {
      const auth = await requireSession(request, env);
      if (auth.error) return auth.error;
      const rows = await env.DB.prepare(
        "SELECT id, ref, name, description, usd_amount, active, created_at, updated_at FROM products WHERE merchant_id = ? ORDER BY created_at DESC"
      ).bind(auth.session.merchant_id).all();
      return json({
        products: (rows.results ?? []).map((r) => ({
          id: r.id,
          ref: r.ref,
          name: r.name,
          description: r.description,
          usdAmount: r.usd_amount,
          active: Boolean(r.active),
          createdAt: r.created_at,
          updatedAt: r.updated_at,
        })),
      });
    }

    if (method === "POST" && path === "/v1/dashboard/products") {
      const auth = await requireSession(request, env);
      if (auth.error) return auth.error;
      const body = await parseBody(request);
      if (!body) return errJson("INVALID_JSON", "Invalid JSON body", 400);
      const ref = String(body.ref ?? "").trim();
      const name = String(body.name ?? "").trim();
      const description = body.description ? String(body.description) : null;
      const usdAmount = Number(body.usdAmount);
      if (!ref || !name || !Number.isFinite(usdAmount) || usdAmount <= 0) {
        return errJson("VALIDATION_ERROR", "ref, name, and positive usdAmount are required", 422);
      }
      const now = Date.now();
      const id = crypto.randomUUID();
      try {
        await env.DB.prepare(
          "INSERT INTO products (id, merchant_id, ref, name, description, usd_amount, active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)"
        ).bind(id, auth.session.merchant_id, ref, name, description, usdAmount, now, now).run();
      } catch {
        return errJson("PRODUCT_EXISTS", "A product with this ref already exists", 409);
      }
      return json({ product: { id, ref, name, description, usdAmount, active: true, createdAt: now, updatedAt: now } }, 201);
    }

    if (method === "GET" && path === "/v1/dashboard/charges") {
      const auth = await requireSession(request, env);
      if (auth.error) return auth.error;
      const rows = await env.DB.prepare(
        `SELECT c.*, COALESCE((SELECT SUM(r.usd_amount) FROM refunds r WHERE r.charge_id = c.id AND r.status IN ('recorded', 'completed')), 0) AS refunded_usd
         FROM charges c WHERE c.merchant_id = ? ORDER BY c.created_at DESC LIMIT 100`
      ).bind(auth.session.merchant_id).all();
      return json({
        charges: (rows.results ?? []).map((r) => serializeCharge(r, Number(r.refunded_usd ?? 0))),
      });
    }

    if (method === "POST" && path === "/v1/dashboard/charges") {
      const auth = await requireSession(request, env);
      if (auth.error) return auth.error;
      const body = await parseBody(request);
      const usdAmount = round2(Number(body?.usdAmount ?? 25));
      if (!Number.isFinite(usdAmount) || usdAmount <= 0) {
        return errJson("VALIDATION_ERROR", "usdAmount must be positive", 422);
      }
      const productRef = body?.productRef ? String(body.productRef) : "demo-item";
      const price = await getPiUsdPrice(env);
      if (!price) {
        return errJson("PRICE_FEED_UNAVAILABLE", "Live Pi price feeds are currently unavailable. Refusing to quote.", 503);
      }
      const piAmount = computePiAmountStroops(usdAmount, price.piUsdRate, DEFAULT_BUFFER);
      const now = Date.now();
      const quoteId = crypto.randomUUID();
      const chargeId = crypto.randomUUID();
      const piPaymentId = "pi_demo_" + randomHex(8);
      const demoMeta = JSON.stringify({ is_demo: true, payment_source: "dashboard_demo" });

      await env.DB.batch([
        env.DB.prepare(
          "INSERT INTO quotes (id, merchant_id, usd_amount, pi_amount, pi_usd_rate, buffer, source, status, expires_at, created_at, consumed_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'consumed', ?, ?, ?)"
        ).bind(quoteId, auth.session.merchant_id, usdAmount, piAmount, price.piUsdRate, DEFAULT_BUFFER, price.source, now + QUOTE_TTL_MS, now, now),
        env.DB.prepare(
          "INSERT INTO charges (id, merchant_id, quote_id, idempotency_key, pi_payment_id, product_ref, usd_amount, pi_amount_quoted, pi_amount_paid, pi_usd_rate, status, metadata, entitlement_granted, created_at, approved_at, completed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'completed', ?, 1, ?, ?, ?)"
        ).bind(chargeId, auth.session.merchant_id, quoteId, "demo_" + randomHex(12), piPaymentId, productRef, usdAmount, piAmount, piAmount, price.piUsdRate, demoMeta, now, now, now),
      ]);

      const row = await env.DB.prepare("SELECT * FROM charges WHERE id = ?").bind(chargeId).first();
      if (row && row.status === "completed") {
        await dispatchWorkerChargeCompletedAlert(env, auth.session.merchant_id, row, "Payment completed", "Dashboard demo charge settled.");
      }
      return json({ charge: serializeCharge(row, 0), is_demo: true, payment_source: "dashboard_demo" }, 201);
    }

    const dashRefundMatch = path.match(/^\/v1\/dashboard\/charges\/([^/]+)\/refund$/);
    if (method === "POST" && dashRefundMatch) {
      const auth = await requireSession(request, env);
      if (auth.error) return auth.error;
      const body = await parseBody(request);
      if (body === null) return errJson("INVALID_JSON", "Invalid JSON body", 400);
      const refundValidation = validateRefundBody(body);
      if (refundValidation) return refundValidation;
      const res = await processRefund(env, auth.session.merchant_id, dashRefundMatch[1], {
        usdAmount: body.usdAmount,
        reason: body.reason,
      });
      if (res.error) return res.error;
      return json(res, 201);
    }

    if (method === "GET" && path === "/v1/dashboard/refunds") {
      const auth = await requireSession(request, env);
      if (auth.error) return auth.error;
      const rows = await env.DB.prepare(
        "SELECT * FROM refunds WHERE merchant_id = ? ORDER BY created_at DESC LIMIT 100"
      ).bind(auth.session.merchant_id).all();
      return json({ refunds: (rows.results ?? []).map(serializeRefund) });
    }

    if (method === "POST" && path === "/v1/dev/seed") {
      return errJson(
        "DEV_SEED_DISABLED",
        "Dev seed endpoint is disabled in production. Sign in with Pi Auth to create your merchant account and API keys.",
        403
      );
    }

    // ── Merchant API Key Routes ───────────────────────────────────────────────
    if (method === "GET" && path === "/v1/catalog") {
      const auth = await requireMerchantApiKey(request, env);
      if (auth.error) return auth.error;
      const rows = await env.DB.prepare(
        "SELECT * FROM products WHERE merchant_id = ? AND active = 1 ORDER BY created_at DESC"
      ).bind(auth.merchant.id).all();
      const price = await getPiUsdPrice(env);
      if (!price) {
        return json({
          merchantId: auth.merchant.id,
          piUsdRate: null,
          source: "unavailable",
          fetchedAt: null,
          products: (rows.results ?? []).map((p) => ({
            ref: p.ref,
            name: p.name,
            description: p.description,
            usdAmount: p.usd_amount,
            piAmount: null,
            piUsdRate: null,
          })),
          priceAvailable: false,
        });
      }
      const buffer = auth.merchant.buffer_override ?? DEFAULT_BUFFER;
      return json({
        merchantId: auth.merchant.id,
        piUsdRate: price.piUsdRate,
        source: price.source,
        fetchedAt: price.fetchedAt,
        products: (rows.results ?? []).map((p) => ({
          ref: p.ref,
          name: p.name,
          description: p.description,
          usdAmount: p.usd_amount,
          piAmount: computePiAmountStroops(p.usd_amount, price.piUsdRate, buffer),
          piUsdRate: price.piUsdRate,
        })),
        priceAvailable: true,
      });
    }

    if (method === "POST" && path === "/v1/quotes") {
      const auth = await requireMerchantApiKey(request, env);
      if (auth.error) return auth.error;
      const body = await parseBody(request);
      if (!body) return errJson("INVALID_JSON", "Invalid JSON body", 400);

      const quoteKey = request.headers.get("Idempotency-Key");
      let fingerprint = "";
      const quoteEndpoint = "POST:/v1/quotes";
      const quoteMerchant = auth.merchant.id;
      const recordId = () => encodeIdempotencyRecordId(crypto.randomUUID(), fingerprint);
      const findQuoteRecord = () => env.DB.prepare(
        "SELECT * FROM idempotency_records WHERE merchant_id = ? AND idempotency_key = ? AND endpoint = ?"
      ).bind(quoteMerchant, quoteKey, quoteEndpoint).first();
      const replayQuote = (record) => {
        const storedFingerprint = parseIdempotencyRecordId(String(record.id)).fingerprint;
        if (storedFingerprint && storedFingerprint !== fingerprint) {
          return errJson("IDEMPOTENCY_CONFLICT", "Idempotency key already used with a different request body", 422);
        }
        const data = JSON.parse(record.response_body);
        const headers = { "X-Idempotent-Replay": "true" };
        if (record.response_status >= 200 && record.response_status < 300 && data && typeof data === "object" &&
            ("usdAmount" in data || "piUsdRate" in data)) {
          Object.assign(headers, QUOTE_DEPRECATION_HEADERS);
        }
        return json(data, record.response_status, headers);
      };
      let reservationId = null;
      let leaseTime = 0;
      const quoteInProgress = () => json(
        { error: { code: "IDEMPOTENCY_IN_PROGRESS", message: "A request with this Idempotency-Key is still in progress. Retry the request." } },
        503,
        { "Retry-After": "1" },
      );
      if (quoteKey) {
        if (!/^[\x21-\x7e]{1,128}$/.test(quoteKey)) {
          return errJson("INVALID_IDEMPOTENCY_KEY", "Idempotency-Key must be 1–128 printable ASCII characters", 422);
        }
        fingerprint = await quoteRequestFingerprint(body);
        // Eight reads at most: the initial read plus seven retries.
        const backoff = [250, 500, 1000, 1000, 1000, 1000, 1000];
        for (let attempt = 0; ; attempt++) {
          const existing = await findQuoteRecord();
          const now = Date.now();
          if (!existing) {
            const id = recordId();
            const result = await env.DB.prepare(
              "INSERT OR IGNORE INTO idempotency_records (id, merchant_id, idempotency_key, endpoint, response_status, response_body, created_at) VALUES (?, ?, ?, ?, 0, '', ?)"
            ).bind(id, quoteMerchant, quoteKey, quoteEndpoint, now).run();
            if (result.meta?.changes === 1) {
              reservationId = id;
              leaseTime = now;
              break;
            }
          } else {
            const storedFingerprint = parseIdempotencyRecordId(String(existing.id)).fingerprint;
            if ((storedFingerprint && storedFingerprint !== fingerprint) || existing.response_status !== 0) {
              return replayQuote(existing);
            }
            if (now - existing.created_at > 30000) {
              const result = await env.DB.prepare(
                "UPDATE idempotency_records SET created_at = ? WHERE id = ? AND response_status = 0 AND created_at = ?"
              ).bind(now, existing.id, existing.created_at).run();
              if (result.meta?.changes === 1) {
                reservationId = existing.id;
                leaseTime = now;
                break;
              }
            }
          }
          if (attempt >= backoff.length) return quoteInProgress();
          await new Promise((resolve) => setTimeout(resolve, backoff[attempt]));
        }
      }

      let pendingQuote = null;
      const saveQuote = async (values) => {
        if (quoteKey) {
          pendingQuote = values;
          return;
        }
        await env.DB.prepare(
          "INSERT INTO quotes (id, merchant_id, product_id, usd_amount, pi_amount, pi_usd_rate, buffer, source, status, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)"
        ).bind(...values).run();
      };

      const createQuoteResponse = async () => {
        if (body.piAmount !== undefined) {
          const nativePi = body.piAmount;
          if (body.usdAmount !== undefined || body.productRef !== undefined) {
            return errJson("VALIDATION_ERROR", "Provide only one of piAmount, productRef, or usdAmount", 422);
          }
          if (typeof nativePi !== "number" || !Number.isFinite(nativePi) || nativePi <= 0 || nativePi > 1_000_000 ||
              Math.abs(nativePi * 10_000_000 - Math.round(nativePi * 10_000_000)) >= 0.00001) {
            return errJson("VALIDATION_ERROR", "Provide a positive piAmount with at most 7 decimal places", 422);
          }
          const price = await getPiUsdPrice(env);
          if (!price) {
            return errJson("PRICE_FEED_UNAVAILABLE", "Live price feeds are currently unavailable. Refusing to quote.", 503);
          }
          const usdAmount = nativePi * price.piUsdRate;
          const now = Date.now();
          const quoteId = crypto.randomUUID();
          const expiresAt = now + QUOTE_TTL_MS;
          await saveQuote([quoteId, auth.merchant.id, null, usdAmount, nativePi, price.piUsdRate, 0, price.source, expiresAt, now]);
          return json({ quoteId, usdAmount, piAmount: nativePi, piUsdRate: price.piUsdRate, buffer: 0, source: price.source, expiresAt, createdAt: now }, 201, QUOTE_DEPRECATION_HEADERS);
        }


        let usdAmount = body.usdAmount !== undefined ? Number(body.usdAmount) : undefined;
        let productId = null;

        if (body.productRef) {
          const prod = await env.DB.prepare(
            "SELECT * FROM products WHERE merchant_id = ? AND ref = ? AND active = 1 LIMIT 1"
          ).bind(auth.merchant.id, String(body.productRef)).first();
          if (!prod) return errJson("PRODUCT_NOT_FOUND", "Product not found", 404);
          usdAmount = prod.usd_amount;
          productId = prod.id;
        }

        if (!Number.isFinite(usdAmount) || usdAmount <= 0 || usdAmount > 1_000_000) {
          return errJson("VALIDATION_ERROR", "Provide a valid productRef or positive usdAmount", 422);
        }

        const price = await getPiUsdPrice(env);
        if (!price) {
          return errJson("PRICE_FEED_UNAVAILABLE", "Live Pi price feeds are currently unavailable. Refusing to quote.", 503);
        }
        const buffer = auth.merchant.buffer_override ?? DEFAULT_BUFFER;
        const piAmount = computePiAmountStroops(usdAmount, price.piUsdRate, buffer);
        const now = Date.now();
        const quoteId = crypto.randomUUID();
        const expiresAt = now + QUOTE_TTL_MS;

        await saveQuote([quoteId, auth.merchant.id, productId, usdAmount, piAmount, price.piUsdRate, buffer, price.source, expiresAt, now]);

        return json(
          {
            quoteId,
            usdAmount,
            piAmount,
            piUsdRate: price.piUsdRate,
            buffer,
            source: price.source,
            expiresAt,
            createdAt: now,
          },
          201,
          QUOTE_DEPRECATION_HEADERS
        );
      };
      let quoteResponse;
      try {
        quoteResponse = await createQuoteResponse();
      } catch (err) {
        if (quoteKey) {
          try {
            await env.DB.prepare(
              "DELETE FROM idempotency_records WHERE id = ? AND response_status = 0 AND created_at = ?"
            ).bind(reservationId, leaseTime).run();
          } catch {
            // A stale reservation can be reclaimed by a later request.
          }
        }
        throw err;
      }
      if (!quoteKey) return quoteResponse;

      const releaseQuote = () => env.DB.prepare(
        "DELETE FROM idempotency_records WHERE id = ? AND response_status = 0 AND created_at = ?"
      ).bind(reservationId, leaseTime).run();

      if (quoteResponse.status >= 500) {
        await releaseQuote();
        return quoteResponse;
      }

      const statements = [];
      if (pendingQuote) {
        statements.push(env.DB.prepare(
          "INSERT INTO quotes (id, merchant_id, product_id, usd_amount, pi_amount, pi_usd_rate, buffer, source, status, expires_at, created_at) SELECT ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ? WHERE EXISTS (SELECT 1 FROM idempotency_records WHERE id = ? AND response_status = 0 AND created_at = ?)"
        ).bind(...pendingQuote, reservationId, leaseTime));
      }
      statements.push(env.DB.prepare(
        "UPDATE idempotency_records SET response_status = ?, response_body = ? WHERE id = ? AND response_status = 0 AND created_at = ?"
      ).bind(quoteResponse.status, await quoteResponse.clone().text(), reservationId, leaseTime));

      let results;
      try {
        // D1 batches are transactional: only the current owner creates a quote.
        results = await env.DB.batch(statements);
      } catch (err) {
        try { await releaseQuote(); } catch { /* Retry can reclaim a stale reservation. */ }
        throw err;
      }
      if (results[results.length - 1]?.meta?.changes === 1) return quoteResponse;

      const saved = await findQuoteRecord();
      if (saved) {
        const storedFingerprint = parseIdempotencyRecordId(String(saved.id)).fingerprint;
        if ((storedFingerprint && storedFingerprint !== fingerprint) || saved.response_status !== 0) {
          return replayQuote(saved);
        }
      }
      return quoteInProgress();
    }

    if (method === "POST" && path === "/v1/charges") {
      const auth = await requireMerchantApiKey(request, env);
      if (auth.error) return auth.error;
      const idempotencyKey = request.headers.get("Idempotency-Key");
      if (!idempotencyKey || !/^[\x21-\x7e]{1,128}$/.test(idempotencyKey)) {
        return errJson("MISSING_IDEMPOTENCY_KEY", "Idempotency-Key header is required (1-128 printable ASCII chars)", 422);
      }

      const existing = await env.DB.prepare(
        "SELECT * FROM charges WHERE merchant_id = ? AND idempotency_key = ? LIMIT 1"
      ).bind(auth.merchant.id, idempotencyKey).first();

      const body = await parseBody(request);
      if (!body || !body.quoteId) {
        return errJson("VALIDATION_ERROR", "quoteId is required", 422);
      }

      if (existing) {
        if (String(existing.quote_id) === String(body.quoteId)) {
          return json(serializeCharge(existing, 0), 200);
        }
        return errJson(
          "IDEMPOTENCY_CONFLICT",
          `Charge already exists: ${existing.id}`,
          409,
          { existingChargeId: existing.id }
        );
      }

      const quote = await env.DB.prepare(
        "SELECT * FROM quotes WHERE id = ? AND merchant_id = ? LIMIT 1"
      ).bind(String(body.quoteId), auth.merchant.id).first();
      if (!quote) return errJson("QUOTE_NOT_FOUND", "Quote not found", 404);
      if (quote.status !== "pending") return errJson("QUOTE_ALREADY_USED", "Quote has already been consumed or expired", 409);
      if (quote.expires_at < Date.now()) {
        await env.DB.prepare("UPDATE quotes SET status = 'expired' WHERE id = ?").bind(quote.id).run();
        return errJson("QUOTE_EXPIRED", "Quote has expired", 409);
      }

      const chargeKeyMode = auth.apiKey?.env === "live" || String(auth.apiKey?.key_prefix || "").startsWith("sk_live_") ? "live" : "test";
      {
        const limitErr = await workerCheckLiveCheckoutLimit(env, auth.merchant.id, chargeKeyMode);
        if (limitErr) return limitErr;
      }

      const now = Date.now();
      const chargeId = crypto.randomUUID();
      const lockRes = await env.DB.prepare(
        "UPDATE quotes SET status = 'consumed', consumed_at = ? WHERE id = ? AND status = 'pending'"
      ).bind(now, quote.id).run();
      if ((lockRes?.meta?.changes ?? 0) !== 1) {
        return errJson("QUOTE_ALREADY_USED", "Quote has already been consumed by a concurrent request", 409);
      }
      await env.DB.prepare(
        "INSERT INTO charges (id, merchant_id, quote_id, idempotency_key, product_id, product_ref, usd_amount, pi_amount_quoted, pi_usd_rate, status, metadata, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)"
      ).bind(
        chargeId,
        auth.merchant.id,
        quote.id,
        idempotencyKey,
        quote.product_id,
        body.productRef ? String(body.productRef) : null,
        centsToUsd(usdToCents(quote.usd_amount)),
        stroopsToPi(piToStroops(quote.pi_amount)),
        quote.pi_usd_rate,
        body.metadata ? JSON.stringify(body.metadata) : null,
        now
      ).run();

      // Test/live isolation: mode comes from the API key (sk_test_/sk_live_), never from the client.
      const keyMode = auth.apiKey?.env === "live" || String(auth.apiKey?.key_prefix || "").startsWith("sk_live_") ? "live" : "test";
      try { await env.DB.prepare("UPDATE charges SET mode = ? WHERE id = ?").bind(keyMode, chargeId).run(); } catch {}

      const row = await env.DB.prepare("SELECT * FROM charges WHERE id = ?").bind(chargeId).first();
      return json(serializeCharge(row, 0), 201);
    }

    if (method === "GET" && path === "/v1/charges") {
      const auth = await requireMerchantApiKey(request, env, { requireSecret: true });
      if (auth.error) return auth.error;
      const rows = await env.DB.prepare(
        `SELECT c.*, COALESCE((SELECT SUM(r.usd_amount) FROM refunds r WHERE r.charge_id = c.id AND r.status IN ('recorded', 'completed')), 0) AS refunded_usd
         FROM charges c WHERE c.merchant_id = ? ORDER BY c.created_at DESC LIMIT 100`
      ).bind(auth.merchant.id).all();
      return json({
        charges: (rows.results ?? []).map((r) => serializeCharge(r, Number(r.refunded_usd ?? 0))),
      });
    }

    const approveMatch = path.match(/^\/v1\/charges\/([^/]+)\/approve$/);
    if (method === "POST" && approveMatch) {
      const auth = await requireMerchantApiKey(request, env, { requireSecret: true });
      if (auth.error) return auth.error;
      const body = await parseBody(request);
      if (!body?.piPaymentId) return errJson("VALIDATION_ERROR", "piPaymentId is required", 422);
      const charge = await env.DB.prepare(
        "SELECT * FROM charges WHERE id = ? AND merchant_id = ?"
      ).bind(approveMatch[1], auth.merchant.id).first();
      if (!charge) return errJson("CHARGE_NOT_FOUND", "Charge not found", 404);
      if (charge.status !== "pending") return errJson("INVALID_STATE", `Cannot approve charge in status '${charge.status}'`, 409);
      const topUpApprovalErr = await workerCheckTopUpApprovalAllowed(env, charge);
      if (topUpApprovalErr) return topUpApprovalErr;

      // Pre-check amount if supplied in request body
      const suppliedPaidPi = body.paidPiAmount ?? body.paidPi ?? body.amount;
      if (suppliedPaidPi !== undefined) {
        const parsedPaid = Number(suppliedPaidPi);
        if (!Number.isFinite(parsedPaid) || workerCheckUnderpayment(charge, parsedPaid)) {
          return json(
            {
              error: {
                code: "UNDERPAYMENT",
                message: `Paid amount (${parsedPaid} Pi) is less than quoted amount (${charge.pi_amount_quoted} Pi)`,
                quotedPi: charge.pi_amount_quoted,
                paidPi: parsedPaid,
              },
            },
            422
          );
        }
      }

      // Resolve merchant Pi API key (live fails closed with 422 BEFORE any Pi Network API call)
      const __routeKey = await workerRequireChargePiApiKey(env, auth.merchant.id, charge.mode);
      if (__routeKey.error) return __routeKey.error;

      // Verify payment with real Pi Network Platform API (fail closed)
      const piPaymentId = String(body.piPaymentId);
      const getCheck = await verifyPiNetworkApi(env, `/v2/payments/${encodeURIComponent(piPaymentId)}`, "GET", undefined, __routeKey.apiKey, charge.mode === "test");
      if (getCheck.error) return getCheck.error;

      const verifiedAmount = Number(getCheck.payment?.amount);
      if (!Number.isFinite(verifiedAmount) || workerCheckUnderpayment(charge, verifiedAmount)) {
        return json(
          {
            error: {
              code: "UNDERPAYMENT",
              message: `Pi Network payment amount (${verifiedAmount} Pi) is less than quoted amount (${charge.pi_amount_quoted} Pi)`,
              quotedPi: charge.pi_amount_quoted,
              paidPi: verifiedAmount,
            },
          },
          422
        );
      }

      const approveCheck = await verifyPiNetworkApi(env, `/v2/payments/${encodeURIComponent(piPaymentId)}/approve`, "POST", undefined, __routeKey.apiKey, charge.mode === "test");
      if (approveCheck.error) return approveCheck.error;

      const now = Date.now();
      await env.DB.prepare(
        "UPDATE charges SET status = 'approved', pi_payment_id = ?, approved_at = ? WHERE id = ?"
      ).bind(piPaymentId, now, charge.id).run();
      const updated = await env.DB.prepare("SELECT * FROM charges WHERE id = ?").bind(charge.id).first();
      await enqueueWorkerWebhook(env, auth.merchant.id, updated, "charge.completed");
      return json(serializeCharge(updated, 0));
    }

    const completeMatch = path.match(/^\/v1\/charges\/([^/]+)\/complete$/);
    if (method === "POST" && completeMatch) {
      const auth = await requireMerchantApiKey(request, env, { requireSecret: true });
      if (auth.error) return auth.error;
      const body = await parseBody(request);
      const paidPi = Number(body?.paidPiAmount ?? body?.paidPi);
      if (!body?.piPaymentId || !body?.txid || !Number.isFinite(paidPi) || paidPi <= 0) {
        return errJson("VALIDATION_ERROR", "piPaymentId, txid, and positive paidPiAmount (or paidPi) are required", 422);
      }
      const charge = await env.DB.prepare(
        "SELECT * FROM charges WHERE id = ? AND merchant_id = ?"
      ).bind(completeMatch[1], auth.merchant.id).first();
      if (!charge) return errJson("CHARGE_NOT_FOUND", "Charge not found", 404);

      // Strict underpayment check FIRST (exact stroops for fixed-Pi top-ups, 0.01% tolerance otherwise)
      if (workerCheckUnderpayment(charge, paidPi)) {
        return json(
          {
            error: {
              code: "UNDERPAYMENT",
              message: `Paid amount (${paidPi} Pi) is less than quoted amount (${charge.pi_amount_quoted} Pi)`,
              quotedPi: charge.pi_amount_quoted,
              paidPi,
            },
          },
          422
        );
      }

      const piPaymentId = String(body.piPaymentId);
      if (charge.status === "completed" && workerIsUnreconciledTopUp(charge)) {
        if (charge.pi_payment_id && charge.pi_payment_id !== piPaymentId) {
          return errJson("PAYMENT_VERIFICATION_FAILED", "piPaymentId does not match completed payment", 422);
        }
        await workerReconcileTopUpCompletion(env, charge, Number(charge.pi_amount_paid ?? paidPi), Date.now());
        const retried = await env.DB.prepare("SELECT * FROM charges WHERE id = ?").bind(charge.id).first();
        return json(serializeCharge(retried, 0));
      }

      if (charge.status !== "approved") {
        return errJson("INVALID_STATE", `Cannot complete charge in status '${charge.status}' (must be approved via Pi Network first)`, 409);
      }
      const txid = String(body.txid);
      if (charge.pi_payment_id && charge.pi_payment_id !== piPaymentId) {
        return errJson("PAYMENT_VERIFICATION_FAILED", "piPaymentId does not match approved payment", 422);
      }

      // Resolve merchant Pi API key (live fails closed with 422 BEFORE any Pi Network API call)
      const __routeKey = await workerRequireChargePiApiKey(env, auth.merchant.id, charge.mode);
      if (__routeKey.error) return __routeKey.error;

      // Verify payment & txid with real Pi Network Platform API (fail closed)
      const getCheck = await verifyPiNetworkApi(env, `/v2/payments/${encodeURIComponent(piPaymentId)}`, "GET", undefined, __routeKey.apiKey, charge.mode === "test");
      if (getCheck.error) return getCheck.error;

      const verifiedAmount = Number(getCheck.payment?.amount);
      if (!Number.isFinite(verifiedAmount) || workerCheckUnderpayment(charge, verifiedAmount)) {
        return json(
          {
            error: {
              code: "UNDERPAYMENT",
              message: `Pi Network payment amount (${verifiedAmount} Pi) is less than quoted amount (${charge.pi_amount_quoted} Pi)`,
              quotedPi: charge.pi_amount_quoted,
              paidPi: verifiedAmount,
            },
          },
          422
        );
      }

      const remoteTxid = getCheck.payment?.transaction?.txid;
      if (remoteTxid && remoteTxid !== txid) {
        return errJson("PAYMENT_VERIFICATION_FAILED", "txid does not match Pi Network transaction", 422);
      }

      const completeCheck = await verifyPiNetworkApi(
        env,
        `/v2/payments/${encodeURIComponent(piPaymentId)}/complete`,
        "POST",
        { txid },
        __routeKey.apiKey,
        charge.mode === "test"
      );
      if (completeCheck.error) return completeCheck.error;

      const effectivePaidPi = Math.min(paidPi, verifiedAmount);
      const now = Date.now();
      await env.DB.prepare(
        "UPDATE charges SET status = 'completed', pi_payment_id = ?, pi_amount_paid = ?, entitlement_granted = 1, completed_at = ? WHERE id = ?"
      ).bind(piPaymentId, effectivePaidPi, now, charge.id).run();
      let updated = await env.DB.prepare("SELECT * FROM charges WHERE id = ?").bind(charge.id).first();
      if (updated) {
        await workerReconcileTopUpCompletion(env, updated, effectivePaidPi, now);
        updated = await env.DB.prepare("SELECT * FROM charges WHERE id = ?").bind(charge.id).first();
      }
      await enqueueWorkerWebhook(env, auth.merchant.id, updated, "charge.completed");
      await dispatchWorkerChargeCompletedAlert(env, auth.merchant.id, updated, "Payment completed", "Charge " + String(updated?.id ?? "").slice(0, 8) + " settled via Pi Network.");
      return json(serializeCharge(updated, 0));
    }

    const failMatch = path.match(/^\/v1\/charges\/([^/]+)\/fail$/);
    if (method === "POST" && failMatch) {
      const auth = await requireMerchantApiKey(request, env, { requireSecret: true });
      if (auth.error) return auth.error;
      const body = await parseBody(request);
      const charge = await env.DB.prepare(
        "SELECT * FROM charges WHERE id = ? AND merchant_id = ?"
      ).bind(failMatch[1], auth.merchant.id).first();
      if (!charge) return errJson("CHARGE_NOT_FOUND", "Charge not found", 404);
      const now = Date.now();
      await env.DB.prepare(
        "UPDATE charges SET status = 'failed', failure_reason = ?, failed_at = ? WHERE id = ?"
      ).bind(String(body?.reason ?? "Cancelled by merchant"), now, charge.id).run();
      const updated = await env.DB.prepare("SELECT * FROM charges WHERE id = ?").bind(charge.id).first();
      return json(serializeCharge(updated, 0));
    }

    const apiRefundMatch = path.match(/^\/v1\/charges\/([^/]+)\/refund$/);
    if (method === "POST" && apiRefundMatch) {
      const auth = await requireMerchantApiKey(request, env, { requireSecret: true });
      if (auth.error) return auth.error;
      const body = await parseBody(request);
      if (body === null) return errJson("INVALID_JSON", "Invalid JSON body", 400);
      const refundValidation = validateRefundBody(body);
      if (refundValidation) return refundValidation;
      const res = await processRefund(env, auth.merchant.id, apiRefundMatch[1], {
        usdAmount: body.usdAmount,
        reason: body.reason,
      });
      if (res.error) return res.error;
      return json(res, 201);
    }

    const chargeRefundsMatch = path.match(/^\/v1\/charges\/([^/]+)\/refunds$/);
    if (method === "GET" && chargeRefundsMatch) {
      const auth = await requireMerchantApiKey(request, env, { requireSecret: true });
      if (auth.error) return auth.error;
      const charge = await env.DB.prepare(
        "SELECT id FROM charges WHERE id = ? AND merchant_id = ?"
      ).bind(chargeRefundsMatch[1], auth.merchant.id).first();
      if (!charge) return errJson("CHARGE_NOT_FOUND", "Charge not found", 404);
      const rows = await env.DB.prepare(
        "SELECT * FROM refunds WHERE merchant_id = ? AND charge_id = ? ORDER BY created_at DESC"
      ).bind(auth.merchant.id, charge.id).all();
      return json({ refunds: (rows.results ?? []).map(serializeRefund) });
    }

    if (method === "GET" && path === "/v1/refunds") {
      const auth = await requireMerchantApiKey(request, env, { requireSecret: true });
      if (auth.error) return auth.error;
      const rows = await env.DB.prepare(
        "SELECT * FROM refunds WHERE merchant_id = ? ORDER BY created_at DESC LIMIT 100"
      ).bind(auth.merchant.id).all();
      return json({ refunds: (rows.results ?? []).map(serializeRefund) });
    }

    const getChargeMatch = path.match(/^\/v1\/charges\/([^/]+)$/);
    if (method === "GET" && getChargeMatch) {
      const auth = await requireMerchantApiKey(request, env, { requireSecret: true });
      if (auth.error) return auth.error;
      const charge = await env.DB.prepare(
        "SELECT * FROM charges WHERE id = ? AND merchant_id = ?"
      ).bind(getChargeMatch[1], auth.merchant.id).first();
      if (!charge) return errJson("CHARGE_NOT_FOUND", "Charge not found", 404);
      const agg = await env.DB.prepare(
        "SELECT COALESCE(SUM(usd_amount), 0) AS total_refunded FROM refunds WHERE charge_id = ? AND status IN ('recorded', 'completed')"
      ).bind(charge.id).first();
      return json(serializeCharge(charge, Number(agg?.total_refunded ?? 0)));
    }

    // ── PegPay v2 Merchant Features (8 features) ──────────────────────────
    if (path === "/v1/dashboard/checkout-links" && method === "GET") {
      const s = await requireSession(request, env);
      if (s.error) return s.error;
      await ensureV2Tables(env);
      const modeParam = url.searchParams.get("mode");
      const rows = (modeParam === "test" || modeParam === "live")
        ? await env.DB.prepare("SELECT * FROM checkout_links WHERE merchant_id = ? AND mode = ? ORDER BY created_at DESC").bind(s.session.merchant_id, modeParam).all()
        : await env.DB.prepare("SELECT * FROM checkout_links WHERE merchant_id = ? ORDER BY created_at DESC").bind(s.session.merchant_id).all();
      const latestRes = await env.DB.prepare(
        "SELECT c.product_ref, c.status, c.created_at, q.expires_at AS quote_expires_at FROM charges c LEFT JOIN quotes q ON q.id = c.quote_id WHERE c.merchant_id = ? AND c.product_ref LIKE 'checkout:%' ORDER BY c.created_at ASC"
      ).bind(s.session.merchant_id).all();
      const bySlug = new Map();
      for (const c of (latestRes.results || [])) {
        const slug = String(c.product_ref).slice("checkout:".length);
        const prev = bySlug.get(slug) || { count: 0, paid: 0 };
        bySlug.set(slug, { status: workerComputeEffectiveStatus(c.status, c.created_at, c.quote_expires_at), count: prev.count + 1, paid: prev.paid + (c.status === "completed" ? 1 : 0) });
      }
      const withStatus = await Promise.all((rows.results || []).map(async (l) => {
        const st = bySlug.get(l.slug);
        const topUp = await workerResolveFixedPiTopUpForLink(env, l);
        return {
          ...l,
          paymentStatus: st ? st.status : "none",
          paymentCount: st ? st.count : 0,
          paidCount: st ? st.paid : 0,
          ...(topUp ? (topUp.unmatched ? {
            fixedPiTopUp: true,
            topUpUnmatched: true,
          } : {
            fixedPiTopUp: true,
            shortfallStroops: topUp.shortfallStroops.toString(),
            shortfallPi: topUp.piAmountStr,
            originalChargeId: topUp.originalChargeId,
            topUpSettled: topUp.settled,
          }) : {}),
        };
      }));
      return json({ checkoutLinks: withStatus });
    }

    if (path === "/v1/dashboard/checkout-links" && method === "POST") {
      const s = await requireSession(request, env);
      if (s.error) return s.error;
      await ensureV2Tables(env);
      const body = await parseBody(request);
      if (!body || !body.title || typeof body.usdAmount !== "number" || body.usdAmount <= 0) {
        return errJson("VALIDATION_ERROR", "title and positive usdAmount are required", 400);
      }
      const id = crypto.randomUUID();
      const now = Date.now();
      const slug = (body.slug && /^[a-z0-9][a-z0-9-]{1,58}[a-z0-9]$/.test(body.slug))
        ? body.slug
        : String(body.title).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 42) + "-" + id.slice(0, 6);
      const dup = await env.DB.prepare("SELECT id FROM checkout_links WHERE slug = ?").bind(slug).first();
      if (dup) return errJson("SLUG_TAKEN", `Checkout slug "${slug}" is already in use`, 409);
      const merchant = await env.DB.prepare("SELECT name FROM merchants WHERE id = ?").bind(s.session.merchant_id).first();
      try {
        await env.DB.prepare(
          "INSERT INTO checkout_links (id, merchant_id, slug, title, description, display_name, brand_color, product_id, usd_amount, mode, active, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,1,?,?)"
        ).bind(id, s.session.merchant_id, slug, String(body.title).slice(0, 120), body.description || null, body.displayName || merchant?.name || "Merchant", /^#[0-9a-fA-F]{6}$/.test(body.brandColor || "") ? body.brandColor : "#0F6B70", body.productId || null, body.usdAmount, body.mode === "live" ? "live" : "test", now, now).run();
      } catch (err) {
        if (/UNIQUE constraint failed|SQLITE_CONSTRAINT/i.test(String(err?.message || err))) {
          return errJson("SLUG_TAKEN", `Checkout slug "${slug}" is already in use; please retry.`, 409);
        }
        throw err;
      }
      const created = await env.DB.prepare("SELECT * FROM checkout_links WHERE id = ?").bind(id).first();
      return json({ checkoutLink: created, sharePath: `/pay/${slug}` }, 201);
    }

    const delCheckoutMatch = path.match(/^\/v1\/dashboard\/checkout-links\/([^/]+)$/);
    if (delCheckoutMatch && method === "DELETE") {
      const s = await requireSession(request, env);
      if (s.error) return s.error;
      await ensureV2Tables(env);
      const res = await env.DB.prepare("DELETE FROM checkout_links WHERE id = ? AND merchant_id = ?").bind(delCheckoutMatch[1], s.session.merchant_id).run();
      if (!res.meta?.changes) return errJson("NOT_FOUND", "Checkout link not found", 404);
      return json({ deleted: true, id: delCheckoutMatch[1] });
    }

    const topUpLinkMatch = path.match(/^\/v1\/dashboard\/charges\/([^/]+)\/top-up-link$/);
    if (topUpLinkMatch && method === "POST") {
      const s = await requireSession(request, env);
      if (s.error) return s.error;
      await ensureV2Tables(env);
      const chargeId = decodeURIComponent(topUpLinkMatch[1]);
      const charge = await env.DB.prepare(
        "SELECT c.*, cl.title AS link_title FROM charges c LEFT JOIN checkout_links cl ON cl.merchant_id = c.merchant_id AND c.product_ref = 'checkout:' || cl.slug WHERE c.id = ? AND c.merchant_id = ?"
      ).bind(chargeId, s.session.merchant_id).first();
      if (!charge) return errJson("CHARGE_NOT_FOUND", "Charge not found", 404);
      const shortfallStroops = workerComputeShortfallStroops(charge);
      if (shortfallStroops <= 0n) {
        return errJson("ALREADY_SETTLED", "This payment has no remaining Pi shortfall.", 409);
      }
      const shortfallPiStr = workerStroopsToPiString(shortfallStroops);
      const shortfallPiNum = workerStroopsToPiNumber(shortfallStroops);
      const existingTopUp = workerExtractTopUpMeta(charge.metadata);
      const canonicalLinkId = workerTopUpLinkIdForCharge(charge.id);
      let existingLink = null;
      if (existingTopUp?.checkoutLinkId) {
        existingLink = await env.DB.prepare(
          "SELECT * FROM checkout_links WHERE id = ? AND merchant_id = ?"
        ).bind(existingTopUp.checkoutLinkId, s.session.merchant_id).first();
      }
      if (!existingLink) {
        existingLink = await env.DB.prepare(
          "SELECT * FROM checkout_links WHERE id = ? AND merchant_id = ?"
        ).bind(canonicalLinkId, s.session.merchant_id).first();
      }
      if (
        existingLink &&
        Number(existingLink.active) === 1 &&
        existingTopUp &&
        existingTopUp.status === "open" &&
        existingTopUp.shortfallStroops === shortfallStroops.toString()
      ) {
        return json({
          checkoutLink: { ...existingLink, fixedPiTopUp: true, shortfallStroops: shortfallStroops.toString(), shortfallPi: shortfallPiStr, originalChargeId: charge.id },
          sharePath: "/pay/" + existingLink.slug,
          reused: true,
          topUp: { ...existingTopUp, slug: existingLink.slug, sharePath: "/pay/" + existingLink.slug, originalChargeId: charge.id },
        }, 200);
      }
      let slug = existingLink ? existingLink.slug : workerTopUpSlugForCharge(charge.id);
      if (!existingLink) {
        const baseSlug = slug;
        let collision = await env.DB.prepare("SELECT id FROM checkout_links WHERE slug = ?").bind(slug).first();
        for (let attempt = 0; collision && attempt < 5; attempt++) {
          const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 6);
          slug = baseSlug.slice(0, 53) + "-" + suffix;
          collision = await env.DB.prepare("SELECT id FROM checkout_links WHERE slug = ?").bind(slug).first();
        }
        if (collision) {
          return errJson("SLUG_TAKEN", "Could not allocate a unique top-up checkout slug; please retry.", 409);
        }
      }
      const merchant = await env.DB.prepare("SELECT name FROM merchants WHERE id = ?").bind(s.session.merchant_id).first();
      const now = Date.now();
      const itemTitle = workerResolveItemTitle(charge.product_ref, charge.link_title, charge.metadata);
      const title = ("Top-up for " + itemTitle).slice(0, 120);
      const description = "Exact Pi shortfall top-up (" + shortfallPiStr + " Pi) for payment " + String(charge.id).slice(0, 8);
      const refUsd = Math.max(0.01, Math.round(shortfallPiNum * (Number(charge.pi_usd_rate) || 0.05) * 100) / 100);
      const mode = charge.mode === "live" ? "live" : "test";
      const linkId = existingLink ? existingLink.id : canonicalLinkId;
      let topUpRecord = {
        checkoutLinkId: linkId,
        slug,
        shortfallStroops: shortfallStroops.toString(),
        shortfallPi: shortfallPiStr,
        status: "open",
        createdAt: existingTopUp?.createdAt || now,
      };
      const baseTopUpSlug = workerTopUpSlugForCharge(charge.id);
      let persisted = false;
      for (let insertAttempt = 0; insertAttempt < (existingLink ? 1 : 3); insertAttempt++) {
        topUpRecord = {
          checkoutLinkId: linkId,
          slug,
          shortfallStroops: shortfallStroops.toString(),
          shortfallPi: shortfallPiStr,
          status: "open",
          createdAt: existingTopUp?.createdAt || now,
        };
        const linkStmt = existingLink
          ? env.DB.prepare(
              "UPDATE checkout_links SET title = ?, description = ?, usd_amount = ?, mode = ?, active = 1, updated_at = ? WHERE id = ? AND merchant_id = ?"
            ).bind(title, description, refUsd, mode, now, linkId, s.session.merchant_id)
          : env.DB.prepare(
              "INSERT INTO checkout_links (id, merchant_id, slug, title, description, display_name, brand_color, product_id, usd_amount, mode, active, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,1,?,?)"
            ).bind(linkId, s.session.merchant_id, slug, title, description, merchant?.name || "Merchant", "#0F6B70", null, refUsd, mode, now, now);
        try {
          await env.DB.batch([
            linkStmt,
            env.DB.prepare(
              "UPDATE charges SET metadata = json_set(" + WORKER_SAFE_META_SQL + ", '$.topUp', json(?)) WHERE id = ? AND merchant_id = ?"
            ).bind(JSON.stringify(topUpRecord), charge.id, s.session.merchant_id),
          ]);
          persisted = true;
          break;
        } catch (err) {
          const msg = String(err?.message || err);
          if (!/UNIQUE constraint failed|SQLITE_CONSTRAINT/i.test(msg)) throw err;
          if (!existingLink && /checkout_links\.slug/i.test(msg) && insertAttempt < 2) {
            const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 6);
            slug = baseTopUpSlug.slice(0, 53) + "-" + suffix;
            continue;
          }
          return errJson("SLUG_TAKEN", "Could not allocate a unique top-up checkout slug; please retry.", 409);
        }
      }
      if (!persisted) {
        return errJson("SLUG_TAKEN", "Could not allocate a unique top-up checkout slug; please retry.", 409);
      }
      const created = await env.DB.prepare("SELECT * FROM checkout_links WHERE id = ?").bind(linkId).first();
      return json({
        checkoutLink: { ...created, fixedPiTopUp: true, shortfallStroops: shortfallStroops.toString(), shortfallPi: shortfallPiStr, originalChargeId: charge.id },
        sharePath: "/pay/" + slug,
        reused: false,
        topUp: { ...topUpRecord, sharePath: "/pay/" + slug, originalChargeId: charge.id },
      }, 201);
    }

    const pubCheckoutMatch = path.match(/^\/v1\/public\/checkout\/([^/]+)$/);
    if (pubCheckoutMatch && method === "GET") {
      await ensureV2Tables(env);
      const link = await env.DB.prepare(
        "SELECT cl.*, m.pi_payee_username, m.buffer_override FROM checkout_links cl JOIN merchants m ON m.id = cl.merchant_id WHERE cl.slug = ? AND cl.active = 1"
      ).bind(decodeURIComponent(pubCheckoutMatch[1])).first();
      if (!link) return errJson("NOT_FOUND", "Checkout link not found or inactive", 404);
      const branding = (await workerGetMerchantBrandingIfEntitled(env, link.merchant_id)).branding;
      const fixedTopUp = await workerResolveFixedPiTopUpForLink(env, link);
      if (fixedTopUp) {
        if (fixedTopUp.unmatched) return errJson("TOPUP_LINK_UNMATCHED", fixedTopUp.errorMessage, 404);
        if (fixedTopUp.settled) return errJson("ALREADY_SETTLED", "This shortfall top-up has already been paid.", 409);
        return json({
          branding,
          checkout: { id: link.id, slug: link.slug, title: link.title, description: link.description, displayName: link.display_name, payeeUsername: link.pi_payee_username, brandColor: link.brand_color, usdAmount: link.usd_amount, mode: link.mode, fixedPiTopUp: true, originalChargeId: fixedTopUp.originalChargeId },
          quotePreview: { basePi: fixedTopUp.piAmount, bufferPercent: 0, bufferPi: 0, networkFeePi: 0.01, totalPi: fixedTopUp.piAmount, exactPi: fixedTopUp.piAmountStr, fixedPiTopUp: true, shortfallStroops: fixedTopUp.shortfallStroops.toString(), originalChargeId: fixedTopUp.originalChargeId, piUsdRate: fixedTopUp.piUsdRate, source: "fixed_pi_topup", fetchedAt: Date.now() },
        });
      }
      const price = await getPiUsdPrice(env);
      if (!price) return errJson("PRICE_FEED_UNAVAILABLE", "Live Pi price feeds unavailable; quoting paused.", 503);
      const buf = typeof link.buffer_override === "number" ? link.buffer_override : DEFAULT_BUFFER;
      const basePi = computePiAmountStroops(link.usd_amount, price.piUsdRate, 0);
      const totalPi = computePiAmountStroops(link.usd_amount, price.piUsdRate, buf);
      return json({
        branding,
        checkout: { id: link.id, slug: link.slug, title: link.title, description: link.description, displayName: link.display_name, payeeUsername: link.pi_payee_username, brandColor: link.brand_color, usdAmount: link.usd_amount, mode: link.mode },
        quotePreview: { basePi, bufferPercent: Math.round(buf * 10000) / 100, bufferPi: Math.max(0, round6(totalPi - basePi)), networkFeePi: 0.01, totalPi, piUsdRate: price.piUsdRate, source: price.source, fetchedAt: price.fetchedAt },
      });
    }

    const pubCheckoutQuoteMatch = path.match(/^\/v1\/public\/checkout\/([^/]+)\/quote$/);
    if (pubCheckoutQuoteMatch && method === "POST") {
      await ensureV2Tables(env);
      const slug = decodeURIComponent(pubCheckoutQuoteMatch[1]);
      const link = await env.DB.prepare("SELECT * FROM checkout_links WHERE slug = ? AND active = 1").bind(slug).first();
      if (!link) return errJson("NOT_FOUND", "Checkout link not found or inactive", 404);
      const fixedTopUp = await workerResolveFixedPiTopUpForLink(env, link);
      if (fixedTopUp?.unmatched) return errJson("TOPUP_LINK_UNMATCHED", fixedTopUp.errorMessage, 404);
      if (fixedTopUp?.settled) return errJson("ALREADY_SETTLED", "This shortfall top-up has already been paid.", 409);
      const created = await createWorkerPublicCharge(env, {
        merchantId: link.merchant_id,
        usdAmount: Number(link.usd_amount),
        productId: link.product_id || null,
        productRef: "checkout:" + slug,
        metadata: fixedTopUp
          ? { checkoutLinkId: link.id, checkoutSlug: slug, topUpForChargeId: fixedTopUp.originalChargeId, fixedPiStroops: fixedTopUp.shortfallStroops.toString() }
          : { checkoutLinkId: link.id, checkoutSlug: slug },
        mode: link.mode === "live" ? "live" : "test",
        fixedPiAmount: fixedTopUp ? fixedTopUp.piAmount : null,
        fixedPiUsdRate: fixedTopUp ? fixedTopUp.piUsdRate : null,
      });
      if (created.error) return created.error;
      return json({
        quote: created.quote,
        charge: { id: created.chargeId, quoteId: created.quote.id, status: "pending", usdAmount: created.usdAmount, piAmountQuoted: created.piAmount, clientToken: created.clientToken },
        clientToken: created.clientToken,
      }, 201);
    }

    // Public checkout approve/complete (clientToken-bound, real Pi verification)
    const pubCheckoutSettleMatch = path.match(/^\/v1\/public\/checkout\/([^/]+)\/charges\/([^/]+)\/(approve|complete)$/);
    if (pubCheckoutSettleMatch && method === "POST") {
      await ensureV2Tables(env);
      const slug = decodeURIComponent(pubCheckoutSettleMatch[1]);
      const chargeId = decodeURIComponent(pubCheckoutSettleMatch[2]);
      const action = pubCheckoutSettleMatch[3];
      const link = await env.DB.prepare("SELECT id, merchant_id, slug, title, mode, active FROM checkout_links WHERE slug = ?").bind(slug).first();
      if (!link) return errJson("NOT_FOUND", "Checkout link not found", 404);
      if (Number(link.active) !== 1) {
        if (action !== "complete") return errJson("NOT_FOUND", "Checkout link not found", 404);
        const existingCharge = await env.DB.prepare(
          "SELECT id, status, product_ref, metadata FROM charges WHERE id = ? AND merchant_id = ?"
        ).bind(chargeId, link.merchant_id).first();
        if (!existingCharge) return errJson("NOT_FOUND", "Checkout link not found", 404);
        const chargeMeta = workerParseChargeMetadata(existingCharge.metadata);
        const belongsToLink =
          chargeMeta.checkoutLinkId === link.id ||
          chargeMeta.checkoutSlug === link.slug ||
          existingCharge.product_ref === "checkout:" + link.slug;
        const needsFinishOrReconcile =
          existingCharge.status === "approved" || workerIsUnreconciledTopUp(existingCharge);
        if (!belongsToLink || !needsFinishOrReconcile) {
          return errJson("NOT_FOUND", "Checkout link not found or inactive", 404);
        }
      }
      const res = await settleWorkerPublicCharge(env, request, link.merchant_id, chargeId, action);
      if (res.error) return res.error;
      if (action === "approve") return json({ charge: serializeCharge(res.charge, 0) });
      await enqueueWorkerWebhook(env, link.merchant_id, res.charge, "charge.completed");
      await dispatchWorkerChargeCompletedAlert(env, link.merchant_id, res.charge, "Payment received: " + link.title, "Hosted checkout payment settled via Pi Wallet.");
      return json({ charge: serializeCharge(res.charge, 0), receiptUrl: "/receipt/" + res.charge.id });
    }

    if (path === "/v1/dashboard/invoices" && method === "GET") {
      const s = await requireSession(request, env);
      if (s.error) return s.error;
      await ensureV2Tables(env);
      const now = Date.now();
      await env.DB.prepare("UPDATE invoices SET status = 'overdue', updated_at = ? WHERE merchant_id = ? AND status = 'open' AND due_date < ?").bind(now, s.session.merchant_id, now).run();
      const modeParam = url.searchParams.get("mode");
      const rows = (modeParam === "test" || modeParam === "live")
        ? await env.DB.prepare("SELECT * FROM invoices WHERE merchant_id = ? AND mode = ? ORDER BY due_date ASC").bind(s.session.merchant_id, modeParam).all()
        : await env.DB.prepare("SELECT * FROM invoices WHERE merchant_id = ? ORDER BY due_date ASC").bind(s.session.merchant_id).all();
      return json({ invoices: rows.results || [] });
    }

    if (path === "/v1/dashboard/invoices" && method === "POST") {
      const s = await requireSession(request, env);
      if (s.error) return s.error;
      await ensureV2Tables(env);
      const body = await parseBody(request);
      if (!body || !body.customerHandle || !body.title || typeof body.usdAmount !== "number" || body.usdAmount <= 0 || !body.dueDate) {
        return errJson("VALIDATION_ERROR", "customerHandle, title, positive usdAmount, and dueDate are required", 400);
      }
      const id = crypto.randomUUID();
      const now = Date.now();
      const status = body.dueDate < now ? "overdue" : "open";
      await env.DB.prepare(
        "INSERT INTO invoices (id, merchant_id, customer_handle, title, description, usd_amount, interval, due_date, status, mode, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)"
      ).bind(id, s.session.merchant_id, String(body.customerHandle).slice(0, 80), String(body.title).slice(0, 140), body.description || null, body.usdAmount, ["one_time","weekly","monthly","yearly"].includes(body.interval) ? body.interval : "monthly", Number(body.dueDate), status, body.mode === "live" ? "live" : "test", now, now).run();
      const created = await env.DB.prepare("SELECT * FROM invoices WHERE id = ?").bind(id).first();
      return json({ invoice: created, sharePath: `/invoice/${id}` }, 201);
    }

    const invRemindMatch = path.match(/^\/v1\/dashboard\/invoices\/([^/]+)\/remind$/);
    if (invRemindMatch && method === "POST") {
      const s = await requireSession(request, env);
      if (s.error) return s.error;
      await ensureV2Tables(env);
      const existing = await env.DB.prepare("SELECT * FROM invoices WHERE id = ? AND merchant_id = ?").bind(invRemindMatch[1], s.session.merchant_id).first();
      if (!existing) return errJson("NOT_FOUND", "Invoice not found", 404);
      if (existing.status === "paid" || existing.status === "cancelled") return errJson("INVOICE_CLOSED", "Cannot remind closed invoice", 409);
      if (existing.mode === "live") {
        const ent = await workerGetMerchantBrandingIfEntitled(env, s.session.merchant_id);
        if (!ent.isPaid) return json({ error: { code: "TIER_UPGRADE_REQUIRED", message: "Shareable Live invoice reminders require PegPay Pro or Studio.", upgradeUrl: "/pricing" } }, 402);
      }
      const now = Date.now();
      await env.DB.prepare("UPDATE invoices SET reminder_sent_at = ?, reminder_count = reminder_count + 1, updated_at = ? WHERE id = ?").bind(now, now, existing.id).run();
      const updated = await env.DB.prepare("SELECT * FROM invoices WHERE id = ?").bind(existing.id).first();
      const sharePath = "/invoice/" + existing.id;
      const shareUrl = url.origin + sharePath;
      const dueLabel = new Date(existing.due_date).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
      const shareText = "Hi " + existing.customer_handle + ' — quick reminder for "' + existing.title + '" ($' + Number(existing.usd_amount).toFixed(2) + " USD, due " + dueLabel + "). Pay securely in Pi with a 90s locked rate: " + shareUrl;
      return json({ invoice: { ...updated, last_reminded_at: now }, reminderRecorded: true, reminderCount: Number(existing.reminder_count || 0) + 1, lastRemindedAt: now, sharePath, shareUrl, shareText });
    }

    const invPatchMatch = path.match(/^\/v1\/dashboard\/invoices\/([^/]+)$/);
    if (invPatchMatch && method === "PATCH") {
      const s = await requireSession(request, env);
      if (s.error) return s.error;
      await ensureV2Tables(env);
      const body = await parseBody(request);
      const existing = await env.DB.prepare("SELECT * FROM invoices WHERE id = ? AND merchant_id = ?").bind(invPatchMatch[1], s.session.merchant_id).first();
      if (!existing) return errJson("NOT_FOUND", "Invoice not found", 404);
      await env.DB.prepare("UPDATE invoices SET status = ?, updated_at = ? WHERE id = ?").bind(body?.status || existing.status, Date.now(), existing.id).run();
      const updated = await env.DB.prepare("SELECT * FROM invoices WHERE id = ?").bind(existing.id).first();
      return json({ invoice: updated });
    }

    const pubInvMatch = path.match(/^\/v1\/public\/invoices\/([^/]+)$/);
    if (pubInvMatch && method === "GET") {
      await ensureV2Tables(env);
      const inv = await env.DB.prepare(
        "SELECT i.*, m.name AS merchant_name, m.pi_payee_username, m.buffer_override FROM invoices i JOIN merchants m ON m.id = i.merchant_id WHERE i.id = ?"
      ).bind(pubInvMatch[1]).first();
      if (!inv) return errJson("NOT_FOUND", "Invoice not found", 404);
      const price = await getPiUsdPrice(env);
      if (!price) return errJson("PRICE_FEED_UNAVAILABLE", "Live Pi price feeds unavailable; quoting paused.", 503);
      const buf = typeof inv.buffer_override === "number" ? inv.buffer_override : DEFAULT_BUFFER;
      const basePi = computePiAmountStroops(inv.usd_amount, price.piUsdRate, 0);
      const totalPi = computePiAmountStroops(inv.usd_amount, price.piUsdRate, buf);
      return json({
        branding: (await workerGetMerchantBrandingIfEntitled(env, inv.merchant_id)).branding,
        invoice: { id: inv.id, title: inv.title, description: inv.description, customerHandle: inv.customer_handle, usdAmount: inv.usd_amount, interval: inv.interval, dueDate: inv.due_date, status: inv.status, chargeId: inv.charge_id, mode: inv.mode, merchantName: inv.merchant_name, payeeUsername: inv.pi_payee_username },
        quotePreview: { basePi, bufferPercent: Math.round(buf * 10000) / 100, bufferPi: Math.max(0, round6(totalPi - basePi)), networkFeePi: 0.01, totalPi, piUsdRate: price.piUsdRate, source: price.source, fetchedAt: price.fetchedAt },
      });
    }

    const pubInvQuoteMatch = path.match(/^\/v1\/public\/invoices\/([^/]+)\/quote$/);
    if (pubInvQuoteMatch && method === "POST") {
      await ensureV2Tables(env);
      const inv = await env.DB.prepare("SELECT * FROM invoices WHERE id = ?").bind(decodeURIComponent(pubInvQuoteMatch[1])).first();
      if (!inv) return errJson("NOT_FOUND", "Invoice not found", 404);
      if (inv.status === "paid") return errJson("INVOICE_ALREADY_PAID", "Invoice has already been paid", 409);
      if (inv.status === "cancelled") return errJson("INVOICE_CANCELLED", "Invoice has been cancelled", 409);
      const created = await createWorkerPublicCharge(env, {
        merchantId: inv.merchant_id,
        usdAmount: Number(inv.usd_amount),
        productRef: "invoice:" + inv.id,
        metadata: { invoiceId: inv.id, invoiceTitle: inv.title, customerHandle: inv.customer_handle },
        mode: inv.mode === "live" ? "live" : "test",
      });
      if (created.error) return created.error;
      return json({
        quote: created.quote,
        charge: { id: created.chargeId, quoteId: created.quote.id, status: "pending", usdAmount: created.usdAmount, piAmountQuoted: created.piAmount, clientToken: created.clientToken },
        clientToken: created.clientToken,
      }, 201);
    }

    const pubInvSettleMatch = path.match(/^\/v1\/public\/invoices\/([^/]+)\/charges\/([^/]+)\/(approve|complete)$/);
    if (pubInvSettleMatch && method === "POST") {
      await ensureV2Tables(env);
      const inv = await env.DB.prepare("SELECT id, merchant_id, title, customer_handle FROM invoices WHERE id = ?").bind(decodeURIComponent(pubInvSettleMatch[1])).first();
      if (!inv) return errJson("NOT_FOUND", "Invoice not found", 404);
      const action = pubInvSettleMatch[3];
      const res = await settleWorkerPublicCharge(env, request, inv.merchant_id, decodeURIComponent(pubInvSettleMatch[2]), action);
      if (res.error) return res.error;
      if (action === "approve") return json({ charge: serializeCharge(res.charge, 0) });
      await env.DB.prepare("UPDATE invoices SET status = 'paid', charge_id = ?, updated_at = ? WHERE id = ?").bind(res.charge.id, Date.now(), inv.id).run();
      await enqueueWorkerWebhook(env, inv.merchant_id, res.charge, "charge.completed");
      await dispatchWorkerMerchantAlert(env, inv.merchant_id, {
        eventType: "charge.completed",
        title: "Invoice paid: " + inv.title,
        message: inv.customer_handle + " settled invoice via Pi Wallet.",
        usdAmount: Number(res.charge.usd_amount),
        piAmount: Number(res.charge.pi_amount_paid ?? res.charge.pi_amount_quoted),
        chargeId: res.charge.id,
        customerHandle: inv.customer_handle,
        mode: res.charge.mode === "live" ? "live" : "test",
      });
      return json({ charge: serializeCharge(res.charge, 0), invoiceStatus: "paid", receiptUrl: "/receipt/" + res.charge.id });
    }


    // ── Per-Merchant Encrypted Pi API Key Vault & Allowed Origins ────────────
    if (path === "/v1/dashboard/pi-app" && method === "GET") {
      const s = await requireSession(request, env);
      if (s.error) return s.error;
      const piApp = await workerGetMerchantPiAppStatus(env, s.session.merchant_id);
      return json({ piApp });
    }
    if (path === "/v1/dashboard/pi-app" && method === "PUT") {
      const s = await requireSession(request, env);
      if (s.error) return s.error;
      await ensureWorkerMerchantVaultColumns(env);
      const body = (await parseBody(request)) || {};
      const sets = [];
      const params = [];
      const now = Date.now();
      try {
        if (body.piAppId !== undefined) {
          sets.push("pi_app_id = ?");
          params.push(body.piAppId ? String(body.piAppId).trim() : null);
        }
        if (body.allowedOrigins !== undefined) {
          const origins = workerParseAllowedOriginsInput(body.allowedOrigins);
          sets.push("allowed_origins = ?");
          params.push(origins.length > 0 ? JSON.stringify(origins) : null);
        }
        if (typeof body.piApiKey === "string" && body.piApiKey.trim()) {
          const mode = body.mode === "live" ? "live" : "test";
          const enc = await workerEncryptPiApiKey(env, body.piApiKey, s.session.merchant_id, mode);
          const clean = body.piApiKey.trim();
          const last4 = clean.length <= 4 ? clean : clean.slice(-4);
          if (mode === "live") {
            sets.push("pi_api_key_live_enc = ?", "pi_api_key_live_last4 = ?", "pi_api_key_updated_at = ?");
          } else {
            sets.push("pi_api_key_test_enc = ?", "pi_api_key_test_last4 = ?", "pi_api_key_updated_at = ?");
          }
          params.push(enc, last4, now);
        }
        if (sets.length > 0) {
          sets.push("updated_at = ?");
          params.push(now, s.session.merchant_id);
          await env.DB.prepare("UPDATE merchants SET " + sets.join(", ") + " WHERE id = ?").bind(...params).run();
        }
        const piApp = await workerGetMerchantPiAppStatus(env, s.session.merchant_id);
        return json({ piApp });
      } catch (e) {
        const vr = workerVaultErrorResponse(e);
        if (vr) return vr;
        return errJson("INVALID_PI_APP_CONFIG", e instanceof Error ? e.message : "Invalid Pi App configuration", 400);
      }
    }
    if (path === "/v1/dashboard/pi-app" && method === "DELETE") {
      const s = await requireSession(request, env);
      if (s.error) return s.error;
      await ensureWorkerMerchantVaultColumns(env);
      const body = (await parseBody(request)) || {};
      const mode = (url.searchParams.get("mode") || body.mode) === "live" ? "live" : "test";
      const now = Date.now();
      if (mode === "live") {
        await env.DB.prepare("UPDATE merchants SET pi_api_key_live_enc = NULL, pi_api_key_live_last4 = NULL, pi_api_key_updated_at = ?, updated_at = ? WHERE id = ?").bind(now, now, s.session.merchant_id).run();
      } else {
        await env.DB.prepare("UPDATE merchants SET pi_api_key_test_enc = NULL, pi_api_key_test_last4 = NULL, pi_api_key_updated_at = ?, updated_at = ? WHERE id = ?").bind(now, now, s.session.merchant_id).run();
      }
      const piApp = await workerGetMerchantPiAppStatus(env, s.session.merchant_id);
      return json({ piApp });
    }
    if (path === "/v1/dashboard/pi-app/verify" && method === "POST") {
      const s = await requireSession(request, env);
      if (s.error) return s.error;
      const body = (await parseBody(request)) || {};
      const mode = body.mode === "live" ? "live" : "test";
      const piApp = await workerGetMerchantPiAppStatus(env, s.session.merchant_id);
      let resolved;
      try {
        resolved = await workerResolveMerchantPiApiKey(env, s.session.merchant_id, mode);
      } catch (e) {
        const vr = workerVaultErrorResponse(e);
        if (vr) return vr;
        throw e;
      }
      if (mode === "live" && (resolved.source === "none" || !resolved.apiKey)) {
        return errJson("MERCHANT_PI_KEY_REQUIRED", WORKER_MERCHANT_PI_KEY_REQUIRED_MESSAGE, 422);
      }
      if (!resolved.apiKey) {
        return json({ verified: false, mode, source: "none", message: `No ${mode} Pi API key is configured.`, piApp });
      }
      const looksValid = resolved.apiKey.length >= 16 && !/\s/.test(resolved.apiKey);
      return json({
        verified: looksValid,
        mode,
        source: resolved.source,
        message: looksValid
          ? (resolved.source === "merchant_vault" ? `Encrypted ${mode} Pi API key verified in vault (direct settlement active).` : `Using PegPay platform fallback key for ${mode} mode.`)
          : "Saved Pi API key format looks invalid.",
        piApp,
      });
    }

    // Incomplete Pi payment recovery for onIncompletePaymentFound
    if (path === "/v1/public/pi/incomplete-payment" && method === "POST") {
      const body = (await parseBody(request)) || {};
      const paymentId = String(body.paymentId || "").trim();
      if (!paymentId) return errJson("INVALID_REQUEST", "paymentId is required", 400);
      const row = body.chargeId
        ? await env.DB.prepare("SELECT * FROM charges WHERE id = ?").bind(String(body.chargeId)).first()
        : await env.DB.prepare("SELECT * FROM charges WHERE pi_payment_id = ?").bind(paymentId).first();
      if (!row) return json({ recovered: false, reason: "No matching PegPay charge found" });
      if (row.status === "completed") {
        if (workerIsUnreconciledTopUp(row)) {
          await workerReconcileTopUpCompletion(env, row, Number(row.pi_amount_paid ?? row.pi_amount_quoted), Date.now());
        }
        return json({ recovered: true, status: "completed", chargeId: row.id, receiptUrl: "/receipt/" + row.id });
      }
      if (body.txid && String(body.txid).trim()) {
        if (row.status === "pending") {
          const ap = await approveWorkerChargeCore(env, row.merchant_id, row.id, { piPaymentId: paymentId });
          if (ap.error) return ap.error;
        }
        const comp = await completeWorkerChargeCore(env, row.merchant_id, row.id, { piPaymentId: paymentId, txid: String(body.txid).trim(), paidPi: Number(row.pi_amount_quoted) }, { requirePaidField: false });
        if (comp.error) return comp.error;
        return json({ recovered: true, status: "completed", chargeId: row.id, receiptUrl: "/receipt/" + row.id });
      }
      if (row.status === "pending") {
        const ap = await approveWorkerChargeCore(env, row.merchant_id, row.id, { piPaymentId: paymentId });
        if (ap.error) return ap.error;
        return json({ recovered: true, status: "approved", chargeId: row.id });
      }
      return json({ recovered: true, status: row.status, chargeId: row.id });
    }

    // Isolated Test Mode checkout simulation (never touches live Mainnet Pi)
    const pubSimTestMatch = path.match(/^\/v1\/public\/checkout\/([^/]+)\/simulate-test$/);
    if (pubSimTestMatch && method === "POST") {
      await ensureV2Tables(env);
      const slug = decodeURIComponent(pubSimTestMatch[1]);
      const link = await env.DB.prepare("SELECT * FROM checkout_links WHERE slug = ? AND active = 1").bind(slug).first();
      if (!link) return errJson("NOT_FOUND", "Checkout link not found", 404);
      if (link.mode !== "test") return errJson("LIVE_MODE_ONLY", "Simulated completion is only allowed for Test Mode checkout links.", 403);
      const fixedTopUp = await workerResolveFixedPiTopUpForLink(env, link);
      if (fixedTopUp?.unmatched) return errJson("TOPUP_LINK_UNMATCHED", fixedTopUp.errorMessage, 404);
      if (fixedTopUp?.settled) return errJson("ALREADY_SETTLED", "This shortfall top-up has already been paid.", 409);
      const created = await createWorkerPublicCharge(env, {
        merchantId: link.merchant_id,
        usdAmount: Number(link.usd_amount),
        productId: link.product_id || null,
        productRef: "checkout:" + link.slug,
        metadata: fixedTopUp
          ? { title: link.title, simulatedTest: true, checkoutLinkId: link.id, checkoutSlug: link.slug, topUpForChargeId: fixedTopUp.originalChargeId, fixedPiStroops: fixedTopUp.shortfallStroops.toString() }
          : { title: link.title, simulatedTest: true, checkoutSlug: link.slug },
        mode: "test",
        fixedPiAmount: fixedTopUp ? fixedTopUp.piAmount : null,
        fixedPiUsdRate: fixedTopUp ? fixedTopUp.piUsdRate : null,
      });
      if (created.error) return created.error;
      const now = Date.now();
      const simPaymentId = "sim_pi_" + crypto.randomUUID().slice(0, 12);
      await env.DB.prepare("UPDATE charges SET status = 'completed', mode = 'test', pi_payment_id = ?, pi_amount_paid = ?, entitlement_granted = 1, approved_at = ?, completed_at = ? WHERE id = ?")
        .bind(simPaymentId, created.piAmount, now, now, created.chargeId).run();
      const completedRow = await env.DB.prepare("SELECT * FROM charges WHERE id = ?").bind(created.chargeId).first();
      if (completedRow) {
        await workerReconcileTopUpCompletion(env, completedRow, created.piAmount, now);
      }
      return json({
        simulated: true,
        mode: "test",
        charge: { id: created.chargeId, status: "completed", usdAmount: created.usdAmount, piAmountQuoted: created.piAmount, piAmountPaid: created.piAmount, piPaymentId: simPaymentId, completedAt: now },
        receiptUrl: "/receipt/" + created.chargeId,
      }, 201);
    }

    // Public SDK checkout (pk_* or sk_*) creates quote + pending charge + clientToken
    if (path === "/v1/public/sdk/checkout" && method === "POST") {
      const auth = await requireMerchantApiKey(request, env);
      if (auth.error) return auth.error;
      await ensureV2Tables(env);
      const body = (await parseBody(request)) || {};
      let usdAmount = Number(body.usdAmount);
      let productId = null;
      let sdkFixedTopUp = null;
      let sdkLinkId = null;
      if (body.productSlug) {
        const link = await env.DB.prepare("SELECT id, merchant_id, slug, usd_amount, product_id FROM checkout_links WHERE merchant_id = ? AND slug = ? AND active = 1").bind(auth.merchant.id, String(body.productSlug)).first();
        if (link) {
          sdkFixedTopUp = await workerResolveFixedPiTopUpForLink(env, link);
          if (sdkFixedTopUp?.unmatched) return errJson("TOPUP_LINK_UNMATCHED", sdkFixedTopUp.errorMessage, 404);
          if (sdkFixedTopUp?.settled) return errJson("ALREADY_SETTLED", "This shortfall top-up has already been paid.", 409);
          sdkLinkId = link.id;
          usdAmount = Number(link.usd_amount);
          productId = link.product_id || null;
        } else {
          const prod = await env.DB.prepare("SELECT id, usd_amount FROM products WHERE merchant_id = ? AND ref = ? AND active = 1").bind(auth.merchant.id, String(body.productSlug)).first();
          if (!prod) return errJson("NOT_FOUND", "Product or checkout link not found", 404);
          usdAmount = Number(prod.usd_amount);
          productId = prod.id;
        }
      }
      if (!Number.isFinite(usdAmount) || usdAmount <= 0 || usdAmount > 100000) {
        return errJson("INVALID_AMOUNT", "Valid usdAmount (0 < amount <= 100000) or productSlug required", 400);
      }
      const keyPrefix = String(auth.apiKey?.key_prefix || "");
      const keyEnv = auth.apiKey?.env === "live" || keyPrefix.startsWith("pk_live_") || keyPrefix.startsWith("sk_live_") ? "live" : "test";
      await ensureWorkerMerchantVaultColumns(env);
      const __corsCheck = workerCheckMerchantAllowedOrigin(auth.merchant.allowed_origins, request.headers.get("Origin"), keyEnv, url.origin);
      if (!__corsCheck.allowed) return errJson("ORIGIN_NOT_ALLOWED", "Request origin is not in this merchant's allowed_origins allowlist.", 403);
      const created = await createWorkerPublicCharge(env, {
        merchantId: auth.merchant.id,
        usdAmount,
        productId,
        productRef: body.productSlug ? "sdk:" + String(body.productSlug) : "sdk",
        metadata: sdkFixedTopUp
          ? { sdk: true, productSlug: body.productSlug ?? null, checkoutLinkId: sdkLinkId, checkoutSlug: String(body.productSlug), topUpForChargeId: sdkFixedTopUp.originalChargeId, fixedPiStroops: sdkFixedTopUp.shortfallStroops.toString(), customerHandle: body.customerHandle ?? null, memo: body.memo ?? null }
          : { sdk: true, productSlug: body.productSlug ?? null, customerHandle: body.customerHandle ?? null, memo: body.memo ?? null },
        mode: keyEnv,
        fixedPiAmount: sdkFixedTopUp ? sdkFixedTopUp.piAmount : null,
        fixedPiUsdRate: sdkFixedTopUp ? sdkFixedTopUp.piUsdRate : null,
      });
      if (created.error) return created.error;
      return json({
        quote: created.quote,
        charge: { id: created.chargeId, quoteId: created.quote.id, status: "pending", usdAmount: created.usdAmount, piAmountQuoted: created.piAmount },
        clientToken: created.clientToken,
        payUrl: body.productSlug ? "/pay/" + encodeURIComponent(String(body.productSlug)) : "/pay/pos/" + created.chargeId,
      }, 201);
    }

    const pubSdkSettleMatch = path.match(/^\/v1\/public\/sdk\/charges\/([^/]+)\/(approve|complete)$/);
    if (pubSdkSettleMatch && method === "POST") {
      await ensureV2Tables(env);
      await ensureV3WorkerTables(env);
      const chargeId = decodeURIComponent(pubSdkSettleMatch[1]);
      const body = (await parseBody(request)) || {};
      const tokenCheck = await verifyWorkerChargeClientToken(env, chargeId, body.clientToken);
      if (!tokenCheck.ok) return errJson("INVALID_CLIENT_TOKEN", tokenCheck.reason, 403);
      const action = pubSdkSettleMatch[2];
      const res = action === "approve"
        ? await approveWorkerChargeCore(env, tokenCheck.merchantId, chargeId, body)
        : await completeWorkerChargeCore(env, tokenCheck.merchantId, chargeId, body, { requirePaidField: false });
      if (res.error) return res.error;
      if (action === "approve") return json({ charge: serializeCharge(res.charge, 0) });
      await env.DB.prepare("UPDATE pos_charges SET status = 'completed', paid_at = ? WHERE charge_id = ? AND status = 'pending'").bind(Date.now(), chargeId).run();
      await enqueueWorkerWebhook(env, tokenCheck.merchantId, res.charge, "charge.completed");
      await dispatchWorkerChargeCompletedAlert(env, tokenCheck.merchantId, res.charge, "SDK payment received", "Embedded PegPay SDK / POS payment settled via Pi Wallet.");
      return json({ charge: serializeCharge(res.charge, 0), receiptUrl: "/receipt/" + chargeId });
    }

    // Public POS customer payment page data
    const pubPosMatch = path.match(/^\/v1\/public\/pos\/([^/]+)$/);
    if (pubPosMatch && method === "GET") {
      await ensureV2Tables(env);
      await ensureV3WorkerTables(env);
      const id = decodeURIComponent(pubPosMatch[1]);
      const pos = await env.DB.prepare(
        "SELECT p.*, m.name AS merchant_name, c.client_token, q.expires_at FROM pos_charges p JOIN merchants m ON m.id = p.merchant_id JOIN charges c ON c.id = p.charge_id JOIN quotes q ON q.id = p.quote_id WHERE p.id = ? OR p.charge_id = ?"
      ).bind(id, id).first();
      if (pos) {
        return json({ pos: { id: pos.id, chargeId: pos.charge_id, merchantName: pos.merchant_name, usdAmount: pos.usd_amount, piAmount: pos.pi_amount, piUsdRate: pos.pi_usd_rate, note: pos.note, mode: pos.mode, status: pos.status, paidAt: pos.paid_at, expiresAt: pos.expires_at, clientToken: pos.client_token } });
      }
      const ch = await env.DB.prepare(
        "SELECT c.id, c.usd_amount, c.pi_amount_quoted, c.pi_usd_rate, c.status, c.mode, c.completed_at, c.client_token, m.name AS merchant_name, q.expires_at FROM charges c JOIN merchants m ON m.id = c.merchant_id JOIN quotes q ON q.id = c.quote_id WHERE c.id = ?"
      ).bind(id).first();
      if (!ch) return errJson("NOT_FOUND", "POS charge not found", 404);
      return json({ pos: { id: ch.id, chargeId: ch.id, merchantName: ch.merchant_name, usdAmount: ch.usd_amount, piAmount: ch.pi_amount_quoted, piUsdRate: ch.pi_usd_rate, note: null, mode: ch.mode || "test", status: ch.status === "completed" ? "completed" : "pending", paidAt: ch.completed_at, expiresAt: ch.expires_at, clientToken: ch.client_token } });
    }

    if (path === "/v1/dashboard/webhooks" && method === "GET") {
      const s = await requireSession(request, env);
      if (s.error) return s.error;
      const merchant = await env.DB.prepare("SELECT webhook_url FROM merchants WHERE id = ?").bind(s.session.merchant_id).first();
      const rows = await env.DB.prepare("SELECT id, charge_id, event_type, payload, signature, status, attempt_count, last_attempt_at, last_error, created_at, delivered_at FROM webhook_deliveries WHERE merchant_id = ? ORDER BY created_at DESC LIMIT 50").bind(s.session.merchant_id).all();
      return json({ webhookUrl: merchant?.webhook_url || null, deliveries: rows.results || [] });
    }

    if (path === "/v1/dashboard/webhooks/config" && method === "PUT") {
      const s = await requireSession(request, env);
      if (s.error) return s.error;
      const body = await parseBody(request);
      const u = body?.webhookUrl || null;
      if (u && !/^https:\/\//.test(u)) return errJson("VALIDATION_ERROR", "Webhook URL must start with https://", 400);
      await env.DB.prepare("UPDATE merchants SET webhook_url = ?, updated_at = ? WHERE id = ?").bind(u, Date.now(), s.session.merchant_id).run();
      return json({ webhookUrl: u });
    }

    if (path === "/v1/dashboard/webhooks/verify-signature" && method === "POST") {
      const s = await requireSession(request, env);
      if (s.error) return s.error;
      const body = await parseBody(request);
      if (!body || !body.payload || !body.secret) return errJson("VALIDATION_ERROR", "payload and secret are required", 400);
      const expected = "sha256=" + (await hmacSha256Hex(String(body.payload), String(body.secret)));
      if (body.mode === "sign") return json({ signature: expected, timestampMs: body.timestampMs || Date.now() });
      let sigValid = typeof body.signature === "string" && body.signature === expected;
      let headerTs = null;
      if (typeof body.signature === "string" && /(^|,)\s*t=\d+/.test(body.signature)) {
        const parts = body.signature.split(",").map((x) => x.trim());
        const tPart = parts.find((x) => x.startsWith("t="));
        const vPart = parts.find((x) => x.startsWith("v1="));
        headerTs = tPart ? Number(tPart.slice(2)) * 1000 : null;
        const expectedV1 = "sha256=" + (await hmacSha256Hex(String(tPart ? tPart.slice(2) : "") + "." + String(body.payload), String(body.secret)));
        sigValid = !!vPart && ("sha256=" + vPart.slice(3)) === expectedV1;
      }
      let ts = typeof body.timestampMs === "number" ? body.timestampMs : headerTs;
      if (ts === null) { try { ts = JSON.parse(body.payload)?.timestamp ?? null; } catch {} }
      const maxSkewMs = (Number(body.maxSkewSeconds) || 300) * 1000;
      const skewMs = ts !== null ? Math.abs(Date.now() - (ts < 1e12 ? ts * 1000 : ts)) : null;
      const tsValid = skewMs !== null && skewMs <= maxSkewMs;
      return json({ valid: sigValid && tsValid, signatureValid: sigValid, timestampValid: tsValid, skewMs, reason: !sigValid ? "HMAC-SHA256 signature mismatch" : !tsValid ? "Timestamp outside replay window" : undefined });
    }

    const whRetryMatch = path.match(/^\/v1\/dashboard\/webhooks\/([^/]+)\/retry$/);
    if (whRetryMatch && method === "POST") {
      const s = await requireSession(request, env);
      if (s.error) return s.error;
      const delivery = await env.DB.prepare("SELECT * FROM webhook_deliveries WHERE id = ? AND merchant_id = ?").bind(whRetryMatch[1], s.session.merchant_id).first();
      if (!delivery) return errJson("NOT_FOUND", "Webhook delivery not found", 404);
      const merchant = await env.DB.prepare("SELECT webhook_url FROM merchants WHERE id = ?").bind(s.session.merchant_id).first();
      if (!merchant?.webhook_url) return errJson("WEBHOOK_URL_NOT_CONFIGURED", "Configure a webhook URL first.", 400);
      let ok = false; let lastErr = null;
      try {
        const __retrySig = await signWorkerTimestamped(delivery.payload, await ensureWorkerWebhookSecret(env, s.session.merchant_id));
          const resp = await fetch(merchant.webhook_url, { method: "POST", headers: { "Content-Type": "application/json", "X-PegPay-Signature": __retrySig, "X-PiPeg-Signature": __retrySig, "X-PegPay-Delivery": delivery.id, "X-PiPeg-Delivery": delivery.id }, body: delivery.payload });
        ok = resp.ok;
        if (!ok) lastErr = `HTTP ${resp.status}`;
      } catch (e) { lastErr = String(e?.message || e); }
      const now = Date.now();
      await env.DB.prepare("UPDATE webhook_deliveries SET status = ?, attempt_count = attempt_count + 1, last_attempt_at = ?, last_error = ?, delivered_at = ? WHERE id = ?")
        .bind(ok ? "delivered" : "pending", now, lastErr, ok ? now : delivery.delivered_at, delivery.id).run();
      const updated = await env.DB.prepare("SELECT * FROM webhook_deliveries WHERE id = ?").bind(delivery.id).first();
      return json({ delivered: ok, delivery: updated });
    }

    if ((path === "/v1/dashboard/ledger" || path === "/v1/dashboard/ledger/export.csv") && method === "GET") {
      const s = await requireSession(request, env);
      if (s.error) return s.error;
      await ensureV2Tables(env);
      const q = (url.searchParams.get("q") || "").trim().toLowerCase();
      const statusF = url.searchParams.get("status") || "all";
      const modeF = url.searchParams.get("mode") || "all";
      const rowsRes = await env.DB.prepare(
        "SELECT c.id, c.quote_id, c.pi_payment_id, c.product_ref, c.usd_amount, c.pi_amount_quoted, c.pi_amount_paid, c.pi_usd_rate, c.status, COALESCE(c.mode,'live') AS mode, c.metadata, c.entitlement_granted, c.created_at, c.completed_at, q.expires_at AS quote_expires_at, cl.title AS link_title, COALESCE(SUM(r.usd_amount),0) AS refunded_usd, COALESCE(SUM(r.pi_amount),0) AS refunded_pi, COUNT(r.id) AS refund_count FROM charges c LEFT JOIN quotes q ON q.id = c.quote_id LEFT JOIN checkout_links cl ON cl.merchant_id = c.merchant_id AND c.product_ref = 'checkout:' || cl.slug LEFT JOIN refunds r ON r.charge_id = c.id WHERE c.merchant_id = ? GROUP BY c.id ORDER BY c.created_at DESC LIMIT 500"
      ).bind(s.session.merchant_id).all();
      const effRows = (rowsRes.results || []).map((r) => {
        const itemTitle = workerResolveItemTitle(r.product_ref, r.link_title, r.metadata);
        return { ...r, status: workerComputeEffectiveStatus(r.status, r.created_at, r.quote_expires_at), item_title: itemTitle, itemTitle };
      });
      const filtered = effRows.filter((r) => {
        if (statusF !== "all" && r.status !== statusF) return false;
        if ((modeF === "test" || modeF === "live") && r.mode !== modeF) return false;
        if (q) {
          const hay = `${r.id} ${r.pi_payment_id || ""} ${r.product_ref || ""} ${r.itemTitle || ""} ${r.metadata || ""}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });
      if (path.endsWith(".csv")) {
        const fromParam = (url.searchParams.get("from") || "").trim();
        const toParam = (url.searchParams.get("to") || "").trim();
        const ent = await workerGetMerchantBrandingIfEntitled(env, s.session.merchant_id);
        if (!ent.isPaid && (modeF !== "test" || Boolean(fromParam) || Boolean(toParam))) {
          return errJson("TIER_UPGRADE_REQUIRED", "Live accounting CSV export with date filters & monthly totals requires PegPay Pro or Studio.", 402);
        }
        let fromMs = null;
        let toMs = null;
        if (fromParam) {
          const p = Date.parse(fromParam.length === 10 ? fromParam + "T00:00:00.000Z" : fromParam);
          if (isNaN(p)) return errJson("INVALID_DATE", "Invalid from date (use YYYY-MM-DD)", 400);
          fromMs = p;
        }
        if (toParam) {
          const p = Date.parse(toParam.length === 10 ? toParam + "T23:59:59.999Z" : toParam);
          if (isNaN(p)) return errJson("INVALID_DATE", "Invalid to date (use YYYY-MM-DD)", 400);
          toMs = p;
        }
        const ranged = filtered.filter((r) => {
          if (fromMs !== null && Number(r.created_at) < fromMs) return false;
          if (toMs !== null && Number(r.created_at) > toMs) return false;
          return true;
        });
        const lines = ["charge_id,created_at_iso,mode,status,customer,item_title,product_ref,usd_amount,pi_amount_quoted,pi_amount_paid,pi_usd_rate,refunded_usd,refunded_pi,txid,pi_payment_id,receipt_path"];
        const monthly = new Map();
        for (const r of ranged) {
          let txid = "";
          if (r.metadata) { try { const md = JSON.parse(r.metadata); if (typeof md.txid === "string") txid = md.txid; } catch {} }
          const iso = new Date(r.created_at).toISOString();
          const mKey = iso.slice(0, 7);
          if (r.status === "completed" || r.status === "partially_refunded" || r.status === "refunded") {
            const b = monthly.get(mKey) || { count: 0, usd: 0, piPaid: 0, refundedUsd: 0 };
            b.count += 1;
            b.usd += Number(r.usd_amount);
            b.piPaid += Number(r.pi_amount_paid ?? r.pi_amount_quoted);
            b.refundedUsd += Number(r.refunded_usd);
            monthly.set(mKey, b);
          }
          lines.push([r.id, iso, r.mode, r.status, extractCustomerHandle(r.metadata), r.itemTitle || "", r.product_ref || "", Number(r.usd_amount).toFixed(2), Number(r.pi_amount_quoted).toFixed(6), r.pi_amount_paid != null ? Number(r.pi_amount_paid).toFixed(6) : "", Number(r.pi_usd_rate).toFixed(6), Number(r.refunded_usd).toFixed(2), Number(r.refunded_pi).toFixed(6), txid, r.pi_payment_id || "", `/receipt/${r.id}`].map(escapeCsvCell).join(","));
        }
        if (monthly.size > 0) {
          lines.push("");
          lines.push("MONTHLY_SUMMARY,month,completed_charges,gross_usd,gross_pi_paid,refunded_usd,net_usd");
          for (const [mKey, b] of Array.from(monthly.entries()).sort((a, b) => a[0].localeCompare(b[0]))) {
            lines.push(["SUMMARY", mKey, String(b.count), b.usd.toFixed(2), b.piPaid.toFixed(6), b.refundedUsd.toFixed(2), Math.max(0, b.usd - b.refundedUsd).toFixed(2)].map(escapeCsvCell).join(","));
          }
        }
        return new Response(lines.join("\r\n") + "\r\n", { status: 200, headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": 'attachment; filename="pegpay-ledger.csv"', "X-Content-Type-Options": "nosniff" } });
      }
      const entries = filtered.map((r) => {
        const parsedMeta = workerParseChargeMetadata(r.metadata);
        const topUp = workerExtractTopUpMeta(r.metadata);
        return {
          ...r,
          customerHandle: extractCustomerHandle(r.metadata),
          receiptPath: `/receipt/${r.id}`,
          topUp: topUp ? { ...topUp, sharePath: `/pay/${topUp.slug}` } : null,
          duplicateTopUpPayment: Boolean(parsedMeta.duplicateTopUpPayment),
          duplicateTopUpPayments: Array.isArray(parsedMeta.duplicateTopUpPayments) ? parsedMeta.duplicateTopUpPayments : [],
        };
      });
      return json({ entries, total: entries.length });
    }

    const pubRcptMatch = path.match(/^\/v1\/public\/receipts\/([^/]+)$/);
    if (pubRcptMatch && method === "GET") {
      await ensureV2Tables(env);
      await ensureWorkerMerchantVaultColumns(env);
      const row = await env.DB.prepare(
        "SELECT c.id, c.product_ref, c.usd_amount, c.pi_amount_quoted, c.pi_amount_paid, c.pi_usd_rate, c.status, COALESCE(c.mode,'live') AS mode, c.entitlement_granted, c.created_at, c.completed_at, c.metadata, c.merchant_id, q.expires_at AS quote_expires_at, cl.title AS link_title, m.name AS merchant_name, m.pi_payee_username, m.pi_api_key_test_enc, m.pi_api_key_live_enc FROM charges c JOIN merchants m ON m.id = c.merchant_id LEFT JOIN quotes q ON q.id = c.quote_id LEFT JOIN checkout_links cl ON cl.merchant_id = c.merchant_id AND c.product_ref = 'checkout:' || cl.slug WHERE c.id = ?"
      ).bind(pubRcptMatch[1]).first();
      if (!row) return errJson("NOT_FOUND", "Receipt not found", 404);
      const rfs = (await env.DB.prepare("SELECT id, usd_amount, pi_amount, reason, status, created_at FROM refunds WHERE charge_id = ? ORDER BY created_at DESC").bind(row.id).all()).results || [];
      return json({
        receipt: {
          id: row.id, merchantName: row.merchant_name, payeeUsername: row.pi_payee_username, branding: (await workerGetMerchantBrandingIfEntitled(env, row.merchant_id)).branding, customerHandle: extractCustomerHandle(row.metadata), productRef: row.product_ref || "Pi Checkout Payment", itemTitle: workerResolveItemTitle(row.product_ref, row.link_title, row.metadata), usdAmount: row.usd_amount, piAmountQuoted: row.pi_amount_quoted, piAmountPaid: row.pi_amount_paid, piUsdRate: row.pi_usd_rate, status: workerComputeEffectiveStatus(row.status, row.created_at, row.quote_expires_at), mode: row.mode, merchantPiKeyConnected: Boolean(row.mode === "test" ? row.pi_api_key_test_enc : row.pi_api_key_live_enc), entitlementGranted: row.entitlement_granted === 1, createdAt: row.created_at, completedAt: row.completed_at,
          refundedUsd: round2(rfs.reduce((a, b) => a + Number(b.usd_amount), 0)), refundedPi: round6(rfs.reduce((a, b) => a + Number(b.pi_amount), 0)),
          refunds: rfs.map((r) => ({ id: r.id, usdAmount: r.usd_amount, piAmount: r.pi_amount, reason: r.reason, status: r.status, payoutNote: "Recorded — manual Pi payout required", createdAt: r.created_at })),
        },
      });
    }

    if (path === "/v1/dashboard/sandbox/simulate" && method === "POST") {
      const s = await requireSession(request, env);
      if (s.error) return s.error;
      await ensureV2Tables(env);
      const body = await parseBody(request);
      if ((body?.mode || "test") !== "test") {
        return errJson("SANDBOX_TEST_MODE_ONLY", "Sandbox payment simulation is strictly restricted to Test Mode and never runs on live charges.", 403);
      }
      const price = await getPiUsdPrice(env);
      if (!price) return errJson("PRICE_FEED_UNAVAILABLE", "Live Pi price feeds unavailable.", 503);
      const usdAmount = Math.min(Math.max(Number(body?.usdAmount) || 10, 0.5), 10000);
      const piAmount = computePiAmountStroops(usdAmount, price.piUsdRate, DEFAULT_BUFFER);
      const now = Date.now();
      const quoteId = crypto.randomUUID();
      const chargeId = crypto.randomUUID();
      const isFailed = body?.outcome === "failed";
      await env.DB.prepare("INSERT INTO quotes (id, merchant_id, usd_amount, pi_amount, pi_usd_rate, buffer, source, status, expires_at, created_at, consumed_at) VALUES (?,?,?,?,?,?,?,'consumed',?,?,?)").bind(quoteId, s.session.merchant_id, usdAmount, piAmount, price.piUsdRate, DEFAULT_BUFFER, price.source, now + QUOTE_TTL_MS, now, now).run();
      await env.DB.prepare("INSERT INTO charges (id, merchant_id, quote_id, idempotency_key, pi_payment_id, product_ref, usd_amount, pi_amount_quoted, pi_amount_paid, pi_usd_rate, status, failure_reason, metadata, entitlement_granted, mode, created_at, approved_at, completed_at, failed_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,'test',?,?,?,?)")
        .bind(chargeId, s.session.merchant_id, quoteId, `sim-${chargeId}`, `sim_test_${chargeId.slice(0,12)}`, body?.productRef || "sandbox-checkout", usdAmount, piAmount, isFailed ? null : piAmount, price.piUsdRate, isFailed ? "failed" : "completed", isFailed ? "Simulated sandbox cancellation" : null, JSON.stringify({ customerHandle: body?.customerHandle || "@sandbox_pioneer", sandboxSimulated: true }), isFailed ? 0 : 1, now, isFailed ? null : now, isFailed ? null : now, isFailed ? now : null).run();
      const deliveryId = crypto.randomUUID();
      const payloadJson = JSON.stringify({ event: isFailed ? "charge.failed" : "charge.completed", chargeId, merchantId: s.session.merchant_id, mode: "test", usdAmount, piAmountQuoted: piAmount, timestamp: now });
      const sig = "sha256=" + (await hmacSha256Hex(payloadJson, `sandbox_secret_${s.session.merchant_id}`));
      await env.DB.prepare("INSERT INTO webhook_deliveries (id, merchant_id, charge_id, event_type, payload, signature, status, attempt_count, last_attempt_at, created_at, delivered_at) VALUES (?,?,?,?,?,?,'delivered',1,?,?,?)").bind(deliveryId, s.session.merchant_id, chargeId, isFailed ? "charge.failed" : "charge.completed", payloadJson, sig, now, now, now).run();
      if (body?.outcome === "partial_refund" || body?.outcome === "full_refund") {
        const rfUsd = body.outcome === "full_refund" ? usdAmount : round2(usdAmount / 2);
        const rfPi = round6((rfUsd / usdAmount) * piAmount);
        const isFull = rfUsd >= usdAmount;
        await env.DB.prepare("INSERT INTO refunds (id, charge_id, merchant_id, usd_amount, pi_amount, reason, status, created_at) VALUES (?,?,?,?,?,?,'recorded',?)").bind(crypto.randomUUID(), chargeId, s.session.merchant_id, rfUsd, rfPi, "Sandbox simulated refund", now).run();
        await env.DB.prepare("UPDATE charges SET status = ?, entitlement_granted = ? WHERE id = ?").bind(isFull ? "refunded" : "partially_refunded", isFull ? 0 : 1, chargeId).run();
      }
      const charge = await env.DB.prepare("SELECT * FROM charges WHERE id = ?").bind(chargeId).first();
      if (!isFailed) {
        await dispatchWorkerMerchantAlert(env, s.session.merchant_id, {
          eventType: "charge.completed",
          title: "Payment received (sandbox)",
          message: "Sandbox checkout payment simulated in Test Mode.",
          usdAmount: Number(usdAmount),
          piAmount: Number(piAmount),
          chargeId,
          customerHandle: body?.customerHandle || "@sandbox_pioneer",
          mode: "test",
        });
      }
      if (body?.outcome === "partial_refund" || body?.outcome === "full_refund") {
        const rfUsdAlert = body.outcome === "full_refund" ? usdAmount : round2(usdAmount / 2);
        await dispatchWorkerMerchantAlert(env, s.session.merchant_id, {
          eventType: "refund.recorded",
          title: "Refund recorded (sandbox)",
          message: "Sandbox simulated refund for charge " + chargeId.slice(0, 8) + ".",
          usdAmount: Number(rfUsdAlert),
          piAmount: Number(round6((rfUsdAlert / usdAmount) * piAmount)),
          chargeId,
          mode: "test",
        });
      }
      return json({ simulated: true, mode: "test", charge, webhookDeliveryId: deliveryId, receiptPath: `/receipt/${chargeId}` }, 201);
    }

    if (path === "/v1/dashboard/analytics" && method === "GET") {
      const s = await requireSession(request, env);
      if (s.error) return s.error;
      await ensureV2Tables(env);
      const modeF = url.searchParams.get("mode") || "all";
      const allCharges = (await env.DB.prepare("SELECT id, product_ref, usd_amount, pi_amount_quoted, pi_amount_paid, status, COALESCE(mode,'live') AS mode FROM charges WHERE merchant_id = ?").bind(s.session.merchant_id).all()).results || [];
      const charges = (modeF === "test" || modeF === "live") ? allCharges.filter((c) => c.mode === modeF) : allCharges;
      const chargeIds = new Set(charges.map((c) => c.id));
      const allRefunds = (await env.DB.prepare("SELECT charge_id, usd_amount, pi_amount FROM refunds WHERE merchant_id = ?").bind(s.session.merchant_id).all()).results || [];
      const refunds = allRefunds.filter((r) => chargeIds.has(r.charge_id));
      const paid = charges.filter((c) => ["completed", "partially_refunded", "refunded"].includes(c.status));
      const grossUsdVolume = round2(paid.reduce((a, c) => a + Number(c.usd_amount), 0));
      const grossPiVolume = round6(paid.reduce((a, c) => a + Number(c.pi_amount_paid ?? c.pi_amount_quoted), 0));
      const refundedUsd = round2(refunds.reduce((a, r) => a + Number(r.usd_amount), 0));
      const refundedPi = round6(refunds.reduce((a, r) => a + Number(r.pi_amount), 0));
      const totalCharges = charges.length;
      const completedCharges = paid.length;
      const conversionRate = totalCharges > 0 ? Math.round((completedCharges / totalCharges) * 1000) / 10 : 0;
      const refundedIds = new Set(refunds.map((r) => r.charge_id));
      const refundRate = completedCharges > 0 ? Math.round((refundedIds.size / completedCharges) * 1000) / 10 : 0;
      const prodMap = new Map();
      for (const c of paid) {
        const k = c.product_ref || "Direct Pi Checkout";
        const cur = prodMap.get(k) || { productRef: k, count: 0, usdVolume: 0, piVolume: 0 };
        cur.count += 1; cur.usdVolume = round2(cur.usdVolume + Number(c.usd_amount)); cur.piVolume = round6(cur.piVolume + Number(c.pi_amount_paid ?? c.pi_amount_quoted));
        prodMap.set(k, cur);
      }
      const topProducts = Array.from(prodMap.values()).sort((a, b) => b.usdVolume - a.usdVolume).slice(0, 5);
      return json({ mode: modeF, metrics: { grossPiVolume, grossUsdVolume, totalCharges, completedCharges, failedCharges: charges.filter((c) => c.status === "failed" || c.status === "rejected").length, pendingCharges: charges.filter((c) => c.status === "pending" || c.status === "approved").length, conversionRate, refundCount: refunds.length, refundedUsd, refundedPi, refundRate }, topProducts });
    }

    // Unknown /v1/* API route -> JSON 404

    // ── v3: POS Counter / Tablet QR Terminal ──────────────────────────────────
    if (path === "/v1/dashboard/pos/charges" && method === "POST") {
      const s = await requireSession(request, env);
      if (s.error) return s.error;
      await ensureV3WorkerTables(env);
      const body = (await parseBody(request)) || {};
      const usdAmount = centsToUsd(usdToCents(Number(body.usdAmount)));
      if (!Number.isFinite(usdAmount) || usdAmount <= 0 || usdAmount > 100000) {
        return errJson("INVALID_AMOUNT", "Valid usdAmount is required", 400);
      }
      const price = await getPiUsdPrice(env);
      if (!price || !price.piUsdRate) return errJson("PRICE_FEED_UNAVAILABLE", "Live Pi price feeds unavailable", 503);
      const piAmount = computePiAmountStroops(usdAmount, price.piUsdRate, DEFAULT_BUFFER);
      const now = Date.now();
      const quoteId = crypto.randomUUID();
      const chargeId = crypto.randomUUID();
      const posId = crypto.randomUUID();
      const clientToken = "ctok_" + randomHex(16);
      const mode = body.mode === "live" ? "live" : "test";
      await env.DB.batch([
        env.DB.prepare("INSERT INTO quotes (id, merchant_id, usd_amount, pi_amount, pi_usd_rate, buffer, source, status, expires_at, created_at, consumed_at) VALUES (?,?,?,?,?,?,?,'consumed',?,?,?)")
          .bind(quoteId, s.session.merchant_id, usdAmount, piAmount, price.piUsdRate, DEFAULT_BUFFER, price.source, now + QUOTE_TTL_MS, now, now),
        env.DB.prepare("INSERT INTO charges (id, merchant_id, quote_id, idempotency_key, product_ref, usd_amount, pi_amount_quoted, pi_usd_rate, status, metadata, mode, created_at, client_token) VALUES (?,?,?,?,'pos',?,?,?,'pending',?,?,?,?)")
          .bind(chargeId, s.session.merchant_id, quoteId, posId, usdAmount, piAmount, price.piUsdRate, JSON.stringify({ posId, note: body.note || null }), mode, now, clientToken),
        env.DB.prepare("INSERT INTO pos_charges (id, merchant_id, charge_id, quote_id, usd_amount, pi_amount, pi_usd_rate, note, mode, status, created_at) VALUES (?,?,?,?,?,?,?,?,?,'pending',?)")
          .bind(posId, s.session.merchant_id, chargeId, quoteId, usdAmount, piAmount, price.piUsdRate, body.note || null, mode, now),
      ]);
      const payUrl = `/pay/pos/${posId}`;
      return json({ posCharge: { id: posId, chargeId, quoteId, usdAmount, piAmount, piUsdRate: price.piUsdRate, note: body.note || null, mode, status: "pending", expiresAt: now + QUOTE_TTL_MS, createdAt: now, paidAt: null }, payUrl, qrPayload: payUrl }, 201);
    }

    if (path === "/v1/dashboard/pos/charges" && method === "GET") {
      const s = await requireSession(request, env);
      if (s.error) return s.error;
      await ensureV3WorkerTables(env);
      const rows = await env.DB.prepare("SELECT * FROM pos_charges WHERE merchant_id = ? ORDER BY created_at DESC LIMIT 25").bind(s.session.merchant_id).all();
      return json({ posCharges: rows.results ?? [] });
    }

    const posSimMatch = path.match(/^\/v1\/dashboard\/pos\/charges\/([^/]+)\/simulate$/);
    if (posSimMatch && method === "POST") {
      const s = await requireSession(request, env);
      if (s.error) return s.error;
      await ensureV3WorkerTables(env);
      const pos = await env.DB.prepare("SELECT * FROM pos_charges WHERE id = ? AND merchant_id = ?").bind(posSimMatch[1], s.session.merchant_id).first();
      if (!pos) return errJson("NOT_FOUND", "POS charge not found", 404);
      if (pos.mode !== "test") return errJson("SANDBOX_TEST_MODE_ONLY", "POS simulation is strictly restricted to Test Mode", 403);
      const now = Date.now();
      await env.DB.batch([
        env.DB.prepare("UPDATE charges SET status='completed', entitlement_granted=1, pi_amount_paid=?, completed_at=? WHERE id=?").bind(pos.pi_amount, now, pos.charge_id),
        env.DB.prepare("UPDATE pos_charges SET status='completed', paid_at=? WHERE id=?").bind(now, pos.id),
      ]);
      const updatedCharge = await env.DB.prepare("SELECT * FROM charges WHERE id=?").bind(pos.charge_id).first();
      if (updatedCharge) await enqueueWorkerWebhook(env, s.session.merchant_id, updatedCharge, "charge.completed");
      await dispatchWorkerMerchantAlert(env, s.session.merchant_id, {
        eventType: "charge.completed",
        title: "POS Sale Completed (Test)",
        message: pos.note ? "POS Counter: " + pos.note : "In-person POS QR payment settled.",
        usdAmount: Number(pos.usd_amount),
        piAmount: Number(pos.pi_amount),
        chargeId: pos.charge_id,
        mode: "test",
      });
      return json({ posCharge: { ...pos, status: "completed", paidAt: now }, receiptUrl: `/receipt/${pos.charge_id}` });
    }

    // ── v3: x402 HTTP 402 Demo & Tester ───────────────────────────────────────
    if (path === "/v1/x402/demo" && method === "GET") {
      const auth = await requireMerchantApiKey(request, env, { requireSecret: true });
      if (auth.error) return auth.error;
      const proof = (request.headers.get("X-Payment-Proof") || "").trim();
      if (proof) {
        const ch = await env.DB.prepare("SELECT id, status, entitlement_granted FROM charges WHERE id = ? AND merchant_id = ?").bind(proof, auth.merchant.id).first();
        if (ch && ch.status === "completed" && Number(ch.entitlement_granted) === 1) {
          return json({ ok: true, protocol: "PiPeg-x402", message: "Payment verified! Resource unlocked.", chargeId: ch.id }, 200, { "X-Payment-Settled": "true" });
        }
      }
      const price = await getPiUsdPrice(env);
      if (!price || !price.piUsdRate) return errJson("PRICE_FEED_UNAVAILABLE", "Live Pi price feeds unavailable", 503);
      const piAmount = computePiAmountStroops(0.25, price.piUsdRate, DEFAULT_BUFFER);
      const now = Date.now();
      const quoteId = crypto.randomUUID();
      const chargeId = crypto.randomUUID();
      await env.DB.batch([
        env.DB.prepare("INSERT INTO quotes (id, merchant_id, usd_amount, pi_amount, pi_usd_rate, buffer, source, status, expires_at, created_at, consumed_at) VALUES (?,?,?,?,?,?,?,'consumed',?,?,?)")
          .bind(quoteId, auth.merchant.id, 0.25, piAmount, price.piUsdRate, DEFAULT_BUFFER, price.source, now + QUOTE_TTL_MS, now, now),
        env.DB.prepare("INSERT INTO charges (id, merchant_id, quote_id, idempotency_key, product_ref, usd_amount, pi_amount_quoted, pi_usd_rate, status, created_at) VALUES (?,?,?,?,'x402',?,?,?,'pending',?)")
          .bind(chargeId, auth.merchant.id, quoteId, "x402-" + chargeId, 0.25, piAmount, price.piUsdRate, now),
      ]);
      const challenge = { protocol: "PiPeg-x402", amountPi: piAmount, quoteId, chargeId, payUrl: `/pay/pos/${chargeId}`, expiresAt: now + QUOTE_TTL_MS };
      return json({ error: { code: "PAYMENT_REQUIRED", message: "Pay and retry with X-Payment-Proof: <chargeId>" }, paymentRequired: challenge }, 402, {
        "WWW-Authenticate": "PiPeg-x402",
        "X-Payment-Required": JSON.stringify(challenge),
      });
    }

    // ── v3: Instant Merchant Alerts ───────────────────────────────────────────
    if (path === "/v1/dashboard/alerts/channels" && method === "GET") {
      const s = await requireSession(request, env);
      if (s.error) return s.error;
      await ensureV3WorkerTables(env);
      const rows = (await env.DB.prepare("SELECT * FROM alert_channels WHERE merchant_id = ? ORDER BY created_at DESC").bind(s.session.merchant_id).all()).results ?? [];
      const channels = [];
      for (const r of rows) {
        if (r.type === "telegram") {
          let masked = "••••";
          try {
            const raw = workerIsEncryptedVaultValue(r.target)
              ? await workerDecryptSecret(env, r.target, workerAlertChannelVaultAad(s.session.merchant_id, "telegram"))
              : r.target;
            masked = workerMaskTelegramTarget(raw);
          } catch {
            masked = "•••• (encrypted)";
          }
          channels.push({ ...r, target: masked, targetMasked: true });
        } else {
          channels.push(r);
        }
      }
      return json({ channels });
    }
    if (path === "/v1/dashboard/alerts/channels" && method === "POST") {
      const s = await requireSession(request, env);
      if (s.error) return s.error;
      await ensureV3WorkerTables(env);
      const body = (await parseBody(request)) || {};
      if (!["telegram", "discord", "push"].includes(body.type) || !body.label || !body.target) {
        return errJson("INVALID_REQUEST", "type, label, and target are required", 400);
      }
      if (body.type === "discord") {
        const ssrf = validateWorkerWebhookUrl(body.target);
        if (!ssrf.ok) return errJson("INVALID_WEBHOOK_URL", ssrf.reason, 400);
      }
      let storedTarget = String(body.target).slice(0, 500);
      let responseTarget = storedTarget;
      if (body.type === "telegram") {
        try {
          storedTarget = await workerEncryptSecret(env, storedTarget, workerAlertChannelVaultAad(s.session.merchant_id, "telegram"));
        } catch (err) {
          if (err && err.code === "VAULT_KEY_UNCONFIGURED") return errJson("VAULT_KEY_UNCONFIGURED", err.message, 503);
          return errJson("VAULT_ERROR", err instanceof Error ? err.message : "Could not encrypt Telegram token", 500);
        }
        responseTarget = workerMaskTelegramTarget(body.target);
      }
      const id = crypto.randomUUID();
      const now = Date.now();
      await env.DB.prepare("INSERT INTO alert_channels (id, merchant_id, type, label, target, enabled, created_at, updated_at) VALUES (?,?,?,?,?,1,?,?)")
        .bind(id, s.session.merchant_id, body.type, String(body.label).slice(0, 80), storedTarget, now, now).run();
      return json({ channel: { id, type: body.type, label: body.label, target: responseTarget, ...(body.type === "telegram" ? { targetMasked: true } : {}), enabled: 1, created_at: now } }, 201);
    }
    if (path === "/v1/dashboard/alerts/test" && method === "POST") {
      const s = await requireSession(request, env);
      if (s.error) return s.error;
      await ensureV3WorkerTables(env);
      const ev = { eventType: "alert.test", title: "Test Payment Alert", message: "Your PegPay instant payment alerts are connected and ready.", usdAmount: 19.99, piAmount: 375.12, chargeId: "chg_test_preview", customerHandle: "@pioneer_demo", mode: "test" };
      const result = await dispatchWorkerMerchantAlert(env, s.session.merchant_id, ev);
      const preview = { eventType: "charge.completed", title: "Payment Received", message: "Customer paid via PegPay Checkout", usdAmount: 19.99, piAmount: 375.12, mode: "test" };
      return json({ sent: true, ...result, templates: { telegram: formatWorkerTelegramAlert(preview, "<CHAT_ID>"), discord: formatWorkerDiscordAlert(preview) } });
    }

    if (path === "/v1/dashboard/alerts/feed" && method === "GET") {
      const s = await requireSession(request, env);
      if (s.error) return s.error;
      await ensureV3WorkerTables(env);
      const rows = await env.DB.prepare("SELECT * FROM alert_events WHERE merchant_id = ? ORDER BY created_at DESC LIMIT 40").bind(s.session.merchant_id).all();
      return json({ events: rows.results ?? [] });
    }

    // ── v3: Recurring Subscriptions & Renewals ────────────────────────────────
    if (path === "/v1/dashboard/subscriptions" && method === "GET") {
      const s = await requireSession(request, env);
      if (s.error) return s.error;
      await ensureV3WorkerTables(env);
      const rows = await env.DB.prepare("SELECT * FROM subscriptions WHERE merchant_id = ? ORDER BY created_at DESC LIMIT 50").bind(s.session.merchant_id).all();
      const renewalRows = ((await env.DB.prepare("SELECT * FROM subscription_renewals WHERE merchant_id = ? ORDER BY created_at DESC LIMIT 100").bind(s.session.merchant_id).all()).results) || [];
      const bySub = new Map();
      for (const r of renewalRows) {
        const sid = String(r.subscription_id);
        if (!bySub.has(sid)) bySub.set(sid, []);
        bySub.get(sid).push(r);
      }
      return json({
        subscriptions: (rows.results ?? []).map((sub) => ({ ...sub, renewals: (bySub.get(sub.id) ?? []).slice(0, 10) })),
        mainnetHook: { adapter: "live_pirc2", featureFlag: "PI_MAINNET_PIRC2_ENABLED", enabled: isWorkerMainnetPiRC2Enabled(env) },
      });
    }
    if (path === "/v1/dashboard/subscriptions" && method === "POST") {
      const s = await requireSession(request, env);
      if (s.error) return s.error;
      await ensureV3WorkerTables(env);
      const body = (await parseBody(request)) || {};
      const usdAmount = centsToUsd(usdToCents(Number(body.usdAmount)));
      if (!body.customerHandle || !body.planName || !Number.isFinite(usdAmount) || usdAmount <= 0) {
        return errJson("INVALID_REQUEST", "customerHandle, planName, and positive usdAmount required", 400);
      }
      const interval = ["weekly", "monthly", "yearly"].includes(body.interval) ? body.interval : "monthly";
      const intervalMs = interval === "weekly" ? 7 * 86400000 : interval === "yearly" ? 365 * 86400000 : 30 * 86400000;
      const id = crypto.randomUUID();
      const now = Date.now();
      await env.DB.prepare("INSERT INTO subscriptions (id, merchant_id, customer_handle, plan_name, usd_amount, interval, status, adapter, mode, next_billing_at, renewal_count, created_at, updated_at) VALUES (?,?,?,?,?,?,'active','simulated_pirc2',?,?,0,?,?)")
        .bind(id, s.session.merchant_id, String(body.customerHandle), String(body.planName), usdAmount, interval, body.mode === "live" ? "live" : "test", now + intervalMs, now, now).run();
      const sub = await env.DB.prepare("SELECT * FROM subscriptions WHERE id = ?").bind(id).first();
      return json({ subscription: sub }, 201);
    }



    if (path === "/v1/dashboard/subscriptions/run-due" && method === "POST") {
      const s = await requireSession(request, env);
      if (s.error) return s.error;
      await ensureV2Tables(env);
      await ensureV3WorkerTables(env);
      const due = ((await env.DB.prepare("SELECT * FROM subscriptions WHERE merchant_id = ? AND status = 'active' AND next_billing_at <= ? ORDER BY next_billing_at ASC").bind(s.session.merchant_id, Date.now()).all()).results) || [];
      const results = [];
      for (const sub of due) {
        try {
          const renewal = await executeWorkerRenewal(env, sub);
          results.push({ subscriptionId: sub.id, status: "succeeded", renewal });
        } catch (err) {
          results.push({ subscriptionId: sub.id, status: "failed", error: err instanceof Error ? err.message : String(err) });
        }
      }
      return json({ processed: results.length, results });
    }

    const subRenewMatch = path.match(/^\/v1\/dashboard\/subscriptions\/([^/]+)\/renew$/);
    if (subRenewMatch && method === "POST") {
      const s = await requireSession(request, env);
      if (s.error) return s.error;
      await ensureV2Tables(env);
      await ensureV3WorkerTables(env);
      const sub = await env.DB.prepare("SELECT * FROM subscriptions WHERE id = ? AND merchant_id = ?").bind(decodeURIComponent(subRenewMatch[1]), s.session.merchant_id).first();
      if (!sub) return errJson("NOT_FOUND", "Subscription not found", 404);
      if (sub.status !== "active") return errJson("SUBSCRIPTION_NOT_ACTIVE", "Cannot renew subscription with status '" + sub.status + "'", 409);
      let renewal;
      try {
        renewal = await executeWorkerRenewal(env, sub);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.startsWith("PIRC2_MAINNET_NOT_ACTIVE")) return errJson("PIRC2_MAINNET_NOT_ACTIVE", msg, 409);
        if (msg.startsWith("PRICE_FEED_UNAVAILABLE")) return errJson("PRICE_FEED_UNAVAILABLE", msg, 503);
        return errJson("RENEWAL_FAILED", msg, 500);
      }
      const updated = await env.DB.prepare("SELECT * FROM subscriptions WHERE id = ?").bind(sub.id).first();
      return json({ renewal, subscription: updated }, 201);
    }

    const subStatusMatch = path.match(/^\/v1\/dashboard\/subscriptions\/([^/]+)\/(pause|resume|cancel)$/);
    if (subStatusMatch && method === "POST") {
      const s = await requireSession(request, env);
      if (s.error) return s.error;
      await ensureV3WorkerTables(env);
      const action = subStatusMatch[2];
      const target = action === "pause" ? "paused" : action === "resume" ? "active" : "cancelled";
      const sub = await env.DB.prepare("SELECT * FROM subscriptions WHERE id = ? AND merchant_id = ?").bind(decodeURIComponent(subStatusMatch[1]), s.session.merchant_id).first();
      if (!sub) return errJson("NOT_FOUND", "Subscription not found", 404);
      if (sub.status === "cancelled" && target !== "cancelled") return errJson("SUBSCRIPTION_CANCELLED", "Cancelled subscriptions cannot be resumed", 409);
      await env.DB.prepare("UPDATE subscriptions SET status = ?, updated_at = ? WHERE id = ?").bind(target, Date.now(), sub.id).run();
      const updated = await env.DB.prepare("SELECT * FROM subscriptions WHERE id = ?").bind(sub.id).first();
      return json({ subscription: updated });
    }


    // ── Portable Support & Feedback Hub (mirrors Express src/support/routes.ts) ──
    if (path === "/v1/support/tickets" || path.startsWith("/v1/support/tickets/") || path === "/v1/support/feedback" || path.startsWith("/v1/support/feedback/") || path === "/v1/admin/support/tickets" || path.startsWith("/v1/admin/support/")) {
      await ensureSupportWorkerTables(env);
      const url = new URL(request.url);
      const supportSession = async () => {
        const a = await requireSession(request, env);
        return a.error ? null : a.session;
      };
      // Owned tickets (merchant_id or pi_uid set) require a session matching the owner; anonymous tickets are accessible by id.
      const workerTicketAccessDenied = (ticket, session) => {
        const isOwned = Boolean(ticket.merchant_id || ticket.pi_uid);
        const matchesOwner = Boolean(
          session && (
            (ticket.merchant_id && ticket.merchant_id === session.merchant_id) ||
            (ticket.pi_uid && ticket.pi_uid === session.pi_uid)
          )
        );
        return isOwned && !matchesOwner;
      };
      const ticketWithMessages = async (id) => {
        const ticket = await env.DB.prepare("SELECT * FROM support_tickets WHERE id = ?").bind(id).first();
        if (!ticket) return null;
        const msgs = await env.DB.prepare("SELECT * FROM ticket_messages WHERE ticket_id = ? ORDER BY created_at ASC").bind(id).all();
        return { ticket, messages: msgs.results ?? [] };
      };
      const CATS = ["payment_issue", "bug_report", "feature_request", "account_api_help"];
      const STATUSES = ["open", "in_review", "resolved"];
      const PRIORITIES = ["low", "normal", "high", "urgent"];
      const FB_STATUSES = ["planned", "building", "live"];
      const str = (v) => (typeof v === "string" ? v.trim() : "");

      if (method === "POST" && path === "/v1/support/tickets") {
        const b = (await parseBody(request)) || {};
        if (!CATS.includes(b.category)) return errJson("INVALID_REQUEST", "Invalid category", 400);
        const subject = str(b.subject), bodyText = str(b.body);
        if (subject.length < 3 || subject.length > 160) return errJson("INVALID_REQUEST", "subject must be 3-160 characters", 400);
        if (bodyText.length < 5 || bodyText.length > 4000) return errJson("INVALID_REQUEST", "body must be 5-4000 characters", 400);
        if (b.linkedChargeId != null && (typeof b.linkedChargeId !== "string" || b.linkedChargeId.trim().length > 80)) return errJson("INVALID_REQUEST", "linkedChargeId too long", 400);
        const att = workerValidateSupportAttachment(b.attachmentData);
        if (!att.ok) return errJson("INVALID_ATTACHMENT", att.error, 400);
        const session = await supportSession();
        const now = Date.now();
        const id = "tkt_" + crypto.randomUUID().replace(/-/g, "").slice(0, 16);
        const msgId = "tmsg_" + crypto.randomUUID().replace(/-/g, "").slice(0, 16);
        const app = (str(b.app) || "pegpay").toLowerCase().slice(0, 40);
        const priority = b.category === "payment_issue" ? "high" : "normal";
        const ctx = b.context && typeof b.context === "object" ? JSON.stringify(b.context).slice(0, 4000) : null;
        await env.DB.prepare("INSERT INTO support_tickets (id, app, merchant_id, pi_uid, pi_username, category, subject, body, linked_charge_id, context_json, status, priority, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,'open',?,?,?)")
          .bind(id, app, session?.merchant_id ?? null, session?.pi_uid ?? null, session?.pi_username ?? null, b.category, subject.slice(0, 160), bodyText.slice(0, 4000), str(b.linkedChargeId).slice(0, 80) || null, ctx, priority, now, now).run();
        await env.DB.prepare("INSERT INTO ticket_messages (id, ticket_id, author_role, body, attachment_data, created_at) VALUES (?,?,'user',?,?,?)")
          .bind(msgId, id, bodyText.slice(0, 4000), att.value, now).run();
        const ticket = await env.DB.prepare("SELECT * FROM support_tickets WHERE id = ?").bind(id).first();
        const initialMessage = await env.DB.prepare("SELECT * FROM ticket_messages WHERE id = ?").bind(msgId).first();
        const hook = String(env.SUPPORT_ALERT_WEBHOOK_URL || "").trim();
        if (hook) {
          try { await fetch(hook, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: "[" + ticket.app.toUpperCase() + " Support · " + ticket.category + "] " + ticket.subject + " (Ticket " + ticket.id + ")" }) }); } catch {}
        }
        return json({ ticket, initialMessage }, 201);
      }

      if (method === "GET" && path === "/v1/support/tickets") {
        const session = await supportSession();
        const app = (url.searchParams.get("app") || "pegpay").trim().toLowerCase();
        const ids = (url.searchParams.get("ids") || "").split(",").map((s) => s.trim()).filter(Boolean).slice(0, 20);
        const ph = ids.map(() => "?").join(",");
        let tickets = [];
        if (session && (session.merchant_id || session.pi_uid)) {
          const owned = await env.DB.prepare("SELECT * FROM support_tickets WHERE app = ? AND ((merchant_id IS NOT NULL AND merchant_id = ?) OR (pi_uid IS NOT NULL AND pi_uid = ?)) ORDER BY updated_at DESC LIMIT 50")
            .bind(app, session.merchant_id ?? "__none__", session.pi_uid ?? "__none__").all();
          tickets = owned.results ?? [];
          if (ids.length > 0) {
            const anon = await env.DB.prepare("SELECT * FROM support_tickets WHERE app = ? AND id IN (" + ph + ") AND merchant_id IS NULL AND pi_uid IS NULL").bind(app, ...ids).all();
            const seen = new Set(tickets.map((t) => t.id));
            tickets = [...tickets, ...(anon.results ?? []).filter((t) => !seen.has(t.id))].sort((a, b) => b.updated_at - a.updated_at);
          }
        } else if (ids.length > 0) {
          // Unauthenticated: ?ids= lookups are restricted strictly to anonymous tickets.
          const anon = await env.DB.prepare("SELECT * FROM support_tickets WHERE app = ? AND id IN (" + ph + ") AND merchant_id IS NULL AND pi_uid IS NULL ORDER BY updated_at DESC").bind(app, ...ids).all();
          tickets = anon.results ?? [];
        }
        return json({ tickets });
      }

      const tGet = path.match(/^\/v1\/support\/tickets\/([^/]+)$/);
      if (method === "GET" && tGet) {
        const session = await supportSession();
        const found = await ticketWithMessages(decodeURIComponent(tGet[1]));
        if (!found) return errJson("NOT_FOUND", "Ticket not found", 404);
        if (workerTicketAccessDenied(found.ticket, session)) return errJson("FORBIDDEN", "Not authorized to view this ticket", 403);
        return json(found);
      }

      const tMsg = path.match(/^\/v1\/support\/tickets\/([^/]+)\/messages$/);
      if (method === "POST" && tMsg) {
        const b = (await parseBody(request)) || {};
        const bodyText = str(b.body);
        if (bodyText.length < 1 || bodyText.length > 4000) return errJson("INVALID_REQUEST", "Reply body must be 1-4000 characters", 400);
        const att = workerValidateSupportAttachment(b.attachmentData);
        if (!att.ok) return errJson("INVALID_ATTACHMENT", att.error, 400);
        const session = await supportSession();
        const ticketId = decodeURIComponent(tMsg[1]);
        const existing = await ticketWithMessages(ticketId);
        if (!existing) return errJson("NOT_FOUND", "Ticket not found", 404);
        if (workerTicketAccessDenied(existing.ticket, session)) return errJson("FORBIDDEN", "Not authorized to reply to this ticket", 403);
        const msgId = "tmsg_" + crypto.randomUUID().replace(/-/g, "").slice(0, 16);
        const now = Date.now();
        await env.DB.prepare("INSERT INTO ticket_messages (id, ticket_id, author_role, body, attachment_data, created_at) VALUES (?,?,'user',?,?,?)")
          .bind(msgId, ticketId, bodyText.slice(0, 4000), att.value, now).run();
        await env.DB.prepare("UPDATE support_tickets SET updated_at = ? WHERE id = ?").bind(now, ticketId).run();
        const message = await env.DB.prepare("SELECT * FROM ticket_messages WHERE id = ?").bind(msgId).first();
        return json({ message }, 201);
      }

      const listFeedback = async (app, voterKey) => {
        const rows = await env.DB.prepare(
          "SELECT fp.*, (SELECT COUNT(*) FROM feedback_votes fv WHERE fv.post_id = fp.id) AS vote_count, CASE WHEN ? IS NOT NULL AND EXISTS (SELECT 1 FROM feedback_votes fv2 WHERE fv2.post_id = fp.id AND fv2.voter_key = ?) THEN 1 ELSE 0 END AS voted FROM feedback_posts fp WHERE fp.app = ? ORDER BY vote_count DESC, fp.created_at DESC LIMIT 60"
        ).bind(voterKey ?? null, voterKey ?? null, app).all();
        return (rows.results ?? []).map((r) => ({ ...r, vote_count: Number(r.vote_count ?? 0), voted: Number(r.voted) === 1 }));
      };

      if (method === "GET" && path === "/v1/support/feedback") {
        const session = await supportSession();
        const app = (url.searchParams.get("app") || "pegpay").trim().toLowerCase() || "pegpay";
        const queryVoter = (url.searchParams.get("voterKey") || "").trim();
        const voterKey = session?.pi_uid ? "pi:" + session.pi_uid : queryVoter || null;
        return json({ posts: await listFeedback(app, voterKey) });
      }

      if (method === "POST" && path === "/v1/support/feedback") {
        const b = (await parseBody(request)) || {};
        const title = str(b.title), desc = str(b.description);
        if (title.length < 3 || title.length > 140) return errJson("INVALID_REQUEST", "title must be 3-140 characters", 400);
        if (desc.length < 5 || desc.length > 1500) return errJson("INVALID_REQUEST", "description must be 5-1500 characters", 400);
        const session = await supportSession();
        const voterKey = session?.pi_uid ? "pi:" + session.pi_uid : (str(b.voterKey).slice(0, 120) || null);
        const app = (str(b.app) || "pegpay").toLowerCase().slice(0, 40);
        const id = "fb_" + crypto.randomUUID().replace(/-/g, "").slice(0, 16);
        const now = Date.now();
        await env.DB.prepare("INSERT INTO feedback_posts (id, app, title, description, status, created_by, created_at) VALUES (?,?,?,?,'planned',?,?)")
          .bind(id, app, title, desc, session?.pi_username ?? null, now).run();
        if (voterKey) await env.DB.prepare("INSERT OR IGNORE INTO feedback_votes (post_id, voter_key, created_at) VALUES (?,?,?)").bind(id, voterKey, now).run();
        const post = (await listFeedback(app, voterKey)).find((p) => p.id === id);
        return json({ post }, 201);
      }

      const fbVote = path.match(/^\/v1\/support\/feedback\/([^/]+)\/vote$/);
      if (method === "POST" && fbVote) {
        const b = (await parseBody(request)) || {};
        const session = await supportSession();
        const voterKey = session?.pi_uid ? "pi:" + session.pi_uid : str(b.voterKey).slice(0, 120);
        if (!voterKey) return errJson("VOTER_KEY_REQUIRED", "Sign in or supply voterKey to vote", 400);
        const postId = decodeURIComponent(fbVote[1]);
        const post = await env.DB.prepare("SELECT id, app FROM feedback_posts WHERE id = ?").bind(postId).first();
        if (!post) return errJson("NOT_FOUND", "Feedback post not found", 404);
        const existingVote = await env.DB.prepare("SELECT 1 AS x FROM feedback_votes WHERE post_id = ? AND voter_key = ?").bind(postId, voterKey).first();
        let voted;
        if (existingVote) {
          await env.DB.prepare("DELETE FROM feedback_votes WHERE post_id = ? AND voter_key = ?").bind(postId, voterKey).run();
          voted = false;
        } else {
          await env.DB.prepare("INSERT OR IGNORE INTO feedback_votes (post_id, voter_key, created_at) VALUES (?,?,?)").bind(postId, voterKey, Date.now()).run();
          voted = true;
        }
        const updated = (await listFeedback(post.app, voterKey)).find((p) => p.id === postId);
        return json({ post: updated, voted });
      }

      if (path === "/v1/admin/support/tickets" || path.startsWith("/v1/admin/support/")) {
        const adminErr = workerRequireSupportAdmin(request, env);
        if (adminErr) return adminErr;

        if (method === "GET" && path === "/v1/admin/support/tickets") {
          const appF = (url.searchParams.get("app") || "").trim().toLowerCase();
          const stF = (url.searchParams.get("status") || "").trim();
          const clauses = [], args = [];
          if (appF) { clauses.push("app = ?"); args.push(appF); }
          if (stF && STATUSES.includes(stF)) { clauses.push("status = ?"); args.push(stF); }
          const rows = await env.DB.prepare("SELECT * FROM support_tickets " + (clauses.length ? "WHERE " + clauses.join(" AND ") + " " : "") + "ORDER BY updated_at DESC LIMIT 100").bind(...args).all();
          return json({ tickets: rows.results ?? [] });
        }

        const aReply = path.match(/^\/v1\/admin\/support\/tickets\/([^/]+)\/reply$/);
        if (method === "POST" && aReply) {
          const b = (await parseBody(request)) || {};
          const bodyText = str(b.body);
          if (bodyText.length < 1 || bodyText.length > 4000) return errJson("INVALID_REQUEST", "Invalid reply", 400);
          const ticketId = decodeURIComponent(aReply[1]);
          const ticket = await env.DB.prepare("SELECT id, status FROM support_tickets WHERE id = ?").bind(ticketId).first();
          if (!ticket) return errJson("NOT_FOUND", "Ticket not found", 404);
          const msgId = "tmsg_" + crypto.randomUUID().replace(/-/g, "").slice(0, 16);
          const now = Date.now();
          await env.DB.prepare("INSERT INTO ticket_messages (id, ticket_id, author_role, body, attachment_data, created_at) VALUES (?,?,'team',?,NULL,?)").bind(msgId, ticketId, bodyText.slice(0, 4000), now).run();
          await env.DB.prepare("UPDATE support_tickets SET status = ?, updated_at = ? WHERE id = ?").bind(ticket.status === "open" ? "in_review" : ticket.status, now, ticketId).run();
          const message = await env.DB.prepare("SELECT * FROM ticket_messages WHERE id = ?").bind(msgId).first();
          const updated = await ticketWithMessages(ticketId);
          return json({ message, ticket: updated?.ticket }, 201);
        }

        const aPatch = path.match(/^\/v1\/admin\/support\/tickets\/([^/]+)$/);
        if (method === "PATCH" && aPatch) {
          const b = (await parseBody(request)) || {};
          if (b.status !== undefined && !STATUSES.includes(b.status)) return errJson("INVALID_REQUEST", "Invalid status or priority", 400);
          if (b.priority !== undefined && !PRIORITIES.includes(b.priority)) return errJson("INVALID_REQUEST", "Invalid status or priority", 400);
          const ticketId = decodeURIComponent(aPatch[1]);
          const existing = await env.DB.prepare("SELECT * FROM support_tickets WHERE id = ?").bind(ticketId).first();
          if (!existing) return errJson("NOT_FOUND", "Ticket not found", 404);
          await env.DB.prepare("UPDATE support_tickets SET status = ?, priority = ?, updated_at = ? WHERE id = ?")
            .bind(b.status ?? existing.status, b.priority ?? existing.priority, Date.now(), ticketId).run();
          return json({ ticket: await env.DB.prepare("SELECT * FROM support_tickets WHERE id = ?").bind(ticketId).first() });
        }

        const fPatch = path.match(/^\/v1\/admin\/support\/feedback\/([^/]+)$/);
        if (method === "PATCH" && fPatch) {
          const b = (await parseBody(request)) || {};
          if (!FB_STATUSES.includes(b.status)) return errJson("INVALID_REQUEST", "Invalid feedback status", 400);
          const postId = decodeURIComponent(fPatch[1]);
          const existing = await env.DB.prepare("SELECT id, app FROM feedback_posts WHERE id = ?").bind(postId).first();
          if (!existing) return errJson("NOT_FOUND", "Feedback post not found", 404);
          await env.DB.prepare("UPDATE feedback_posts SET status = ? WHERE id = ?").bind(b.status, postId).run();
          const post = (await listFeedback(existing.app, null)).find((p) => p.id === postId) ?? null;
          return json({ post });
        }
      }
    }

    // ── Pro+ Custom Checkout & Receipt Branding (mirrors Express dashboard routes) ──
    if (path === "/v1/dashboard/branding" && (method === "GET" || method === "PUT")) {
      const auth = await requireSession(request, env);
      if (auth.error) return auth.error;
      await ensureWorkerMerchantVaultColumns(env);
      const { isPaid, effective, branding } = await workerGetMerchantBrandingIfEntitled(env, auth.session.merchant_id);
      if (method === "GET") return json({ branding, allowed: isPaid, tier: effective.tier });
      if (!auth.session.merchant_id) return errJson("NO_MERCHANT", "No merchant linked to session", 403);
      if (!isPaid) return json({ error: { code: "TIER_UPGRADE_REQUIRED", message: "Custom checkout & receipt branding requires PegPay Pro or Studio.", upgradeUrl: "/pricing" } }, 402);
      let validated;
      try { validated = workerValidateBrandingInput((await parseBody(request)) || {}); }
      catch (e) { return errJson("INVALID_BRANDING", e instanceof Error ? e.message : "Invalid branding settings", 400); }
      await env.DB.prepare("UPDATE merchants SET brand_logo_url = ?, brand_accent_color = ?, brand_thank_you = ?, updated_at = ? WHERE id = ?")
        .bind(validated.logoUrl, validated.accentColor, validated.thankYou, Date.now(), auth.session.merchant_id).run();
      return json({ branding: validated, saved: true });
    }

    if (path.startsWith("/v1/")) {
      return errJson("NOT_FOUND", "Endpoint not found", 404);
    }

    // Serve the real WooCommerce PHP plugin file (mirrors Express app.ts)
    if ((method === "GET" || method === "HEAD") && path === "/downloads/pegpay-woocommerce.php") {
      return new Response(method === "HEAD" ? null : WOOCOMMERCE_PLUGIN_PHP, {
        status: 200,
        headers: { "Content-Type": "application/x-httpd-php; charset=utf-8", "Content-Disposition": 'attachment; filename="pegpay-woocommerce.php"' },
      });
    }

    // ── Static Assets & SPA Fallback ──────────────────────────────────────────
    if (method === "GET" || method === "HEAD") {
      const exact = ASSETS[path];
      if (exact) {
        // Binary assets (.png/.ico/.woff2) are stored base64-encoded in assets.js; decode to raw bytes.
        const isBinaryAsset = /^(image\/(png|x-icon|vnd\.microsoft\.icon)|font\/woff2?|application\/octet-stream)/.test(exact.contentType);
        const exactBody = isBinaryAsset ? workerB64ToBytes(exact.body) : exact.body;
        return new Response(method === "HEAD" ? null : exactBody, {
          status: 200,
          headers: {
            "Content-Type": exact.contentType,
            "Cache-Control": path.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "public, max-age=300",
            "X-Content-Type-Options": "nosniff",
            ...(exact.contentType.startsWith("text/html") ? { "Content-Security-Policy": CONTENT_SECURITY_POLICY } : {}),
          },
        });
      }
      // Only known SPA routes get the app shell; unknown paths return a real HTTP 404.
      if (isSpaRoute(path)) {
      const indexAsset = ASSETS["/index.html"];
      // Missing /pay/:slug or /receipt/:id: still render the friendly SPA recovery page, but as a real HTTP 404.
      if (await isMissingPublicResource(env, path)) {
        return new Response(method === "HEAD" ? null : withMissingSpaResource(indexAsset.body, path), {
          status: 404,
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-cache",
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": CONTENT_SECURITY_POLICY,
            "Referrer-Policy": "no-referrer",
            "X-Robots-Tag": NOT_FOUND_ROBOTS,
          },
        });
      }
      return new Response(method === "HEAD" ? null : withSpaRouteTitle(indexAsset.body, path), {
        status: 200,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-cache",
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": CONTENT_SECURITY_POLICY,
          "Referrer-Policy": "no-referrer",
        },
      });
      }
      if (isAssetPath(path)) {
        return new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
      }
      return notFoundHtml(renderNotFoundHtml(path));
    }

    return errJson("METHOD_NOT_ALLOWED", "Method not allowed", 405);
  },
};

// ── Scheduled jobs (Cloudflare cron trigger, see wrangler.toml) ──────────────
// Retries pending webhook deliveries with backoff and runs due subscription renewals.
const WEBHOOK_MAX_ATTEMPTS = 6;
function webhookBackoffMs(attempt) {
  return Math.min(6 * 60 * 60 * 1000, 60_000 * 2 ** Math.max(0, attempt - 1));
}

export async function retryDueWorkerWebhooks(env, limit = 50) {
  const now = Date.now();
  let rows = [];
  try {
    rows = ((await env.DB.prepare(
      "SELECT wd.*, m.webhook_url FROM webhook_deliveries wd JOIN merchants m ON m.id = wd.merchant_id WHERE wd.status = 'pending' AND wd.attempt_count < ? AND (wd.next_attempt_at IS NULL OR wd.next_attempt_at <= ?) AND m.webhook_url IS NOT NULL ORDER BY wd.created_at ASC LIMIT ?"
    ).bind(WEBHOOK_MAX_ATTEMPTS, now, limit).all()).results) || [];
  } catch {
    return { attempted: 0, delivered: 0 };
  }
  let delivered = 0;
  for (const d of rows) {
    const ssrf = validateWorkerWebhookUrl(d.webhook_url);
    let ok = false;
    let lastErr = null;
    if (!ssrf.ok) {
      lastErr = ssrf.reason || "Blocked by SSRF policy";
      await env.DB.prepare("UPDATE webhook_deliveries SET status = 'exhausted', last_attempt_at = ?, last_error = ? WHERE id = ?").bind(now, lastErr, d.id).run();
      continue;
    }
    try {
      const secret = await ensureWorkerWebhookSecret(env, d.merchant_id);
      const sig = await signWorkerTimestamped(d.payload, secret);
      const resp = await fetch(d.webhook_url, { method: "POST", headers: { "Content-Type": "application/json", "X-PegPay-Signature": sig, "X-PiPeg-Signature": sig, "X-PegPay-Delivery": d.id, "X-PiPeg-Delivery": d.id }, body: d.payload });
      ok = resp.ok;
      if (!ok) lastErr = "HTTP " + resp.status;
    } catch (e) {
      lastErr = String(e?.message || e);
    }
    const attempts = Number(d.attempt_count || 0) + 1;
    const status = ok ? "delivered" : attempts >= WEBHOOK_MAX_ATTEMPTS ? "exhausted" : "pending";
    if (ok) delivered++;
    await env.DB.prepare("UPDATE webhook_deliveries SET status = ?, attempt_count = ?, last_attempt_at = ?, next_attempt_at = ?, last_error = ?, delivered_at = ? WHERE id = ?")
      .bind(status, attempts, now, ok ? null : now + webhookBackoffMs(attempts), lastErr, ok ? now : d.delivered_at, d.id).run();
  }
  return { attempted: rows.length, delivered };
}

export async function runDueWorkerSubscriptions(env) {
  await ensureV2Tables(env);
  await ensureV3WorkerTables(env);
  const due = ((await env.DB.prepare("SELECT * FROM subscriptions WHERE status = 'active' AND next_billing_at <= ? ORDER BY next_billing_at ASC LIMIT 50").bind(Date.now()).all()).results) || [];
  let succeeded = 0;
  for (const sub of due) {
    try {
      await executeWorkerRenewal(env, sub);
      succeeded++;
    } catch {
      // leave for next run; failure recorded by adapter where applicable
    }
  }
  return { due: due.length, succeeded };
}
