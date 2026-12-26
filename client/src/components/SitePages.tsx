import React, { useEffect, useMemo, useState } from 'react';
import { getPrice, getProPlanPricing, PRO_PLAN_FALLBACK_LABEL, PRO_PLAN_SUBTITLE } from '../api';
import { reconcilePiDisplay, NETWORK_FEE_NOTE } from '../utils/piDisplay';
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

const Shell: React.FC<{ children: React.ReactNode; checkoutHeader?: boolean; pricingHeader?: boolean }> = ({ children, checkoutHeader, pricingHeader }) => (
  <div className="min-h-screen bg-[#F8FAFC] flex flex-col">
    <div className="w-full max-w-[430px] mx-auto px-4 safe-top safe-bottom flex-1 flex flex-col">
      <header className="flex items-center justify-between min-h-[48px]">
        {checkoutHeader ? (
          <>
            <a href="/" className="inline-flex items-center min-h-[44px] text-[16px] font-semibold text-[#0F172A]">‹ Pay Demo Merchant</a>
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

  // Same live feed + math as the homepage live quote preview: base = ceil($10 / rate),
  // total = ceil($10 * 1.02 / rate) in micro-Pi, reconciled to 2 decimals.
  useEffect(() => {
    let cancelled = false;
    let timedOut = false;
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = window.setTimeout(() => {
      timedOut = true;
      try { ctrl?.abort(); } catch { /* ignore */ }
      if (!cancelled) setState('unavailable');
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
        } else {
          setState('unavailable');
        }
      })
      .catch(() => {
        if (cancelled || timedOut) return;
        window.clearTimeout(timer);
        setState('unavailable');
      });
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, []);

  const quote = useMemo(() => {
    if (state !== 'live' || !rate) return null;
    return reconcilePiDisplay(ceilMicroPiQuote(SANDBOX_USD, rate, 0), ceilMicroPiQuote(SANDBOX_USD, rate, 0.02));
  }, [state, rate]);

  const base = quote ? quote.base + ' Pi' : '— Pi';
  const protection = quote ? '+' + quote.protection + ' Pi' : '— Pi';
  const total = quote ? quote.total + ' Pi' : '— Pi';
  const rateLine =
    quote && rate
      ? '1 Pi = $' + rate.toFixed(4) + (source ? ' · ' + formatQuoteSource(source) : '') + ' · Live median rate'
      : state === 'unavailable'
        ? 'Live Pi rate temporarily unavailable'
        : 'Fetching live Pi rate…';

  return (
    <Shell checkoutHeader>
      <ol aria-label="Checkout steps" data-checkout-steps className="flex items-center gap-1.5 mb-3 list-none p-0">
        {([['1.', 'Review'], ['2.', 'Pi Wallet'], ['3.', 'Receipt']] as Array<[string, string]>).map(([n, label], i) => (
          <li key={label} aria-current={i === 0 ? 'step' : undefined} className={'flex-1 flex items-center justify-center gap-1.5 min-h-[36px] px-1 py-1.5 rounded-full border text-[13px] font-semibold whitespace-nowrap ' + (i === 0 ? 'bg-[#F5EFE6] border-[#0F6B70] text-[#0F172A]' : 'bg-white border-[#E2E8F0] text-[#475569]')}>
            <span className={'inline-flex items-center justify-center min-w-[20px] h-5 px-0.5 rounded-full text-[12px] font-bold ' + (i === 0 ? 'bg-[#0F6B70] text-white' : 'bg-[#F1F5F9] text-[#475569]')}>{n}</span>
            {label}
          </li>
        ))}
      </ol>
      <h1 className="text-[22px] font-bold text-[#0F172A]">Checkout preview</h1>
      <p className="text-[15px] text-[#475569] mt-2">
        <span className="px-2.5 py-1 rounded-full bg-[#FEF3C7] text-[#92400E] text-[12px] font-bold">Sandbox Preview</span>{' '}
        Demo only — no Pi is sent and no live funds move.
      </p>
      <section aria-label="Payment summary" data-sandbox-quote data-state={state} className="rounded-2xl bg-[#F5EFE6] border border-[#E6DAC8] p-5 my-3">
        <div className="flex flex-col items-start gap-2 pb-1">
          <p className="text-[13px] font-semibold text-[#475569]">Demo Merchant · Handwoven straw bag · $10.00 USD</p>
          {state !== 'unavailable' && (
            <span data-sandbox-lock aria-hidden={state !== 'live'} className={'shrink-0 px-2.5 py-1 rounded-full bg-white border border-[#E6DAC8] text-[#0F6B70] text-[12px] font-semibold whitespace-nowrap' + (state === 'live' ? '' : ' invisible')}>Rate locked 1:30</span>
          )}
        </div>
        <p className={'text-[13px] text-[#475569] mb-2 tabular-nums' + (state === 'loading' ? ' animate-pulse' : '')} data-sandbox-rate>{rateLine}</p>
        {state === 'unavailable' && (
          <p id="sandbox-fallback" data-sandbox-fallback role="status" className="mb-2 px-2.5 py-2 rounded-xl bg-[#FEF3C7] text-[#92400E] text-[13px] font-semibold">
            Live Pi feed unavailable · Pi quote not shown. No estimated rate is substituted — please refresh in a moment.
          </p>
        )}
        <div className="divide-y divide-[#E6DAC8]">
          <div className="flex justify-between gap-3 py-2 text-[14px]"><span className="text-[#475569]">Item price ($10.00 USD)</span><span className="font-semibold tabular-nums" data-sandbox-base>{base}</span></div>
          <div className="flex justify-between gap-3 py-2 text-[14px]"><span className="text-[#475569]">Price protection (2%)<br /><span className="text-[13px] text-[#475569]">Locks the Pi rate during checkout</span></span><span className="font-semibold tabular-nums" data-sandbox-protection>{protection}</span></div>
          <div className="flex justify-between gap-3 py-2 text-[14px]"><span className="text-[#475569]">PegPay transaction fee<br /><span className="text-[13px] text-[#475569]">Pure SaaS pricing — 0% per-transaction cut</span></span><span className="font-semibold text-[#0F6B70]">0%</span></div>
          <div className="flex justify-between gap-3 py-2 text-[17px] font-bold"><span>Total</span><span className="tabular-nums" data-sandbox-total>{total}</span></div>
        </div>
        <p className="text-[13px] text-[#475569] mt-2" data-sandbox-network-fee>{NETWORK_FEE_NOTE}</p>
      </section>
      <p className="text-[15px] text-[#475569]">You're sending <span data-sandbox-total>{total}</span> to Demo Merchant. You'll confirm it in your Pi Wallet. PegPay never asks for your wallet passphrase.</p>
      <p data-biometrics-tip className="text-[13px] text-[#475569] mt-1.5 mb-2 leading-relaxed">
        Tip: Turn on Face ID or Fingerprint in Pi Wallet → Settings for one-tap approval without typing your passphrase.
      </p>
      <div className="sticky bottom-0 bg-[#F8FAFC] py-2">
        <button
          type="button"
          disabled={state !== 'live'}
          aria-busy={state === 'loading'}
          onClick={() => {
            if (state !== 'live') return;
            setFeedback(
              quote
                ? 'Sandbox Preview: this is where Pi Wallet would open to confirm ' + quote.total + ' Pi to Demo Merchant. No payment was created and no Pi was sent.'
                : 'Sandbox Preview: the live Pi quote is unavailable right now, so no Pi amount is shown. No payment was created and no Pi was sent.',
            );
          }}
          className={
            'mt-2 w-full min-h-[52px] rounded-2xl text-[16px] font-semibold transition-transform ' +
            (state === 'live'
              ? 'bg-[#0F6B70] text-white active:scale-[0.98]'
              : 'bg-[#E2E8F0] text-[#475569] cursor-not-allowed' + (state === 'loading' ? ' animate-pulse' : ''))
          }
        >
          {state === 'live' ? 'Send ' + total : state === 'unavailable' ? 'Quote unavailable' : 'Loading quote…'}
        </button>
        <a href="/" className="flex items-center justify-center w-full min-h-[44px] text-[15px] font-medium text-[#475569]">Cancel</a>
      </div>
      {feedback && <p role="status" aria-live="polite" className="mt-3 p-3 rounded-xl bg-white border border-[#E6DAC8] text-[14px] text-[#0F172A]">{feedback}</p>}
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
