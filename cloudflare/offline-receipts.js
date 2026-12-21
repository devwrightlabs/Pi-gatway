// PegPay M1 "Paid Receipt" offline core for the Cloudflare Worker.
// Mirrors src/offline/paid-receipt.ts byte-for-byte (same wire format, same dev fallback).
// 100% non-custodial: only signs receipts for payments that already completed.
import { PEGPAY_SW_JS } from "./pegpay-sw-source.js";
export { PEGPAY_SW_JS };

export const RECEIPT_PREFIX = "PPR1:";
export const REPLAY_WINDOW_SECONDS = 30 * 60;
export const CLOCK_SKEW_SECONDS = 2 * 60;
const B45 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:";
const te = new TextEncoder();
const td = new TextDecoder("utf-8", { fatal: true });

export function base45Encode(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i += 2) {
    if (i + 1 < bytes.length) {
      const v = bytes[i] * 256 + bytes[i + 1];
      out += B45[v % 45] + B45[Math.floor(v / 45) % 45] + B45[Math.floor(v / (45 * 45))];
    } else {
      const v = bytes[i];
      out += B45[v % 45] + B45[Math.floor(v / 45)];
    }
  }
  return out;
}

export function base45Decode(str) {
  const vals = [];
  for (const ch of str) {
    const idx = B45.indexOf(ch);
    if (idx < 0) throw new Error("INVALID_BASE45");
    vals.push(idx);
  }
  const out = [];
  let i = 0;
  for (; i + 2 < vals.length; i += 3) {
    const v = vals[i] + vals[i + 1] * 45 + vals[i + 2] * 45 * 45;
    if (v > 0xffff) throw new Error("INVALID_BASE45");
    out.push(v >> 8, v & 0xff);
  }
  const rem = vals.length - i;
  if (rem === 2) {
    const v = vals[i] + vals[i + 1] * 45;
    if (v > 0xff) throw new Error("INVALID_BASE45");
    out.push(v);
  } else if (rem === 1) {
    throw new Error("INVALID_BASE45");
  }
  return Uint8Array.from(out);
}

function pushField(parts, s) {
  const b = te.encode(s);
  if (b.length > 255) throw new Error("FIELD_TOO_LONG");
  parts.push(b.length, ...b);
}

export function encodeReceiptBody(r) {
  const parts = [1];
  pushField(parts, r.kid);
  pushField(parts, r.payment_id);
  pushField(parts, r.txid);
  pushField(parts, r.merchant_id);
  pushField(parts, r.amount_pi);
  const t = r.paid_at >>> 0;
  parts.push((t >>> 24) & 0xff, (t >>> 16) & 0xff, (t >>> 8) & 0xff, t & 0xff);
  return Uint8Array.from(parts);
}

export function decodeReceiptBytes(bytes) {
  if (bytes.length < 64 + 8) throw new Error("MALFORMED_RECEIPT");
  const body = bytes.subarray(0, bytes.length - 64);
  const sig = bytes.subarray(bytes.length - 64);
  let o = 0;
  const v = body[o++];
  if (v !== 1) throw new Error("UNSUPPORTED_VERSION");
  const readField = () => {
    if (o >= body.length) throw new Error("MALFORMED_RECEIPT");
    const len = body[o++];
    if (o + len > body.length) throw new Error("MALFORMED_RECEIPT");
    const s = td.decode(body.subarray(o, o + len));
    o += len;
    return s;
  };
  const kid = readField();
  const payment_id = readField();
  const txid = readField();
  const merchant_id = readField();
  const amount_pi = readField();
  if (o + 4 !== body.length) throw new Error("MALFORMED_RECEIPT");
  const paid_at = ((body[o] << 24) | (body[o + 1] << 16) | (body[o + 2] << 8) | body[o + 3]) >>> 0;
  return { receipt: { v: 1, kid, payment_id, txid, merchant_id, amount_pi, paid_at, sig: b64uEncode(sig) }, body, sig };
}

export function normalizeReceiptText(input) {
  let s = String(input || "").trim().replace(/[\r\n\t_]+/g, "");
  if (/^ppr1:/i.test(s)) s = s.slice(5);
  return s.toUpperCase();
}

function b64uEncode(bytes) {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function b64uDecode(s) {
  const t = String(s).trim().replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(t + "=".repeat((4 - (t.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function hexDecode(s) {
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.substr(i * 2, 2), 16);
  return out;
}

export function encodeReceiptText(r) {
  const body = encodeReceiptBody(r);
  const sig = b64uDecode(r.sig);
  const all = new Uint8Array(body.length + sig.length);
  all.set(body, 0);
  all.set(sig, body.length);
  return RECEIPT_PREFIX + base45Encode(all);
}

export function typedCode(text) {
  const s = text.startsWith(RECEIPT_PREFIX) ? text.slice(RECEIPT_PREFIX.length) : text;
  return (s.match(/.{1,5}/g) || []).join("_");
}

export async function shortVerificationCode(paymentId) {
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", te.encode("pegpay-short:" + paymentId)));
  const alpha = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  let out = "";
  for (let i = 0; i < 8; i++) out += alpha[h[i] % 32];
  return out.slice(0, 4) + "-" + out.slice(4);
}

export function formatPiAmount(pi) {
  const stroops = BigInt(Math.round(Number(pi) * 10_000_000));
  const whole = stroops / 10_000_000n;
  const frac = (stroops % 10_000_000n).toString().padStart(7, "0");
  return whole.toString() + "." + frac;
}

const PKCS8_PREFIX = hexDecode("302e020100300506032b657004220420");

async function seedFromEnv(raw) {
  const s = raw.trim();
  if (/^[0-9a-fA-F]{64}$/.test(s)) return hexDecode(s);
  const b = b64uDecode(s);
  if (b.length === 32) return b;
  if (b.length === 64) return b.subarray(0, 32);
  if (b.length === 48 && PKCS8_PREFIX.every((x, i) => b[i] === x)) return b.subarray(16);
  throw new Error("OFFLINE_RECEIPT_SIGNING_KEY must be a 32-byte Ed25519 seed (base64, base64url, or hex)");
}

async function importPrivate(seed) {
  const der = new Uint8Array(48);
  der.set(PKCS8_PREFIX, 0);
  der.set(seed, 16);
  return crypto.subtle.importKey("pkcs8", der, { name: "Ed25519" }, true, ["sign"]);
}

export async function loadGatewaySigningKey(env) {
  const kid = String(env?.OFFLINE_RECEIPT_KID || "gw-2026-12").trim();
  const raw = env?.OFFLINE_RECEIPT_SIGNING_KEY;
  if (raw && String(raw).trim()) return { kid, seed: await seedFromEnv(String(raw)), devFallback: false };
  // Cloudflare Workers have no NODE_ENV by default, so the dev fallback needs an explicit dev flag.
  const devFlag = String(env?.PEGPAY_ALLOW_DEV_SIGNING_KEY || "") === "true" || ["development", "test"].includes(String(env?.PEGPAY_ENV || ""));
  const isProd = !devFlag || String(env?.NODE_ENV || "") === "production" || String(env?.PEGPAY_ENV || "") === "production";
  if (isProd) throw new Error("OFFLINE_RECEIPT_SIGNING_KEY is required in production");
  const seed = new Uint8Array(await crypto.subtle.digest("SHA-256", te.encode("pegpay-offline-dev-fallback-v1")));
  return { kid, seed, devFallback: true };
}

export async function gatewayJwks(env) {
  const k = await loadGatewaySigningKey(env);
  const priv = await importPrivate(k.seed);
  const jwk = await crypto.subtle.exportKey("jwk", priv);
  const keys = [{ kty: "OKP", crv: "Ed25519", kid: k.kid, alg: "EdDSA", use: "sig", x: jwk.x, status: "active" }];
  const prev = env?.OFFLINE_RECEIPT_PREVIOUS_PUBLIC_KEYS;
  if (prev && String(prev).trim()) {
    try {
      for (const p of JSON.parse(String(prev))) {
        if (p && typeof p.kid === "string" && typeof p.x === "string" && !keys.some((q) => q.kid === p.kid)) {
          keys.push({ kty: "OKP", crv: "Ed25519", kid: p.kid, alg: "EdDSA", use: "sig", x: p.x, status: "retired" });
        }
      }
    } catch {}
  }
  return { keys, active_kid: k.kid, replay_window_seconds: REPLAY_WINDOW_SECONDS, ...(k.devFallback ? { dev_fallback: true } : {}) };
}

export async function signPaidReceipt(fields, env) {
  const k = await loadGatewaySigningKey(env);
  const unsigned = { v: 1, kid: k.kid, ...fields };
  const body = encodeReceiptBody(unsigned);
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, await importPrivate(k.seed), body));
  return { ...unsigned, sig: b64uEncode(sig) };
}

export async function verifyPaidReceiptSignature(bytes, keys) {
  let d;
  try {
    d = decodeReceiptBytes(bytes);
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : "MALFORMED_RECEIPT" };
  }
  const key = keys.find((k) => k.kid === d.receipt.kid);
  if (!key) return { ok: false, receipt: d.receipt, reason: "UNKNOWN_KID" };
  try {
    const pub = await crypto.subtle.importKey("jwk", { kty: "OKP", crv: "Ed25519", x: key.x }, { name: "Ed25519" }, false, ["verify"]);
    const ok = await crypto.subtle.verify({ name: "Ed25519" }, pub, d.sig, d.body);
    return ok ? { ok: true, receipt: d.receipt } : { ok: false, receipt: d.receipt, reason: "BAD_SIGNATURE" };
  } catch {
    return { ok: false, receipt: d.receipt, reason: "BAD_SIGNATURE" };
  }
}

const PAID_RECEIPTS_DDL = [
  "CREATE TABLE IF NOT EXISTS paid_receipts (payment_id TEXT PRIMARY KEY, merchant_id TEXT NOT NULL, amount_pi TEXT NOT NULL, txid TEXT, kid TEXT NOT NULL, payload TEXT NOT NULL, signed_at INTEGER NOT NULL, verified_at INTEGER, reconciled_at INTEGER, reconcile_count INTEGER NOT NULL DEFAULT 0)",
  "CREATE INDEX IF NOT EXISTS idx_paid_receipts_merchant ON paid_receipts(merchant_id)",
];
async function ensurePaidReceipts(env) {
  for (const s of PAID_RECEIPTS_DDL) {
    try { await env.DB.prepare(s).run(); } catch {}
  }
}

async function issuePaidReceipt(env, id) {
  await ensurePaidReceipts(env);
  const row = await env.DB.prepare(
    "SELECT c.id, c.merchant_id, c.status, c.pi_payment_id, c.pi_amount_paid, c.pi_amount_quoted, c.usd_amount, c.pi_usd_rate, c.completed_at, m.name AS merchant_name FROM charges c JOIN merchants m ON m.id = c.merchant_id WHERE c.id = ? OR c.pi_payment_id = ? LIMIT 1"
  ).bind(id, id).first();
  if (!row) return { status: 404, body: { error: { code: "NOT_FOUND", message: "Payment not found" } } };
  if (row.status !== "completed") return { status: 409, body: { error: { code: "PAYMENT_NOT_COMPLETED", message: "A paid receipt is only issued after the Pi payment completes." } } };
  let existing = await env.DB.prepare("SELECT payload FROM paid_receipts WHERE payment_id = ?").bind(row.id).first();
  if (!existing && row.completed_at && Math.floor(row.completed_at / 1000) + REPLAY_WINDOW_SECONDS < Math.floor(Date.now() / 1000)) {
    return { status: 409, body: { error: { code: "RECEIPT_WINDOW_EXPIRED", message: "This payment is older than the 30-minute offline receipt window, so no new offline receipt is issued." } } };
  }
  let receipt;
  if (existing) {
    receipt = JSON.parse(existing.payload);
  } else {
    receipt = await signPaidReceipt({
      payment_id: row.id,
      txid: row.pi_payment_id || row.id,
      merchant_id: row.merchant_id,
      amount_pi: formatPiAmount(row.pi_amount_paid ?? row.pi_amount_quoted),
      paid_at: Math.floor((row.completed_at ?? Date.now()) / 1000),
    }, env);
    await env.DB.prepare("INSERT OR IGNORE INTO paid_receipts (payment_id, merchant_id, amount_pi, txid, kid, payload, signed_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .bind(receipt.payment_id, receipt.merchant_id, receipt.amount_pi, receipt.txid, receipt.kid, JSON.stringify(receipt), Date.now()).run();
    existing = await env.DB.prepare("SELECT payload FROM paid_receipts WHERE payment_id = ?").bind(row.id).first();
    receipt = JSON.parse(existing.payload);
  }
  const qr = encodeReceiptText(receipt);
  return {
    status: 200,
    body: {
      receipt, qr, typedCode: typedCode(qr), shortCode: await shortVerificationCode(receipt.payment_id),
      expiresAt: receipt.paid_at + REPLAY_WINDOW_SECONDS, replayWindowSeconds: REPLAY_WINDOW_SECONDS,
      merchantName: row.merchant_name, usdAmount: row.usd_amount, piUsdRate: row.pi_usd_rate, expired: receipt.paid_at + REPLAY_WINDOW_SECONDS < Math.floor(Date.now() / 1000), mode: "M1_PAID_RECEIPT",
    },
  };
}

function readSessionToken(request) {
  const auth = request.headers.get("Authorization") || "";
  if (auth.startsWith("Bearer ")) return auth.slice(7).trim() || null;
  const cookie = request.headers.get("Cookie") || "";
  const m = cookie.match(/(?:^|;\s*)pipeg_session=([^;]+)/);
  return m ? decodeURIComponent(m[1]) : null;
}

/** Returns a Response if handled, otherwise null. */
export async function handleOfflineReceiptRoutes(request, env, path, method, helpers) {
  const { json, errJson, parseBody } = helpers;
  if (method === "GET" && path === "/pegpay-sw.js") {
    return new Response(PEGPAY_SW_JS, { status: 200, headers: { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "no-cache", "Service-Worker-Allowed": "/", "X-Content-Type-Options": "nosniff" } });
  }
  if (method === "GET" && path === "/v1/offline/keys") {
    try {
      const nowMs = Date.now();
      return json({ ...(await gatewayJwks(env)), server_time: new Date(nowMs).toISOString(), server_time_ms: nowMs }, 200, { "Cache-Control": "public, max-age=300" });
    } catch (e) {
      return errJson("OFFLINE_KEYS_UNAVAILABLE", e instanceof Error ? e.message : "Keys unavailable", 503);
    }
  }
  if (method === "POST" && path === "/v1/receipts") {
    const body = (await parseBody(request)) || {};
    const id = String(body.payment_id ?? body.paymentId ?? body.charge_id ?? body.chargeId ?? "").trim();
    if (!id) return errJson("VALIDATION_ERROR", "payment_id is required", 422);
    try {
      const out = await issuePaidReceipt(env, id);
      return json(out.body, out.status);
    } catch (e) {
      return errJson("RECEIPT_SIGNING_UNAVAILABLE", e instanceof Error ? e.message : "Signing unavailable", 503);
    }
  }
  if (path === "/v1/receipts/reconcile" && method === "POST") {
    await ensurePaidReceipts(env);
    const body = (await parseBody(request)) || {};
    const list = Array.isArray(body.receipts) ? body.receipts : [];
    if (list.length === 0 || list.length > 200) return errJson("VALIDATION_ERROR", "receipts must be a non-empty array of up to 200 items", 422);
    let sessionMerchant = null;
    const token = readSessionToken(request);
    if (token) {
      try {
        const s = await env.DB.prepare("SELECT merchant_id FROM pi_sessions WHERE token = ? OR id = ? LIMIT 1").bind(token, token.startsWith("ppsg_") ? token.slice(5) : token).first();
        sessionMerchant = s?.merchant_id ?? null;
      } catch {
        try {
          const s = await env.DB.prepare("SELECT merchant_id FROM pi_sessions WHERE id = ? LIMIT 1").bind(token.startsWith("ppsg_") ? token.slice(5) : token).first();
          sessionMerchant = s?.merchant_id ?? null;
        } catch {}
      }
    }
    let keys;
    try {
      keys = (await gatewayJwks(env)).keys;
    } catch (e) {
      return errJson("OFFLINE_KEYS_UNAVAILABLE", e instanceof Error ? e.message : "Keys unavailable", 503);
    }
    const nowSec = Math.floor(Date.now() / 1000);
    const results = [];
    for (const item of list) {
      const it = item || {};
      const code = typeof it.qr === "string" ? it.qr : typeof it.code === "string" ? it.code : "";
      const verifiedAt = typeof it.verified_at === "number" ? Math.floor(it.verified_at) : null;
      if (!code) { results.push({ payment_id: typeof it.payment_id === "string" ? it.payment_id : null, status: "rejected", reason: "MISSING_RECEIPT_CODE" }); continue; }
      let decoded;
      try { decoded = base45Decode(normalizeReceiptText(code)); } catch { results.push({ payment_id: null, status: "rejected", reason: "MALFORMED_RECEIPT" }); continue; }
      const v = await verifyPaidReceiptSignature(decoded, keys);
      if (!v.ok || !v.receipt) { results.push({ payment_id: v.receipt?.payment_id ?? null, status: "rejected", reason: v.reason ?? "BAD_SIGNATURE" }); continue; }
      const r = v.receipt;
      if (typeof it.payment_id === "string" && it.payment_id !== r.payment_id) { results.push({ payment_id: r.payment_id, status: "rejected", reason: "PAYMENT_ID_MISMATCH" }); continue; }
      if (sessionMerchant && sessionMerchant !== r.merchant_id) { results.push({ payment_id: r.payment_id, status: "rejected", reason: "MERCHANT_MISMATCH" }); continue; }
      const charge = await env.DB.prepare("SELECT status, merchant_id FROM charges WHERE id = ?").bind(r.payment_id).first();
      if (!charge || charge.status !== "completed") { results.push({ payment_id: r.payment_id, status: "rejected", reason: "PAYMENT_NOT_COMPLETED" }); continue; }
      if (charge.merchant_id !== r.merchant_id) { results.push({ payment_id: r.payment_id, status: "rejected", reason: "MERCHANT_MISMATCH" }); continue; }
      const checkAt = verifiedAt ?? nowSec;
      const late = checkAt > r.paid_at + REPLAY_WINDOW_SECONDS + CLOCK_SKEW_SECONDS || checkAt < r.paid_at - CLOCK_SKEW_SECONDS;
      const prev = await env.DB.prepare("SELECT reconciled_at, reconcile_count FROM paid_receipts WHERE payment_id = ?").bind(r.payment_id).first();
      if (!prev) {
        await env.DB.prepare("INSERT OR IGNORE INTO paid_receipts (payment_id, merchant_id, amount_pi, txid, kid, payload, signed_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .bind(r.payment_id, r.merchant_id, r.amount_pi, r.txid, r.kid, JSON.stringify(r), Date.now()).run();
      }
      const already = !!prev?.reconciled_at;
      await env.DB.prepare("UPDATE paid_receipts SET reconciled_at = COALESCE(reconciled_at, ?), verified_at = COALESCE(verified_at, ?), reconcile_count = reconcile_count + 1 WHERE payment_id = ?")
        .bind(Date.now(), verifiedAt ? verifiedAt * 1000 : Date.now(), r.payment_id).run();
      results.push({ payment_id: r.payment_id, status: already ? "already_synced" : "synced", verified_offline_late: late, duplicate_offline_verification: (prev?.reconcile_count ?? 0) > 0 });
    }
    return json({ reconciled: results.filter((x) => x.status === "synced" || x.status === "already_synced").length, results, syncedAt: Date.now() });
  }
  if (path === "/v1/receipts/reconcile" && method === "GET") {
    const s = await helpers.requireSession(request, env);
    if (s.error) return s.error;
    await ensurePaidReceipts(env);
    const rows = s.session.merchant_id
      ? ((await env.DB.prepare("SELECT payment_id, merchant_id, amount_pi, txid, kid, signed_at, verified_at, reconciled_at, reconcile_count FROM paid_receipts WHERE merchant_id = ? ORDER BY signed_at DESC LIMIT 100").bind(s.session.merchant_id).all()).results || [])
      : [];
    return json({ receipts: rows });
  }
  const m = path.match(/^\/v1\/receipts\/([^/]+)$/);
  if (m && method === "GET") {
    try {
      const out = await issuePaidReceipt(env, decodeURIComponent(m[1]));
      return json(out.body, out.status);
    } catch (e) {
      return errJson("RECEIPT_SIGNING_UNAVAILABLE", e instanceof Error ? e.message : "Signing unavailable", 503);
    }
  }
  return null;
}
