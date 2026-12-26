import React, { useState, useRef, useEffect } from 'react';
import { CopyIcon, CheckIcon } from './Icons';
import { PI_NETWORK_FEE_HELPER } from '../utils/stroops';

/**
 * PG-1: Buyer Exact-Amount Match row directly under the itemized checkout card.
 * Copies the plain Pi number (e.g. "253.48") with an inline "Copied" confirmation for 2s
 * and zero toast covering the primary CTA.
 */
export const ExactAmountRow: React.FC<{
  piAmount: string;
  disabled?: boolean;
}> = ({ piAmount, disabled = false }) => {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const plainAmount = piAmount.replace(/[^0-9.]/g, '');

  const handleCopy = async () => {
    if (disabled || !plainAmount) return;
    try {
      await navigator.clipboard.writeText(plainAmount);
      setCopied(true);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // Fallback: ignore silently if clipboard blocked
    }
  };

  return (
    <div
      data-exact-amount-row
      className="rounded-2xl bg-[#FFFFFF] border border-[#D6CFC4] px-3.5 py-2.5 space-y-1.5"
    >
      <div className="flex items-center justify-between gap-2 min-h-[48px]">
        <p className="text-[14px] font-semibold text-[#14181F] tabular-nums">
          Send exactly <span data-exact-amount-value>{plainAmount || '—'}</span> Pi
        </p>
        <button
          type="button"
          disabled={disabled || !plainAmount}
          onClick={() => void handleCopy()}
          data-copy-exact-amount
          aria-label={copied ? 'Copied exact Pi amount' : `Copy exact amount ${plainAmount}`}
          className="shrink-0 inline-flex items-center justify-center gap-1.5 min-h-[44px] min-w-[44px] px-3 rounded-xl border border-[#D6CFC4] bg-[#FAF8F5] hover:bg-[#ECFDF5] disabled:opacity-50 text-[13px] font-semibold text-[#0D6E6E] whitespace-nowrap"
        >
          {copied ? <CheckIcon className="w-4 h-4 shrink-0" /> : <CopyIcon className="w-4 h-4 shrink-0" />}
          <span>{copied ? 'Copied' : 'Copy exact amount'}</span>
        </button>
      </div>
      <p data-network-fee-helper className="text-[12px] leading-snug text-[#475569]">
        {PI_NETWORK_FEE_HELPER}
      </p>
    </div>
  );
};
