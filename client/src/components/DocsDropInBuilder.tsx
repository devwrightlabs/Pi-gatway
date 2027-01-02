import React, { useEffect, useMemo, useRef, useState } from 'react';
import { getPrice } from '../api';
import { reconcilePiDisplay, NETWORK_FEE_NOTE, type ReconciledPiDisplay } from '../utils/piDisplay';
import { parseQuoteAmount, QUOTE_PREVIEW_DEFAULT_USD } from './LandingQuotePreview';

// Interactive "Try & Copy Drop-In Checkout" builder for /docs.
// Note: the live /docs page is the server-rendered public page (Express public-pages.ts +
// cloudflare/worker.js); this React component keeps the SPA DocsPage in parity.

export const PEGPAY_SDK_URL = 'https://pi-gateway-app.pages.dev/sdk/v1/pegpay.js';
export const DROPIN_DEFAULT_SHOP = 'Acme Pi Goods';
export const DROPIN_DEFAULT_ITEM = 'Artisan Coffee Box';

/** Escape merchant text for a JavaScript string literal embedded in an HTML <script> block. */
export function escapeForScriptString(value: string): string {
  return JSON.stringify(value)
    .slice(1, -1)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/** Build the compact 5-line copy-paste drop-in snippet. */
export function buildDropInSnippet(shop: string, item: string, usd: number): string {
  const memo = escapeForScriptString((shop.trim() || DROPIN_DEFAULT_SHOP) + ' — ' + (item.trim() || DROPIN_DEFAULT_ITEM));
  const amount = (isFinite(usd) && usd > 0 ? usd : 10).toFixed(2);
  return [
    '<script src="' + PEGPAY_SDK_URL + '"><\/script>',
    '<div id="pegpay-checkout"></div>',
    "<script>PegPay.init({ publishableKey: 'pk_test_YOUR_PUBLISHABLE_KEY' });",
    "  PegPay.mountButton('#pegpay-checkout', { usdAmount: " + amount + ", memo: \"" + memo + "\" });",
    '<\/script>',
  ].join('\n');
}

/** Server-equivalent ceiling to micro-Pi (6 decimals), mirrors LandingQuotePreview. */
function ceilMicroPi(usd: number, rate: number, buffer: number): number {
  const cents = Math.round(usd * 100);
  const micro = ((cents / 100) * (1 + buffer) / rate) * 1_000_000;
  return Math.ceil(Math.round(micro * 1e6) / 1e6) / 1_000_000;
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through to textarea fallback */
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

const inputCls =
  'w-full min-h-[44px] h-11 px-3 rounded-xl bg-white border border-[#E6DAC8] text-[16px] text-[#0F172A] outline-none focus:border-[#0F6B70] focus-visible:ring-2 focus-visible:ring-[#0F6B70] focus-visible:ring-offset-1';
const inputInvalidCls = 'bg-[#FEF2F2] border-[#DC2626] focus:border-[#DC2626]';
const labelCls = 'block text-[13px] font-semibold text-[#475569] mb-1.5';

export const DocsDropInBuilder: React.FC = () => {
  const [shop, setShop] = useState(DROPIN_DEFAULT_SHOP);
  const [item, setItem] = useState(DROPIN_DEFAULT_ITEM);
  const [rawUsd, setRawUsd] = useState(QUOTE_PREVIEW_DEFAULT_USD);
  const [copied, setCopied] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [open, setOpen] = useState(false);
  const [rate, setRate] = useState<number | null>(null);
  const [rateFailed, setRateFailed] = useState(false);
  const copyTimer = useRef<number | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const previewBtnRef = useRef<HTMLButtonElement | null>(null);

  const parsed = useMemo(() => parseQuoteAmount(rawUsd), [rawUsd]);
  const usd = parsed.kind === 'ok' ? parsed.usd : null;
  const snippetUsd = usd ?? 10;
  const snippet = useMemo(() => buildDropInSnippet(shop, item, snippetUsd), [shop, item, snippetUsd]);
  let hint: string | null = null;
  if (parsed.kind === 'empty') hint = 'Enter a price from 0.01 to 10,000. The snippet keeps 10.00 until then.';
  else if (parsed.kind === 'invalid') {
    const cleaned = rawUsd.replace(/[$,\s]/g, '');
    hint = cleaned && /^\d*\.?\d*$/.test(cleaned) && Number(cleaned) <= 0
      ? 'Enter a price of at least 0.01.'
      : 'Enter a price like 25 or 42.50.';
  } else if (parsed.usd === 0.01 && parsed.note) hint = 'Minimum price is 0.01 — showing 0.01.';
  else if (parsed.note) hint = 'Maximum price is 10,000 — showing 10,000.00.';

  useEffect(() => () => {
    if (copyTimer.current) window.clearTimeout(copyTimer.current);
  }, []);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setRateFailed(false);
    getPrice()
      .then((res) => {
        if (cancelled) return;
        const r = res.piUsdRate ?? res.priceUsd ?? null;
        if (r && isFinite(r) && r > 0) setRate(r);
        else setRateFailed(true);
      })
      .catch(() => {
        if (!cancelled) setRateFailed(true);
      });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('keydown', onKey);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    closeRef.current?.focus();
    return () => {
      cancelled = true;
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = prevOverflow;
      previewBtnRef.current?.focus();
    };
  }, [open]);

  const quote: ReconciledPiDisplay | null = useMemo(() => {
    if (usd === null || !rate) return null;
    return reconcilePiDisplay(ceilMicroPi(usd, rate, 0), ceilMicroPi(usd, rate, 0.02));
  }, [usd, rate]);

  const onCopy = async () => {
    const ok = await copyText(snippet);
    setCopied(ok ? 'copied' : 'failed');
    if (copyTimer.current) window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => setCopied('idle'), 2000);
  };

  const shopLabel = shop.trim() || DROPIN_DEFAULT_SHOP;
  const itemLabel = item.trim() || DROPIN_DEFAULT_ITEM;
  const pending = rateFailed ? 'Rate unavailable' : 'Loading live rate…';

  return (
    <section aria-labelledby="docs-dropin-title" data-dropin-builder className="rounded-2xl bg-[#F5EFE6] border border-[#E6DAC8] p-4 my-3 space-y-3">
      <div>
        <h2 id="docs-dropin-title" className="text-[18px] font-bold text-[#0F172A] leading-snug">Try &amp; Copy Drop-In Checkout</h2>
        <p className="text-[14px] text-[#475569] mt-1">Add a Pay with Pi button to any site in 5 lines. Enter your details, copy the snippet, and preview the checkout your customers will see.</p>
        <p className="text-[14px] text-[#475569]">Deprecated: the <code>usdAmount</code> and <code>piUsdRate</code> fields in the <code>POST /v1/quotes</code> response stay for one minor version and will be removed in the next major version. The Pi fields, including <code>piAmount</code>, are the source of truth.</p>
      </div>
      <div>
        <label htmlFor="dropin-shop" className={labelCls}>Shop name</label>
        <input id="dropin-shop" data-dropin-shop type="text" maxLength={60} value={shop} onChange={(e) => setShop(e.target.value)} className={inputCls} />
      </div>
      <div>
        <label htmlFor="dropin-item" className={labelCls}>Item label</label>
        <input id="dropin-item" data-dropin-item type="text" maxLength={60} value={item} onChange={(e) => setItem(e.target.value)} className={inputCls} />
      </div>
      <div>
        <label htmlFor="dropin-usd" className={labelCls}>Price (set in your currency; buyers see and pay Pi)</label>
        <div className="relative">
          <input
            id="dropin-usd"
            data-dropin-usd
            type="text"
            inputMode="decimal"
            autoComplete="off"
            value={rawUsd}
            onChange={(e) => setRawUsd(e.target.value.slice(0, 12))}
            aria-describedby="dropin-usd-hint"
            aria-invalid={parsed.kind !== 'ok' || undefined}
            className={inputCls + ' tabular-nums font-semibold' + (parsed.kind !== 'ok' ? ' ' + inputInvalidCls : '')}
          />
        </div>
        <p id="dropin-usd-hint" data-dropin-hint aria-live="polite" className={'text-[12px] mt-1 ' + (hint ? (parsed.kind === 'invalid' ? 'text-[#B91C1C] font-medium' : 'text-[#475569]') : 'sr-only')}>
          {hint || 'Prices from 0.01 to 10,000.'}
        </p>
      </div>
      <div>
        <p className="text-[13px] font-semibold text-[#475569] mb-1">Your 5-line snippet</p>
        <pre data-dropin-snippet tabIndex={0} aria-label="Your 5-line snippet" className="bg-[#0F172A] text-[#E2E8F0] rounded-xl p-4 text-[13px] leading-normal whitespace-pre-wrap [overflow-wrap:anywhere] max-w-full m-0 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#0F6B70] focus-visible:outline-offset-2"><code className="text-[13px]">{snippet}</code></pre>
      </div>
      <div className="grid grid-cols-1 gap-2">
        <button
          type="button"
          data-dropin-copy
          onClick={onCopy}
          className={
            'w-full min-h-[48px] rounded-2xl text-white text-[16px] font-semibold transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0F6B70] focus-visible:ring-offset-2 ' +
            (copied === 'copied' ? 'bg-[#084C4E]' : 'bg-[#0F6B70]')
          }
        >
          {copied === 'copied' ? '✓ Copied' : copied === 'failed' ? 'Copy failed — select the snippet' : 'Copy Snippet'}
        </button>
        <span role="status" aria-live="polite" className="sr-only">{copied === 'copied' ? 'Snippet copied to clipboard' : ''}</span>
        <button
          type="button"
          ref={previewBtnRef}
          data-dropin-preview
          onClick={() => setOpen(true)}
          className="w-full min-h-[48px] rounded-2xl bg-white border border-[#0F6B70] text-[#0F6B70] text-[16px] font-semibold active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0F6B70] focus-visible:ring-offset-2"
        >
          Preview Live Checkout
        </button>
      </div>

      {open && (
        <div
          className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-[rgba(15,23,42,0.55)] p-3"
          data-dropin-backdrop
          onClick={(e) => {
            if (e.target === e.currentTarget) setOpen(false);
          }}
        >
          <div role="dialog" aria-modal="true" aria-labelledby="dropin-modal-title" data-dropin-modal className="w-full max-w-[400px] max-h-[92vh] overflow-y-auto rounded-2xl bg-[#F8FAFC] p-4 shadow-xl">
            <div className="flex items-center justify-between gap-2">
              <span className="px-2.5 py-1 rounded-full bg-[#FEF3C7] text-[#92400E] text-[12px] font-bold" data-dropin-sandbox>Sandbox Preview</span>
              <button
                type="button"
                ref={closeRef}
                data-dropin-close
                aria-label="Close preview"
                onClick={() => setOpen(false)}
                className="min-h-[44px] min-w-[44px] rounded-xl text-[22px] leading-none text-[#475569] bg-white border border-[#E2E8F0]"
              >
                ×
              </button>
            </div>
            <h2 id="dropin-modal-title" className="text-[20px] font-bold text-[#0F172A] mt-2">Checkout preview</h2>
            <p className="text-[13px] text-[#475569] mt-1">Demo only — no payment is created and no Pi is sent.</p>
            <section aria-label="Payment summary" className="rounded-2xl bg-[#F5EFE6] border border-[#E6DAC8] p-4 my-3">
              <div className="flex flex-col items-start gap-2 mb-2">
                <p className="text-[13px] font-semibold text-[#475569] min-w-0 break-words" data-dropin-modal-heading>
                  <span data-dropin-modal-shop>{shopLabel}</span> · <span data-dropin-modal-item>{itemLabel}</span>
                </p>
                {quote && (
                  <span data-dropin-lock className="px-2.5 py-1 rounded-full bg-white text-[12px] font-semibold text-[#0F6B70] border border-[#E6DAC8] shrink-0 tabular-nums">Rate locked 1:30</span>
                )}
              </div>
              <div className="flex justify-between gap-3 py-2 text-[14px] text-[#475569] border-t border-[#E6DAC8]">
                <span>Item price</span>
                <span className="font-semibold text-[#0F172A] tabular-nums whitespace-nowrap" data-dropin-modal-base>{quote ? quote.base + ' Pi' : usd === null ? '— Pi' : pending}</span>
              </div>
              <div className="flex justify-between gap-3 py-2 text-[14px] text-[#475569] border-t border-[#E6DAC8]">
                <span>Price protection (2%)</span>
                <span className="font-semibold text-[#0F172A] tabular-nums whitespace-nowrap" data-dropin-modal-protection>{quote ? '+' + quote.protection + ' Pi' : usd === null ? '— Pi' : pending}</span>
              </div>
              <div className="flex justify-between gap-3 py-2 text-[14px] text-[#475569] border-t border-[#E6DAC8]">
                <span>PegPay transaction fee</span>
                <span className="font-semibold text-[#0F6B70] tabular-nums" data-dropin-modal-fee>0%</span>
              </div>
              <div className="flex justify-between gap-3 py-2 text-[17px] font-bold text-[#0F172A] border-t border-[#E6DAC8]">
                <span>Total</span>
                <span className="tabular-nums whitespace-nowrap" data-dropin-modal-total>{quote ? quote.total + ' Pi' : usd === null ? '— Pi' : pending}</span>
              </div>
              <p className="text-[12px] text-[#475569] mt-1">{NETWORK_FEE_NOTE}</p>
            </section>
            <button
              type="button"
              data-dropin-close-bottom
              onClick={() => setOpen(false)}
              className="w-full min-h-[48px] rounded-2xl bg-white border border-[#D6CFC4] text-[#14181F] text-[16px] font-semibold active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0F6B70] focus-visible:ring-offset-2"
            >
              Close preview
            </button>
          </div>
        </div>
      )}
    </section>
  );
};
