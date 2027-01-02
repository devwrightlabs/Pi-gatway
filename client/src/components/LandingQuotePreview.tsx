import React, { useState } from 'react';
import { NETWORK_FEE_NOTE } from '../utils/piDisplay';
import { formatExactPi } from '../utils/piFormat';

// DocsDropInBuilder still imports its SDK snippet parser from this module.
export { parseQuoteAmount, QUOTE_PREVIEW_DEFAULT_USD } from '../utils/dropinAmount';
export type { QuoteAmountState } from '../utils/dropinAmount';

export const SAMPLE_PRODUCTS = [
  { id: 'coffee', label: 'Coffee', title: 'Coffee', pi: '8.00' },
  { id: 'tshirt', label: 'T-shirt', title: 'Cotton T-shirt', pi: '40.00' },
  { id: 'service', label: 'Service', title: 'Design service', pi: '120.00' },
] as const;

export const LandingQuotePreview: React.FC = () => {
  const [selectedId, setSelectedId] = useState<(typeof SAMPLE_PRODUCTS)[number]['id']>('coffee');
  const product = SAMPLE_PRODUCTS.find((p) => p.id === selectedId) ?? SAMPLE_PRODUCTS[0];
  const amount = formatExactPi(product.pi) + ' Pi';

  return (
    <section aria-label="Sample checkout preview" data-quote-preview className="rounded-2xl bg-[var(--pp-bg-warm)] border border-[var(--pp-bg-warm-border)] p-4 space-y-3">
      <div>
        <p id="landing-sample-label" className="block text-[13px] font-semibold text-[var(--pp-ink-secondary)] mb-1.5">
          Try a sample product
        </p>
        <div role="group" aria-labelledby="landing-sample-label" className="grid grid-cols-3 gap-1.5">
          {SAMPLE_PRODUCTS.map((p) => (
            <button
              key={p.id}
              type="button"
              data-quote-preset={p.id}
              aria-pressed={selectedId === p.id}
              onClick={() => setSelectedId(p.id)}
              className={
                'min-h-[56px] min-w-0 px-1.5 py-1.5 rounded-xl border text-[14px] font-semibold leading-5 transition active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--pp-accent-teal)] focus-visible:ring-offset-1 ' +
                (selectedId === p.id
                  ? 'bg-[var(--pp-accent-teal)] border-[var(--pp-accent-teal)] text-white'
                  : 'bg-white border-[var(--pp-bg-warm-border)] text-[var(--pp-ink-primary)]')
              }
            >
              <span className="block whitespace-nowrap">{p.label}</span>
              <span className="block text-[12px] font-medium tabular-nums whitespace-nowrap">{formatExactPi(p.pi)} Pi</span>
            </button>
          ))}
        </div>
      </div>

      <div aria-live="polite" aria-atomic="true" className="space-y-3">
        <div className="min-w-0">
          <p className="text-[12px] font-semibold text-[var(--pp-ink-secondary)] truncate" data-quote-item-label>{product.title}</p>
          <p className="text-[24px] font-bold text-[var(--pp-ink-primary)] tabular-nums mt-0.5" data-quote-headline>{amount}</p>
          <p className="text-[12px] text-[var(--pp-ink-secondary)]" data-quote-lock>Pi quotes locked at checkout</p>
        </div>
        <div className="h-px bg-[var(--pp-bg-warm-border)]" />
        <div className="space-y-1.5 text-[13px] text-[var(--pp-ink-secondary)]">
          <div className="flex justify-between gap-3">
            <span>Item</span>
            <span className="font-semibold text-[var(--pp-ink-primary)] text-right">{product.title}</span>
          </div>
          <div className="flex justify-between gap-3">
            <span>Item price</span>
            <span className="font-semibold text-[var(--pp-ink-primary)] tabular-nums" data-quote-base>{amount}</span>
          </div>
          <div className="flex justify-between gap-3">
            <span>Checkout fee</span>
            <span className="font-semibold text-[var(--pp-accent-teal)] tabular-nums" data-quote-fee>0% PegPay fee</span>
          </div>
          <div className="flex justify-between gap-3 pt-1.5 border-t border-[var(--pp-bg-warm-border)] text-[14px]">
            <span className="font-semibold text-[var(--pp-ink-primary)]">Pi total</span>
            <span className="font-bold text-[var(--pp-ink-primary)] tabular-nums" data-quote-total>{amount}</span>
          </div>
        </div>
      </div>
      <p className="text-[12px] text-[var(--pp-ink-muted)] pt-0.5">{NETWORK_FEE_NOTE}</p>
    </section>
  );
};
