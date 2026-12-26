import React, { useState, useRef, useEffect } from 'react';
import { CopyIcon, CheckIcon, ShareIcon } from './Icons';
import { buildPaymentRequestMessage } from '../utils/stroops';

/**
 * GS-PG-1: 1-tap "Copy request message" (+ native Share when available).
 * Builds a strictly Pi-only chat message (ZERO "$" characters) with inline "Copied" for 2s.
 */
export const RequestMessageButton: React.FC<{
  merchant: string;
  piAmount: number | string;
  item: string;
  url: string;
  lockWindow?: string;
  className?: string;
}> = ({ merchant, piAmount, item, url, lockWindow = '1:30', className = '' }) => {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const message = buildPaymentRequestMessage({
    merchant,
    piAmount,
    item,
    url,
    lockWindow,
  });

  const canShare = typeof navigator !== 'undefined' && typeof navigator.share === 'function';

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(message);
      setCopied(true);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // ignore if clipboard unavailable
    }
  };

  const handleShare = async () => {
    if (!canShare) return;
    try {
      await navigator.share({
        title: `${merchant} Pi payment request`,
        text: message,
        url,
      });
    } catch {
      // user cancelled share sheet
    }
  };

  return (
    <div className={`flex gap-2 w-full ${className}`}>
      <button
        type="button"
        onClick={() => void handleCopy()}
        data-copy-request-message
        data-request-message={message}
        className="flex-1 min-h-[44px] px-3.5 rounded-xl bg-[#FFFFFF] border border-[#D6CFC4] hover:bg-[#FAF8F5] text-[14px] font-semibold text-[#14181F] inline-flex items-center justify-center gap-1.5"
      >
        {copied ? <CheckIcon className="w-4 h-4 text-[#0D6E6E] shrink-0" /> : <CopyIcon className="w-4 h-4 text-[#0D6E6E] shrink-0" />}
        <span>{copied ? 'Copied' : 'Copy request message'}</span>
      </button>
      {canShare && (
        <button
          type="button"
          onClick={() => void handleShare()}
          data-share-request-message
          className="shrink-0 min-h-[44px] px-3.5 rounded-xl bg-[#FAF8F5] border border-[#D6CFC4] hover:bg-[#ECFDF5] text-[14px] font-semibold text-[#0D6E6E] inline-flex items-center justify-center gap-1.5"
        >
          <ShareIcon className="w-4 h-4 shrink-0" />
          <span>Share…</span>
        </button>
      )}
    </div>
  );
};
