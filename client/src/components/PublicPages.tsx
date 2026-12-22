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
  type PublicCheckoutData,
  type PublicInvoiceData,
  type PublicReceiptData,
} from '../api';
import { BagIcon, CheckIcon, ChevronLeftIcon, CopyIcon, ReceiptIcon } from './Icons';
import { ErrorState, LoadingSkeleton, SuccessToast } from './States';
import { QrCodeSvg } from './QrCode';
import { ensurePiPaymentsScope } from '../utils/piPayments';

function fmtPi(n: number): string {
  return n >= 100 ? n.toFixed(2) : n >= 1 ? n.toFixed(4).replace(/\.?0+$/, '') : n.toFixed(6).replace(/\.?0+$/, '');
}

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
  <div className="min-h-screen bg-[#F8FAFC] flex items-center justify-center px-4">
    <div className="w-full max-w-[430px] rounded-2xl bg-white border border-[#E2E8F0] p-6 text-center space-y-3">
      <h1 className="text-[20px] font-bold text-[#0F172A]">{what} cancelled</h1>
      <p className="text-[14px] text-[#475569]">You were not charged and no Pi was sent. You can close this page, or reopen the {what.toLowerCase()} link from the merchant to pay later.</p>
    </div>
  </div>
);

export const PublicCheckoutPage: React.FC<{ slug: string }> = ({ slug }) => {
  const [data, setData] = useState<PublicCheckoutData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [paying, setPaying] = useState(false);
  const [stepMsg, setStepMsg] = useState<string | null>(null);
  const [showQr, setShowQr] = useState(false);
  const [buyerCancelled, setBuyerCancelled] = useState(false);
  const handleBuyerCancel = () => { if (!buyerCancelBack()) setBuyerCancelled(true); };
  const [toast, setToast] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await getPublicCheckout(slug);
      setData(res);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Unable to load checkout details.');
    } finally {
      setLoading(false);
    }
  }, [slug]);

  useEffect(() => {
    load();
  }, [load]);

  const handlePay = async () => {
    if (!data) return;
    setPaying(true);
    setStepMsg('Locking live Pi quote...');
    try {
      const { quote, charge, clientToken } = await lockPublicCheckoutQuote(slug);
      const piSdk = (window as unknown as { Pi?: { init: (o: { version: string }) => Promise<void>; createPayment: (p: unknown, c: unknown) => void } }).Pi;
      if (!piSdk) {
        setStepMsg(`Quote locked (${fmtPi(quote.piAmount)} Pi). Open this link in the Pi Browser to confirm in your Pi Wallet.`);
        setToast('Quote locked for Pi Wallet');
        setTimeout(() => setToast(null), 3200);
        setPaying(false);
        return;
      }
      setStepMsg('Confirming in your Pi Wallet...');
      await piSdk.init({ version: '2.0' });
      await ensurePiPaymentsScope();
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
              setStepMsg('Approved! Waiting for Pi blockchain settlement...');
            } catch (err) {
              setStepMsg(err instanceof Error ? err.message : 'Server approval failed. You were not charged.');
              setPaying(false);
            }
          },
          onReadyForServerCompletion: async (paymentId: string, txid: string) => {
            setStepMsg('Verifying settlement on Pi Network...');
            try {
              const res = await completePublicCheckoutCharge(slug, charge.id, { piPaymentId: paymentId, txid, clientToken });
              setStepMsg('Payment confirmed! Opening receipt...');
              setToast('Payment confirmed');
              setPaying(false);
              if (res.receiptUrl) window.location.href = res.receiptUrl;
            } catch (err) {
              setStepMsg(err instanceof Error ? err.message : 'Settlement verification failed.');
              setPaying(false);
            }
          },
          onCancel: () => {
            setStepMsg('Payment cancelled. You were not charged.');
            setPaying(false);
          },
          onError: () => {
            setStepMsg('Payment did not go through. You were not charged. Try again.');
            setPaying(false);
          },
        },
      );
    } catch (e) {
      setStepMsg(e instanceof Error ? e.message : 'Could not lock quote. You were not charged.');
      setPaying(false);
    }
  };

  if (buyerCancelled) return <BuyerCancelled what="Checkout" />;
  return (
    <div className="min-h-screen bg-[#F8FAFC] flex flex-col">
      <div className="w-full max-w-[430px] mx-auto px-4 safe-top safe-bottom flex-1 flex flex-col">
        {/* Top bar */}
        <header className="flex items-center justify-between py-3 mb-4">
          <a
            href="/"
            className="inline-flex items-center gap-1.5 min-h-[44px] text-[16px] font-semibold text-[#0F172A] hover:text-[#0F6B70]"
          >
            <ChevronLeftIcon className="w-5 h-5" />
            <span className="truncate max-w-[260px]">
              {data ? `Pay ${data.checkout.displayName}` : 'Pi Checkout'}
            </span>
          </a>
          {data?.checkout.mode === 'test' && (
            <span className="px-2.5 py-1 rounded-full text-[12px] font-semibold bg-[#FEF3C7] text-[#92400E]">
              Test
            </span>
          )}
        </header>

        <main className="flex-1 flex flex-col justify-between gap-6">
          {loading && <LoadingSkeleton variant="checkout" />}
          {!loading && error && <ErrorState title="Checkout unavailable" message={error} onRetry={load} />}
          {!loading && !error && data && (
            <>
              <div className="space-y-4">
                {/* Warm sand itemized summary card */}
                <section className="rounded-2xl bg-[#F5EFE6] border border-[#E6DAC8] p-5 space-y-4">
                  <div className="flex items-start gap-3">
                    <div
                      className="w-12 h-12 rounded-xl flex items-center justify-center text-white shrink-0"
                      style={{ backgroundColor: data.checkout.brandColor || '#0F6B70' }}
                    >
                      <BagIcon className="w-6 h-6" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <h1 className="text-[18px] font-semibold text-[#0F172A] leading-snug">
                        {data.checkout.title}
                      </h1>
                      <p className="text-[14px] text-[#475569] mt-0.5">
                        Sold by {data.checkout.displayName} (@{data.checkout.payeeUsername})
                      </p>
                      {data.checkout.description && (
                        <p className="text-[13px] text-[#64748B] mt-1.5 leading-relaxed">
                          {data.checkout.description}
                        </p>
                      )}
                    </div>
                  </div>

                  <div className="h-px bg-[#E6DAC8]" />

                  {/* Itemized breakdown up front */}
                  <dl className="space-y-2 text-[14px]">
                    <div className="flex justify-between gap-2">
                      <dt className="text-[#475569]">Item price (${data.checkout.usdAmount.toFixed(2)} USD)</dt>
                      <dd className="font-medium text-[#0F172A]">{fmtPi(data.quotePreview.basePi)} Pi</dd>
                    </div>
                    <div className="flex justify-between gap-2">
                      <dt className="text-[#475569]">Quote buffer ({data.quotePreview.bufferPercent}%)</dt>
                      <dd className="font-medium text-[#0F172A]">+{fmtPi(data.quotePreview.bufferPi)} Pi</dd>
                    </div>
                    <div className="flex justify-between gap-2">
                      <dt className="text-[#475569]">Pi Network fee (est.)</dt>
                      <dd className="font-medium text-[#0F172A]">{data.quotePreview.networkFeePi} Pi</dd>
                    </div>
                  </dl>

                  <div className="h-px bg-[#E6DAC8]" />

                  <div className="flex items-baseline justify-between gap-2">
                    <span className="text-[15px] font-semibold text-[#0F172A]">Total</span>
                    <div className="text-right">
                      <p className="text-[24px] font-bold text-[#0F172A] tracking-tight">
                        {fmtPi(data.quotePreview.totalPi)} Pi
                      </p>
                      <p className="text-[12px] text-[#64748B]">
                        1 Pi = ${data.quotePreview.piUsdRate.toFixed(4)} ({data.quotePreview.source})
                      </p>
                    </div>
                  </div>
                </section>

                {/* Plain-English Pi Wallet reassurance */}
                <p className="text-[14px] text-[#475569] leading-relaxed px-1">
                  You&apos;re sending <strong className="text-[#0F172A]">{fmtPi(data.quotePreview.totalPi)} Pi</strong> to{' '}
                  <strong className="text-[#0F172A]">{data.checkout.displayName}</strong>. You&apos;ll confirm it in your Pi Wallet.
                  PegPay never asks for your wallet passphrase.
                </p>

                {stepMsg && (
                  <div className="rounded-xl bg-white border border-[#E2E8F0] p-3.5 text-[14px] text-[#0F172A]">
                    {stepMsg}
                  </div>
                )}

                {/* Optional inline QR code */}
                <div className="pt-1">
                  <button
                    type="button"
                    onClick={() => setShowQr((v) => !v)}
                    className="text-[14px] font-medium text-[#0F6B70] min-h-[44px] inline-flex items-center"
                  >
                    {showQr ? 'Hide QR code' : 'Show QR code for Pi Browser'}
                  </button>
                  {showQr && (
                    <div className="mt-2 bg-white border border-[#E2E8F0] rounded-2xl p-4 flex flex-col items-center gap-2">
                      <QrCodeSvg value={window.location.href} size={176} label={`QR code to pay ${data.checkout.displayName}`} />
                      <p className="text-[12px] text-[#64748B]">Scan inside the Pi Browser to pay</p>
                    </div>
                  )}
                </div>
              </div>

              {/* Bottom thumb zone: quiet Cancel + ONE deep-teal primary CTA */}
              <div className="pt-4 pb-2 space-y-2">
                <button
                  type="button"
                  onClick={handleBuyerCancel}
                  className="block w-full text-center min-h-[44px] leading-[44px] text-[15px] font-medium text-[#475569] hover:text-[#0F172A]"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={paying}
                  onClick={handlePay}
                  className="w-full min-h-[52px] px-4 py-3.5 rounded-2xl bg-[#0F6B70] hover:bg-[#0D5C63] disabled:opacity-60 text-white text-[16px] font-semibold shadow-sm transition"
                >
                  {paying ? 'Confirming in Pi Wallet...' : `Send ${fmtPi(data.quotePreview.totalPi)} Pi`}
                </button>
              </div>
            </>
          )}
        </main>
      </div>
      <SuccessToast message={toast} />
    </div>
  );
};

// ── Public Invoice / Recurring Billing Page (/invoice/:id) ───────────────────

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
        setInvStepMsg(`Quote locked (${fmtPi(quote.piAmount)} Pi). Open this invoice in the Pi Browser to confirm in your Pi Wallet.`);
        setInvPaying(false);
        return;
      }
      await piSdk.init({ version: '2.0' });
      await ensurePiPaymentsScope();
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

        <main className="flex-1 flex flex-col justify-between gap-6">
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
                      <dt className="text-[#475569]">Amount (${data.invoice.usdAmount.toFixed(2)} USD)</dt>
                      <dd className="font-medium text-[#0F172A]">{fmtPi(data.quotePreview.basePi)} Pi</dd>
                    </div>
                    <div className="flex justify-between">
                      <dt className="text-[#475569]">Quote buffer ({data.quotePreview.bufferPercent}%)</dt>
                      <dd className="font-medium text-[#0F172A]">+{fmtPi(data.quotePreview.bufferPi)} Pi</dd>
                    </div>
                    <div className="flex justify-between">
                      <dt className="text-[#475569]">Status</dt>
                      <dd className="font-semibold capitalize text-[#0F172A]">{data.invoice.status}</dd>
                    </div>
                  </dl>
                  <div className="h-px bg-[#E6DAC8]" />
                  <div className="flex items-baseline justify-between">
                    <span className="text-[15px] font-semibold text-[#0F172A]">Total due</span>
                    <span className="text-[24px] font-bold text-[#0F172A]">{fmtPi(data.quotePreview.totalPi)} Pi</span>
                  </div>
                </section>

                <p className="text-[14px] text-[#475569] leading-relaxed px-1">
                  You&apos;re sending <strong className="text-[#0F172A]">{fmtPi(data.quotePreview.totalPi)} Pi</strong> to{' '}
                  <strong className="text-[#0F172A]">{data.invoice.merchantName}</strong>. You&apos;ll confirm it in your Pi Wallet.
                </p>

                {(invStepMsg || statusMsg) && (
                  <div className="rounded-xl bg-white border border-[#E2E8F0] p-3.5 text-[14px] text-[#0F172A]">
                    {invStepMsg || statusMsg}
                  </div>
                )}
              </div>

              <div className="pt-4 pb-2 space-y-2">
                <button type="button" onClick={handleBuyerCancel} className="block w-full text-center min-h-[44px] leading-[44px] text-[15px] font-medium text-[#475569]">
                  Cancel
                </button>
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
                    Send {fmtPi(data.quotePreview.totalPi)} Pi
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

        <main className="flex-1 space-y-4">
          {loading && <LoadingSkeleton variant="checkout" />}
          {!loading && error && <ErrorState title="Receipt not found" message={error} onRetry={load} />}
          {!loading && !error && data && (
            <>
              <section className="rounded-2xl bg-[#F5EFE6] border border-[#E6DAC8] p-5 space-y-4">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <p className="text-[13px] text-[#475569]">{data.receipt.merchantName}</p>
                    <h1 className="text-[22px] font-bold text-[#0F172A] mt-0.5">
                      {fmtPi(data.receipt.piAmountPaid ?? data.receipt.piAmountQuoted)} Pi
                    </h1>
                    <p className="text-[13px] text-[#475569]">${data.receipt.usdAmount.toFixed(2)} USD pegged</p>
                  </div>
                  <span className="inline-flex items-center gap-1 px-3 py-1 rounded-full text-[12px] font-semibold bg-white border border-[#E6DAC8] text-[#0F6B70] capitalize">
                    <CheckIcon className="w-3.5 h-3.5" />
                    {data.receipt.status.replace('_', ' ')}
                  </span>
                </div>

                <div className="h-px bg-[#E6DAC8]" />

                <dl className="space-y-2 text-[14px]">
                  <div className="flex justify-between gap-2">
                    <dt className="text-[#475569]">Item</dt>
                    <dd className="font-medium text-[#0F172A] text-right">{data.receipt.productRef}</dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt className="text-[#475569]">Customer</dt>
                    <dd className="font-medium text-[#0F172A] text-right">{data.receipt.customerHandle}</dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt className="text-[#475569]">Rate locked</dt>
                    <dd className="font-medium text-[#0F172A]">1 Pi = ${data.receipt.piUsdRate.toFixed(4)}</dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt className="text-[#475569]">Entitlement</dt>
                    <dd className="font-medium text-[#0F172A]">
                      {data.receipt.entitlementGranted ? 'Active' : 'Revoked / Inactive'}
                    </dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt className="text-[#475569]">Date</dt>
                    <dd className="font-medium text-[#0F172A]">{new Date(data.receipt.createdAt).toLocaleString()}</dd>
                  </div>
                </dl>
              </section>

              {data.receipt.refunds.length > 0 && (
                <section className="bg-white border border-[#E2E8F0] rounded-2xl p-4 space-y-3">
                  <h2 className="text-[15px] font-semibold text-[#0F172A]">Refund history</h2>
                  {data.receipt.refunds.map((rf) => (
                    <div key={rf.id} className="border-t border-[#F1F5F9] pt-3 first:border-0 first:pt-0 space-y-1">
                      <div className="flex justify-between text-[14px]">
                        <span className="font-semibold text-[#0F172A]">
                          -${rf.usdAmount.toFixed(2)} ({fmtPi(rf.piAmount)} Pi)
                        </span>
                        <span className="text-[12px] font-medium px-2 py-0.5 rounded-full bg-[#FEF3C7] text-[#92400E] capitalize">
                          {rf.status}
                        </span>
                      </div>
                      <p className="text-[12px] text-[#64748B]">{rf.payoutNote}</p>
                      {rf.reason && <p className="text-[13px] text-[#475569]">Reason: {rf.reason}</p>}
                    </div>
                  ))}
                </section>
              )}

              <ReceiptPass id={id} completed={data.receipt.status === 'completed'} />

              <button
                type="button"
                onClick={copyLink}
                className="w-full min-h-[48px] px-4 py-3 rounded-2xl bg-[#0F6B70] hover:bg-[#0D5C63] text-white text-[15px] font-semibold inline-flex items-center justify-center gap-2 transition"
              >
                <CopyIcon className="w-4 h-4" />
                Copy receipt link
              </button>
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

  const handlePayPos = async () => {
    if (!pos) return;
    setPaying(true);
    setStepMsg('Opening Pi Wallet...');
    try {
      const piSdk = (window as unknown as { Pi?: { init: (o: { version: string }) => Promise<void>; createPayment: (p: unknown, c: unknown) => void } }).Pi;
      if (!piSdk) {
        setStepMsg(`Open this page in the Pi Browser to pay ${fmtPi(pos.piAmount)} Pi to ${pos.merchantName}.`);
        setPaying(false);
        return;
      }
      await piSdk.init({ version: '2.0' });
      await ensurePiPaymentsScope();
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

  return (
    <div className="min-h-screen bg-[#F8FAFC] flex flex-col">
      <div className="w-full max-w-[430px] mx-auto px-4 safe-top safe-bottom py-6 flex-1 flex flex-col justify-between">
        <header className="flex items-center justify-between mb-4">
          <span className="text-[15px] font-bold text-[#0F172A]">PegPay POS Pay</span>
          <span className="text-[12px] font-medium text-[#64748B]">Pi Wallet Checkout</span>
        </header>

        <main className="space-y-4 my-auto">
          {loading ? (
            <LoadingSkeleton variant="list" />
          ) : error || !pos ? (
            <ErrorState title="Payment unavailable" message={error ?? 'POS payment not found.'} onRetry={load} />
          ) : (
            <section className="rounded-2xl bg-[#F5EFE6] border border-[#E6DAC8] p-5 space-y-4">
              <div className="space-y-1">
                <p className="text-[12px] font-semibold uppercase tracking-wider text-[#64748B]">{pos.merchantName}</p>
                <p className="text-[28px] font-bold text-[#0F172A]">${pos.usdAmount.toFixed(2)} USD</p>
                <p className="text-[16px] font-semibold text-[#0F6B70]">{fmtPi(pos.piAmount)} π</p>
                {pos.note && <p className="text-[13px] text-[#475569]">{pos.note}</p>}
              </div>
              <div className="h-px bg-[#E6DAC8]" />
              <div className="flex items-center justify-between text-[13px]">
                <span className="text-[#64748B]">Status</span>
                <span className="font-semibold text-[#0F172A] capitalize">{pos.status}</span>
              </div>
              <div className="flex items-center justify-between text-[13px]">
                <span className="text-[#64748B]">Quoted rate</span>
                <span className="font-semibold text-[#0F172A]">${pos.piUsdRate.toFixed(4)} / π</span>
              </div>
              {stepMsg && <p className="text-[13px] text-[#0F6B70] font-medium">{stepMsg}</p>}
              {pos.status === 'completed' ? (
                <a
                  href={`/receipt/${pos.chargeId}`}
                  className="block w-full min-h-[48px] leading-[48px] text-center rounded-xl bg-[#047857] text-white font-semibold text-[15px]"
                >
                  Paid ✓ — View Receipt
                </a>
              ) : (
                <button
                  type="button"
                  disabled={paying}
                  onClick={handlePayPos}
                  className="w-full min-h-[52px] rounded-2xl bg-[#0F6B70] hover:bg-[#0D5C63] disabled:opacity-60 text-white text-[16px] font-semibold shadow-sm"
                >
                  {paying ? 'Processing...' : `Pay ${fmtPi(pos.piAmount)} π with Pi Wallet`}
                </button>
              )}
              <p className="text-[12px] text-[#64748B] text-center">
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
