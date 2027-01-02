/**
 * Public, unauthenticated phone-native pages for PegPay:
 *   /pricing, /docs, /checkout (Sandbox Preview), /refund, and the styled 404 view.
 * Also exports the shared page shell + route classifier used by app.ts so that
 * unknown paths return a real HTTP 404 instead of silently serving the homepage.
 *
 * The Cloudflare Worker (cloudflare/worker.js) carries an identical copy of this
 * markup; tests/phase7 compare the two.
 */
import { Router } from 'express';
import { getDb } from '../../db';
import { DOCS_DROPIN_HTML, DOCS_DROPIN_JS } from './docs-dropin';

export const EFFECTIVE_DATE = 'December 18, 2026';

export const PUBLIC_FOOTER_LINKS: Array<[string, string]> = [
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
  "html:has(body.checkout-page),body.checkout-page{overflow-x:clip}",
  "body{background:#F8FAFC;color:#0F172A;font-family:-apple-system,BlinkMacSystemFont,\"SF Pro Text\",\"Segoe UI\",Roboto,Helvetica,Arial,sans-serif;-webkit-font-smoothing:antialiased;line-height:1.55}",
  ".wrap{width:100%;max-width:430px;margin:0 auto;padding:max(12px,env(safe-area-inset-top)) 16px max(24px,env(safe-area-inset-bottom));min-height:100vh;display:flex;flex-direction:column}",
  "header.top{display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:48px}",
  "body.checkout-page header.top{position:sticky;top:0;z-index:30;background:#F8FAFC;margin:0 -16px;padding:max(4px,env(safe-area-inset-top)) 16px 4px;border-bottom:1px solid #E2E8F0}body.checkout-page .wrap{padding-top:0}body.checkout-page .wrap{padding-bottom:calc(var(--checkout-paybar-height, 320px) + 16px + env(safe-area-inset-bottom))}html:has(body.checkout-page){scroll-padding-bottom:calc(var(--checkout-paybar-height, 320px) + 16px + env(safe-area-inset-bottom))}.checkout-paybar{position:fixed;left:0;right:0;bottom:0;z-index:40;background:#FAF8F5;border-top:1px solid #D6CFC4;box-shadow:0 -6px 18px rgba(20,24,31,0.08);padding:8px 16px max(8px,env(safe-area-inset-bottom))}.checkout-paybar-inner{max-width:398px;margin:0 auto}.checkout-paybar-total{display:flex;align-items:baseline;justify-content:space-between;gap:8px;margin:0 0 6px;font-size:13px;font-weight:600;color:#475569}.checkout-paybar-total strong{font-size:18px;color:#14181F;font-variant-numeric:tabular-nums}.checkout-paybar .cta{margin-top:0}.checkout-paybar .quiet{min-height:44px}@media (min-width:431px){.checkout-paybar-inner{max-width:398px}}",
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
const PUBLIC_PAGE_SEO: Record<string, { path: string | null; description: string }> = {
  'Pricing': { path: '/pricing', description: 'PegPay pricing for Pi Network merchants: lock a dollar price in Pi, with a 0% PegPay transaction fee and payments that settle directly to the merchant app wallet.' },
  'Docs & Quickstart': { path: '/docs', description: 'PegPay docs and quickstart: integrate dollar-pegged Pi checkout with the REST API, SDK drop-in, webhooks, and sandbox preview.' },
  'Sandbox Checkout Preview': { path: '/checkout', description: 'Preview the PegPay sandbox checkout: see how a dollar price is locked in Pi with a 0% PegPay transaction fee before going live.' },
  'Refund Policy': { path: '/refund', description: 'PegPay refund policy for Pi Network merchant payments.' },
  'Terms of Service': { path: '/terms', description: 'PegPay terms of service for merchants using dollar-pegged Pi checkout.' },
  'Privacy Policy': { path: '/privacy', description: 'PegPay privacy policy for merchants and customers using dollar-pegged Pi checkout.' },
  'Page not found': { path: null, description: 'The requested PegPay page could not be found. Head back to the PegPay home, pricing, or docs.' },
};

/** Description, Open Graph, Twitter card, canonical, and manifest tags for a static shell page. */
function publicPageSeoTags(title: string): string[] {
  const seo = PUBLIC_PAGE_SEO[title] ?? { path: null, description: 'PegPay is a pure SaaS checkout and SDK for Pi Network merchants: lock a dollar price in Pi, with a 0% PegPay transaction fee.' };
  const fullTitle = escapeHtml(title + ' — PegPay (DevWright Labs)');
  const desc = escapeHtml(seo.description);
  const image = SITE_ORIGIN + '/og-pegpay.png';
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
export const SITEMAP_PATHS = ['/', '/pricing', '/docs', '/playground', '/checkout', '/support', '/pos'];

export function renderSitemapXml(): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...SITEMAP_PATHS.map((p) => '  <url><loc>' + SITE_ORIGIN + p + '</loc></url>'),
    '</urlset>',
    '',
  ].join('\n');
}

/** Canonical path for an SPA route (dynamic ids keep their own path). */
export function spaCanonicalPath(pathname: string): string {
  const p = normalizePath(pathname);
  if (p === '/' || p === '/index.html') return '/';
  return p;
}

/** Normalize a route path for aria-current matching (trailing slashes ignored, query/hash ignored). */
export function normalizeNavPath(pathname: string): string {
  const bare = String(pathname || '/').split(/[?#]/)[0] || '/';
  const p = bare.length > 1 ? bare.replace(/\/+$/, '') || '/' : bare;
  return p === '/index.html' ? '/' : p;
}

/** ' aria-current="page"' when a nav/footer link targets the current route, otherwise ''. */
export function ariaCurrentAttr(href: string, currentPath?: string): string {
  if (!currentPath) return '';
  return normalizeNavPath(href) === normalizeNavPath(currentPath) ? ' aria-current="page"' : '';
}

export function renderPublicShell(title: string, bodyHtml: string, headerBack?: string, variant?: 'pricing' | 'checkout', currentPath?: string): string {
  const cur = (href: string) => ariaCurrentAttr(href, currentPath);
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
    '<body' + ((variant === 'checkout' || Boolean(headerBack)) ? ' class="checkout-page"' : '') + '>',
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
    '      <p>PegPay by DevWright Labs. Effective ' + EFFECTIVE_DATE + '.</p>',
    '    </footer>',
    '  </div>',
    '</body>',
    '</html>',
  ].join('\n');
}

export const PRICING_BODY = [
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
  '  <p>Each quote converts the USD price to Pi at the live median exchange rate (Gate.io, OKX, Bitget) and adds a +2% volatility buffer so the locked Pi amount holds while the customer confirms in Pi Wallet. Quotes are single-use and expire after a short TTL (default 90 seconds).</p>',
  '  <h2>Refunds</h2>',
  '  <p>Refunds are recorded by the merchant and paid out manually in Pi. Read the <a href="/refund">Refund Policy</a> or the full <a href="/terms">Terms of Service</a>.</p>',
  '</section>',
  '<a class="cta" href="/">Sign in with Pi</a>',
  '<a class="quiet" href="/checkout">See a sandbox checkout preview</a>',
  '<script src="/pro-plan-price.js" defer></script>',
].join('\n');

export const DOCS_BODY = [
  '<h1>Quickstart &amp; SDK docs</h1>',
  '<p class="lead">Accept dollar-pegged Pi payments from your site or app in a few steps.</p>',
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
  "  <p class=\"muted\"><code>PegPay.mountButton('#pay', { usdAmount: 10 })</code> renders a ready-made Pay with Pi button.</p>",
  '  <h2>3. Lock a quote — <code>POST /v1/quotes</code></h2>',
  '  <pre>curl -X POST https://pi-gateway-app.pages.dev/v1/quotes \\',
  '  -H "Authorization: Bearer sk_test_..." \\',
  '  -H "Content-Type: application/json" \\',
  "  -d '{ \"usdAmount\": 10.00 }'</pre>",
  '  <p>Returns the Pi amount at the live median rate with the +2% volatility buffer applied, plus an expiry time.</p>',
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
  '  <p>See <a href="/pricing">pricing</a> for Pure SaaS tiers (Starter Free, Pro paid in Pi, Studio paid in Pi — 0% PegPay transaction fee) and the +2% 90s quote buffer.</p>',
  '</section>',
].join('\n');

export const SANDBOX_DEFAULT_MERCHANT = 'Demo Merchant';
export const SANDBOX_DEFAULT_ITEM = 'Handwoven straw bag';
export const SANDBOX_DEFAULT_USD = 10;

export interface SandboxPreviewDetails {
  merchant: string;
  item: string;
  usd: number;
  usdText: string;
  /** True when the link carried a usd param that is not a valid Playground amount. */
  usdInvalid: boolean;
}

/** Trim, drop control/bidi characters, collapse whitespace, clamp length. Empty -> fallback. */
export function cleanSandboxPreviewText(raw: unknown, max: number, fallback: string): string {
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
export function parseSandboxPreviewQuery(query: Record<string, unknown> | URLSearchParams | undefined | null): SandboxPreviewDetails {
  const get = (k: string): unknown => {
    if (!query) return undefined;
    if (typeof (query as URLSearchParams).get === 'function') return (query as URLSearchParams).get(k);
    return (query as Record<string, unknown>)[k];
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

export const SANDBOX_INVALID_AMOUNT_NOTICE = 'This link\'s amount was invalid, so a demo amount is shown.';

// Sandbox preview: $10.00 USD demo checkout. The Pi amounts are filled in on the client by
// SANDBOX_PREVIEW_JS from the live /v1/dashboard/price feed (same math as the homepage quote
// preview). No hardcoded demo rate is rendered; if the feed is unavailable the page shows a
// clearly labeled unavailable state instead.

export function checkoutPreviewBody(details: SandboxPreviewDetails = parseSandboxPreviewQuery(null)): string {
  const merchant = escapeHtml(details.merchant);
  const item = escapeHtml(details.item);
  return [
    '<ol class="steps" aria-label="Checkout steps" data-checkout-steps><li class="step active" aria-current="step"><span class="n">1.</span> Review</li><li class="step"><span class="n">2.</span> Pi Wallet</li><li class="step"><span class="n">3.</span> Receipt</li></ol>',
    '<h1 style="font-size:22px">Checkout preview</h1>',
    '<p class="lead"><span class="pill">Sandbox Preview</span> &nbsp;Demo only — no Pi is sent and no live funds move.</p>',
    ...(details.usdInvalid ? ['<p id="sandbox-amount-notice" data-amount-invalid-notice role="status" style="margin:8px 0 0;padding:8px 10px;border-radius:10px;background:#FEF3C7;color:#92400E;font-size:13px;font-weight:600">' + SANDBOX_INVALID_AMOUNT_NOTICE + '</p>'] : []),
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
    '<p>You\'re sending <span data-sandbox-total>— Pi</span> to ' + merchant + '. You\'ll confirm it in your Pi Wallet.</p>',
    '<p data-biometrics-tip style="margin:6px 0 12px;font-size:13px;line-height:1.45;color:#475569">Tip: Turn on Face ID or Fingerprint in Pi Wallet → Settings for one-tap approval without typing your passphrase.</p>',
    '  <div id="sandbox-already-approved" data-already-approved-guard hidden style="margin-top:8px;border-radius:16px;background:#FFFFFF;border:1px solid #D6CFC4;padding:12px">',
    '    <p style="margin:0 0 8px;font-size:13px;color:#475569">If you already approved in Pi Wallet, don&#39;t pay again — check status</p>',
    '    <button type="button" id="sandbox-check-status" data-check-status-btn style="width:100%;min-height:44px;border-radius:12px;background:#FAF8F5;border:1px solid #D6CFC4;color:#0D6E6E;font-size:14px;font-weight:600;cursor:pointer">Check status</button>',
    '    <p id="sandbox-status-note" role="status" hidden style="margin:8px 0 0;font-size:12px;color:#475569"></p>',
    '  </div>',
    '<div class="checkout-paybar" data-checkout-paybar><div class="checkout-paybar-inner">',
    '  <p class="feedback" id="sandbox-feedback" role="status" aria-live="polite" hidden style="margin:0 0 8px"></p>',
    '  <p class="checkout-paybar-total"><span>Pi total</span><strong data-sandbox-total data-paybar-total>— Pi</strong></p>',
    '  <button type="button" class="cta" id="sandbox-send" data-total="" style="background:#0D6E6E">Send — Pi</button>',
    '  <button type="button" id="sandbox-refresh-cta" data-refresh-rate-cta hidden style="display:none;width:100%;min-height:52px;padding:12px 16px;border:0;border-radius:16px;background:#0D6E6E;color:#fff;font:600 16px/1.2 inherit;cursor:pointer">Refresh quote</button>',
    '  <a class="quiet" href="/">Cancel</a>',
    '</div></div>',
    '<noscript><p class="muted">Enable JavaScript to load the live Pi quote for this preview.</p></noscript>',
    '<script src="/sandbox-preview.js" defer><\/script>',
  ].join('\n');
}

export const PRO_PLAN_PRICE_JS = [
  '(function () {',
  "  'use strict';",
  "  var nodes = document.querySelectorAll('[data-pro-pi]');",
  "  var studioNodes = document.querySelectorAll('[data-studio-pi]');",
  '  if (!nodes.length && !studioNodes.length) return;',
  "  function toPi(label) { return label ? String(label).split('π').join('Pi') : ''; }",
  '  function apply(list, label) {',
  '    label = toPi(label);',
  "    if (!label || label.indexOf('Pi') === -1) return;",
  '    for (var i = 0; i < list.length; i++) list[i].textContent = label;',
  '  }',
  "  fetch('/v1/pricing', { headers: { Accept: 'application/json' } })",
  '    .then(function (res) { return res.ok ? res.json() : null; })',
  '    .then(function (data) {',
  '      apply(nodes, data && data.proPlan && data.proPlan.display);',
  '      apply(studioNodes, data && data.studioPlan && data.studioPlan.display);',
  '    })',
  '    .catch(function () {});',
  '}());',
  '',
].join('\n');

export const SANDBOX_PREVIEW_JS = [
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
  "  function fmtStroops(st) { return (Math.round(st) / STROOPS_PER_PI).toFixed(2); }",
  "  function reconcile(basePi, totalPi) {",
  "    var totalSt = Math.round(toStroops(totalPi) / QUANTUM) * QUANTUM;",
  "    var baseSt = Math.round(toStroops(basePi) / QUANTUM) * QUANTUM;",
  "    var protSt = Math.max(0, totalSt - baseSt);",
  "    return { base: fmtStroops(baseSt), protection: fmtStroops(protSt), total: fmtStroops(totalSt) };",
  "  }",
  "  function setAll(sel, text) {",
  "    var nodes = document.querySelectorAll(sel);",
  "    for (var i = 0; i < nodes.length; i++) nodes[i].textContent = text;",
  "  }",
  "  function formatSource(source) {",
  "    if (!source) return '';",
  "    var m = String(source).match(/^median\((.+)\)$/);",
  "    var names = (m ? m[1].split(',') : [source]).map(function (s) {",
  "      var k = s.trim().toLowerCase();",
  "      return k === 'gateio' ? 'Gate.io' : k === 'okx' ? 'OKX' : k === 'bitget' ? 'Bitget' : s.trim();",
  "    });",
  "    return names.join(' \u00b7 ');",
  "  }",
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
  "  function setPaybarExpired(on) {",
  "    var t = document.querySelector('[data-paybar-total]');",
  "    if (!t) return;",
  "    t.style.textDecoration = on ? 'line-through' : '';",
  "    if (on) t.setAttribute('data-stale-quote', 'expired'); else t.removeAttribute('data-stale-quote');",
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
  "    setPaybarExpired(true);",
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
  "    setAll('[data-sandbox-rate]', 'Live Pi rate' + (src ? ' \\u00b7 ' + src : '') + ' \\u00b7 Live median rate');",
  "    if (note) note.hidden = true;",
  "    if (heroShim) heroShim.hidden = true;",
  "    if (heroExp) heroExp.hidden = true;",
  "    if (heroErr) heroErr.hidden = true;",
  "    if (heroLive) heroLive.hidden = false;",
  "    if (refreshBtn) { refreshBtn.hidden = true; refreshBtn.style.display = 'none'; }\n  quoteRefreshBtns.forEach(function (b) { b.disabled = false; b.textContent = 'Refresh quote'; });",
  "    if (guard) guard.hidden = true;",
  "    if (statusNote) statusNote.hidden = true;",
  "    setCopyLocked(false, false);",
  "    setPaybarExpired(false);",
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
  "        ? 'Sandbox Preview: this is where Pi Wallet would open to confirm ' + total + ' Pi to ' + MERCHANT + '. No payment was created and no Pi was sent.'",
  "        : 'Sandbox Preview: the live Pi quote is unavailable right now, so no Pi amount is shown. No payment was created and no Pi was sent.';",
  "    });",
  "  }",
  "  if (btn && root.getAttribute('data-state') === 'loading') { btn.disabled = true; btn.setAttribute('aria-busy', 'true'); btn.textContent = 'Loading quote\u2026'; }",
  "  if (typeof document.addEventListener === 'function') document.addEventListener('visibilitychange', function () { if (!document.hidden) tickLock(); });",
  "  var paybar = document.querySelector('[data-checkout-paybar]');",
  "  if (paybar && typeof window.ResizeObserver === 'function') {",
  "    var syncPaybarHeight = function () {",
  "      var h = Math.ceil(paybar.getBoundingClientRect().height);",
  "      if (h > 0) document.documentElement.style.setProperty('--checkout-paybar-height', h + 'px');",
  "    };",
  "    syncPaybarHeight();",
  "    new window.ResizeObserver(syncPaybarHeight).observe(paybar);",
  "  }",
  "  applyPreviewParams();",
  "  fetchLive(false);",
  "}());",
  "",
].join('\n');

export const REFUND_BODY = [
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

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
}

export function notFoundBody(pathname: string): string {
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

export function renderNotFoundHtml(pathname: string): string {
  return renderPublicShell('Page not found', notFoundBody(pathname));
}

function normalizePath(pathname: string): string {
  return pathname.length > 1 ? pathname.replace(/\/+$/, '') || '/' : pathname;
}

/** Paths that the React SPA renders (served index.html with HTTP 200). */
export function isSpaRoute(pathname: string): boolean {
  if (pathname === '/support' || pathname === '/support/') return true;
  const p = normalizePath(pathname);
  if (p === '/admin/features') return true;
  if (p === '/' || p === '/index.html' || p === '/pos' || p === '/playground' || p === '/pi-debug') return true;
  return /^\/pay\/pos\/[^/]+$/.test(p) || /^\/pay\/[^/]+$/.test(p) || /^\/subscribe\/[^/]+$/.test(p) || /^\/invoice\/[^/]+$/.test(p) || /^\/receipt\/[^/]+$/.test(p);
}

/** Unique <title> for each SPA route, applied to index.html when it is served. */
export function spaRouteTitle(pathname: string): string {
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
  return 'PegPay — Dollar-Pegged Pi Payments';
}

/** Route-specific description + social meta for the SPA routes /pos and /support. */
const SPA_ROUTE_SEO: Record<string, { description: string }> = {
  '/playground': { description: 'PegPay Playground: build a live Pi checkout link and printable POS QR card, copy a Drop-in SDK embed snippet, and simulate and verify PegPay webhook HMAC signatures — no sign-in required.' },
  '/pos': { description: 'PegPay Point of Sale: sign in with Pi to take counter payments with a live dollar-locked Pi QR code and check offline receipts for your shop.' },
  '/support': { description: 'PegPay Help & Support: open a support ticket about a Pi payment, report a bug, track your tickets, or suggest and upvote features on the feature board.' },
};

/** Swap the SPA shell's homepage description / Open Graph / Twitter tags for route-specific ones. */
function withSpaRouteSeo(html: string, pathname: string): string {
  const p = normalizePath(pathname);
  const seo = SPA_ROUTE_SEO[p];
  if (!seo) return html;
  const desc = escapeHtml(seo.description);
  const title = escapeHtml(spaRouteTitle(p));
  const url = SITE_ORIGIN + p;
  const swaps: Array<[RegExp, string]> = [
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

const DEFAULT_SPA_TITLE = '<title>PegPay — Dollar-Pegged Pi Payments</title>';

/** Replace the SPA shell's default <title> with the route-specific title. */
export function withSpaRouteTitle(html: string, pathname: string): string {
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

/** Robots directive used for every "not found" HTML response (missing pages, missing checkouts/receipts). */
export const NOT_FOUND_ROBOTS = 'noindex, nofollow';

/**
 * Classify a /pay/:slug or /receipt/:id SPA path (never /pay/pos/:id, which keeps its existing behavior).
 * Returns the kind + decoded identifier, or null for any other path.
 */
export function publicResourceRoute(pathname: string): { kind: 'checkout' | 'receipt' | 'subscribe'; id: string } | null {
  const p = normalizePath(pathname);
  if (/^\/pay\/pos\/[^/]+$/.test(p)) return null;
  let m = p.match(/^\/pay\/([^/]+)$/);
  let kind: 'checkout' | 'receipt' | 'subscribe' = 'checkout';
  if (!m) {
    m = p.match(/^\/receipt\/([^/]+)$/);
    kind = 'receipt';
  }
  if (!m) {
    m = p.match(/^\/subscribe\/([^/]+)$/);
    kind = 'subscribe';
  }
  if (!m) return null;
  let id = m[1] as string;
  try {
    id = decodeURIComponent(id);
  } catch {
    // keep the raw segment
  }
  return { kind, id };
}

/**
 * Read-only existence check for /pay/:slug (active checkout link) and /receipt/:id (charge).
 * Returns true only when the database answered and the item is definitely missing.
 * Fail-safe: if the database cannot be read, returns false so the page keeps its previous HTTP 200 behavior.
 */
export function isMissingPublicResource(pathname: string): boolean {
  const target = publicResourceRoute(pathname);
  if (!target) return false;
  try {
    const db = getDb();
    const row =
      target.kind === 'checkout'
        ? db.prepare('SELECT 1 AS ok FROM checkout_links WHERE slug = ? AND active = 1').get(target.id)
        : target.kind === 'subscribe'
          ? db.prepare('SELECT 1 AS ok FROM pirc2_plans WHERE slug = ? AND active = 1').get(target.id)
          : db.prepare('SELECT 1 AS ok FROM charges WHERE id = ?').get(target.id);
    return !row;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    // A missing table means nothing can exist yet.
    if (/no such table/i.test(msg)) return true;
    return false;
  }
}

/** SPA shell for a missing /pay/:slug or /receipt/:id: route title kept, robots noindex,nofollow, no canonical. */
export function withMissingSpaResource(html: string, pathname: string): string {
  let out = withSpaRouteTitle(html, pathname);
  out = out.replace(/\s*<link rel="canonical" href="[^"]*" \/>/g, '');
  const robots = '<meta name="robots" content="' + NOT_FOUND_ROBOTS + '" />';
  if (/<meta name="robots" content="[^"]*" \/>/.test(out)) out = out.replace(/<meta name="robots" content="[^"]*" \/>/, robots);
  else out = out.replace('</title>', '</title>\n    ' + robots);
  return out;
}

export function isAssetPath(pathname: string): boolean {
  return pathname.startsWith('/assets/') || pathname === '/favicon.svg' || pathname === '/icons.svg' || pathname === '/favicon.ico';
}

const router = Router();

router.get(['/sitemap.xml', '/sitemap.xml/'], (_req, res) => {
  res.status(200).setHeader('Content-Type', 'application/xml; charset=utf-8');
  res.send(renderSitemapXml());
});
router.get(['/pricing', '/pricing/'], (_req, res) => {
  res.status(200).type('html').send(renderPublicShell('Pricing', PRICING_BODY, undefined, 'pricing', '/pricing'));
});
router.get(['/docs', '/docs/'], (_req, res) => {
  res.status(200).type('html').send(renderPublicShell('Docs & Quickstart', DOCS_BODY, undefined, undefined, '/docs'));
});
router.get(['/checkout', '/checkout/'], (req, res) => {
  const d = parseSandboxPreviewQuery(req.query as Record<string, unknown>);
  res.status(200).type('html').send(renderPublicShell('Sandbox Checkout Preview', checkoutPreviewBody(d), '‹ Pay ' + escapeHtml(d.merchant), 'checkout', '/checkout'));
});
router.get(['/refund', '/refund/'], (_req, res) => {
  res.status(200).type('html').send(renderPublicShell('Refund Policy', REFUND_BODY, undefined, undefined, '/refund'));
});
router.get('/sandbox-preview.js', (_req, res) => {
  res.status(200).type('application/javascript').send(SANDBOX_PREVIEW_JS);
});
router.get('/docs-dropin.js', (_req, res) => {
  res.status(200).type('application/javascript').send(DOCS_DROPIN_JS);
});
router.get('/pro-plan-price.js', (_req, res) => {
  res.status(200).type('application/javascript').send(PRO_PLAN_PRICE_JS);
});
// Pi-only auth: there is no separate login page — send /login and /signup to the Pi sign-in home.
router.get(['/login', '/login/', '/signup', '/signup/'], (_req, res) => {
  res.redirect(302, '/');
});

export { router as publicPagesRouter };
