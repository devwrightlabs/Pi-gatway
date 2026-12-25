import React, { useEffect, useMemo, useState } from 'react';
import { getPrice } from '../api';
import { reconcilePiDisplay, NETWORK_FEE_NOTE } from '../utils/piDisplay';

// Landing-page live quote preview with a custom USD amount.
// Math mirrors the server quote: base = ceil(usd / rate) and total = ceil(usd * 1.02 / rate)
// in micro-Pi, then reconcilePiDisplay() guarantees Item price + 2% protection === Total at 2 decimals.

export const QUOTE_PREVIEW_MIN_USD = 0.01;
export const QUOTE_PREVIEW_MAX_USD = 10000;
export const QUOTE_PREVIEW_DEFAULT_USD = '10.00';
const PRESETS = [10, 25, 100];

export type QuoteAmountState =
  | { kind: 'ok'; usd: number; note: string | null }
  | { kind: 'empty' }
  | { kind: 'invalid'; note: string };

/** Parse the custom USD input safely: never yields NaN, clamps to [$0.01, $10,000]. */
export function parseQuoteAmount(raw: string): QuoteAmountState {
  const cleaned = raw.replace(/[$,\s]/g, '');
  if (!cleaned) return { kind: 'empty' };
  if (!/^\d*\.?\d*$/.test(cleaned) || cleaned === '.') return { kind: 'invalid', note: 'Enter a USD amount like 25 or 42.50.' };
  const n = Number(cleaned);
  if (!isFinite(n)) return { kind: 'invalid', note: 'Enter a USD amount like 25 or 42.50.' };
  if (n <= 0) return { kind: 'invalid', note: 'Enter an amount of at least $0.01.' };
  if (n < QUOTE_PREVIEW_MIN_USD) return { kind: 'ok', usd: QUOTE_PREVIEW_MIN_USD, note: 'Minimum $0.01 — showing $0.01.' };
  if (n > QUOTE_PREVIEW_MAX_USD) return { kind: 'ok', usd: QUOTE_PREVIEW_MAX_USD, note: 'Maximum $10,000 — showing $10,000.00.' };
  return { kind: 'ok', usd: Math.round(n * 100) / 100, note: null };
}

/** Server-equivalent ceiling to micro-Pi (6 decimals). */
function ceilMicroPi(usd: number, rate: number, buffer: number): number {
  const cents = Math.round(usd * 100);
  const micro = (cents / 100) * (1 + buffer) / rate * 1_000_000;
  // Guard against binary float noise (e.g. 123.0000000001) before ceiling.
  return Math.ceil(Math.round(micro * 1e6) / 1e6) / 1_000_000;
}

function formatSource(source: string | null): string {
  if (!source) return '';
  const m = source.match(/^median\((.+)\)$/);
  const names = (m ? m[1].split(',') : [source]).map((s) => {
    const k = s.trim().toLowerCase();
    return k === 'gateio' ? 'Gate.io' : k === 'okx' ? 'OKX' : k === 'bitget' ? 'Bitget' : s.trim();
  });
  return names.join(' · ');
}

export const LandingQuotePreview: React.FC = () => {
  const [raw, setRaw] = useState(QUOTE_PREVIEW_DEFAULT_USD);
  const [rate, setRate] = useState<number | null>(null);
  const [source, setSource] = useState<string | null>(null);
  const [rateFailed, setRateFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    getPrice()
      .then((res) => {
        if (cancelled) return;
        const r = res.piUsdRate ?? res.priceUsd ?? null;
        if (r && isFinite(r) && r > 0) {
          setRate(r);
          setSource(res.source ?? null);
        } else {
          setRateFailed(true);
        }
      })
      .catch(() => {
        if (!cancelled) setRateFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const parsed = useMemo(() => parseQuoteAmount(raw), [raw]);
  const usd = parsed.kind === 'ok' ? parsed.usd : null;

  const quote = useMemo(() => {
    if (usd === null || !rate) return null;
    const base = ceilMicroPi(usd, rate, 0);
    const total = ceilMicroPi(usd, rate, 0.02);
    return reconcilePiDisplay(base, total);
  }, [usd, rate]);

  // CTO two-way door: the default $10.00 sample keeps its "Artisan Coffee Box" title;
  // any other amount (or an empty/invalid entry) shows the neutral "Sample Checkout" title.
  const itemTitle = usd !== null && Math.abs(usd - 10) < 0.0001 ? 'Artisan Coffee Box' : 'Sample Checkout';
  const usdLabel = usd !== null ? '$' + usd.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '—';
  const inputInvalid = parsed.kind !== 'ok';
  const activePreset = usd !== null ? PRESETS.find((p) => Math.abs(p - usd) < 0.0001) : undefined;
  const hint =
    parsed.kind === 'empty'
      ? 'Enter a USD amount ($0.01 – $10,000) to preview a quote.'
      : parsed.kind === 'invalid'
        ? parsed.note
        : parsed.note;

  return (
    <section aria-label="Live quote preview" data-quote-preview className="rounded-2xl bg-[var(--pp-bg-warm)] border border-[var(--pp-bg-warm-border)] p-4 space-y-3">
      <div>
        <label htmlFor="landing-quote-usd" className="block text-[13px] font-semibold text-[var(--pp-ink-secondary)] mb-1.5">
          Try a USD amount
        </label>
        <div className="flex items-stretch gap-2">
          <div className="relative flex-1 min-w-0">
            <span aria-hidden="true" className="absolute left-3 top-1/2 -translate-y-1/2 text-[16px] font-semibold text-[var(--pp-ink-secondary)]">$</span>
            <input
              id="landing-quote-usd"
              data-quote-amount-input
              type="text"
              inputMode="decimal"
              autoComplete="off"
              enterKeyHint="done"
              value={raw}
              onChange={(e) => setRaw(e.target.value.slice(0, 12))}
              onFocus={(e) => e.currentTarget.select()}
              aria-describedby="landing-quote-hint"
              aria-invalid={inputInvalid || undefined}
              className={
                'w-full min-h-[44px] h-11 pl-7 pr-3 rounded-xl border text-[16px] font-semibold text-[var(--pp-ink-primary)] tabular-nums outline-none transition-colors focus-visible:ring-2 focus-visible:ring-offset-1 ' +
                (inputInvalid
                  ? 'bg-[#FEF2F2] border-[#DC2626] focus:border-[#DC2626] focus-visible:ring-[#FECACA]'
                  : 'bg-white border-[var(--pp-bg-warm-border)] focus:border-[var(--pp-accent-teal)] focus-visible:ring-[var(--pp-accent-teal)]')
              }
            />
          </div>
          <div role="group" aria-label="Quick amounts" className="flex gap-1.5 shrink-0">
            {PRESETS.map((p) => (
              <button
                key={p}
                type="button"
                data-quote-preset={p}
                aria-pressed={activePreset === p}
                aria-label={'Preview $' + p}
                onClick={() => setRaw(p.toFixed(2))}
                className={
                  'min-h-[44px] min-w-[48px] px-2 rounded-xl border text-[14px] font-semibold tabular-nums transition active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--pp-accent-teal)] focus-visible:ring-offset-1 ' +
                  (activePreset === p
                    ? 'bg-[var(--pp-accent-teal)] border-[var(--pp-accent-teal)] text-white'
                    : 'bg-white border-[var(--pp-bg-warm-border)] text-[var(--pp-ink-primary)]')
                }
              >
                {'$' + p}
              </button>
            ))}
          </div>
        </div>
        <p id="landing-quote-hint" data-quote-hint aria-live="polite" className={'text-[12px] mt-1 ' + (hint ? (inputInvalid ? 'text-[#B91C1C] font-medium' : 'text-[var(--pp-ink-secondary)]') : 'sr-only')}>
          {hint || 'Amounts from $0.01 to $10,000.'}
        </p>
      </div>

      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="text-[12px] font-semibold text-[var(--pp-ink-secondary)]" data-quote-item-label>{itemTitle} · {usdLabel} USD</p>
          <p className="text-[24px] font-bold text-[var(--pp-ink-primary)] tabular-nums mt-0.5" data-quote-headline>
            {quote ? quote.total + ' Pi' : rateFailed ? 'Rate unavailable' : usd === null ? '— Pi' : 'Loading live rate…'}
          </p>
          <p className="text-[12px] text-[var(--pp-ink-secondary)] tabular-nums">
            {rate ? '1 Pi = $' + rate.toFixed(4) + (source ? ' · ' + formatSource(source) : '') : rateFailed ? 'Live Pi rate temporarily unavailable' : 'Fetching live Pi rate…'}
          </p>
        </div>
        {/* The lock pill only claims a locked rate when a valid amount has a live quote. */}
        {quote && (
          <span data-quote-lock className="px-2.5 py-1 rounded-full bg-white text-[12px] font-semibold text-[var(--pp-accent-teal)] border border-[var(--pp-bg-warm-border)] shrink-0">
            Rate locked 1:30
          </span>
        )}
      </div>
      <div className="h-px bg-[var(--pp-bg-warm-border)]" />
      <div className="space-y-1.5 text-[13px] text-[var(--pp-ink-secondary)]">
        <div className="flex justify-between gap-3">
          <span>Item price ({usdLabel} USD)</span>
          <span className="font-semibold text-[var(--pp-ink-primary)] tabular-nums" data-quote-base>{quote ? quote.base + ' Pi' : '— Pi'}</span>
        </div>
        <div className="flex justify-between gap-3">
          <span>Price protection (2%)</span>
          <span className="font-semibold text-[var(--pp-ink-primary)] tabular-nums" data-quote-protection>{quote ? '+' + quote.protection + ' Pi' : '— Pi'}</span>
        </div>
        <div className="flex justify-between gap-3">
          <span>PegPay transaction fee</span>
          <span className="font-semibold text-[var(--pp-accent-teal)] tabular-nums" data-quote-fee>0%</span>
        </div>
        <div className="flex justify-between gap-3 pt-1.5 border-t border-[var(--pp-bg-warm-border)] text-[14px]">
          <span className="font-semibold text-[var(--pp-ink-primary)]">Total</span>
          <span className="font-bold text-[var(--pp-ink-primary)] tabular-nums" data-quote-total>{quote ? quote.total + ' Pi' : '— Pi'}</span>
        </div>
        <p className="text-[12px] text-[var(--pp-ink-muted)] pt-0.5">{NETWORK_FEE_NOTE}</p>
      </div>
    </section>
  );
};
