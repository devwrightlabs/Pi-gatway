import { MAINTENANCE_HTML, MAINTENANCE_CSP, UNAVAILABLE_BODY, isApiRequest } from "./shared.mjs";

// Payment approval and completion wait for Pi's API.
export const UPSTREAM_TIMEOUT_MS = 25000;

function jsonMediaType(contentType) {
  const media = contentType.split(";")[0].trim().toLowerCase();
  return media === "application/json" || /^application\/[a-z0-9!#$&^_.+-]+\+json$/.test(media);
}

function isPlatformFailure(request, upstream, body) {
  if (upstream.status === 429 || upstream.headers.has("cf-error-type")) return true;

  const contentType = (upstream.headers.get("Content-Type") || "").toLowerCase();
  const smallPlainResponse = body.byteLength <= 64 && !contentType.startsWith("image/");
  if (upstream.status < 400 && !jsonMediaType(contentType) && !smallPlainResponse) return false;
  const text = new TextDecoder().decode(body);
  const trimmed = text.trim();
  let parsed;
  let validJson = false;
  if (jsonMediaType(contentType) && (upstream.status >= 400 || text.includes('"cloudflare_error"'))) {
    try {
      parsed = JSON.parse(text);
      validJson = true;
    } catch {
      validJson = false;
    }
  }

  if (validJson && parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    if (parsed.cloudflare_error === true) return true;
  }

  if (/^error code:\s*1\d{3}$/i.test(trimmed)) return true;
  if (upstream.status >= 400 && /^error code:\s*1027\b/i.test(trimmed)) return true;

  if (upstream.status >= 400) {
    if (validJson && parsed && typeof parsed === "object") {
      const code = parsed.error_code;
      if (String(code) === "1027") return true;
      if (typeof parsed.type === "string" &&
          /^https:\/\/(developers|support)\.cloudflare\.com\/.*(cloudflare-(1xxx|5xx)-errors|error-1\d{3})/.test(parsed.type)) return true;
    }
    if (/^error_code:\s*(?:1027|(?:10|11)\d{2})\s*$/m.test(text) && /^error_(?:name|category):/m.test(text)) return true;
    if (contentType.includes("text/html") || /^</.test(trimmed)) {
      if (/\b(?:cf-error-details|cf-wrapper|cloudflare-error)\b/i.test(text) &&
          /(?:error(?: code)?\s*[:#-]?\s*(?:1\d{3}|5\d{2})|1027)/i.test(text)) return true;
      if (/<title[^>]*>[^<]*(?:Error\s*(?:10|11)\d{2}|1027)[^<]*<\/title>/i.test(text)) return true;
    }
  }

  if (upstream.status >= 500) {
    if (request.method === "HEAD") return !jsonMediaType(contentType);
    return !validJson || /^</.test(trimmed);
  }
  return false;
}

function retryAfter(response) {
  const value = response && response.headers.get("Retry-After");
  if (value && (/^\d+$/.test(value) || (/^[A-Z][a-z]{2}, /.test(value) && Number.isFinite(Date.parse(value))))) return value;
  return "60";
}

function unavailable(request, upstream) {
  const headers = new Headers({
    "Cache-Control": "no-store",
    "Retry-After": retryAfter(upstream),
    "X-Content-Type-Options": "nosniff",
    "X-PegPay-Maintenance": "1",
    "Referrer-Policy": "no-referrer"
  });
  if (upstream) headers.set("X-Upstream-Status", String(upstream.status));
  let body;
  if (isApiRequest(request)) {
    headers.set("Content-Type", "application/json; charset=utf-8");
    const origin = request.headers.get("Origin") || "";
    headers.set("Access-Control-Allow-Origin", origin.startsWith("https://") || origin.startsWith("http://localhost") ? origin : "*");
    headers.set("Access-Control-Expose-Headers", "Retry-After, X-Upstream-Status");
    headers.set("Vary", "Origin");
    body = UNAVAILABLE_BODY;
  } else {
    headers.set("Content-Type", "text/html; charset=utf-8");
    headers.set("Content-Security-Policy", MAINTENANCE_CSP);
    body = MAINTENANCE_HTML;
  }
  return new Response(request.method === "HEAD" ? null : body, { status: 503, headers });
}

export default {
  async fetch(request, env) {
    const controller = new AbortController();
    let timer;
    let upstream;
    try {
      if (!env || !env.UPSTREAM || typeof env.UPSTREAM.fetch !== "function") {
        throw new Error("UPSTREAM service binding is missing");
      }
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error("Upstream timeout"));
          controller.abort();
        }, UPSTREAM_TIMEOUT_MS);
      });
      const forward = (async () => {
        const forwarded = new Request(request, {
          redirect: "manual",
          signal: controller.signal
        });
        upstream = await env.UPSTREAM.fetch(forwarded);
        if (!upstream) throw new Error("Upstream returned no response");
        if (upstream.status === 429) {
          if (upstream.body) upstream.body.cancel().catch(() => {});
          return unavailable(request, upstream);
        }
        if (upstream.status === 101 || upstream.webSocket) return upstream;

        const body = await upstream.arrayBuffer();
        if (isPlatformFailure(request, upstream, body)) {
          return unavailable(request, upstream);
        }
        const pathname = new URL(request.url).pathname;
        const contentType = (upstream.headers.get("Content-Type") || "").toLowerCase();
        // API requests and asset requests must never receive a successful HTML application shell.
        if (contentType.includes("text/html") && upstream.status >= 200 && upstream.status < 300 &&
            (isApiRequest(request) || pathname.startsWith("/assets/"))) {
          return unavailable(request, upstream);
        }
        const noBody = request.method === "HEAD" || upstream.status === 204 || upstream.status === 205 || upstream.status === 304;
        return new Response(noBody ? null : body, {
          status: upstream.status,
          statusText: upstream.statusText,
          headers: upstream.headers
        });
      })();
      return await Promise.race([forward, timeout]);
    } catch {
      return unavailable(request, undefined);
    } finally {
      clearTimeout(timer);
    }
  }
};
