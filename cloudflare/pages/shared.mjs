export const UNAVAILABLE_BODY = JSON.stringify({
  error: {
    code: "SERVICE_UNAVAILABLE",
    message: "PegPay is temporarily unavailable. Please try again later."
  }
});

export const MAINTENANCE_CSP = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'self' https://*.pinet.com https://*.minepi.com https://*.piappengine.com https://*.staging.piappengine.com";

export const MAINTENANCE_HTML = [
  '<!doctype html>',
  '<html lang="en">',
  '<head>',
  '<meta charset="utf-8">',
  '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'">',
  '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">',
  '<meta name="robots" content="noindex">',
  '<meta name="pegpay-maintenance" content="true">',
  '<title>PegPay — Temporarily unavailable</title>',
  '<style>*{box-sizing:border-box}html,body{margin:0;max-width:100%}body{min-height:100vh;min-height:100dvh;display:flex;align-items:center;justify-content:center;padding:20px;background:#f8fafc;color:#0f172a;font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;line-height:1.5}main{width:100%;max-width:440px;padding:24px;background:#fff;border:1px solid #e2e8f0;border-radius:16px;overflow-wrap:anywhere}.brand{font-weight:700;margin:0 0 20px}h1{font-size:26px;line-height:1.2;margin:0 0 12px}p{margin:0 0 16px}.muted{color:#475569;font-size:16px}a{display:flex;align-items:center;justify-content:center;width:100%;min-width:44px;min-height:44px;padding:10px 16px;margin-top:8px;border-radius:10px;background:#0f172a;color:#fff;font-weight:600;text-decoration:none}a:focus-visible{outline:3px solid #2563eb;outline-offset:3px}footer{margin-top:16px;color:#475569;font-size:14px}</style>',
  '</head>',
  '<body>',
  '<main aria-labelledby="maintenance-title">',
  '<p class="brand">PegPay</p>',
  '<h1 id="maintenance-title">We will be back soon</h1>',
  '<p>PegPay is briefly unavailable. No payment has been taken. Please try again shortly.</p>',
  '<p class="muted">Payments with Pi are paused while maintenance is in progress.</p>',
  '<a href="">Try again</a>',
  '<footer>If you already completed a payment, check your Pi Wallet before paying again.</footer>',
  '</main>',
  '</body>',
  '</html>',
  ''
].join('\n');

export const API_PREFIXES = [
  "/v1", "/v2", "/api", "/health", "/healthz", "/pay-api",
  "/webhook", "/webhooks", "/hooks", "/x402", "/auth", "/oauth",
  "/graphql", "/.well-known", "/openapi.json", "/openapi.yaml", "/metrics"
];

export function matchesPrefix(path, prefix) {
  return path === prefix || path.startsWith(prefix + "/");
}

export function normalizePath(pathname) {
  let path = pathname;
  try { path = decodeURIComponent(pathname); } catch { }
  return path.replace(/\/{2,}/g, "/").toLowerCase();
}

export function isApiPath(pathname) {
  const path = normalizePath(pathname);
  return API_PREFIXES.some((prefix) => matchesPrefix(path, prefix)) ||
    path.endsWith(".json") ||
    path.split("/").some((part) => part === "webhook" || part === "webhooks");
}

export function isApiRequest(request) {
  const url = new URL(request.url);
  if (isApiPath(url.pathname)) return true;
  if (request.method !== "GET" && request.method !== "HEAD") return true;
  const accept = (request.headers.get("Accept") || "").toLowerCase();
  if (accept.includes("application/json") || accept.includes("+json")) return true;
  return false;
}
