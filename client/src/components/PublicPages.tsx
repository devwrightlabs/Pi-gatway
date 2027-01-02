import { ReceiptPass } from './ReceiptPass';
import React, { useEffect, useState, useCallback } from 'react';
import {
  getPublicCheckout,
  lockPublicCheckoutQuote,
  approvePublicCheckoutCharge,
  completePublicCheckoutCharge,
  getPublicInvoice,
  lockPublicInvoiceQuote,
  approvePublicInvoiceCharge,
  completePublicInvoiceCharge,
  getPublicPos,
  approvePublicSdkCharge,
  completePublicSdkCharge,
  getPublicReceipt,
  simulatePublicTestCheckout,
  type PublicCheckoutData,
  type PublicInvoiceData,
  type PublicReceiptData,
} from '../api';
import { CheckCircleIcon, CheckIcon, ChevronLeftIcon, QrIcon, ReceiptIcon, ShareIcon } from './Icons';
import { ErrorState, LoadingSkeleton, SuccessToast } from './States';
import { BottomSheet } from './BottomSheet';
import { QrCodeSvg } from './QrCode';
import { ensureBuyerPiAuthenticated, isPiSandbox } from '../utils/piPayments';
import { formatExactPi, exactPiDifference, formatLivePiRateLine, merchantSentenceEnd } from '../utils/piFormat';
import { ExactAmountRow } from './ExactAmountRow';
import { PaymentTimeline } from './PaymentTimeline';
import { PI_NETWORK_FEE_HELPER } from '../utils/stroops';
import {
  comparePaymentStroops,
  getRateLockPhase,
  getRateLockBadgeText,
} from '../utils/stroops';


// ── High-Trust Hosted Payment Checkout (/pay/:slug) ──────────────────────────


/** Buyer Cancel: go back if there's history; otherwise show a calm cancelled state (never the merchant portal). */
function buyerCancelBack(): boolean {
  if (typeof window !== 'undefined' && window.history.length > 1) {
    window.history.back();
    return true;
  }
  return false;
}

const BuyerCancelled: React.FC<{ what: string }> = ({ what }) => (
  <main id="main" tabIndex={-1} className="focus:outline-none min-h-screen bg-[#F8FAFC] flex items-center justify-center px-4">
    <div className="w-full max-w-[430px] rounded-2xl bg-white border border-[#E2E8F0] p-6 text-center space-y-3">
      <h1 className="text-[20px] font-bold text-[#0F172A]">{what} cancelled</h1>
      <p className="text-[14px] text-[#475569]">You were not charged and no Pi was sent. You can close this page, or reopen the {what.toLowerCase()} link from the merchant to pay later.</p>
    </div>
  </main>
);

const StepTracker3: React.FC<{ step: 0 | 1 | 2 | 3 }> = ({ step }) => {
  const steps = [
    { n: 1, label: 'Quote locked' },
    { n: 2, label: 'Confirm in Pi Wallet' },
    { n: 3, label: 'Confirmed' },
  ];
  return (
    <ol aria-label="Payment progress" className="grid grid-cols-3 gap-2 rounded-2xl bg-white border border-[var(--pp-border-hairline)] p-3">
      {steps.map((s) => {
        const done = step >= s.n;
        const current = step === s.n - 1 && step > 0;
        return (
          <li key={s.n} className="flex flex-col items-center text-center gap-1">
            <span
              className={`w-6 h-6 rounded-full text-[12px] font-bold flex items-center justify-center tabular-nums ${
                done
                  ? 'bg-[var(--pp-status-paid)] text-white'
                  : current
                  ? 'bg-[var(--pp-accent-teal)] text-white'
                  : 'bg-[#E2E8F0] text-[var(--pp-ink-secondary)]'
              }`}
            >
              {done ? '✓' : s.n}
            </span>
            <span
              className={`text-[12px] leading-tight font-medium ${
                done || current ? 'text-[var(--pp-ink-primary)]' : 'text-[var(--pp-ink-muted)]'
              }`}
            >
              {s.label}
            </span>
          </li>
        );
      })}
    </ol>
  );
};

export const PublicCheckoutPage: React.FC<{ slug: string }> = ({ slug }) => {
  const [data, setData] = useState<PublicCheckoutData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [paying, setPaying] = useState(false);
  const [progressStep, setProgressStep] = useState<0 | 1 | 2 | 3>(0);
  const [stepMsg, setStepMsg] = useState<string | null>(null);
  const [payError, setPayError] = useState<string | null>(null);
  const [lockSeconds, setLockSeconds] = useState<number | null>(null);
  const [lockedQuotePi, setLockedQuotePi] = useState<number | null>(null);
  const [quoteExpired, setQuoteExpired] = useState(false);
  const copyDeadlineRef = React.useRef<number | null>(null);
  const [refreshingQuote, setRefreshingQuote] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [checkingStatus, setCheckingStatus] = useState(false);
  const [statusCheckMsg, setStatusCheckMsg] = useState<string | null>(null);
  const [pendingSync, setPendingSync] = useState<{
    chargeId: string;
    clientToken: string;
    paymentId: string;
    txid: string;
    piAmount: number;
  } | null>(null);
  const [retryingSync, setRetryingSync] = useState(false);
  const [qrSheetOpen, setQrSheetOpen] = useState(false);
  const [buyerCancelled, setBuyerCancelled] = useState(false);
  const [confirmedReceipt, setConfirmedReceipt] = useState<{
    piAmount: number;
    usdAmount: number;
    merchantName: string;
    itemTitle: string;
    paidAt: number;
    receiptUrl?: string;
    paymentId?: string;
  } | null>(null);
  const handleBuyerCancel = () => {
    if (!buyerCancelBack()) setBuyerCancelled(true);
  };
  const [toast, setToast] = useState<string | null>(null);

  const initialLockSec = useCallback((mode: string) => {
    if (mode === 'test' && typeof window !== 'undefined') {
      const p = Number(new URLSearchParams(window.location.search).get('lock'));
      if (Number.isFinite(p) && p >= 1 && p <= 90) return Math.floor(p);
    }
    return 90;
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await getPublicCheckout(slug);
      setData(res);
      setQuoteExpired(false);
      setRefreshError(null);
      setStatusCheckMsg(null);
      copyDeadlineRef.current = Date.now() + initialLockSec(res.checkout.mode) * 1000;
      setLockSeconds(initialLockSec(res.checkout.mode));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Unable to load checkout details.');
    } finally {
      setLoading(false);
    }
  }, [slug, initialLockSec]);

  useEffect(() => {
    void load();
  }, [load]);

  // Live 90s (1:30) countdown once quote is locked
  useEffect(() => {
    if (lockSeconds === null) return;
    if (lockSeconds <= 0) {
      setQuoteExpired(true);
      return;
    }
    const id = setInterval(() => {
      setLockSeconds((s) => (s !== null && s > 0 ? s - 1 : 0));
    }, 1000);
    return () => clearInterval(id);
  }, [lockSeconds !== null, lockSeconds === 0]);

  const handleRefreshQuote = async () => {
    setRefreshingQuote(true);
    setRefreshError(null);
    setPayError(null);
    setStatusCheckMsg(null);
    try {
      const res = await getPublicCheckout(slug);
      setData(res);
      setLockedQuotePi(null);
      setQuoteExpired(false);
      setProgressStep(0);
      copyDeadlineRef.current = Date.now() + initialLockSec(res.checkout.mode) * 1000;
      setLockSeconds(initialLockSec(res.checkout.mode));
    } catch {
      setRefreshError("Couldn't refresh the rate. Your previous amount is no longer valid.");
      setQuoteExpired(true);
    } finally {
      setRefreshingQuote(false);
    }
  };

  const handleCheckStatus = async () => {
    if (pendingSync) {
      await handleRetrySync();
      return;
    }
    setCheckingStatus(true);
    setStatusCheckMsg(null);
    try {
      await getPublicCheckout(slug);
      setStatusCheckMsg(
        'If you already approved in Pi Wallet, your confirmation and receipt will appear in your Pi Wallet activity. Do not submit a second payment.',
      );
    } catch {
      setStatusCheckMsg(
        'Status is taking longer than usual to load. If you already approved in Pi Wallet, do not pay again.',
      );
    } finally {
      setCheckingStatus(false);
    }
  };

  const handleRetrySync = async () => {
    if (!pendingSync || !data) return;
    setRetryingSync(true);
    try {
      const res = await completePublicCheckoutCharge(slug, pendingSync.chargeId, {
        piPaymentId: pendingSync.paymentId,
        txid: pendingSync.txid,
        clientToken: pendingSync.clientToken,
      });
      setPendingSync(null);
      setProgressStep(3);
      setConfirmedReceipt({
        piAmount: pendingSync.piAmount,
        usdAmount: data.checkout.usdAmount,
        merchantName: data.checkout.displayName,
        itemTitle: data.checkout.title,
        paidAt: Date.now(),
        receiptUrl: res.receiptUrl ?? `/receipt/${pendingSync.chargeId}`,
        paymentId: pendingSync.paymentId,
      });
    } catch (err) {
      setPayError(err instanceof Error ? err.message : 'Still syncing confirmation. Please tap Retry confirmation again.');
    } finally {
      setRetryingSync(false);
    }
  };

  const handlePay = async () => {
    if (!data || quoteExpired || refreshingQuote) return;
    setPaying(true);
    setPayError(null);
    setQuoteExpired(false);
    setPendingSync(null);
    setProgressStep(1);
    setStepMsg('Locking live Pi rate for 90 seconds (1:30)...');
    try {
      const piSdk = (window as unknown as {
        Pi?: { init: (o: { version: string; sandbox?: boolean }) => Promise<void>; createPayment: (p: unknown, c: unknown) => void };
      }).Pi;

      // Test Mode honesty & isolation: test links NEVER trigger live Mainnet Pi.
      // Outside sandbox.minepi.com, run isolated simulated sandbox completion cleanly.
      if (data.checkout.mode === 'test' && (!piSdk || !isPiSandbox())) {
        const sim = await simulatePublicTestCheckout(slug);
        setProgressStep(3);
        setStepMsg('Sandbox test payment confirmed.');
        setToast('Sandbox test payment confirmed');
        setPaying(false);
        setConfirmedReceipt({
          piAmount: sim.charge.piAmountPaid,
          usdAmount: data.checkout.usdAmount,
          merchantName: data.checkout.displayName,
          itemTitle: data.checkout.title,
          paidAt: sim.charge.completedAt || Date.now(),
          receiptUrl: sim.receiptUrl,
          paymentId: sim.charge.piPaymentId,
        });
        return;
      }

      const { quote, charge, clientToken } = await lockPublicCheckoutQuote(slug);
      // Exact wallet charge match: immediately update displayed total to quote.piAmount
      setLockedQuotePi(quote.piAmount);
      const ttlSec = quote.expiresAt ? Math.max(1, Math.round((quote.expiresAt - Date.now()) / 1000)) : 90;
      copyDeadlineRef.current = quote.expiresAt || Date.now() + ttlSec * 1000;
      setLockSeconds(ttlSec);

      if (!piSdk) {
        setStepMsg('Rate locked for 1:30. Open this link in Pi Browser to confirm in your Pi Wallet.');
        setQrSheetOpen(true);
        setToast('Rate locked for Pi Wallet');
        setTimeout(() => setToast(null), 3200);
        setPaying(false);
        return;
      }
      setProgressStep(2);
      setStepMsg('Confirm this payment inside your Pi Wallet.');
      // Ensure buyer Pi auth + incomplete payment recovery before Pi.createPayment()
      await ensureBuyerPiAuthenticated(data.checkout.mode === 'test');
      piSdk.createPayment(
        {
          amount: quote.piAmount,
          memo: `${data.checkout.title} — ${data.checkout.displayName}`,
          metadata: { quoteId: quote.id, chargeId: charge.id, slug },
        },
        {
          onReadyForServerApproval: async (paymentId: string) => {
            setStepMsg('Approving payment with merchant...');
            try {
              await approvePublicCheckoutCharge(slug, charge.id, { piPaymentId: paymentId, clientToken });
              setStepMsg('Approved. Waiting for Pi Network confirmation...');
            } catch (err) {
              const msg = err instanceof Error ? err.message : 'Payment did not go through. You were not charged.';
              if (msg.toLowerCase().includes('expired')) {
                setQuoteExpired(true);
                setPayError('This rate lock expired — tap below to lock a fresh rate.');
              } else {
                setPayError(msg);
              }
              setProgressStep(0);
              setPaying(false);
            }
          },
          onReadyForServerCompletion: async (paymentId: string, txid: string) => {
            setStepMsg('Verifying confirmation on Pi Network...');
            try {
              const res = await completePublicCheckoutCharge(slug, charge.id, { piPaymentId: paymentId, txid, clientToken });
              setProgressStep(3);
              setStepMsg('Payment confirmed.');
              setToast('Payment confirmed');
              setPaying(false);
              setConfirmedReceipt({
                piAmount: quote.piAmount,
                usdAmount: data.checkout.usdAmount,
                merchantName: data.checkout.displayName,
                itemTitle: data.checkout.title,
                paidAt: Date.now(),
                receiptUrl: res.receiptUrl,
                paymentId,
              });
            } catch (err) {
              setPayError(err instanceof Error ? err.message : 'Confirmation check failed. Please check your receipt.');
              setPaying(false);
            }
          },
          onCancel: () => {
            setPayError('Payment cancelled. You were not charged.');
            setProgressStep(0);
            setPaying(false);
          },
          onError: () => {
            setPayError("Payment didn't go through. You were not charged.");
            setProgressStep(0);
            setPaying(false);
          },
        },
      );
    } catch (e) {
      setPayError(e instanceof Error ? e.message : 'Could not lock quote. You were not charged.');
      setProgressStep(0);
      setPaying(false);
    }
  };

  if (buyerCancelled) return <BuyerCancelled what="Checkout" />;
  const isFixedPiTopUp = Boolean(data?.quotePreview.fixedPiTopUp);
  const totalPiValue = lockedQuotePi ?? data?.quotePreview.totalPi ?? 0;
  const basePiValue = data?.quotePreview.basePi ?? 0;
  const exactTopUpPi = isFixedPiTopUp && data?.quotePreview.exactPi ? formatExactPi(data.quotePreview.exactPi) : formatExactPi(totalPiValue);
  const reconciled = isFixedPiTopUp
    ? { base: exactTopUpPi, protection: '0', total: exactTopUpPi }
    : {
        base: formatExactPi(basePiValue),
        protection: exactPiDifference(totalPiValue, basePiValue),
        total: formatExactPi(totalPiValue),
      };
  const lockPhase = getRateLockPhase(lockSeconds, quoteExpired);
  const lockBadgeText = getRateLockBadgeText(lockSeconds, quoteExpired);

  // Dedicated Confirmation Receipt Screen (never an abrupt redirect)
  if (confirmedReceipt) {
    const shareReceipt = async () => {
      const targetUrl = confirmedReceipt.receiptUrl
        ? new URL(confirmedReceipt.receiptUrl, window.location.origin).toString()
        : window.location.href;
      try {
        if (navigator.share) {
          await navigator.share({
            title: `Receipt — ${confirmedReceipt.merchantName}`,
            text: `Paid ${formatExactPi(confirmedReceipt.piAmount)} Pi for ${confirmedReceipt.itemTitle}`,
            url: targetUrl,
          });
          return;
        }
        await navigator.clipboard.writeText(targetUrl);
        setToast('Receipt link copied');
        setTimeout(() => setToast(null), 2600);
      } catch {
        // ignore cancel
      }
    };

    return (
      <main id="main" tabIndex={-1} className="focus:outline-none min-h-screen bg-[var(--pp-bg-canvas)] flex flex-col">
        <div className="w-full max-w-[430px] mx-auto px-4 safe-top safe-bottom flex-1 flex flex-col justify-between gap-6 py-6">
          <div className="space-y-5">
            <div className="flex flex-col items-center text-center space-y-3 pt-4">
              <div className="w-16 h-16 rounded-full bg-[var(--pp-status-paid-bg)] text-[var(--pp-status-paid)] flex items-center justify-center">
                <CheckCircleIcon className="w-9 h-9" />
              </div>
              <h1 className="text-[24px] font-bold text-[var(--pp-ink-primary)]">Payment confirmed</h1>
              <p className="text-[28px] font-bold text-[var(--pp-ink-primary)] tabular-nums">
                {formatExactPi(confirmedReceipt.piAmount)} Pi
              </p>
              <p className="text-[14px] text-[var(--pp-ink-secondary)] tabular-nums">
                Paid directly to {confirmedReceipt.merchantName}
              </p>
            </div>

            <StepTracker3 step={3} />

            <section className="rounded-2xl bg-white border border-[var(--pp-border-hairline)] divide-y divide-[var(--pp-border-inset)] text-[14px]">
              <div className="px-4 py-3 flex justify-between gap-2">
                <span className="text-[var(--pp-ink-muted)]">Item</span>
                <span className="font-semibold text-[var(--pp-ink-primary)]">{confirmedReceipt.itemTitle}</span>
              </div>
              <div className="px-4 py-3 flex justify-between gap-2">
                <span className="text-[var(--pp-ink-muted)]">Merchant</span>
                <span className="font-semibold text-[var(--pp-ink-primary)]">{confirmedReceipt.merchantName}</span>
              </div>
              <div className="px-4 py-3 flex justify-between gap-2">
                <span className="text-[var(--pp-ink-muted)]">Time</span>
                <span className="text-[var(--pp-ink-primary)] tabular-nums">
                  {new Date(confirmedReceipt.paidAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}
                </span>
              </div>
            </section>
          </div>

          <div className="space-y-2.5">
            <button
              type="button"
              onClick={shareReceipt}
              className="w-full min-h-[52px] px-4 rounded-2xl bg-[var(--pp-accent-teal)] text-white text-[16px] font-semibold flex items-center justify-center gap-2"
            >
              <ShareIcon className="w-4 h-4" />
              <span>Share receipt</span>
            </button>
            <div className="grid grid-cols-2 gap-2.5">
              <button
                type="button"
                onClick={() => {
                  const text = [
                    'PegPay Payment Proof',
                    `Merchant: ${confirmedReceipt.merchantName}`,
                    `Item: ${confirmedReceipt.itemTitle}`,
                    `Amount: ${formatExactPi(confirmedReceipt.piAmount)} Pi`,
                    confirmedReceipt.paymentId ? `Reference: ${confirmedReceipt.paymentId}` : '',
                    `Time: ${new Date(confirmedReceipt.paidAt).toISOString()}`,
                  ].filter(Boolean).join('\n');
                  const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
                  const url = URL.createObjectURL(blob);
                  const a = document.createElement('a');
                  a.href = url;
                  a.download = `pegpay-receipt-${confirmedReceipt.paymentId || 'proof'}.txt`;
                  a.click();
                  URL.revokeObjectURL(url);
                  setToast('Proof downloaded');
                  setTimeout(() => setToast(null), 2600);
                }}
                className="min-h-[48px] px-3 rounded-xl bg-white border border-[var(--pp-border-hairline)] text-[var(--pp-ink-primary)] text-[14px] font-semibold flex items-center justify-center"
              >
                Download proof
              </button>
              <button
                type="button"
                onClick={() => {
                  if (confirmedReceipt.receiptUrl) {
                    window.location.href = confirmedReceipt.receiptUrl;
                  } else {
                    buyerCancelBack();
                  }
                }}
                className="min-h-[48px] px-3 rounded-xl bg-white border border-[var(--pp-border-hairline)] text-[var(--pp-ink-primary)] text-[14px] font-semibold flex items-center justify-center"
              >
                Return to store
              </button>
            </div>
            <div className="text-center pt-1">
              <a
                href={`/support?category=payment_issue${confirmedReceipt.paymentId ? `&chargeId=${encodeURIComponent(confirmedReceipt.paymentId)}` : ''}`}
                className="inline-flex items-center min-h-[44px] px-2 text-[13px] font-medium text-[var(--pp-accent-teal)]"
              >
                Need help with this payment?
              </a>
            </div>
          </div>
        </div>
        <SuccessToast message={toast} />
      </main>
    );
  }

  return (
    <div className="min-h-screen bg-[var(--pp-bg-canvas)] flex flex-col">
      <div className="w-full max-w-[430px] mx-auto px-4 safe-top safe-bottom flex-1 flex flex-col">
        {/* Merchant-only header (NO back-link to merchant landing) */}
        <header className="flex items-center justify-between min-h-[56px] py-2 mb-2">
          <span className="inline-flex items-center gap-2 text-[16px] font-semibold text-[var(--pp-ink-primary)] truncate">
            {(data as { branding?: { logoUrl?: string | null } } | null)?.branding?.logoUrl && (
              <img
                src={(data as { branding?: { logoUrl?: string | null } }).branding!.logoUrl!}
                alt={data?.checkout.displayName ?? 'Store logo'}
                className="w-7 h-7 rounded-lg object-cover shrink-0 border border-[#E2E8F0]"
              />
            )}
            <span className="truncate">{data ? `Pay ${data.checkout.displayName}` : 'PegPay Checkout'}</span>
          </span>
          {data?.checkout.mode === 'test' && (
            <span className="px-2.5 py-1 rounded-full text-[12px] font-semibold bg-[var(--pp-status-pending-bg)] text-[var(--pp-status-pending-ink)] shrink-0">
              Test
            </span>
          )}
        </header>

        <main id="main" tabIndex={-1} className="focus:outline-none flex-1 flex flex-col justify-between gap-5">
          {loading && <LoadingSkeleton variant="checkout" />}
          {!loading && error && (
            <ErrorState
              title="Checkout unavailable"
              message={error}
              reassurance="You were not charged. Contact the merchant if this link expired."
              onRetry={load}
              headingLevel={1}
              actions={
                <nav aria-label="Missing checkout options" className="mt-3 flex flex-wrap gap-2">
                  <a
                    href="/"
                    className="inline-flex items-center justify-center min-h-[44px] px-4 rounded-xl bg-white border border-[#FCA5A5] text-[#991B1B] text-[14px] font-semibold hover:bg-[#FEF2F2] transition"
                  >
                    Back to PegPay
                  </a>
                  <a
                    href="/support"
                    className="inline-flex items-center justify-center min-h-[44px] px-4 rounded-xl text-[#991B1B] text-[14px] font-semibold underline underline-offset-2 hover:bg-[#FEF2F2] transition"
                  >
                    Contact support
                  </a>
                </nav>
              }
            />
          )}
          {!loading && !error && data && (
            <>
              <div className="space-y-3">
                {/* Verified Merchant Trust Shield + Test Mode, merged into one compact strip */}
                <div
                  data-checkout-trust-strip
                  className={`rounded-xl border px-3 py-1.5 ${data.checkout.mode === 'test' ? 'bg-[#FEF3C7] border-[#F59E0B]/40' : 'bg-[#E6F4F4] border-[var(--pp-accent-teal)]/25'}`}
                >
                  <p className="text-[12px] leading-snug font-semibold text-[var(--pp-accent-teal)]">
                    Verified merchant · Official Pi Wallet checkout · Zero hidden fees
                  </p>
                  {data.checkout.mode === 'test' && (
                    <p className="text-[12px] leading-snug font-semibold text-[#92400E]">
                      Pi Sandbox Test Mode (Test-Pi on sandbox.minepi.com — no Mainnet Pi moves)
                    </p>
                  )}
                </div>

                {pendingSync && (
                  <div className="rounded-2xl bg-white border border-[#F59E0B]/50 p-4 space-y-2.5">
                    <p className="text-[14px] font-semibold text-[var(--pp-ink-primary)]">
                      Your Pi Wallet submitted this payment — confirmation is still syncing
                    </p>
                    <p className="text-[12px] text-[var(--pp-ink-secondary)] font-mono break-all">
                      Pi Tx ID: {pendingSync.txid}
                    </p>
                    <div className="flex gap-2">
                      <button
                        type="button"
                        disabled={retryingSync}
                        onClick={handleRetrySync}
                        className="flex-1 min-h-[44px] px-3 rounded-xl bg-[var(--pp-accent-teal)] text-white text-[14px] font-semibold disabled:opacity-60"
                      >
                        {retryingSync ? 'Checking...' : 'Retry confirmation'}
                      </button>
                      <a
                        href={`/receipt/${pendingSync.chargeId}`}
                        className="min-h-[44px] px-3 rounded-xl bg-white border border-[var(--pp-border-hairline)] text-[var(--pp-ink-primary)] text-[14px] font-semibold inline-flex items-center justify-center"
                      >
                        Receipt
                      </a>
                    </div>
                  </div>
                )}

                {/* PG-2 Price-First Hero with reserved min-height (zero layout shift on expiry swap) */}
                <section
                  data-checkout-price-hero
                  data-lock-phase={lockPhase}
                  className="min-h-[156px] flex flex-col justify-center"
                >
                  {refreshingQuote ? (
                    <div
                      data-refresh-shimmer
                      aria-busy="true"
                      aria-label="Refreshing Pi rate"
                      className="space-y-2.5 px-0.5 py-2"
                    >
                      <div className="h-9 w-44 rounded-xl skeleton-block" />
                      <div className="h-4 w-28 rounded skeleton-block" />
                      <div className="h-4 w-52 rounded skeleton-block" />
                      <div className="h-6 w-32 rounded-full skeleton-block" />
                    </div>
                  ) : refreshError ? (
                    <div
                      data-refresh-error
                      role="alert"
                      className="rounded-2xl bg-[#FEF2F2] border border-[#FCA5A5] p-4 space-y-2.5"
                    >
                      <p className="text-[14px] font-semibold text-[#DC2626]">{refreshError}</p>
                      <p className="text-[15px] font-medium text-[#475569] line-through tabular-nums">
                        {reconciled.total} Pi
                      </p>
                      <button
                        type="button"
                        onClick={() => void handleRefreshQuote()}
                        className="inline-flex items-center justify-center min-h-[44px] px-4 rounded-xl bg-white border border-[#FCA5A5] text-[#DC2626] text-[14px] font-semibold"
                      >
                        Try again
                      </button>
                    </div>
                  ) : lockPhase === 'expired' ? (
                    <div
                      data-expired-lock-card
                      role="status"
                      aria-live="polite"
                      className="rounded-2xl bg-[#FEF3C7] border border-[#D97706] p-4 space-y-2"
                    >
                      <p className="text-[14px] font-semibold text-[#92400E]">
                        This rate lock expired. Refresh to see the current Pi amount.
                      </p>
                      <p
                        data-expired-old-total
                        className="text-[22px] leading-tight font-bold text-[#475569] line-through tabular-nums"
                      >
                        {reconciled.total} Pi
                      </p>
                      <p className="text-[13px] text-[#475569]">
                        {data.checkout.title} · Sold by {data.checkout.displayName}
                      </p>
                      <button
                        type="button"
                        disabled={refreshingQuote}
                        onClick={() => void handleRefreshQuote()}
                        data-refresh-quote-cta
                        className="mt-1 w-full min-h-[48px] px-4 rounded-xl bg-[#0D6E6E] hover:bg-[#084C4E] disabled:opacity-60 text-white text-[16px] font-semibold"
                      >
                        {refreshingQuote ? 'Refreshing quote…' : 'Refresh quote'}
                      </button>
                    </div>
                  ) : (
                    <div className="space-y-1 px-0.5">
                      <p className="text-[32px] leading-[38px] font-bold tracking-tight text-[#14181F] tabular-nums">
                        {reconciled.total} Pi
                      </p>
                      <p className="text-[15px] font-semibold text-[#14181F] pt-1">
                        {data.checkout.title}
                      </p>
                      <p className="text-[13px] text-[#475569]">
                        Sold by {data.checkout.displayName} (@{data.checkout.payeeUsername})
                      </p>
                      {lockBadgeText && (
                        <div className="pt-1.5">
                          <span
                            data-lock-countdown
                            data-lock-phase={lockPhase}
                            aria-live="polite"
                            className={
                              'inline-flex items-center px-2.5 py-1 rounded-full text-[12px] font-semibold tabular-nums ' +
                              (lockPhase === 'warning'
                                ? 'bg-[#FEF3C7] text-[#92400E] border border-[#D97706]/40'
                                : 'bg-[#ECFDF5] text-[#0D6E6E]')
                            }
                          >
                            {lockBadgeText}
                          </span>
                        </div>
                      )}
                    </div>
                  )}
                </section>

                {/* 3-Step Live Progress Tracker */}
                <StepTracker3 step={progressStep} />

                {/* Warm Sand Itemized Summary */}
                <section className="rounded-2xl bg-[var(--pp-bg-warm)] border border-[#D6CFC4] p-4 space-y-3">
                  {refreshingQuote ? (
                    <div aria-busy="true" className="space-y-2.5">
                      <div className="h-5 w-full rounded skeleton-block" />
                      <div className="h-5 w-5/6 rounded skeleton-block" />
                      <div className="h-6 w-full rounded skeleton-block" />
                    </div>
                  ) : (
                    <>
                      <dl className="space-y-2 text-[14px]">
                        {isFixedPiTopUp ? (
                          <div className="flex justify-between gap-2 tabular-nums">
                            <dt className="text-[#475569]">Exact Pi shortfall top-up</dt>
                            <dd className="font-medium text-[#14181F]">{reconciled.total} Pi</dd>
                          </div>
                        ) : (
                          <>
                            <div className="flex justify-between gap-2 tabular-nums">
                              <dt className="text-[#475569]">Item price</dt>
                              <dd className="font-medium text-[#14181F]">{reconciled.base} Pi</dd>
                            </div>
                            <div className="flex justify-between gap-2 tabular-nums">
                              <dt className="text-[#475569]">
                                Price protection ({data.quotePreview.bufferPercent}%)
                              </dt>
                              <dd className="font-medium text-[#14181F]">+{reconciled.protection} Pi</dd>
                            </div>
                          </>
                        )}
                      </dl>

                      <div className="h-px bg-[#D6CFC4]" />

                      <div className="flex items-baseline justify-between gap-2 tabular-nums">
                        <span className="text-[15px] font-semibold text-[#14181F]">Total</span>
                        <span
                          className={
                            'text-[20px] font-bold ' +
                            (lockPhase === 'expired' ? 'text-[#475569] line-through' : 'text-[#14181F]')
                          }
                        >
                          {reconciled.total} Pi
                        </span>
                      </div>

                      <p className="text-[12px] text-[#475569] tabular-nums">
                        {isFixedPiTopUp
                          ? 'Fixed Pi top-up derived from your original payment. No extra buffer.'
                          : `${formatLivePiRateLine(data.quotePreview.source)} · includes 2% protection so the price stays valid while you pay`}
                      </p>
                    </>
                  )}
                </section>

                {/* PG-1: Exact-Amount Match Row directly under itemized card */}
                <ExactAmountRow piAmount={reconciled.total} disabled={refreshingQuote} expired={lockPhase === 'expired'} deadlineMs={() => copyDeadlineRef.current} onExpire={() => { setLockSeconds(0); setQuoteExpired(true); }} />

                {/* Plain-English Pi Wallet Reassurance */}
                <p className="text-[13px] text-[var(--pp-ink-secondary)] leading-relaxed px-0.5">
                  You&apos;re paying <strong className="text-[var(--pp-ink-primary)]">{data.checkout.displayName}</strong> directly in Pi. Confirm in your Pi Wallet. PegPay never asks for your passphrase.
                </p>
                <p data-biometrics-tip className="text-[13px] text-[#475569] leading-relaxed px-0.5">
                  Tip: Turn on Face ID or Fingerprint in Pi Wallet → Settings for one-tap approval without typing your passphrase.
                </p>

                {payError && (
                  <ErrorState
                    title="Payment did not complete"
                    message={payError}
                    reassurance="You were not charged."
                    onRetry={handlePay}
                  />
                )}

                {stepMsg && !payError && (
                  <div className="rounded-xl bg-white border border-[var(--pp-border-hairline)] px-4 py-3 text-[13px] text-[var(--pp-ink-primary)]">
                    {stepMsg}
                  </div>
                )}

                {/* Outside Pi Browser QR Sheet Trigger */}
                <div>
                  <button
                    type="button"
                    onClick={() => setQrSheetOpen(true)}
                    className="min-h-[44px] inline-flex items-center gap-2 text-[14px] font-semibold text-[var(--pp-accent-teal)]"
                  >
                    <QrIcon className="w-4 h-4" />
                    <span>Open in Pi Browser (QR)</span>
                  </button>
                </div>
              </div>

              {/* Thumb Zone: Quiet Cancel + Single Primary CTA (or PG-2 Refresh rate + Check status guard) */}
              <div className="pt-2 pb-2 space-y-2.5">
                {lockPhase === 'expired' ? (
                  <>
                    <button
                      type="button"
                      disabled={refreshingQuote}
                      onClick={() => void handleRefreshQuote()}
                      data-refresh-rate-cta
                      className="w-full min-h-[52px] px-4 py-3.5 rounded-2xl bg-[#0D6E6E] hover:bg-[#084C4E] disabled:opacity-60 text-white text-[16px] font-semibold shadow-sm transition"
                    >
                      {refreshingQuote ? 'Refreshing quote…' : 'Refresh quote'}
                    </button>
                    <div
                      data-already-approved-guard
                      className="rounded-2xl bg-[#FFFFFF] border border-[#D6CFC4] p-3.5 space-y-2"
                    >
                      <p className="text-[13px] text-[#475569] leading-snug">
                        If you already approved in Pi Wallet, don&apos;t pay again — check status
                      </p>
                      <button
                        type="button"
                        disabled={checkingStatus}
                        onClick={() => void handleCheckStatus()}
                        data-check-status-btn
                        className="w-full min-h-[44px] px-4 rounded-xl bg-[#FAF8F5] border border-[#D6CFC4] text-[14px] font-semibold text-[#0D6E6E]"
                      >
                        {checkingStatus ? 'Checking status…' : 'Check status'}
                      </button>
                      {statusCheckMsg && (
                        <p role="status" className="text-[12px] text-[#475569] leading-snug">
                          {statusCheckMsg}
                        </p>
                      )}
                    </div>
                  </>
                ) : (
                  <button
                    type="button"
                    disabled={paying || refreshingQuote}
                    onClick={handlePay}
                    data-pay-cta
                    className="w-full min-h-[52px] px-4 py-3.5 rounded-2xl bg-[#0D6E6E] hover:bg-[#084C4E] disabled:opacity-60 text-white text-[16px] font-semibold shadow-sm transition tabular-nums"
                  >
                    {paying ? 'Confirming in Pi Wallet…' : `Pay ${reconciled.total} Pi with Pi`}
                  </button>
                )}
                <button
                  type="button"
                  onClick={handleBuyerCancel}
                  className="block w-full text-center min-h-[44px] text-[15px] font-medium text-[#475569] hover:text-[#14181F]"
                >
                  Cancel
                </button>
              </div>
            </>
          )}
        </main>
      </div>

      {/* Outside Pi Browser QR Sheet */}
      <BottomSheet
        open={qrSheetOpen}
        onClose={() => setQrSheetOpen(false)}
        title="Open in Pi Browser"
        subtitle="Scan with your phone to confirm in Pi Wallet"
      >
        <div className="flex flex-col items-center gap-3 pb-2">
          <div className="bg-white p-3 rounded-2xl border border-[var(--pp-border-hairline)]">
            <QrCodeSvg value={window.location.href} size={188} label={`QR code to pay ${data?.checkout.displayName ?? 'merchant'}`} />
          </div>
          <p className="text-[13px] text-[var(--pp-ink-secondary)] text-center">
            Open Pi Browser and scan this code to pay directly from your Pi Wallet.
          </p>
        </div>
      </BottomSheet>

      <SuccessToast message={toast} />
    </div>
  );
};

export const PublicInvoicePage: React.FC<{ id: string }> = ({ id }) => {
  const [invPaying, setInvPaying] = useState(false);
  const [buyerCancelled, setBuyerCancelled] = useState(false);
  const handleBuyerCancel = () => { if (!buyerCancelBack()) setBuyerCancelled(true); };
  const [invStepMsg, setInvStepMsg] = useState<string | null>(null);
  const handlePayInvoice = async (invTitle: string) => {
    setInvPaying(true);
    setInvStepMsg('Locking live Pi quote for invoice...');
    try {
      const { quote, charge, clientToken } = await lockPublicInvoiceQuote(id);
      const piSdk = (window as unknown as { Pi?: { init: (o: { version: string }) => Promise<void>; createPayment: (p: unknown, c: unknown) => void } }).Pi;
      if (!piSdk) {
        setInvStepMsg(`Quote locked (${formatExactPi(quote.piAmount)} Pi). Open this invoice in the Pi Browser to confirm in your Pi Wallet.`);
        setInvPaying(false);
        return;
      }
      await ensureBuyerPiAuthenticated(false);
      piSdk.createPayment(
        { amount: quote.piAmount, memo: `Invoice: ${invTitle}`, metadata: { invoiceId: id, chargeId: charge.id } },
        {
          onReadyForServerApproval: async (paymentId: string) => {
            setInvStepMsg('Approving invoice payment...');
            try {
              await approvePublicInvoiceCharge(id, charge.id, { piPaymentId: paymentId, clientToken });
              setInvStepMsg('Approved! Confirming on Pi Network...');
            } catch (err) {
              setInvStepMsg(err instanceof Error ? err.message : 'Approval failed. You were not charged.');
              setInvPaying(false);
            }
          },
          onReadyForServerCompletion: async (paymentId: string, txid: string) => {
            setInvStepMsg('Confirming settlement...');
            try {
              const res = await completePublicInvoiceCharge(id, charge.id, { piPaymentId: paymentId, txid, clientToken });
              setInvStepMsg('Invoice paid!');
              setInvPaying(false);
              if (res.receiptUrl) window.location.href = res.receiptUrl;
            } catch (err) {
              setInvStepMsg(err instanceof Error ? err.message : 'Settlement verification failed.');
              setInvPaying(false);
            }
          },
          onCancel: () => { setInvStepMsg('Payment cancelled. You were not charged.'); setInvPaying(false); },
          onError: () => { setInvStepMsg('Payment did not go through. You were not charged.'); setInvPaying(false); },
        },
      );
    } catch (e) {
      setInvStepMsg(e instanceof Error ? e.message : 'Could not lock invoice quote.');
      setInvPaying(false);
    }
  };
  const [data, setData] = useState<PublicInvoiceData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [statusMsg] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setData(await getPublicInvoice(id));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Unable to load invoice.');
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    load();
  }, [load]);

  if (buyerCancelled) return <BuyerCancelled what="Invoice" />;
  return (
    <div className="min-h-screen bg-[#F8FAFC] flex flex-col">
      <div className="w-full max-w-[430px] mx-auto px-4 safe-top safe-bottom flex-1 flex flex-col">
        <header className="flex items-center justify-between py-3 mb-4">
          <a href="/" className="inline-flex items-center gap-1.5 min-h-[44px] text-[16px] font-semibold text-[#0F172A]">
            <ChevronLeftIcon className="w-5 h-5" />
            <span>{data ? `Pay ${data.invoice.merchantName}` : 'Pi Invoice'}</span>
          </a>
          {data && (
            <span className="px-2.5 py-1 rounded-full text-[12px] font-semibold bg-[#F5EFE6] text-[#0F6B70] capitalize">
              {data.invoice.interval.replace('_', ' ')}
            </span>
          )}
        </header>

        <main id="main" tabIndex={-1} className="focus:outline-none flex-1 flex flex-col justify-between gap-6">
          {loading && <LoadingSkeleton variant="checkout" />}
          {!loading && error && <ErrorState title="Invoice unavailable" message={error} onRetry={load} />}
          {!loading && !error && data && (
            <>
              <div className="space-y-4">
                <section className="rounded-2xl bg-[#F5EFE6] border border-[#E6DAC8] p-5 space-y-4">
                  <div>
                    <p className="text-[13px] font-medium text-[#475569]">
                      Billed to {data.invoice.customerHandle} · Due {new Date(data.invoice.dueDate).toLocaleDateString()}
                    </p>
                    <h1 className="text-[18px] font-semibold text-[#0F172A] mt-1">{data.invoice.title}</h1>
                    <p className="text-[14px] text-[#475569] mt-0.5">
                      From {data.invoice.merchantName} (@{data.invoice.payeeUsername})
                    </p>
                  </div>
                  <div className="h-px bg-[#E6DAC8]" />
                  <dl className="space-y-2 text-[14px]">
                    <div className="flex justify-between">
                      <dt className="text-[#475569]">Amount</dt>
                      <dd className="font-medium text-[#0F172A]">{formatExactPi(data.quotePreview.basePi)} Pi</dd>
                    </div>
                    <div className="flex justify-between">
                      <dt className="text-[#475569]">Price protection ({data.quotePreview.bufferPercent}%)</dt>
                      <dd className="font-medium text-[#0F172A]">+{exactPiDifference(data.quotePreview.totalPi, data.quotePreview.basePi)} Pi</dd>
                    </div>
                    <div className="flex justify-between">
                      <dt className="text-[#475569]">PegPay fee</dt>
                      <dd className="font-medium text-[#0F172A]">0%</dd>
                    </div>
                    <div className="flex justify-between">
                      <dt className="text-[#475569]">Status</dt>
                      <dd className="font-semibold capitalize text-[#0F172A]">{data.invoice.status}</dd>
                    </div>
                  </dl>
                  <div className="h-px bg-[#E6DAC8]" />
                  <div className="flex items-baseline justify-between">
                    <span className="text-[15px] font-semibold text-[#0F172A]">{data.invoice.status === 'paid' ? 'Total paid' : 'Total due'}</span>
                    <span className="text-[24px] font-bold text-[#0F172A]">{formatExactPi(data.quotePreview.totalPi)} Pi</span>
                  </div>
                  <p data-network-fee-helper className="text-[12px] leading-snug text-[#475569]">{PI_NETWORK_FEE_HELPER}</p>
                </section>

                <p className="text-[14px] text-[#475569] leading-relaxed px-1">
                  {data.invoice.status === 'paid' ? 'You sent' : <>You&apos;re sending</>} <strong className="text-[#0F172A]">{formatExactPi(data.quotePreview.totalPi)} Pi</strong> to{' '}
                  <strong className="text-[#0F172A]">{data.invoice.merchantName}</strong>{merchantSentenceEnd(data.invoice.merchantName)} {data.invoice.status === 'paid' ? 'This invoice is paid.' : <>You&apos;ll confirm it in your Pi Wallet.</>}
                </p>

                {(invStepMsg || statusMsg) && (
                  <div className="rounded-xl bg-white border border-[#E2E8F0] p-3.5 text-[14px] text-[#0F172A]">
                    {invStepMsg || statusMsg}
                  </div>
                )}
              </div>

              <div className="pt-4 pb-2 space-y-2">
                {data.invoice.status !== 'paid' && (
                  <button type="button" onClick={handleBuyerCancel} className="block w-full text-center min-h-[44px] leading-[44px] text-[15px] font-medium text-[#475569]">
                    Cancel
                  </button>
                )}
                {data.invoice.status === 'paid' && data.invoice.chargeId ? (
                  <a
                    href={`/receipt/${data.invoice.chargeId}`}
                    className="block w-full text-center min-h-[52px] leading-[52px] rounded-2xl bg-[#0F6B70] text-white text-[16px] font-semibold"
                  >
                    View receipt
                  </a>
                ) : (
                  <button
                    type="button"
                    disabled={invPaying}
                    onClick={() => handlePayInvoice(data.invoice.title)}
                    className="w-full min-h-[52px] px-4 py-3.5 rounded-2xl bg-[#0F6B70] hover:bg-[#0D5C63] text-white text-[16px] font-semibold transition"
                  >
                    Send {formatExactPi(data.quotePreview.totalPi)} Pi
                  </button>
                )}
              </div>
            </>
          )}
        </main>
      </div>
    </div>
  );
};

// ── Public Shareable Customer Receipt (/receipt/:id) ─────────────────────────

export const PublicReceiptPage: React.FC<{ id: string }> = ({ id }) => {
  const [data, setData] = useState<PublicReceiptData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setData(await getPublicReceipt(id));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Unable to load receipt.');
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    load();
  }, [load]);

  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(window.location.href);
      setToast('Receipt link copied');
      setTimeout(() => setToast(null), 2600);
    } catch {
      // ignore
    }
  };

  return (
    <div className="min-h-screen bg-[#F8FAFC] flex flex-col">
      <div className="w-full max-w-[430px] mx-auto px-4 safe-top safe-bottom flex-1 flex flex-col">
        <header className="flex items-center justify-between py-3 mb-4">
          <a href="/" className="inline-flex items-center gap-1.5 min-h-[44px] text-[16px] font-semibold text-[#0F172A]">
            <ChevronLeftIcon className="w-5 h-5" />
            <span>Payment receipt</span>
          </a>
          <ReceiptIcon className="w-5 h-5 text-[#0F6B70]" />
        </header>

        <main id="main" tabIndex={-1} className="focus:outline-none flex-1 space-y-4">
          {loading && (
            <div className="space-y-4">
              <LoadingSkeleton variant="checkout" />
              <PaymentTimeline state="loading" />
            </div>
          )}
          {!loading && error && <ErrorState
            title="Receipt not found"
            message={error}
            reassurance="You were not charged."
            onRetry={load}
            headingLevel={1}
              actions={
                <nav aria-label="Missing receipt options" className="mt-3 flex flex-wrap gap-2">
                  <a
                    href="/"
                    className="inline-flex items-center justify-center min-h-[44px] px-4 rounded-xl bg-white border border-[#FCA5A5] text-[#991B1B] text-[14px] font-semibold hover:bg-[#FEF2F2] transition"
                  >
                    Back to PegPay
                  </a>
                  <a
                    href="/support"
                    className="inline-flex items-center justify-center min-h-[44px] px-4 rounded-xl text-[#991B1B] text-[14px] font-semibold underline underline-offset-2 hover:bg-[#FEF2F2] transition"
                  >
                    Contact support
                  </a>
                </nav>
              }
          />}
          {!loading && !error && data && (
            <>
              <section className="rounded-2xl bg-[#F5EFE6] border border-[#E6DAC8] p-5 space-y-4">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <p className="text-[13px] text-[#475569]">{data.receipt.merchantName}</p>
                    <h1 className="text-[22px] font-bold text-[#0F172A] mt-0.5">
                      {formatExactPi(data.receipt.piAmountPaid ?? data.receipt.piAmountQuoted)} Pi
                    </h1>
                    <p className="text-[13px] text-[#475569]">Pi payment</p>
                  </div>
                  {data.receipt.status === 'completed' ? (
                    <span className="inline-flex items-center gap-1 px-3 py-1 rounded-full text-[12px] font-semibold bg-[#ECFDF5] border border-[#10B981]/30 text-[#047857]">
                      <CheckIcon className="w-3.5 h-3.5" />
                      Confirmed
                    </span>
                  ) : data.receipt.status === 'pending' || data.receipt.status === 'approved' ? (
                    <span className="inline-flex items-center gap-1 px-3 py-1 rounded-full text-[12px] font-semibold bg-[#FEF3C7] border border-[#F59E0B]/40 text-[#92400E]">
                      Pending
                    </span>
                  ) : data.receipt.status === 'expired' ? (
                    <span className="inline-flex items-center gap-1 px-3 py-1 rounded-full text-[12px] font-semibold bg-[#F1F5F9] border border-[#CBD5E1] text-[#475569]">
                      Expired
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 px-3 py-1 rounded-full text-[12px] font-semibold bg-[#FEE2E2] border border-[#EF4444]/30 text-[#B91C1C] capitalize">
                      {data.receipt.status.replace('_', ' ')}
                    </span>
                  )}
                </div>

                <div className="h-px bg-[#E6DAC8]" />

                <dl className="space-y-2 text-[14px]">
                  <div className="flex justify-between gap-2">
                    <dt className="text-[#475569]">Item</dt>
                    <dd className="font-medium text-[#0F172A] text-right">{(data.receipt as { itemTitle?: string }).itemTitle || data.receipt.productRef}</dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt className="text-[#475569]">Customer</dt>
                    <dd className="font-medium text-[#0F172A] text-right">{data.receipt.customerHandle}</dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt className="text-[#475569]">Rate locked</dt>
                    <dd className="font-medium text-[#0F172A]">Pi rate recorded at checkout</dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt className="text-[#475569]">Entitlement</dt>
                    <dd className="font-medium text-[#0F172A]">
                      {data.receipt.entitlementGranted ? 'Active' : 'Revoked / Inactive'}
                    </dd>
                  </div>
                  {data.receipt.piAmountPaid !== null && (() => {
                    const match = comparePaymentStroops(data.receipt.piAmountQuoted, data.receipt.piAmountPaid);
                    const cls =
                      match.status === 'matched'
                        ? 'bg-[#ECFDF5] text-[#0D6E6E]'
                        : 'bg-[#FEF3C7] text-[#92400E]';
                    return (
                      <div className="flex justify-between items-center gap-2">
                        <dt className="text-[#475569]">Amount match</dt>
                        <dd>
                          <span
                            data-receipt-match-verdict={match.status}
                            className={`inline-block px-2.5 py-0.5 rounded-full text-[12px] font-semibold tabular-nums ${cls}`}
                          >
                            {match.label}
                          </span>
                        </dd>
                      </div>
                    );
                  })()}
                  <div className="flex justify-between gap-2">
                    <dt className="text-[#475569]">Date</dt>
                    <dd className="font-medium text-[#0F172A]">{new Date(data.receipt.createdAt).toLocaleString()}</dd>
                  </div>
                </dl>
              </section>

              <PaymentTimeline
                state="populated"
                status={data.receipt.status}
                createdAt={data.receipt.createdAt}
                completedAt={data.receipt.completedAt}
              />

              {data.receipt.refunds.length > 0 && (
                <section className="bg-white border border-[#E2E8F0] rounded-2xl p-4 space-y-3">
                  <h2 className="text-[15px] font-semibold text-[#0F172A]">Refund history</h2>
                  {data.receipt.refunds.map((rf) => (
                    <div key={rf.id} className="border-t border-[#F1F5F9] pt-3 first:border-0 first:pt-0 space-y-1">
                      <div className="flex justify-between text-[14px]">
                        <span className="font-semibold text-[#0F172A]">
                          -{formatExactPi(rf.piAmount)} Pi
                        </span>
                        <span className="text-[12px] font-medium px-2 py-0.5 rounded-full bg-[#FEF3C7] text-[#92400E] capitalize">
                          {rf.status}
                        </span>
                      </div>
                      <p className="text-[12px] text-[#475569]">{rf.payoutNote}</p>
                      {rf.reason && <p className="text-[13px] text-[#475569]">Reason: {rf.reason}</p>}
                    </div>
                  ))}
                </section>
              )}

              <ReceiptPass id={id} completed={data.receipt.status === 'completed'} />

              <div className="space-y-2.5">
                <button
                  type="button"
                  onClick={copyLink}
                  className="w-full min-h-[52px] px-4 py-3 rounded-2xl bg-[#0F6B70] hover:bg-[#0D5C63] text-white text-[15px] font-semibold inline-flex items-center justify-center gap-2 transition"
                >
                  <ShareIcon className="w-4 h-4" />
                  Share receipt
                </button>
                {(data.receipt as { branding?: { thankYou?: string | null } }).branding?.thankYou && (
                  <div className="rounded-2xl bg-[#F5EFE6] border border-[#E6DAC8] px-4 py-3 text-[13px] text-[#0F172A]">
                    {(data.receipt as { branding?: { thankYou?: string | null } }).branding!.thankYou}
                  </div>
                )}
                <div className="grid grid-cols-2 gap-2.5">
                  <button
                    type="button"
                    onClick={() => {
                      const text = [
                        'PegPay Payment Receipt',
                        `Status: ${data.receipt.status}`,
                        `Merchant: ${data.receipt.merchantName}`,
                        `Item: ${(data.receipt as { itemTitle?: string }).itemTitle || data.receipt.productRef}`,
                        `Amount: ${formatExactPi(data.receipt.piAmountPaid ?? data.receipt.piAmountQuoted)} Pi`,
                        `Receipt ID: ${data.receipt.id}`,
                      ].join('\n');
                      const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
                      const url = URL.createObjectURL(blob);
                      const a = document.createElement('a');
                      a.href = url;
                      a.download = `pegpay-receipt-${data.receipt.id.slice(0, 8)}.txt`;
                      a.click();
                      URL.revokeObjectURL(url);
                      setToast('Proof downloaded');
                      setTimeout(() => setToast(null), 2600);
                    }}
                    className="min-h-[48px] px-3 rounded-xl bg-white border border-[#E2E8F0] text-[#0F172A] text-[14px] font-semibold inline-flex items-center justify-center"
                  >
                    Download proof
                  </button>
                  <a
                    href="/"
                    className="min-h-[48px] px-3 rounded-xl bg-white border border-[#E2E8F0] text-[#0F172A] text-[14px] font-semibold inline-flex items-center justify-center"
                  >
                    Return to store
                  </a>
                </div>
                <div className="text-center pt-1">
                  <a
                    href={`/support?category=payment_issue&chargeId=${encodeURIComponent(data.receipt.id)}`}
                    className="inline-flex items-center min-h-[44px] px-2 text-[13px] font-medium text-[#0F6B70]"
                  >
                    Need help with this payment?
                  </a>
                </div>
              </div>
            </>
          )}
        </main>
      </div>
      <SuccessToast message={toast} />
    </div>
  );
};


// ── Public POS Customer Payment Screen (/pay/pos/:id) ────────────────────────

export const PublicPosPage: React.FC<{ id: string }> = ({ id }) => {
  const [pos, setPos] = useState<Awaited<ReturnType<typeof getPublicPos>>['pos'] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [paying, setPaying] = useState(false);
  const [stepMsg, setStepMsg] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [buyerCancelled, setBuyerCancelled] = useState(false);
  const handleBuyerCancel = () => { if (!buyerCancelBack()) setBuyerCancelled(true); };
  // Wall-clock time used for the expiry check, refreshed by the expiry timer and when the page becomes visible.
  const [nowMs, setNowMs] = useState(() => Date.now());

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await getPublicPos(id);
      setPos(res.pos);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Unable to load POS payment details.');
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    load();
  }, [load]);

  // Re-render when the quote deadline passes, even if the page just sits open.
  useEffect(() => {
    if (!pos || !(pos.expiresAt > 0) || pos.status === 'completed') return;
    const check = () => setNowMs(Date.now());
    const remaining = pos.expiresAt - Date.now();
    const timer = remaining > 0 ? window.setTimeout(check, Math.min(remaining + 50, 2_147_483_647)) : null;
    const onVisible = () => {
      if (document.visibilityState === 'visible') check();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('pageshow', check);
    window.addEventListener('focus', check);
    return () => {
      if (timer !== null) window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('pageshow', check);
      window.removeEventListener('focus', check);
    };
  }, [pos, nowMs]);

  const isPosExpired = (p: NonNullable<typeof pos>, at: number) =>
    p.status !== 'completed' && (p.status === 'expired' || (p.expiresAt > 0 && p.expiresAt <= at));

  const handlePayPos = async () => {
    if (!pos) return;
    if (isPosExpired(pos, Date.now())) {
      setNowMs(Date.now());
      return;
    }
    setPaying(true);
    setStepMsg('Opening Pi Wallet...');
    try {
      const piSdk = (window as unknown as { Pi?: { init: (o: { version: string }) => Promise<void>; createPayment: (p: unknown, c: unknown) => void } }).Pi;
      if (!piSdk) {
        setStepMsg(`Open this page in the Pi Browser to pay ${formatExactPi(pos.piAmount)} Pi to ${pos.merchantName}.`);
        setPaying(false);
        return;
      }
      await ensureBuyerPiAuthenticated(false);
      // Background tabs throttle timers: re-check the wall clock right before the wallet is asked to pay.
      if (isPosExpired(pos, Date.now())) {
        setNowMs(Date.now());
        setStepMsg(null);
        setPaying(false);
        return;
      }
      piSdk.createPayment(
        {
          amount: pos.piAmount,
          memo: pos.note || `POS Payment — ${pos.merchantName}`,
          metadata: { posId: pos.id, chargeId: pos.chargeId },
        },
        {
          onReadyForServerApproval: async (paymentId: string) => {
            setStepMsg('Approving payment with merchant...');
            try {
              await approvePublicSdkCharge(pos.chargeId, { piPaymentId: paymentId, clientToken: pos.clientToken ?? '' });
              setStepMsg('Approved! Confirming on Pi Network...');
            } catch (err) {
              setStepMsg(err instanceof Error ? err.message : 'Approval failed. You were not charged.');
              setPaying(false);
            }
          },
          onReadyForServerCompletion: async (paymentId: string, txid: string) => {
            setStepMsg('Finalizing receipt...');
            try {
              const res = await completePublicSdkCharge(pos.chargeId, { piPaymentId: paymentId, txid, clientToken: pos.clientToken ?? '' });
              setToast('Payment confirmed');
              setPaying(false);
              if (res.receiptUrl) window.location.href = res.receiptUrl;
              else await load();
            } catch (err) {
              setStepMsg(err instanceof Error ? err.message : 'Completion verification failed.');
              setPaying(false);
            }
          },
          onCancel: () => {
            setStepMsg('Payment cancelled. You were not charged.');
            setPaying(false);
          },
          onError: () => {
            setStepMsg('Payment did not go through. You were not charged.');
            setPaying(false);
          },
        },
      );
    } catch (e) {
      setStepMsg(e instanceof Error ? e.message : 'Unable to start payment.');
      setPaying(false);
    }
  };

  // Use the later of the tracked clock and the wall clock so a throttled timer never leaves a stale "not expired".
  const posExpired = Boolean(pos && isPosExpired(pos, Math.max(nowMs, Date.now())));
  const posBreakdown = pos?.quotePreview;

  if (buyerCancelled) return <BuyerCancelled what="Payment" />;
  return (
    <div className="min-h-screen bg-[#F8FAFC] flex flex-col">
      <div className="w-full max-w-[430px] mx-auto px-4 safe-top safe-bottom py-6 flex-1 flex flex-col justify-between">
        <header className="flex items-center justify-between mb-4">
          <span className="text-[15px] font-bold text-[#0F172A]">PegPay POS Pay</span>
          <span className="text-[12px] font-medium text-[#475569]">Pi Wallet Checkout</span>
        </header>

        <main id="main" tabIndex={-1} className="focus:outline-none space-y-4 my-auto">
          {loading ? (
            <LoadingSkeleton variant="list" />
          ) : error || !pos ? (
            <ErrorState title="Payment unavailable" message={error ?? 'POS payment not found.'} onRetry={load} />
          ) : (
            <section className="rounded-2xl bg-[#F5EFE6] border border-[#E6DAC8] p-5 space-y-4">
              <div className="space-y-1">
                <p className="text-[12px] font-semibold uppercase tracking-wider text-[#475569]">{pos.merchantName}</p>
                <p className="text-[28px] font-bold text-[#0F172A]">{formatExactPi(pos.piAmount)} Pi</p>
                {pos.note && <p className="text-[13px] text-[#475569]">{pos.note}</p>}
              </div>
              {posBreakdown && (
                <>
                  <div className="h-px bg-[#E6DAC8]" />
                  {/* Same itemized breakdown as /pay: exact stored Pi, trailing zeros trimmed, never rounded. */}
                  <dl className="space-y-2 text-[14px]" data-pos-breakdown>
                    <div className="flex justify-between gap-2 tabular-nums">
                      <dt className="text-[#475569]">Item price</dt>
                      <dd className="font-medium text-[#0F172A]">{formatExactPi(posBreakdown.basePi)} Pi</dd>
                    </div>
                    <div className="flex justify-between gap-2 tabular-nums">
                      <dt className="text-[#475569]">Price protection ({posBreakdown.bufferPercent}%)</dt>
                      <dd className="font-medium text-[#0F172A]">+{exactPiDifference(pos.piAmount, posBreakdown.basePi)} Pi</dd>
                    </div>
                  </dl>
                  <div className="flex items-baseline justify-between gap-2 tabular-nums">
                    <span className="text-[15px] font-semibold text-[#0F172A]">Total</span>
                    <span className="text-[20px] font-bold text-[#0F172A]">{formatExactPi(pos.piAmount)} Pi</span>
                  </div>
                </>
              )}
              <div className="h-px bg-[#E6DAC8]" />
              <div className="flex items-center justify-between text-[13px]">
                <span className="text-[#475569]">Status</span>
                <span className="font-semibold text-[#0F172A] capitalize" data-pos-status>{posExpired ? 'Expired' : pos.status}</span>
              </div>
              <div className="flex items-center justify-between text-[13px]">
                <span className="text-[#475569]">Quoted rate</span>
                <span className="font-semibold text-[#0F172A]">Pi rate at checkout</span>
              </div>
              {stepMsg && <p className="text-[13px] text-[#0F6B70] font-medium">{stepMsg}</p>}
              {pos.status === 'completed' ? (
                <a
                  href={`/receipt/${pos.chargeId}`}
                  className="block w-full min-h-[48px] leading-[48px] text-center rounded-xl bg-[#047857] text-white font-semibold text-[15px]"
                >
                  Paid ✓ — View Receipt
                </a>
              ) : posExpired ? (
                <div className="space-y-2" data-pos-expired>
                  <button
                    type="button"
                    disabled
                    data-pos-pay-cta
                    className="w-full min-h-[52px] rounded-2xl bg-[#0F6B70] disabled:opacity-60 text-white text-[16px] font-semibold shadow-sm"
                  >
                    Pay {formatExactPi(pos.piAmount)} Pi with Pi Wallet
                  </button>
                  <button
                    type="button"
                    onClick={() => void load()}
                    data-refresh-quote-cta
                    className="w-full min-h-[48px] px-4 rounded-xl bg-white border border-[#D97706] text-[#92400E] text-[16px] font-semibold"
                  >
                    Refresh quote
                  </button>
                  <p className="text-[13px] text-[#475569] text-center">This quote expired. Ask the merchant for a new payment QR.</p>
                </div>
              ) : (
                <button
                  type="button"
                  disabled={paying}
                  onClick={handlePayPos}
                  data-pos-pay-cta
                  className="w-full min-h-[52px] rounded-2xl bg-[#0F6B70] hover:bg-[#0D5C63] disabled:opacity-60 text-white text-[16px] font-semibold shadow-sm"
                >
                  {paying ? 'Processing...' : `Pay ${formatExactPi(pos.piAmount)} Pi with Pi Wallet`}
                </button>
              )}
              {posBreakdown && (
                <ExactAmountRow piAmount={formatExactPi(pos.piAmount)} expired={posExpired} deadlineMs={pos.expiresAt > 0 ? pos.expiresAt : undefined} />
              )}
              {pos.status !== 'completed' && (
                <button
                  type="button"
                  onClick={handleBuyerCancel}
                  data-pos-cancel
                  className="block w-full text-center min-h-[44px] text-[15px] font-medium text-[#475569] hover:text-[#14181F]"
                >
                  Cancel
                </button>
              )}
              <p className="text-[12px] text-[#475569] text-center">
                Verified server-side against Pi Network. Your passphrase is never requested.
              </p>
            </section>
          )}
        </main>
        <SuccessToast message={toast} />
      </div>
    </div>
  );
};
