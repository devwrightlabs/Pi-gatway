// PegPay Wave 1A fail-closed feature flags — shared logic for the Cloudflare Worker.
// Mirrors src/features/flags/core.ts (Express). Keep both in sync.
//
// Fail-closed rules:
//  - unknown flag, missing DB binding, missing table, or any DB error => disabled (false)
//  - Tier 2 / requires_legal_signoff rows stay disabled at runtime unless ALLOW_TIER2_FLAGS === "true"
//    AND legal_signoff_ref is non-empty
//  - Tier 1 (monetization) rows stay disabled at runtime unless ALLOW_TIER1_FLAGS === "true" (paused)
//  - admin routes: 503 ADMIN_UNAVAILABLE when no admin token (>= 16 chars) is configured; 401 otherwise bad/missing

export const FLAG_KEY_RE = /^[a-z0-9_]{2,64}$/;

export const FEATURE_FLAG_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS feature_flags (
  key TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  stage TEXT NOT NULL DEFAULT 'wave1' CHECK (stage IN ('draft', 'wave1', 'wave2', 'ga')),
  compliance_tier INTEGER NOT NULL DEFAULT 0 CHECK (compliance_tier IN (0, 1, 2)),
  requires_legal_signoff INTEGER NOT NULL DEFAULT 0 CHECK (requires_legal_signoff IN (0, 1)),
  legal_signoff_ref TEXT,
  description TEXT NOT NULL DEFAULT '',
  updated_by TEXT NOT NULL DEFAULT 'system',
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK (compliance_tier != 2 OR requires_legal_signoff = 1)
)`,
  `CREATE TABLE IF NOT EXISTS feature_flag_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  flag_key TEXT NOT NULL,
  previous_enabled INTEGER NOT NULL CHECK (previous_enabled IN (0, 1)),
  new_enabled INTEGER NOT NULL CHECK (new_enabled IN (0, 1)),
  actor TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (flag_key) REFERENCES feature_flags(key)
)`,
  "CREATE INDEX IF NOT EXISTS idx_feature_flag_audit_key_created ON feature_flag_audit (flag_key, created_at DESC)",
  `INSERT OR IGNORE INTO feature_flags (key, enabled, stage, compliance_tier, requires_legal_signoff, description, updated_by) VALUES
  ('dropin_saved_presets', 0, 'wave1', 0, 0, 'Wave 1A Tier 0: saved merchant checkout presets for the drop-in builder.', 'system'),
  ('webhook_replay_inspector', 0, 'wave1', 0, 0, 'Wave 1A Tier 0: sandbox webhook payload and retry inspector.', 'system'),
  ('pro_billing', 0, 'wave1', 1, 0, 'Wave 1B Tier 1: Pro billing. Paused until monetization is unpaused.', 'system')`,
];

const NO_STORE = { "Cache-Control": "no-store" };

function flagJson(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Content-Type, Authorization, X-API-Key, X-Admin-Token",
    },
  });
}

function nowIso() {
  return new Date().toISOString();
}

function constantTimeEqual(a, b) {
  const enc = new TextEncoder();
  const ba = enc.encode(String(a || ""));
  const bb = enc.encode(String(b || ""));
  // Compare against a fixed-length digest-like loop over the longer length so length differences
  // still cost time proportional to input; mismatch on length is recorded in diff.
  const len = Math.max(ba.length, bb.length);
  let diff = ba.length ^ bb.length;
  for (let i = 0; i < len; i++) diff |= (ba[i] ?? 0) ^ (bb[i] ?? 0);
  return diff === 0;
}

export function configuredAdminToken(env) {
  const primary = String((env && env.FEATURE_ADMIN_TOKEN) || "").trim();
  if (primary) return primary;
  return String((env && env.SUPPORT_ADMIN_TOKEN) || "").trim();
}

/** Returns a Response when the request is not an authorized admin, otherwise null. */
export function requireFeatureAdmin(request, env) {
  const configured = configuredAdminToken(env);
  if (!configured || configured.length < 16) {
    return flagJson({ error: "ADMIN_UNAVAILABLE" }, 503);
  }
  const auth = request.headers.get("Authorization") || "";
  const bearer = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  const headerTok = (request.headers.get("X-Admin-Token") || "").trim();
  const supplied = headerTok || bearer;
  if (!supplied || !constantTimeEqual(supplied, configured)) {
    return flagJson({ error: "UNAUTHORIZED" }, 401);
  }
  return null;
}

let _ready = false;
export async function ensureFeatureFlagTables(env) {
  if (_ready) return;
  if (!env || !env.DB) throw new Error("DB binding missing");
  for (const sql of FEATURE_FLAG_SCHEMA) {
    await env.DB.prepare(sql).run();
  }
  _ready = true;
}

function rowIsOn(row) {
  return row && (row.enabled === 1 || row.enabled === true);
}

function runtimeLocked(env, row) {
  const tier = Number(row.compliance_tier || 0);
  const needsSignoff = row.requires_legal_signoff === 1 || row.requires_legal_signoff === true;
  if (tier === 2 || needsSignoff) {
    const signed = Boolean(row.legal_signoff_ref && String(row.legal_signoff_ref).trim());
    if (!(signed && env && env.ALLOW_TIER2_FLAGS === "true")) return true;
  }
  if (tier === 1 && !(env && env.ALLOW_TIER1_FLAGS === "true")) return true;
  return false;
}

export async function isFeatureEnabled(env, key) {
  if (!key || typeof key !== "string") return false;
  try {
    if (!env || !env.DB) return false;
    await ensureFeatureFlagTables(env);
    const row = await env.DB.prepare("SELECT * FROM feature_flags WHERE key = ?").bind(key).first();
    if (!row) return false;
    if (!rowIsOn(row)) return false;
    if (runtimeLocked(env, row)) return false;
    return true;
  } catch {
    return false;
  }
}

export async function requireFeature(env, key) {
  const enabled = await isFeatureEnabled(env, key);
  if (!enabled) return flagJson({ error: "FEATURE_DISABLED", flag: key }, 503);
  return null;
}

function publicRowEnabled(env, row) {
  return rowIsOn(row) && !runtimeLocked(env, row);
}

async function publicFeatures(env) {
  try {
    if (!env || !env.DB) throw new Error("DB binding missing");
    await ensureFeatureFlagTables(env);
    const res = await env.DB.prepare("SELECT * FROM feature_flags ORDER BY compliance_tier ASC, key ASC").all();
    const flags = {};
    let updatedAt = "";
    for (const row of res.results || []) {
      if (Number(row.compliance_tier) === 2) continue; // never expose Tier 2 keys publicly
      flags[row.key] = publicRowEnabled(env, row);
      if (row.updated_at && String(row.updated_at) > updatedAt) updatedAt = String(row.updated_at);
    }
    return flagJson({ flags, degraded: false, updatedAt: updatedAt || nowIso() });
  } catch {
    return flagJson({ flags: {}, degraded: true, updatedAt: nowIso() });
  }
}

function serializeRow(row) {
  return {
    key: row.key,
    enabled: rowIsOn(row),
    stage: row.stage,
    compliance_tier: Number(row.compliance_tier || 0),
    requires_legal_signoff: row.requires_legal_signoff === 1 || row.requires_legal_signoff === true,
    legal_signoff_ref: row.legal_signoff_ref ?? null,
    description: row.description || "",
    updated_by: row.updated_by,
    updated_at: row.updated_at,
  };
}

async function adminList(env) {
  try {
    await ensureFeatureFlagTables(env);
    const rows = await env.DB.prepare("SELECT * FROM feature_flags ORDER BY compliance_tier ASC, key ASC").all();
    const audit = await env.DB.prepare("SELECT * FROM feature_flag_audit ORDER BY id DESC LIMIT 25").all();
    return flagJson({
      flags: (rows.results || []).map(serializeRow),
      audit: (audit.results || []).map((a) => ({
        id: a.id,
        flag_key: a.flag_key,
        previous_enabled: a.previous_enabled === 1,
        new_enabled: a.new_enabled === 1,
        actor: a.actor,
        reason: a.reason || "",
        created_at: a.created_at,
      })),
    });
  } catch {
    return flagJson({ error: "FLAGS_UNAVAILABLE" }, 503);
  }
}

async function adminPatch(request, env, key) {
  if (!FLAG_KEY_RE.test(key)) return flagJson({ error: "INVALID_FLAG_KEY" }, 400);
  let body;
  try {
    const text = await request.text();
    body = text ? JSON.parse(text) : {};
  } catch {
    return flagJson({ error: "INVALID_BODY" }, 400);
  }
  if (!body || typeof body !== "object" || typeof body.enabled !== "boolean") {
    return flagJson({ error: "INVALID_BODY", message: "enabled must be a boolean" }, 400);
  }
  if (body.reason !== undefined && typeof body.reason !== "string") {
    return flagJson({ error: "INVALID_BODY", message: "reason must be a string" }, 400);
  }
  const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 280) : "";
  let row;
  try {
    await ensureFeatureFlagTables(env);
    row = await env.DB.prepare("SELECT * FROM feature_flags WHERE key = ?").bind(key).first();
  } catch {
    return flagJson({ error: "FLAGS_UNAVAILABLE" }, 503);
  }
  if (!row) return flagJson({ error: "FLAG_NOT_FOUND", flag: key }, 404);

  const tier = Number(row.compliance_tier || 0);
  const needsSignoff = row.requires_legal_signoff === 1 || row.requires_legal_signoff === true;
  if (body.enabled === true && (tier === 2 || needsSignoff)) {
    const signed = Boolean(row.legal_signoff_ref && String(row.legal_signoff_ref).trim());
    if (!(signed && env.ALLOW_TIER2_FLAGS === "true")) {
      return flagJson({ error: "COMPLIANCE_LOCKED", flag: key, message: "Tier 2 flag requires legal_signoff_ref and server unlock." }, 403);
    }
  }
  if (body.enabled === true && tier === 1 && env.ALLOW_TIER1_FLAGS !== "true") {
    return flagJson({ error: "MONETIZATION_PAUSED", flag: key, message: "Monetization flags are paused." }, 403);
  }

  const previous = rowIsOn(row) ? 1 : 0;
  const next = body.enabled ? 1 : 0;
  const ts = nowIso();
  try {
    await env.DB.batch([
      env.DB.prepare("UPDATE feature_flags SET enabled = ?, updated_by = ?, updated_at = ? WHERE key = ?").bind(next, "admin", ts, key),
      env.DB.prepare("INSERT INTO feature_flag_audit (flag_key, previous_enabled, new_enabled, actor, reason, created_at) VALUES (?, ?, ?, ?, ?, ?)").bind(key, previous, next, "admin", reason, ts),
    ]);
    const updated = await env.DB.prepare("SELECT * FROM feature_flags WHERE key = ?").bind(key).first();
    const audit = await env.DB.prepare("SELECT * FROM feature_flag_audit WHERE flag_key = ? ORDER BY id DESC LIMIT 1").bind(key).first();
    return flagJson({
      flag: serializeRow(updated),
      audit: audit ? {
        id: audit.id,
        flag_key: audit.flag_key,
        previous_enabled: audit.previous_enabled === 1,
        new_enabled: audit.new_enabled === 1,
        actor: audit.actor,
        reason: audit.reason || "",
        created_at: audit.created_at,
      } : null,
    });
  } catch {
    return flagJson({ error: "FLAGS_UNAVAILABLE" }, 503);
  }
}

/**
 * Handles /api/features* routes. Returns a Response, or null if the path is not a feature-flag route.
 */
export async function handleFeatureFlagRoutes(request, env, path, method) {
  const p = path.length > 1 ? path.replace(/\/+$/, "") : path;
  const isPublic = p === "/api/features";
  const gate = p.match(/^\/api\/features\/([A-Za-z0-9_]{1,80})\/gate$/);
  const isAdminList = p === "/api/admin/features";
  const adminPatchMatch = p.match(/^\/api\/admin\/features\/([^/]+)$/);
  if (!isPublic && !gate && !isAdminList && !adminPatchMatch) return null;

  if (isPublic) {
    if (method !== "GET" && method !== "HEAD") return flagJson({ error: "METHOD_NOT_ALLOWED" }, 405);
    return publicFeatures(env);
  }
  if (gate) {
    if (method !== "GET" && method !== "HEAD") return flagJson({ error: "METHOD_NOT_ALLOWED" }, 405);
    const key = gate[1];
    const blocked = await requireFeature(env, key);
    if (blocked) return blocked;
    return flagJson({ flag: key, enabled: true });
  }

  // Admin routes: auth first (fail-closed), before any validation or DB access.
  const denied = requireFeatureAdmin(request, env);
  if (denied) return denied;
  if (isAdminList) {
    if (method !== "GET" && method !== "HEAD") return flagJson({ error: "METHOD_NOT_ALLOWED" }, 405);
    return adminList(env);
  }
  if (method !== "PATCH") return flagJson({ error: "METHOD_NOT_ALLOWED" }, 405);
  let key = adminPatchMatch[1];
  try { key = decodeURIComponent(key); } catch { return flagJson({ error: "INVALID_FLAG_KEY" }, 400); }
  return adminPatch(request, env, key);
}

export { NO_STORE };
