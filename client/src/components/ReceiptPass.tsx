import { formatExactPi } from '../utils/piFormat';
import React, { useEffect, useState } from 'react';
import { QrCodeSvg } from './QrCode';
import { REPLAY_WINDOW_SECONDS, registerPegPayServiceWorker } from '../utils/offlineReceipt';

interface SignedReceiptResponse {
  receipt: { payment_id: string; amount_pi: string; paid_at: number; merchant_id: string; kid: string };
  qr: string;
  typedCode: string;
  shortCode: string;
  expiresAt: number;
  merchantName: string;
  usdAmount: number;
}

const cacheKey = (id: string) => 'pegpay_receipt_pass_v1:' + id;

function readCache(id: string): SignedReceiptResponse | null {
  try {
    const raw = localStorage.getItem(cacheKey(id));
    return raw ? (JSON.parse(raw) as SignedReceiptResponse) : null;
  } catch {
    return null;
  }
}

function fmtCountdown(sec: number): string {
  const s = Math.max(0, sec);
  return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
}

/** High-contrast customer receipt pass: signed QR the merchant can verify offline. */
export const ReceiptPass: React.FC<{ id: string; completed: boolean }> = ({ id, completed }) => {
  const [pass, setPass] = useState<SignedReceiptResponse | null>(() => readCache(id));
  const [fromCache, setFromCache] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showTyped, setShowTyped] = useState(false);
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  const [windowExpired, setWindowExpired] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    registerPegPayServiceWorker();
    if (!completed) return;
    let cancelled = false;
    setError(null);
    setWindowExpired(false);
    (async () => {
      try {
        const res = await fetch('/v1/receipts/' + encodeURIComponent(id), { cache: 'no-store' });
        if (!res.ok) {
          let code: string | undefined;
          try {
            const body = (await res.json()) as { error?: { code?: string } };
            code = body?.error?.code;
          } catch {
            // non-JSON error body
          }
          if (res.status === 409 && code === 'RECEIPT_WINDOW_EXPIRED') {
            if (!cancelled) setWindowExpired(true);
            return;
          }
          throw new Error('Receipt pass unavailable');
        }
        const data = (await res.json()) as SignedReceiptResponse;
        if (cancelled) return;
        setPass(data);
        setFromCache(false);
        try {
          localStorage.setItem(cacheKey(id), JSON.stringify(data));
        } catch {
          // ignore
        }
      } catch {
        if (cancelled) return;
        const cached = readCache(id);
        if (cached) {
          setPass(cached);
          setFromCache(true);
        } else {
          setError('The signed receipt pass could not be loaded. Reconnect once to download it.');
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [id, completed, attempt]);

  useEffect(() => {
    const iv = window.setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1000);
    return () => window.clearInterval(iv);
  }, []);

  if (!completed) return null;

  if (!pass) {
    return (
      <section className="rounded-2xl bg-white border border-[#E2E8F0] p-4">
        {windowExpired ? (
          <p data-receipt-pass-expired className="text-[13px] text-[#475569]">
            The offline verification pass for this receipt has expired. Your payment is confirmed.
          </p>
        ) : error ? (
          <div className="space-y-2">
            <p className="text-[13px] text-[#991B1B]">{error}</p>
            <button
              type="button"
              data-receipt-pass-retry
              onClick={() => setAttempt((n) => n + 1)}
              className="min-h-[44px] px-4 rounded-xl bg-white border border-[#0F6B70] text-[#0F6B70] text-[14px] font-semibold"
            >
              Retry
            </button>
          </div>
        ) : (
          <div className="space-y-2" aria-busy="true">
            <div className="h-4 w-32 rounded bg-[#E2E8F0] animate-pulse" />
            <div className="h-[220px] w-[220px] mx-auto rounded-xl bg-[#E2E8F0] animate-pulse" />
          </div>
        )}
      </section>
    );
  }

  const remaining = pass.receipt.paid_at + REPLAY_WINDOW_SECONDS - now;
  const valid = remaining > 0;
  const piExact = pass.receipt.amount_pi;
  const pi = formatExactPi(pass.receipt.amount_pi);

  return (
    <section className="rounded-3xl bg-[#0B1220] text-white p-5 space-y-4 shadow-lg" aria-label="Offline receipt pass">
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <p className="text-[12px] font-semibold uppercase tracking-wider text-[#94A3B8]">PegPay receipt pass</p>
          <p className="text-[14px] font-semibold truncate">{pass.merchantName}</p>
        </div>
        <span
          className={'shrink-0 px-2.5 py-1 rounded-full text-[12px] font-bold tabular-nums ' + (valid ? 'bg-[#34D399] text-[#052E1C]' : 'bg-[#FCA5A5] text-[#450A0A]')}
        >
          {valid ? 'Valid ' + fmtCountdown(remaining) : 'Expired'}
        </span>
      </div>

      <div className="text-center">
        <p className="text-[40px] leading-none font-extrabold tabular-nums">{pi} <span className="text-[24px]">Pi</span></p>
        <p className="text-[12px] text-[#94A3B8] mt-1 tabular-nums" data-signed-amount>{'Signed amount: ' + piExact + ' Pi'}</p>
      </div>

      <div className="bg-white rounded-2xl p-3 flex justify-center">
        <QrCodeSvg value={pass.qr} size={248} label="Signed paid receipt QR" />
      </div>

      <div className="text-center space-y-1">
        <p className="text-[12px] text-[#94A3B8]">Check code</p>
        <p className="text-[24px] font-mono font-bold tracking-[0.2em]">{pass.shortCode}</p>
        <p className="text-[12px] text-[#CBD5E1]">
          {fromCache ? 'Saved on this phone · works with no signal' : 'Show this to the merchant · works with no signal'}
        </p>
      </div>

      <button
        type="button"
        onClick={() => setShowTyped((v) => !v)}
        className="w-full min-h-[44px] text-[13px] font-semibold text-[#CBD5E1] underline underline-offset-4"
      >
        {showTyped ? 'Hide typed code' : "Merchant can't scan? Show typed code"}
      </button>
      {showTyped && (
        <p className="font-mono text-[12px] leading-5 break-all bg-[#111B2E] rounded-xl p-3 text-[#E2E8F0] select-all">{pass.typedCode}</p>
      )}
    </section>
  );
};
