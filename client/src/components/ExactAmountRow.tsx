import React, { useState, useRef, useEffect } from 'react';
import { CopyIcon, CheckIcon } from './Icons';
import { PI_NETWORK_FEE_HELPER } from '../utils/stroops';

/**
 * PG-1: Buyer Exact-Amount Match row directly under the itemized checkout card.
 * Copies the plain Pi number (e.g. "253.48") with an inline "Copied" confirmation for 2s
 * and zero toast covering the primary CTA.
 *
 * Update (Dec 26): once the Pi quote expires, the copy button is locked — disabled,
 * aria-disabled, visibly muted, relabelled "Quote expired", and the click handler
 * refuses to copy a stale amount. Any earlier "Copied" confirmation is cleared.
 */
export const ExactAmountRow: React.FC<{
  piAmount: string;
  disabled?: boolean;
  expired?: boolean;
  deadlineMs?: number | (() => number | null);
  onExpire?: () => void;
}> = ({ piAmount, disabled = false, expired: expiredProp = false, deadlineMs, onExpire }) => {
  const [copied, setCopied] = useState(false);
  const [expiredDeadline, setExpiredDeadline] = useState<number | null>(null);
  const getDeadline = () => typeof deadlineMs === 'function' ? deadlineMs() : (deadlineMs ?? null);
  const expired = expiredProp || (expiredDeadline !== null && expiredDeadline === getDeadline());
  const timerRef = useRef<number | null>(null);
  const locked = disabled || expired;

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  // Clear a stale "Copied" confirmation as soon as the quote locks or expires.
  useEffect(() => {
    if (!locked) return;
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setCopied(false);
  }, [locked]);

  const plainAmount = piAmount.replace(/[^0-9.]/g, '');
  const isDisabled = locked || !plainAmount;

  const handleCopy = async () => {
    // Guard: never copy an expired (or otherwise locked) quote amount.
    if (isDisabled || expired) return;
    // Background tabs can throttle countdown timers; check the wall clock at click time.
    const deadline = getDeadline();
    const expire = () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      setCopied(false);
      setExpiredDeadline(deadline);
      onExpire?.();
    };
    if (deadline !== null && Date.now() >= deadline) {
      expire();
      return;
    }
    try {
      await navigator.clipboard.writeText(plainAmount);
      if (deadline !== null && Date.now() >= deadline) {
        expire();
        return;
      }
      setCopied(true);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // Fallback: ignore silently if clipboard blocked
    }
  };

  const showCopied = copied && !isDisabled;
  const label = expired ? 'Quote expired' : showCopied ? 'Copied' : 'Copy exact amount';

  return (
    <div
      data-exact-amount-row
      data-quote-expired={expired ? 'true' : undefined}
      className={
        'rounded-2xl bg-[#FFFFFF] border border-[#D6CFC4] px-3.5 py-2.5 space-y-1.5 transition-opacity ' +
        (expired ? 'opacity-[0.55]' : '')
      }
    >
      <div className="flex items-center justify-between gap-2 min-h-[48px]">
        <p className={'text-[14px] font-semibold tabular-nums ' + (expired ? 'text-[#475569] line-through' : 'text-[#14181F]')}>
          Send exactly <span data-exact-amount-value>{plainAmount || '—'}</span> Pi
        </p>
        <button
          type="button"
          disabled={isDisabled}
          aria-disabled={isDisabled ? 'true' : 'false'}
          onClick={() => void handleCopy()}
          data-copy-exact-amount
          data-copy-locked={expired ? 'true' : undefined}
          aria-label={
            expired
              ? 'Quote expired. Copy exact amount is locked. Refresh the quote to copy the current Pi amount.'
              : showCopied
                ? 'Copied exact Pi amount'
                : `Copy exact amount ${plainAmount}`
          }
          className={
            'shrink-0 inline-flex items-center justify-center gap-1.5 min-h-[44px] min-w-[44px] px-3 rounded-xl border text-[13px] font-semibold whitespace-nowrap ' +
            (expired
              ? 'border-[#D6CFC4] bg-[#F1F5F9] text-[#475569] cursor-not-allowed'
              : 'border-[#D6CFC4] bg-[#FAF8F5] hover:bg-[#ECFDF5] disabled:opacity-50 disabled:cursor-not-allowed text-[#0D6E6E]')
          }
        >
          {!expired && (showCopied ? <CheckIcon className="w-4 h-4 shrink-0" /> : <CopyIcon className="w-4 h-4 shrink-0" />)}
          <span>{label}</span>
        </button>
      </div>
      <p data-network-fee-helper className="text-[12px] leading-snug text-[#475569]">
        {expired ? 'This Pi amount is no longer valid. Refresh the quote to copy the current amount.' : PI_NETWORK_FEE_HELPER}
      </p>
    </div>
  );
};
