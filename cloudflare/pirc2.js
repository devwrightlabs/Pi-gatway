/**
 * PegPay PiRC2 Smart-Contract Subscriptions — Cloudflare Worker Module
 *
 * Parity with src/pirc2/service.ts + src/api/routes/pirc2.ts.
 * 100% non-custodial, Testnet v1 fail-closed safety guard, ZERO runtime DDL.
 */

export const PIRC2_TESTNET_BADGE = "Testnet v1 — Mainnet contract swap ready";
export const PIRC2_MAX_APPROVE_DAYS = 180;
export const DEFAULT_PIRC2_TESTNET_CONTRACT =
  "CPIRC2TESTNETSUBSCRIPTIONCONTRACTV2AAAAAAAAAAAAAAAAAAAAA";
export const DEFAULT_PIRC2_NETWORK_PASSPHRASE = "Pi Testnet";

export const BUILTIN_BLOCKED_PASSPHRASES = [
  "Public Global Stellar Network ; September 2015",
  "Pi Network",
];

export const BUILTIN_ALLOWED_PASSPHRASES = [
  "Pi Testnet",
  "Test SDF Network ; September 2015",
];

export const PERIOD_RULES = {
  monthly: { daysPerPeriod: 30, maxApprovePeriods: 5, label: "month" },
  weekly: { daysPerPeriod: 7, maxApprovePeriods: 25, label: "week" },
  daily: { daysPerPeriod: 1, maxApprovePeriods: 180, label: "day" },
};

const SOROBAN_CONTRACT_RE = /^C[A-Z2-7]{55}$/;

class Pirc2Error extends Error {
  constructor(code, message, statusCode = 400, details = undefined) {
    super(message);
    this.name = "Pirc2Error";
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

function parseCsvSet(raw) {
  if (!raw || typeof raw !== "string") return new Set();
  return new Set(
    raw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
  );
}

export function resolvePirc2Config(env = {}) {
  const allowMainnet = env?.PIRC2_ALLOW_MAINNET === "true";
  const networkPassphrase = String(
    env?.PIRC2_NETWORK_PASSPHRASE ||
      env?.PI_NETWORK_PASSPHRASE ||
      DEFAULT_PIRC2_NETWORK_PASSPHRASE
  ).trim();
  const contractAddress = String(
    env?.PIRC2_SUBSCRIPTION_CONTRACT_ADDRESS || DEFAULT_PIRC2_TESTNET_CONTRACT
  ).trim();

  const blockedPassphrases = new Set([
    ...BUILTIN_BLOCKED_PASSPHRASES,
    ...parseCsvSet(env?.PIRC2_BLOCKED_PASSPHRASES),
  ]);
  const allowedPassphrases = new Set([
    ...BUILTIN_ALLOWED_PASSPHRASES,
    ...parseCsvSet(env?.PIRC2_ALLOWED_PASSPHRASES),
  ]);

  if (!allowMainnet) {
    if (blockedPassphrases.has(networkPassphrase)) {
      throw new Pirc2Error(
        "PIRC2_MAINNET_BLOCKED",
        `PiRC2 subscriptions are Testnet v1 only. Network passphrase "${networkPassphrase}" is blocked until PIRC2_ALLOW_MAINNET=true is explicitly enabled.`,
        403,
        { networkPassphrase }
      );
    }
    if (!allowedPassphrases.has(networkPassphrase)) {
      throw new Pirc2Error(
        "PIRC2_NETWORK_NOT_ALLOWED",
        `Network passphrase "${networkPassphrase}" is not on the PiRC2 Testnet allowlist.`,
        403,
        { networkPassphrase }
      );
    }
  } else if (parseCsvSet(env?.PIRC2_BLOCKED_PASSPHRASES).has(networkPassphrase)) {
    throw new Pirc2Error(
      "PIRC2_MAINNET_BLOCKED",
      `Network passphrase "${networkPassphrase}" is explicitly blocked by PIRC2_BLOCKED_PASSPHRASES.`,
      403,
      { networkPassphrase }
    );
  }

  if (!SOROBAN_CONTRACT_RE.test(contractAddress)) {
    throw new Pirc2Error(
      "PIRC2_INVALID_CONTRACT",
      'PiRC2 contract address must be a valid 56-character Soroban contract ID starting with "C".',
      400,
      { contractAddress }
    );
  }

  const blockedContracts = parseCsvSet(env?.PIRC2_BLOCKED_CONTRACTS);
  if (blockedContracts.has(contractAddress)) {
    throw new Pirc2Error(
      "PIRC2_INVALID_CONTRACT",
      "Configured PiRC2 contract address is on the blocked denylist.",
      403,
      { contractAddress }
    );
  }

  const explicitAllowedContracts = parseCsvSet(env?.PIRC2_ALLOWED_CONTRACTS);
  if (!allowMainnet) {
    const allowedContracts = new Set([
      DEFAULT_PIRC2_TESTNET_CONTRACT,
      ...explicitAllowedContracts,
    ]);
    if (!allowedContracts.has(contractAddress)) {
      throw new Pirc2Error(
        "PIRC2_INVALID_CONTRACT",
        "Configured PiRC2 contract address is not on the Testnet allowlist (add to PIRC2_ALLOWED_CONTRACTS or set PIRC2_ALLOW_MAINNET=true for Mainnet).",
        403,
        { contractAddress }
      );
    }
  } else if (
    explicitAllowedContracts.size > 0 &&
    !explicitAllowedContracts.has(contractAddress)
  ) {
    throw new Pirc2Error(
      "PIRC2_INVALID_CONTRACT",
      "Configured PiRC2 contract address is not in PIRC2_ALLOWED_CONTRACTS.",
      403,
      { contractAddress }
    );
  }

  const isTestnet =
    !allowMainnet || BUILTIN_ALLOWED_PASSPHRASES.includes(networkPassphrase);

  return {
    contractAddress,
    networkPassphrase,
    allowMainnet,
    isTestnet,
    badge: isTestnet ? PIRC2_TESTNET_BADGE : "Mainnet PiRC2 Active",
    maxApproveDays: PIRC2_MAX_APPROVE_DAYS,
    periodLimits: {
      monthly: { daysPerPeriod: 30, maxApprovePeriods: 5 },
      weekly: { daysPerPeriod: 7, maxApprovePeriods: 25 },
      daily: { daysPerPeriod: 1, maxApprovePeriods: 180 },
    },
    nonCustodial: true,
  };
}

function validateBillingPeriod(period) {
  if (period === "daily" || period === "weekly" || period === "monthly") return period;
  throw new Pirc2Error(
    "INVALID_BILLING_PERIOD",
    "billingPeriod must be one of: daily, weekly, monthly.",
    400
  );
}

function validateApprovePeriods(period, approvePeriods) {
  const n = typeof approvePeriods === "number" ? approvePeriods : Number(approvePeriods);
  if (!Number.isInteger(n) || n < 1) {
    throw new Pirc2Error(
      "INVALID_APPROVE_PERIODS",
      "approvePeriods must be a positive whole number.",
      400
    );
  }
  const rule = PERIOD_RULES[period];
  if (n > rule.maxApprovePeriods || n * rule.daysPerPeriod > PIRC2_MAX_APPROVE_DAYS) {
    throw new Pirc2Error(
      "APPROVE_PERIODS_EXCEEDS_CAP",
      `approvePeriods for ${period} plans cannot exceed ${rule.maxApprovePeriods} periods (${rule.maxApprovePeriods * rule.daysPerPeriod} days, within Testnet v1's ${PIRC2_MAX_APPROVE_DAYS}-day window).`,
      400,
      {
        period,
        maxApprovePeriods: rule.maxApprovePeriods,
        maxApproveDays: PIRC2_MAX_APPROVE_DAYS,
      }
    );
  }
  return n;
}

function validatePlanInput(input) {
  const name = typeof input?.name === "string" ? input.name.trim() : "";
  if (!name || name.length > 80) {
    throw new Pirc2Error("INVALID_PLAN_NAME", "Plan name is required (1–80 characters).", 400);
  }
  const description =
    typeof input?.description === "string" ? input.description.trim().slice(0, 280) : "";
  const piAmount =
    typeof input?.piAmount === "number" ? input.piAmount : Number(input?.piAmount);
  if (!Number.isFinite(piAmount) || piAmount <= 0 || piAmount > 1_000_000) {
    throw new Pirc2Error("INVALID_PI_AMOUNT", "piAmount must be a number greater than 0 Pi.", 400);
  }
  const billingPeriod = validateBillingPeriod(input?.billingPeriod);
  const trialRaw =
    input?.trialDays === undefined || input?.trialDays === null || input?.trialDays === ""
      ? 0
      : Number(input.trialDays);
  if (!Number.isInteger(trialRaw) || trialRaw < 0 || trialRaw > 30) {
    throw new Pirc2Error(
      "INVALID_TRIAL_DAYS",
      "trialDays must be a whole number between 0 and 30.",
      400
    );
  }
  const approvePeriods = validateApprovePeriods(billingPeriod, input?.approvePeriods);
  return {
    name,
    description,
    piAmount: Math.round(piAmount * 1_000_000) / 1_000_000,
    billingPeriod,
    trialDays: trialRaw,
    approvePeriods,
  };
}

function makePlanSlug(name) {
  const base =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 28) || "plan";
  const bytes = new Uint8Array(3);
  crypto.getRandomValues(bytes);
  const suffix = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${base}-${suffix}`;
}

function formatPlan(row, subscriberCount) {
  return {
    id: row.id,
    merchantId: row.merchant_id,
    slug: row.slug,
    name: row.name,
    description: row.description || "",
    piAmount: Number(row.pi_amount),
    billingPeriod: row.billing_period,
    trialDays: Number(row.trial_days || 0),
    approvePeriods: Number(row.approve_periods),
    contractAddress: row.contract_address,
    networkPassphrase: row.network_passphrase,
    active: row.active === 1 || row.active === true,
    sharePath: `/subscribe/${row.slug}`,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    ...(subscriberCount !== undefined ? { subscriberCount } : {}),
  };
}

function formatSub(row) {
  return {
    id: row.id,
    planId: row.plan_id,
    merchantId: row.merchant_id,
    subscriberPiUid: row.subscriber_pi_uid,
    subscriberUsername: row.subscriber_username || "",
    onchainSubscriptionId: row.onchain_subscription_id,
    txId: row.tx_id || "",
    status: row.status,
    approvedPeriods: Number(row.approved_periods),
    contractAddress: row.contract_address,
    networkPassphrase: row.network_passphrase,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    cancelledAt: row.cancelled_at ? Number(row.cancelled_at) : null,
  };
}

function isMissingTableErr(err) {
  const msg =
    String((err && err.message) || "") +
    " " +
    String((err && err.cause && err.cause.message) || "") +
    " " +
    String(err || "");
  return /no such table/i.test(msg);
}


function readCookieToken(request) {
  const cookie = request.headers.get("Cookie") || "";
  for (const part of cookie.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === "pipeg_session") {
      const raw = part.slice(idx + 1).trim();
      try { return decodeURIComponent(raw) || null; } catch { return raw || null; }
    }
  }
  return null;
}

function bearerToken(request) {
  const auth = request.headers.get("Authorization") || "";
  if (auth.startsWith("Bearer ")) return auth.slice(7).trim();
  return "";
}

async function lookupWorkerSession(env, token) {
  if (!token || !env || !env.DB) return null;
  try {
    const row = await env.DB.prepare("SELECT * FROM pi_sessions WHERE token = ? LIMIT 1").bind(token).first();
    if (!row) return null;
    if (row.expires_at && Number(row.expires_at) < Date.now()) return null;
    const uid = String(row.pi_uid || "").trim();
    if (!uid) return null;
    return { uid, username: String(row.pi_username || "").trim() };
  } catch {
    return null;
  }
}

async function verifyPiAccessTokenViaMe(accessToken, env) {
  const token = String(accessToken || "").trim();
  if (!token) return null;
  if (env && typeof env.PIRC2_PI_ME_VERIFIER === "function") {
    return env.PIRC2_PI_ME_VERIFIER(token);
  }
  const base = String((env && (env.PI_API_BASE || env.PI_API_BASE_URL)) || "https://api.minepi.com").replace(/\/$/, "");
  try {
    const res = await fetch(base + "/v2/me", {
      method: "GET",
      headers: { Authorization: "Bearer " + token, Accept: "application/json" },
      signal: typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(5000) : undefined,
    });
    if (res.status !== 200) return null;
    const body = await res.json();
    const uid = typeof body?.uid === "string" ? body.uid.trim() : "";
    if (!uid) return null;
    const username = typeof body?.username === "string" ? body.username.trim().slice(0, 64) : "";
    return { uid, username };
  } catch {
    return null;
  }
}

async function requireVerifiedPiIdentity(request, env, body) {
  const headerToken = (request.headers.get("X-Pi-Access-Token") || "").trim();
  const bodyToken = body && typeof body.piAccessToken === "string" ? body.piAccessToken.trim() : "";
  const explicit = headerToken || bodyToken;
  if (explicit) {
    const verified = await verifyPiAccessTokenViaMe(explicit, env);
    if (!verified || !verified.uid) {
      throw new Pirc2Error("UNAUTHORIZED", "Pi access token could not be verified.", 401);
    }
    return verified;
  }

  const bearer = bearerToken(request);
  const cookie = readCookieToken(request);
  const session = (await lookupWorkerSession(env, bearer)) || (await lookupWorkerSession(env, cookie));
  if (session) return session;

  if (bearer) {
    const verified = await verifyPiAccessTokenViaMe(bearer, env);
    if (verified && verified.uid) return verified;
  }
  throw new Pirc2Error("UNAUTHORIZED", "A verified Pi identity is required.", 401);
}

export async function handlePirc2Routes(request, env, path, method, helpers) {
  const { json, errJson, parseBody, requireSession } = helpers;

  const isPirc2Path =
    path === "/v1/pirc2/config" ||
    path === "/v1/pirc2/plans" ||
    path.startsWith("/v1/pirc2/plans/") ||
    path.startsWith("/v1/public/pirc2/plans/") ||
    path === "/v1/public/pirc2/subscriptions" ||
    path.startsWith("/v1/public/pirc2/subscriptions/");

  if (!isPirc2Path) return null;

  try {
    // Public config
    if (path === "/v1/pirc2/config" && method === "GET") {
      const config = resolvePirc2Config(env);
      return json({ config }, 200);
    }

    // Merchant plans list
    if (path === "/v1/pirc2/plans" && method === "GET") {
      const auth = await requireSession(request, env);
      if (auth.error) return auth.error;
      const merchantId = auth.session.merchant_id;
      if (!merchantId) return errJson("NO_MERCHANT", "No merchant linked to session", 403);
      const config = resolvePirc2Config(env);
      if (!env?.DB) return errJson("PIRC2_MIGRATION_PENDING", "Database unavailable", 503);

      const plansRes = await env.DB.prepare(
        "SELECT * FROM pirc2_plans WHERE merchant_id = ? ORDER BY created_at DESC LIMIT 100"
      )
        .bind(merchantId)
        .all();
      const countsRes = await env.DB.prepare(
        "SELECT plan_id, COUNT(*) AS cnt FROM pirc2_subscriptions WHERE merchant_id = ? AND status = 'active' GROUP BY plan_id"
      )
        .bind(merchantId)
        .all();
      const countMap = new Map(
        (countsRes.results || []).map((r) => [r.plan_id, Number(r.cnt || 0)])
      );
      return json(
        {
          plans: (plansRes.results || []).map((r) => formatPlan(r, countMap.get(r.id) || 0)),
          config,
        },
        200
      );
    }

    // Merchant create plan
    if (path === "/v1/pirc2/plans" && method === "POST") {
      const auth = await requireSession(request, env);
      if (auth.error) return auth.error;
      const merchantId = auth.session.merchant_id;
      if (!merchantId) return errJson("NO_MERCHANT", "No merchant linked to session", 403);
      const config = resolvePirc2Config(env);
      const body = await parseBody(request);
      if (!body) return errJson("INVALID_JSON", "Invalid JSON body", 400);
      const v = validatePlanInput(body);
      const id = crypto.randomUUID();
      const slug = makePlanSlug(v.name);
      const now = Date.now();

      await env.DB.prepare(
        `INSERT INTO pirc2_plans
          (id, merchant_id, slug, name, description, pi_amount, billing_period, trial_days,
           approve_periods, contract_address, network_passphrase, active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
      )
        .bind(
          id,
          merchantId,
          slug,
          v.name,
          v.description,
          v.piAmount,
          v.billingPeriod,
          v.trialDays,
          v.approvePeriods,
          config.contractAddress,
          config.networkPassphrase,
          now,
          now
        )
        .run();

      const row = await env.DB.prepare("SELECT * FROM pirc2_plans WHERE id = ?").bind(id).first();
      return json({ plan: formatPlan(row, 0), config }, 201);
    }

    // Merchant patch plan
    const patchMatch = path.match(/^\/v1\/pirc2\/plans\/([^/]+)$/);
    if (patchMatch && method === "PATCH") {
      const auth = await requireSession(request, env);
      if (auth.error) return auth.error;
      const merchantId = auth.session.merchant_id;
      if (!merchantId) return errJson("NO_MERCHANT", "No merchant linked to session", 403);
      const planId = decodeURIComponent(patchMatch[1]);
      const body = (await parseBody(request)) || {};
      const existing = await env.DB.prepare(
        "SELECT * FROM pirc2_plans WHERE id = ? AND merchant_id = ?"
      )
        .bind(planId, merchantId)
        .first();
      if (!existing) return errJson("PLAN_NOT_FOUND", "PiRC2 subscription plan not found.", 404);

      const active =
        typeof body.active === "boolean" ? (body.active ? 1 : 0) : Number(existing.active);
      const name =
        typeof body.name === "string" && body.name.trim()
          ? body.name.trim().slice(0, 80)
          : existing.name;
      const description =
        typeof body.description === "string"
          ? body.description.trim().slice(0, 280)
          : existing.description || "";
      const now = Date.now();

      await env.DB.prepare(
        "UPDATE pirc2_plans SET active = ?, name = ?, description = ?, updated_at = ? WHERE id = ? AND merchant_id = ?"
      )
        .bind(active, name, description, now, planId, merchantId)
        .run();
      const updated = await env.DB.prepare("SELECT * FROM pirc2_plans WHERE id = ?")
        .bind(planId)
        .first();
      return json({ plan: formatPlan(updated) }, 200);
    }

    // Public plan lookup
    const pubPlanMatch = path.match(/^\/v1\/public\/pirc2\/plans\/([^/]+)$/);
    if (pubPlanMatch && method === "GET") {
      const config = resolvePirc2Config(env);
      const slug = decodeURIComponent(pubPlanMatch[1]);
      const row = await env.DB.prepare(
        `SELECT p.*, m.name AS merchant_display_name, m.pi_payee_username AS merchant_pi_username
         FROM pirc2_plans p
         JOIN merchants m ON m.id = p.merchant_id
         WHERE p.slug = ? AND p.active = 1`
      )
        .bind(slug)
        .first();
      if (!row) {
        return errJson("PLAN_NOT_FOUND", "Subscription plan not found or no longer active.", 404);
      }
      return json(
        {
          plan: {
            ...formatPlan(row),
            merchantName: row.merchant_display_name || "PegPay Merchant",
            merchantPiUsername: row.merchant_pi_username || "",
          },
          config,
        },
        200
      );
    }

    // Public record subscription
    if (path === "/v1/public/pirc2/subscriptions" && method === "POST") {
      const config = resolvePirc2Config(env);
      const body = await parseBody(request);
      if (!body) return errJson("INVALID_JSON", "Invalid JSON body", 400);
      const planSlug = typeof body.planSlug === "string" ? body.planSlug.trim() : "";
      const verified = await requireVerifiedPiIdentity(request, env, body);
      const subscriberPiUid = verified.uid;
      const subscriberUsername = (verified.username || "").slice(0, 64);
      const onchainSubscriptionId =
        typeof body.onchainSubscriptionId === "string"
          ? body.onchainSubscriptionId.trim()
          : "";
      const txId = typeof body.txId === "string" ? body.txId.trim().slice(0, 128) : "";

      if (!planSlug) return errJson("INVALID_PLAN_SLUG", "planSlug is required.", 400);
      if (!subscriberPiUid) return errJson("UNAUTHORIZED", "A verified Pi identity is required.", 401);
      if (!onchainSubscriptionId) {
        return errJson("INVALID_ONCHAIN_SUBSCRIPTION_ID", "onchainSubscriptionId is required.", 400);
      }

      const plan = await env.DB.prepare(
        "SELECT * FROM pirc2_plans WHERE slug = ? AND active = 1"
      )
        .bind(planSlug)
        .first();
      if (!plan) {
        return errJson("PLAN_NOT_FOUND", "Subscription plan not found or no longer active.", 404);
      }

      const existing = await env.DB.prepare(
        "SELECT * FROM pirc2_subscriptions WHERE plan_id = ? AND onchain_subscription_id = ?"
      )
        .bind(plan.id, onchainSubscriptionId)
        .first();
      if (existing) {
        if (existing.subscriber_pi_uid !== subscriberPiUid) {
          return errJson(
            "SUBSCRIPTION_OWNER_MISMATCH",
            "This on-chain subscription is already recorded for another subscriber.",
            409
          );
        }
        return json({ subscription: formatSub(existing) }, 200);
      }

      const approvedPeriods = validateApprovePeriods(
        plan.billing_period,
        body.approvedPeriods ?? plan.approve_periods
      );
      const id = crypto.randomUUID();
      const now = Date.now();

      await env.DB.prepare(
        `INSERT INTO pirc2_subscriptions
          (id, plan_id, merchant_id, subscriber_pi_uid, subscriber_username,
           onchain_subscription_id, tx_id, status, approved_periods,
           contract_address, network_passphrase, created_at, updated_at, cancelled_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, NULL)`
      )
        .bind(
          id,
          plan.id,
          plan.merchant_id,
          subscriberPiUid,
          subscriberUsername,
          onchainSubscriptionId,
          txId,
          approvedPeriods,
          config.contractAddress,
          config.networkPassphrase,
          now,
          now
        )
        .run();

      const row = await env.DB.prepare("SELECT * FROM pirc2_subscriptions WHERE id = ?")
        .bind(id)
        .first();
      return json({ subscription: formatSub(row) }, 201);
    }

    // Public cancel subscription
    const cancelMatch = path.match(/^\/v1\/public\/pirc2\/subscriptions\/([^/]+)\/cancel$/);
    if (cancelMatch && method === "POST") {
      const subId = decodeURIComponent(cancelMatch[1]);
      const body = (await parseBody(request)) || {};
      const verified = await requireVerifiedPiIdentity(request, env, body);
      const verifiedUid = verified && verified.uid ? String(verified.uid).trim() : "";
      const txId = typeof body.txId === "string" ? body.txId.trim().slice(0, 128) : "";

      const row = await env.DB.prepare("SELECT * FROM pirc2_subscriptions WHERE id = ?")
        .bind(subId)
        .first();
      if (!row) return errJson("SUBSCRIPTION_NOT_FOUND", "Subscription record not found.", 404);
      if (!verifiedUid) return errJson("UNAUTHORIZED", "A verified Pi identity is required.", 401);
      if (row.subscriber_pi_uid !== verifiedUid) {
        return errJson("SUBSCRIPTION_OWNER_MISMATCH", "Only the subscriber can cancel this subscription.", 403);
      }
      const now = Date.now();
      await env.DB.prepare(
        "UPDATE pirc2_subscriptions SET status = 'cancelled', tx_id = COALESCE(NULLIF(?, ''), tx_id), cancelled_at = ?, updated_at = ? WHERE id = ?"
      )
        .bind(txId, now, now, subId)
        .run();
      const updated = await env.DB.prepare("SELECT * FROM pirc2_subscriptions WHERE id = ?")
        .bind(subId)
        .first();
      return json({ subscription: formatSub(updated) }, 200);
    }

    // Public extend subscription
    const extendMatch = path.match(/^\/v1\/public\/pirc2\/subscriptions\/([^/]+)\/extend$/);
    if (extendMatch && method === "POST") {
      resolvePirc2Config(env);
      const subId = decodeURIComponent(extendMatch[1]);
      const body = (await parseBody(request)) || {};
      const verified = await requireVerifiedPiIdentity(request, env, body);
      const verifiedUid = verified && verified.uid ? String(verified.uid).trim() : "";
      const txId = typeof body.txId === "string" ? body.txId.trim().slice(0, 128) : "";

      const row = await env.DB.prepare("SELECT * FROM pirc2_subscriptions WHERE id = ?")
        .bind(subId)
        .first();
      if (!row) return errJson("SUBSCRIPTION_NOT_FOUND", "Subscription record not found.", 404);
      if (!verifiedUid) return errJson("UNAUTHORIZED", "A verified Pi identity is required.", 401);
      if (row.subscriber_pi_uid !== verifiedUid) {
        return errJson("SUBSCRIPTION_OWNER_MISMATCH", "Only the subscriber can extend this subscription.", 403);
      }
      if (row.status !== "active") {
        return errJson("SUBSCRIPTION_NOT_ACTIVE", "Only active subscriptions can be extended.", 400);
      }
      const plan = await env.DB.prepare("SELECT * FROM pirc2_plans WHERE id = ?")
        .bind(row.plan_id)
        .first();
      if (!plan) return errJson("PLAN_NOT_FOUND", "Associated subscription plan not found.", 404);

      const addPeriods = validateApprovePeriods(plan.billing_period, body.additionalPeriods);
      const nextApproved = validateApprovePeriods(
        plan.billing_period,
        Number(row.approved_periods) + addPeriods
      );
      const now = Date.now();
      await env.DB.prepare(
        "UPDATE pirc2_subscriptions SET approved_periods = ?, tx_id = COALESCE(NULLIF(?, ''), tx_id), updated_at = ? WHERE id = ?"
      )
        .bind(nextApproved, txId, now, subId)
        .run();
      const updated = await env.DB.prepare("SELECT * FROM pirc2_subscriptions WHERE id = ?")
        .bind(subId)
        .first();
      return json({ subscription: formatSub(updated) }, 200);
    }

    return errJson("NOT_FOUND", "PiRC2 endpoint not found", 404);
  } catch (err) {
    if (err instanceof Pirc2Error) {
      return json(
        {
          error: {
            code: err.code,
            message: err.message,
            ...(err.details ? { details: err.details } : {}),
          },
        },
        err.statusCode
      );
    }
    if (isMissingTableErr(err)) {
      return errJson(
        "PIRC2_MIGRATION_PENDING",
        "PiRC2 subscription tables are not yet migrated in this database (006_pirc2_subscriptions.sql pending approval).",
        503
      );
    }
    throw err;
  }
}
