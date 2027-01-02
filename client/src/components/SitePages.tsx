import React, { useEffect, useMemo, useState } from 'react';
import { getPrice, getProPlanPricing, PRO_PLAN_FALLBACK_LABEL, PRO_PLAN_SUBTITLE } from '../api';
import { ExactAmountRow } from './ExactAmountRow';
import {
  reconcileStroopsSummary,
  getRateLockPhase,
  getRateLockBadgeText,
} from '../utils/stroops';
import { PiMarkIcon } from './Icons';
import { DocsDropInBuilder } from './DocsDropInBuilder';

// Public marketing / legal pages and the styled 404 view rendered by the SPA.
// The server (Express + Cloudflare Worker) returns the same content as static HTML
// with the correct HTTP status; these components cover client-side rendering.

/** Normalize a route path for aria-current matching (trailing slashes ignored). */
export function normalizeRoutePath(pathname: string): string {
  const bare = String(pathname || '/').split(/[?#]/)[0] || '/';
  const p = bare.length > 1 ? bare.replace(/\/+$/, '') || '/' : bare;
  return p === '/index.html' ? '/' : p;
}

/** 'page' when a header/nav/footer link targets the current route, otherwise undefined (attribute omitted). */
export function ariaCurrentPage(href: string): 'page' | undefined {
  if (typeof window === 'undefined') return undefined;
  return normalizeRoutePath(href) === normalizeRoutePath(window.location.pathname) ? 'page' : undefined;
}

const FOOTER_LINKS: Array<[string, string]> = [
  ['/', 'Home'],
  ['/pricing', 'Pricing'],
  ['/docs', 'Docs'],
  ['/playground', 'Playground'],
  ['/checkout', 'Sandbox Preview'],
  ['/terms', 'Terms'],
  ['/privacy', 'Privacy'],
  ['/refund', 'Refunds'],
  ['/support', 'Support'],
];

export const SiteFooter: React.FC<{ checkout?: boolean }> = ({ checkout }) => (
  <footer className="border-t border-[#E2E8F0] pt-3 text-center">
    <nav aria-label="Footer" className="flex flex-wrap justify-center gap-x-1">
      {(checkout ? FOOTER_LINKS.filter(([href]) => href === '/terms' || href === '/privacy') : FOOTER_LINKS).map(([href, label]) => (
        <a key={href} href={href} aria-current={ariaCurrentPage(href)} className="inline-flex items-center justify-center min-w-[44px] min-h-[44px] px-2 text-[13px] font-medium text-[#475569] hover:text-[#0F6B70]">
          {label}
        </a>
      ))}
    </nav>
    <p className="text-[12px] text-[#475569] mt-1">PegPay by DevWright Labs.</p>
  </footer>
);

const Shell: React.FC<{ children: React.ReactNode; checkoutHeader?: boolean; pricingHeader?: boolean; checkoutMerchant?: string }> = ({ children, checkoutHeader, pricingHeader, checkoutMerchant }) => {
  useEffect(() => {
    if (!checkoutHeader) return;
    const html = document.documentElement;
    html.classList.add('checkout-paybar-page');
    const paybar = document.querySelector('[data-checkout-paybar]');
    let observer: ResizeObserver | null = null;
    if (paybar && typeof window.ResizeObserver === 'function') {
      const syncPaybarHeight = () => {
        const h = Math.ceil(paybar.getBoundingClientRect().height);
        if (h > 0) html.style.setProperty('--checkout-paybar-height', h + 'px');
      };
      syncPaybarHeight();
      observer = new window.ResizeObserver(syncPaybarHeight);
      observer.observe(paybar);
    }
    return () => {
      observer?.disconnect();
      html.style.removeProperty('--checkout-paybar-height');
      html.classList.remove('checkout-paybar-page');
    };
  }, [checkoutHeader]);

  return (
  <div className="min-h-screen bg-[#F8FAFC] flex flex-col">
    <div className={"w-full max-w-[430px] mx-auto px-4 safe-bottom flex-1 flex flex-col " + (checkoutHeader ? "checkout-spa-content" : "safe-top")}>
      <header className={"flex items-center justify-between min-h-[48px]" + (checkoutHeader ? " sticky top-0 z-30 bg-[#F8FAFC] -mx-4 px-4 pt-[max(4px,env(safe-area-inset-top))] pb-1 border-b border-[#E2E8F0]" : "")}>
        {checkoutHeader ? (
          <>
            <a href="/" className="inline-flex items-center min-h-[44px] text-[16px] font-semibold text-[#0F172A]">{'‹ Pay ' + (checkoutMerchant || 'Demo Merchant')}</a>
            <a href="/checkout" aria-current={ariaCurrentPage('/checkout')} className="inline-flex items-center min-h-[44px] px-2 text-[14px] font-medium text-[#475569]">Sandbox Preview</a>
          </>
        ) : (
          <>
            <a href="/" aria-current={ariaCurrentPage('/')} className="inline-flex items-center gap-2 min-h-[44px] text-[17px] font-bold text-[#0F172A]">
              <PiMarkIcon className="w-8 h-8" /> PegPay
            </a>
            {pricingHeader ? (
              <a href="/" aria-current={ariaCurrentPage('/')} className="inline-flex items-center min-h-[44px] px-2 text-[14px] font-semibold text-[#0F6B70]">← Back</a>
            ) : (
              <a href="/pricing" aria-current={ariaCurrentPage('/pricing')} className="inline-flex items-center min-h-[44px] text-[14px] font-medium text-[#475569]">Pricing</a>
            )}
          </>
        )}
      </header>
      <main id="main" tabIndex={-1} className="focus:outline-none flex-1 pt-4 pb-6">{children}</main>
      <SiteFooter checkout={checkoutHeader} />
    </div>
  </div>
  );
};

const cardCls = 'rounded-2xl bg-white border border-[#E2E8F0] p-4 my-3 space-y-2 text-[15px] text-[#475569] leading-relaxed';
const h2Cls = 'text-[17px] font-semibold text-[#0F172A] pt-2';

export function useProPlanLabel(): string {
  const [label, setLabel] = useState(PRO_PLAN_FALLBACK_LABEL);
  useEffect(() => {
    let cancelled = false;
    getProPlanPricing()
      .then((res) => {
        const next = res.proPlan?.display;
        if (!cancelled && next && (next.includes('π') || next.includes('Pi'))) setLabel(next.replace(/π/g, 'Pi'));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);
  return label;
}

export function useStudioPlanLabel(): string {
  const [label, setLabel] = useState('Live Pi price / mo');
  useEffect(() => {
    let cancelled = false;
    getProPlanPricing()
      .then((res) => {
        const next = res.studioPlan?.display;
        if (!cancelled && next && (next.includes('π') || next.includes('Pi'))) setLabel(next.replace(/π/g, 'Pi'));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);
  return label;
}

export const PricingCard: React.FC = () => {
  const proLabel = useProPlanLabel();
  const studioLabel = useStudioPlanLabel();
  return (
    <section aria-label="Pricing and fees" data-pricing-card className="rounded-2xl bg-[#F5EFE6] border border-[#E6DAC8] px-5 pt-3 pb-5 my-3 divide-y divide-[#E6DAC8] overflow-visible">
      <div className="flex items-start justify-between gap-3 py-2 text-[14px]">
        <span className="min-w-0 flex-1 text-[#475569]"><strong className="text-[#0F172A]">Starter</strong><br /><span className="text-[13px] text-[#475569]">0% PegPay transaction fee · Unlimited Test Mode · 25 Live checkouts/mo</span></span>
        <span className="font-semibold text-[#0F172A] whitespace-nowrap shrink-0">Free</span>
      </div>
      <div className="flex items-start justify-between gap-3 py-2 text-[14px]">
        <span className="min-w-0 flex-1 text-[#475569]"><strong className="text-[#0F172A]">Pro</strong><br /><span className="text-[13px] text-[#475569]">{PRO_PLAN_SUBTITLE} · Unlimited Live checkouts &amp; branding</span></span>
        <span className="font-semibold text-[#0F172A] text-right whitespace-nowrap shrink-0 min-w-[7rem]">{proLabel}</span>
      </div>
      <div className="flex items-start justify-between gap-3 py-2 text-[14px]">
        <span className="min-w-0 flex-1 text-[#475569]"><strong className="text-[#0F172A]">Studio</strong><br /><span className="text-[13px] text-[#475569]">Paid in Pi · Multi-app workspaces &amp; x402</span></span>
        <span className="font-semibold text-[#0F172A] text-right whitespace-nowrap shrink-0 min-w-[7rem]" data-studio-pi>{studioLabel}</span>
      </div>
      <div data-quote-protection-row className="flex items-start justify-between gap-3 pt-2 pb-1 text-[14px] leading-snug">
        <span className="min-w-0 flex-1 text-[#475569]"><strong className="text-[#0F172A]">Quote Protection</strong><br /><span className="text-[13px] text-[#475569]">Volatility buffer applied to lock the Pi rate for 90s</span></span>
        <span className="font-semibold text-[#0F172A] whitespace-nowrap shrink-0">+2%</span>
      </div>
    </section>
  );
};

export const PricingPage: React.FC = () => {
  const proLabel = useProPlanLabel();
  return (
  <Shell pricingHeader>
    <h1 className="text-[26px] font-bold text-[#0F172A] leading-tight">Simple, upfront pricing</h1>
    <p className="text-[15px] text-[#475569] mt-2">Every fee is shown here before you sign up. No hidden charges.</p>
    <PricingCard />
    <section className={cardCls}>
      <h2 className={h2Cls}>Pure SaaS Pricing — 0% PegPay transaction fee</h2>
      <p>PegPay is a non-custodial SaaS developer tool. You keep 100% of every Pi payment — 0% PegPay transaction fee, with funds settling directly from customer Pi Wallet to your Pi Developer Portal app wallet. Start free on Starter (up to 25 Live checkouts/mo), upgrade to Pro (paid in Pi), or scale with Studio (paid in Pi).</p>
      <h2 className={h2Cls}>Pro Plan — {proLabel}</h2>
      <p>An optional monthly plan priced and billed in Pi. {PRO_PLAN_SUBTITLE}. The Pi amount follows the live median exchange rate.</p>
      <h2 className={h2Cls}>Quote Protection — +2% volatility buffer</h2>
      <p>Each quote converts USD to Pi at the live median exchange rate and adds a +2% volatility buffer so the locked Pi amount holds while the customer confirms in Pi Wallet.</p>
    </section>
    <a href="/" className="mt-2 flex items-center justify-center w-full min-h-[52px] rounded-2xl bg-[#0F6B70] text-white text-[16px] font-semibold">Sign in with Pi</a>
  </Shell>
  );
};

const Code: React.FC<{ children: string }> = ({ children }) => (
  <pre className="bg-[#0F172A] text-[#E2E8F0] rounded-xl p-3 text-[12.5px] leading-relaxed overflow-x-auto my-2"><code>{children}</code></pre>
);

export const DocsPage: React.FC = () => (
  <Shell>
    <h1 className="text-[26px] font-bold text-[#0F172A] leading-tight">Quickstart &amp; SDK docs</h1>
    <DocsDropInBuilder />
    <section className={cardCls}>
      <h2 className={h2Cls}>1. Get your API keys</h2>
      <p>Sign in with Pi and open the Dev tab to create labeled test or live keys. Publishable keys (pk_*) are safe in browser code; secret keys (sk_*) stay on your server.</p>
      <h2 className={h2Cls}>2. Browser SDK — /sdk/v1/pegpay.js</h2>
      <Code>{"<script src=\"https://pi-gateway-app.pages.dev/sdk/v1/pegpay.js\"></script>\nPegPay.init({ publishableKey: 'pk_test_...' });\nPegPay.pay({ usdAmount: 10, memo: 'Order #1234' });"}</Code>
      <h2 className={h2Cls}>3. Lock a quote — POST /v1/quotes</h2>
      <p>Send <code>usdAmount</code> with your key; the response includes the Pi amount with the +2% volatility buffer.</p>
      <h2 className={h2Cls}>4. Create a charge — POST /v1/charges</h2>
      <p>Send <code>quoteId</code>, then approve and complete the Pi payment server-side. Every payment is verified with Pi Network.</p>
      <h2 className={h2Cls}>5. Verify webhooks</h2>
      <p>Verify the <code>X-PegPay-Signature</code> header (<code>t=&lt;unix seconds&gt;,v1=&lt;hex&gt;</code>) by recomputing the HMAC-SHA256 of <code>t + "." + raw body</code>, and reject deliveries whose <code>t</code> is more than 5 minutes old with your dedicated <code>whsec_</code> secret.</p>
    </section>
  </Shell>
);

export const RefundPolicyPage: React.FC = () => (
  <Shell>
    <h1 className="text-[26px] font-bold text-[#0F172A] leading-tight">Refund Policy</h1>
    <section className={cardCls}>
      <h2 className={h2Cls}>Who handles refunds</h2>
      <p>Merchants set and honor their own refund policies with their customers. PegPay records refunds and keeps an audit trail but does not take custody of Pi.</p>
      <h2 className={h2Cls}>Partial refunds</h2>
      <p>A merchant can refund part of a completed charge up to the remaining refundable balance. The charge becomes partially refunded.</p>
      <h2 className={h2Cls}>Full refunds &amp; entitlement revocation</h2>
      <p>A full refund marks the charge refunded and automatically revokes the entitlement granted by that payment.</p>
      <h2 className={h2Cls}>Manual Pi payout recording</h2>
      <p>Refunds are recorded with status "recorded"; the merchant sends the Pi back to the buyer manually from their own Pi wallet.</p>
    </section>
  </Shell>
);

const SANDBOX_USD = 10;

/** Mirrors parseSandboxPreviewQuery in src/api/routes/public-pages.ts (Playground ?merchant=&item=&usd=). */
function cleanPreviewText(raw: string | null, max: number, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw
    .replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2066-\u2069]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return fallback;
  return Array.from(cleaned).slice(0, max).join('').trim() || fallback;
}

export function readSandboxPreviewParams(search: string): { merchant: string; item: string; usd: number; usdInvalid: boolean } {
  const sp = new URLSearchParams(search);
  let usd = SANDBOX_USD;
  const u = sp.get('usd');
  let usdInvalid = false;
  if (u !== null) {
    let valid = false;
    if (/^\s*\d+(\.\d+)?\s*$/.test(u)) {
      const n = Number(u.trim());
      if (Number.isFinite(n) && n >= 0.01 && n <= 10000) { usd = Math.round(n * 100) / 100; valid = true; }
    }
    usdInvalid = !valid;
  }
  return {
    merchant: sp.has('merchant') ? cleanPreviewText(sp.get('merchant'), 60, 'Demo Merchant') : 'Demo Merchant',
    item: sp.has('item') ? cleanPreviewText(sp.get('item'), 80, 'Handwoven straw bag') : 'Handwoven straw bag',
    usd,
    usdInvalid,
  };
}

/** Server-equivalent ceiling to micro-Pi (6 decimals), mirrors LandingQuotePreview. */
function ceilMicroPiQuote(usd: number, rate: number, buffer: number): number {
  const cents = Math.round(usd * 100);
  const micro = ((cents / 100) * (1 + buffer) / rate) * 1_000_000;
  return Math.ceil(Math.round(micro * 1e6) / 1e6) / 1_000_000;
}

function formatQuoteSource(source: string): string {
  const m = source.match(/^median\((.+)\)$/);
  return (m ? m[1].split(',') : [source])
    .map((s) => {
      const k = s.trim().toLowerCase();
      return k === 'gateio' ? 'Gate.io' : k === 'okx' ? 'OKX' : k === 'bitget' ? 'Bitget' : s.trim();
    })
    .join(' · ');
}

export const SandboxCheckoutPreviewPage: React.FC = () => {
  const [feedback, setFeedback] = useState<string | null>(null);
  const [rate, setRate] = useState<number | null>(null);
  const [source, setSource] = useState<string | null>(null);
  const [state, setState] = useState<'loading' | 'live' | 'unavailable'>('loading');
  const [lockSeconds, setLockSeconds] = useState<number | null>(null);
  const [expired, setExpired] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [statusNote, setStatusNote] = useState<string | null>(null);
  const [preview] = useState(() => readSandboxPreviewParams(typeof window !== 'undefined' ? window.location.search : ''));

  const initialLockSec = () => {
    if (typeof window !== 'undefined') {
      const p = Number(new URLSearchParams(window.location.search).get('lock'));
      if (Number.isFinite(p) && p >= 1 && p <= 90) return Math.floor(p);
    }
    return 90;
  };

  const fetchRate = React.useCallback((isRefresh = false) => {
    let cancelled = false;
    let timedOut = false;
    if (isRefresh) {
      setRefreshing(true);
      setRefreshError(null);
      setStatusNote(null);
    } else {
      setState('loading');
    }
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = window.setTimeout(() => {
      timedOut = true;
      try { ctrl?.abort(); } catch { /* ignore */ }
      if (!cancelled) {
        if (isRefresh) {
          setRefreshing(false);
          setRefreshError("Couldn't refresh the rate. Your previous amount is no longer valid.");
          setExpired(true);
        } else {
          setState('unavailable');
        }
      }
    }, 8000);
    getPrice(ctrl?.signal)
      .then((res) => {
        if (cancelled || timedOut) return;
        window.clearTimeout(timer);
        const r = res.piUsdRate ?? res.priceUsd ?? null;
        if (r && isFinite(r) && r > 0) {
          setRate(r);
          setSource(res.source ?? null);
          setState('live');
          setExpired(false);
          setRefreshError(null);
          deadlineRef.current = Date.now() + initialLockSec() * 1000;
          setLockSeconds(initialLockSec());
        } else if (isRefresh) {
          setRefreshError("Couldn't refresh the rate. Your previous amount is no longer valid.");
          setExpired(true);
        } else {
          setState('unavailable');
        }
        if (isRefresh) setRefreshing(false);
      })
      .catch(() => {
        if (cancelled || timedOut) return;
        window.clearTimeout(timer);
        if (isRefresh) {
          setRefreshing(false);
          setRefreshError("Couldn't refresh the rate. Your previous amount is no longer valid.");
          setExpired(true);
        } else {
          setState('unavailable');
        }
      });
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, []);

  useEffect(() => fetchRate(false), [fetchRate]);

  const deadlineRef = React.useRef<number>(0);
  const checkDeadline = React.useCallback(() => {
    if (!deadlineRef.current) return false;
    const remainingMs = deadlineRef.current - Date.now();
    if (remainingMs <= 0) {
      setLockSeconds(0);
      setExpired(true);
      return true;
    }
    setLockSeconds(Math.ceil(remainingMs / 1000));
    return false;
  }, []);

  useEffect(() => {
    if (lockSeconds === null) return;
    if (lockSeconds <= 0) {
      setExpired(true);
      return;
    }
    const id = window.setInterval(() => { checkDeadline(); }, 1000);
    const onVisible = () => { if (!document.hidden) checkDeadline(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearInterval(id);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [lockSeconds !== null, lockSeconds === 0, checkDeadline]);

  const quote = useMemo(() => {
    if (state !== 'live' || !rate) return null;
    return reconcileStroopsSummary(ceilMicroPiQuote(preview.usd, rate, 0), ceilMicroPiQuote(preview.usd, rate, 0.02));
  }, [state, rate]);

  const lockPhase = state === 'live' ? getRateLockPhase(lockSeconds, expired) : 'idle';
  const lockBadgeText = state === 'live' ? getRateLockBadgeText(lockSeconds, expired) : null;

  const base = quote ? quote.base + ' Pi' : '— Pi';
  const protection = quote ? '+' + quote.protection + ' Pi' : '— Pi';
  const total = quote ? quote.total + ' Pi' : '— Pi';
  const rateLine =
    quote && rate
      ? 'Live Pi rate' + (source ? ' · ' + formatQuoteSource(source) : '') + ' · Live median rate'
      : state === 'unavailable'
        ? 'Live Pi rate temporarily unavailable'
        : 'Fetching live Pi rate…';

  return (
    <Shell checkoutHeader checkoutMerchant={preview.merchant}>
      <ol aria-label="Checkout steps" data-checkout-steps className="flex items-center gap-1.5 mb-3 list-none p-0">
        {([['1.', 'Review'], ['2.', 'Pi Wallet'], ['3.', 'Receipt']] as Array<[string, string]>).map(([n, label], i) => (
          <li key={label} aria-current={i === 0 ? 'step' : undefined} className={'flex-1 flex items-center justify-center gap-1.5 min-h-[36px] px-1 py-1.5 rounded-full border text-[13px] font-semibold whitespace-nowrap ' + (i === 0 ? 'bg-[#F5EFE6] border-[#0D6E6E] text-[#14181F]' : 'bg-white border-[#D6CFC4] text-[#475569]')}>
            <span className={'inline-flex items-center justify-center min-w-[20px] h-5 px-0.5 rounded-full text-[12px] font-bold ' + (i === 0 ? 'bg-[#0D6E6E] text-white' : 'bg-[#F1F5F9] text-[#475569]')}>{n}</span>
            {label}
          </li>
        ))}
      </ol>
      <h1 className="text-[22px] font-bold text-[#14181F]">Checkout preview</h1>
      <p className="text-[15px] text-[#475569] mt-2">
        <span className="px-2.5 py-1 rounded-full bg-[#FEF3C7] text-[#92400E] text-[12px] font-bold">Sandbox Preview</span>{' '}
        Demo only — no Pi is sent and no live funds move.
      </p>
      {preview.usdInvalid && (
        <p id="sandbox-amount-notice" data-amount-invalid-notice role="status" className="mt-2 px-2.5 py-2 rounded-xl bg-[#FEF3C7] text-[#92400E] text-[13px] font-semibold">
          This link&apos;s amount was invalid, so a demo amount is shown.
        </p>
      )}

      {/* PG-2 Reserved-Height Price Hero */}
      <section
        data-checkout-price-hero
        data-lock-phase={lockPhase}
        className="min-h-[124px] flex flex-col justify-center mt-3"
      >
        {refreshing || state === 'loading' ? (
          <div data-refresh-shimmer aria-busy="true" aria-label="Loading Pi rate" className="space-y-2 py-2">
            <div className="h-9 w-44 rounded-xl skeleton-block" />
            <div className="h-4 w-32 rounded skeleton-block" />
            <div className="h-6 w-36 rounded-full skeleton-block" />
          </div>
        ) : refreshError ? (
          <div data-refresh-error role="alert" className="rounded-2xl bg-[#FEF2F2] border border-[#FCA5A5] p-4 space-y-2">
            <p className="text-[14px] font-semibold text-[#DC2626]">{refreshError}</p>
            {quote && <p className="text-[16px] font-semibold text-[#475569] line-through tabular-nums">{total}</p>}
            <button type="button" onClick={() => fetchRate(true)} className="min-h-[44px] px-4 rounded-xl bg-white border border-[#FCA5A5] text-[#DC2626] text-[14px] font-semibold">Try again</button>
          </div>
        ) : lockPhase === 'expired' ? (
          <div data-expired-lock-card role="status" className="rounded-2xl bg-[#FEF3C7] border border-[#D97706] p-4 space-y-1.5">
            <p className="text-[14px] font-semibold text-[#92400E]">
              This rate lock expired. Refresh to see the current Pi amount.
            </p>
            <p data-expired-old-total className="text-[22px] font-bold text-[#475569] line-through tabular-nums">
              {total}
            </p>
            <button
              type="button"
              disabled={refreshing}
              onClick={() => fetchRate(true)}
              data-refresh-quote-cta
              className="mt-1 w-full min-h-[48px] px-4 rounded-xl bg-[#0D6E6E] text-white text-[16px] font-semibold"
            >
              {refreshing ? 'Refreshing quote…' : 'Refresh quote'}
            </button>
          </div>
        ) : (
          <div className="space-y-1">
            <p className="text-[30px] leading-tight font-bold text-[#14181F] tabular-nums" data-sandbox-total>{total}</p>
            <p className="text-[13px] font-semibold text-[#475569]">{preview.merchant} · {preview.item}</p>
            {lockBadgeText && (
              <span
                data-sandbox-lock
                data-lock-countdown
                data-lock-phase={lockPhase}
                className={
                  'inline-flex items-center px-2.5 py-1 rounded-full text-[12px] font-semibold whitespace-nowrap tabular-nums ' +
                  (lockPhase === 'warning'
                    ? 'bg-[#FEF3C7] text-[#92400E] border border-[#D97706]/40'
                    : 'bg-[#ECFDF5] text-[#0D6E6E]')
                }
              >
                {lockBadgeText}
              </span>
            )}
          </div>
        )}
      </section>

      <section aria-label="Payment summary" data-sandbox-quote data-state={state} className="rounded-2xl bg-[#F5EFE6] border border-[#D6CFC4] p-5 my-3">
        <p className="text-[13px] text-[#475569] mb-2 tabular-nums" data-sandbox-rate>{rateLine}</p>
        {state === 'unavailable' && (
          <button type="button" data-retry-quote onClick={() => fetchRate(false)} className="mb-2 w-full min-h-[44px] px-4 rounded-xl bg-white border border-[#0D6E6E] text-[#0D6E6E] text-[14px] font-semibold">Try again</button>
        )}
        {state === 'unavailable' && (
          <p id="sandbox-fallback" data-sandbox-fallback role="status" className="mb-2 px-2.5 py-2 rounded-xl bg-[#FEF3C7] text-[#92400E] text-[13px] font-semibold">
            Live Pi feed unavailable · Pi quote not shown. No estimated rate is substituted — please refresh in a moment.
          </p>
        )}
        {refreshing ? (
          <div aria-busy="true" className="space-y-2.5 py-2">
            <div className="h-5 w-full rounded skeleton-block" />
            <div className="h-5 w-5/6 rounded skeleton-block" />
            <div className="h-6 w-full rounded skeleton-block" />
          </div>
        ) : (
          <div className="divide-y divide-[#D6CFC4]">
            <div className="flex justify-between gap-3 py-2 text-[14px]"><span className="text-[#475569]">Item price</span><span className="font-semibold tabular-nums text-[#14181F]" data-sandbox-base>{base}</span></div>
            <div className="flex justify-between gap-3 py-2 text-[14px]"><span className="text-[#475569]">Price protection (2%)<br /><span className="text-[13px] text-[#475569]">Locks the Pi rate during checkout</span></span><span className="font-semibold tabular-nums text-[#14181F]" data-sandbox-protection>{protection}</span></div>
            <div className="flex justify-between gap-3 py-2 text-[14px]"><span className="text-[#475569]">PegPay transaction fee<br /><span className="text-[13px] text-[#475569]">Pure SaaS pricing — 0% per-transaction cut</span></span><span className="font-semibold text-[#0D6E6E]">0%</span></div>
            <div className="flex justify-between gap-3 py-2 text-[17px] font-bold"><span className="text-[#14181F]">Total</span><span className={'tabular-nums ' + (lockPhase === 'expired' ? 'text-[#475569] line-through' : 'text-[#14181F]')} data-sandbox-total>{total}</span></div>
          </div>
        )}
      </section>

      {/* PG-1: Exact-Amount Match row directly under itemized card */}
      <ExactAmountRow piAmount={quote ? quote.total : ''} disabled={state !== 'live' || refreshing} expired={lockPhase === 'expired'} />

      <p className="text-[15px] text-[#475569] mt-3">You're sending <span data-sandbox-total className={lockPhase === 'expired' ? 'line-through' : undefined}>{total}</span> to {preview.merchant}. You'll confirm it in your Pi Wallet. PegPay never asks for your wallet passphrase.</p>
      <p data-biometrics-tip className="text-[13px] text-[#475569] mt-1.5 mb-2 leading-relaxed">
        Tip: Turn on Face ID or Fingerprint in Pi Wallet → Settings for one-tap approval without typing your passphrase.
      </p>
      {(lockPhase === 'expired' || refreshError) && (
              <div data-already-approved-guard className="rounded-2xl bg-[#FFFFFF] border border-[#D6CFC4] p-3 space-y-2">
                <p className="text-[13px] text-[#475569]">If you already approved in Pi Wallet, don&apos;t pay again — check status</p>
                <button
                  type="button"
                  data-check-status-btn
                  onClick={() => setStatusNote('Sandbox Preview: no live Pi Wallet payment was sent. In a live checkout, this checks your existing payment status without charging twice.')}
                  className="w-full min-h-[44px] px-4 rounded-xl bg-[#FAF8F5] border border-[#D6CFC4] text-[14px] font-semibold text-[#0D6E6E]"
                >
                  Check status
                </button>
                {statusNote && <p role="status" className="text-[12px] text-[#475569]">{statusNote}</p>}
              </div>
      )} 
      <div data-checkout-paybar className="fixed inset-x-0 bottom-0 z-40 bg-[#FAF8F5] border-t border-[#D6CFC4] shadow-[0_-6px_18px_rgba(20,24,31,0.08)] px-4 pt-2 pb-[max(8px,env(safe-area-inset-bottom))]"><div className="max-w-[398px] mx-auto space-y-2">
        {feedback && <p id="sandbox-feedback" role="status" aria-live="polite" className="p-3 rounded-xl bg-white border border-[#D6CFC4] text-[14px] text-[#14181F]">{feedback}</p>}
        <p className="flex items-baseline justify-between gap-2 text-[13px] font-semibold text-[#475569]"><span>Pi total</span><strong data-sandbox-total data-paybar-total className={"text-[18px] text-[#14181F] tabular-nums " + (lockPhase === "expired" ? "line-through text-[#475569]" : "")}>{state === "live" && !refreshing ? total : "— Pi"}</strong></p>
        {lockPhase === 'expired' ? (
          <>
            <button
              type="button"
              disabled={refreshing}
              onClick={() => fetchRate(true)}
              data-refresh-rate-cta
              className="mt-2 w-full min-h-[52px] rounded-2xl bg-[#0D6E6E] text-white text-[16px] font-semibold"
            >
              {refreshing ? 'Refreshing quote…' : 'Refresh quote'}
            </button>
          </>
        ) : (
          <button
            type="button"
            disabled={state !== 'live' || refreshing}
            aria-busy={state === 'loading' || refreshing}
            onClick={() => {
              if (state !== 'live') return;
              if (checkDeadline()) return;
              setFeedback(
                quote
                  ? 'Sandbox Preview: this is where Pi Wallet would open to confirm ' + quote.total + ' Pi to ' + preview.merchant + '. No payment was created and no Pi was sent.'
                  : 'Sandbox Preview: the live Pi quote is unavailable right now, so no Pi amount is shown. No payment was created and no Pi was sent.',
              );
            }}
            className={
              'mt-2 w-full min-h-[52px] rounded-2xl text-[16px] font-semibold transition-transform ' +
              (state === 'live'
                ? 'bg-[#0D6E6E] text-white active:scale-[0.98]'
                : state === 'unavailable'
                  ? 'bg-[#FEF2F2] text-[#991B1B] border border-[#FCA5A5] cursor-not-allowed'
                  : 'bg-[#E2E8F0] text-[#475569] cursor-not-allowed')
            }
          >
            {state === 'live' ? 'Pay ' + total + ' with Pi' : state === 'unavailable' ? 'Quote unavailable' : 'Loading quote…'}
          </button>
        )}
        <a href="/" className="flex items-center justify-center w-full min-h-[44px] text-[15px] font-medium text-[#475569]">Cancel</a>
      </div></div>
      
    </Shell>
  );
};

export const NotFoundPage: React.FC = () => (
  <Shell>
    <div className="text-center pt-8 pb-2">
      <p className="text-[13px] font-bold tracking-widest text-[#475569]">ERROR 404</p>
      <h1 className="text-[26px] font-bold text-[#0F172A] mt-1">Page not found</h1>
      <p className="text-[15px] text-[#475569] mt-2">We couldn't find this page. The link may be wrong or the page may have moved.</p>
    </div>
    <a href="/" className="mt-2 flex items-center justify-center w-full min-h-[52px] rounded-2xl bg-[#0F6B70] text-white text-[16px] font-semibold">Back to home</a>
    <a href="/pricing" className="flex items-center justify-center w-full min-h-[44px] text-[15px] font-medium text-[#475569]">View pricing</a>
  </Shell>
);
