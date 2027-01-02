import React, { useEffect, useState, useCallback, useRef } from 'react';
import {
  createPosCharge,
  getPosCharge,
  listPosCharges,
  simulatePosCharge,
  isLoggedIn,
  signIn,
  type PosCharge,
} from '../api';
import { EmptyState, ErrorState, FieldError, LoadingSkeleton } from './States';
import { QrCodeSvg } from './QrCode';
import { CheckIcon, CopyIcon } from './Icons';
import { RequestMessageButton } from './RequestMessageButton';
import { OfflineVerifier } from './OfflineVerifier';
import { ariaCurrentPage } from './SitePages';
import { authenticateWithPi } from '../utils/piPayments';
import { formatExactPi } from '../utils/piFormat';
import { ceilMicroPi } from '../utils/playgroundLinks';
import { getPrice } from '../api';

const KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '.', '0', '⌫'];

export const PosTab: React.FC<{
  mode: 'test' | 'live';
  onToast: (msg: string) => void;
  standalone?: boolean;
  merchantName?: string;
}> = ({ mode, onToast, standalone, merchantName = 'PegPay Merchant' }) => {
  const [amountStr, setAmountStr] = useState('12.50');
  const [note, setNote] = useState('');
  const [creating, setCreating] = useState(false);
  const [activePos, setActivePos] = useState<{ pos: PosCharge; payUrl: string; rateMovedPi?: number } | null>(null);
  const [simulating, setSimulating] = useState(false);
  const [recent, setRecent] = useState<PosCharge[]>([]);
  const [loadingRecent, setLoadingRecent] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // Which operation produced `error`, so Retry reruns that operation instead of always trying to create a charge.
  const [failedOp, setFailedOp] = useState<'preview' | 'recent' | 'create' | null>(null);
  const [amountError, setAmountError] = useState<string | null>(null);
  const [preview, setPreview] = useState<{ usd: number; pi: string } | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const pollRef = useRef<number | null>(null);
  const [authed, setAuthed] = useState<boolean>(() => isLoggedIn());
  const [signingIn, setSigningIn] = useState(false);
  const [signInError, setSignInError] = useState<string | null>(null);

  const handlePiSignIn = async () => {
    setSigningIn(true);
    setSignInError(null);
    try {
      // Clean Pi App Studio baseline: Pi.authenticate(['username'], onIncompletePaymentFound).
      const auth = await authenticateWithPi();
      if (!auth?.accessToken) throw new Error('Pi Wallet did not return a sign-in token. Please try again.');
      await signIn(auth.accessToken);
      setAuthed(true);
    } catch (e) {
      setSignInError(e instanceof Error ? e.message : 'Sign-in could not complete.');
    } finally {
      setSigningIn(false);
    }
  };

  const loadRecent = useCallback(async () => {
    if (!authed) {
      // Signed out: never call session-only endpoints (avoids 401s on load).
      setRecent([]);
      setLoadingRecent(false);
      return;
    }
    setLoadingRecent(true);
    setError(null);
    try {
      const res = await listPosCharges(mode);
      setRecent(res.posCharges);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Unable to load POS sales.');
      setFailedOp('recent');
    } finally {
      setLoadingRecent(false);
    }
  }, [mode, authed]);

  useEffect(() => {
    loadRecent();
  }, [loadRecent]);

  // Poll active pending POS charge in real time
  useEffect(() => {
    if (!activePos || activePos.pos.status === 'completed') {
      if (pollRef.current) window.clearInterval(pollRef.current);
      return;
    }
    const id = activePos.pos.id;
    pollRef.current = window.setInterval(async () => {
      try {
        const res = await getPosCharge(id);
        if (res.posCharge.status === 'completed') {
          setActivePos((cur) => (cur ? { ...cur, pos: res.posCharge } : null));
          onToast('POS payment confirmed!');
          loadRecent();
        }
      } catch {
        // ignore transient poll errors
      }
    }, 2500);
    return () => {
      if (pollRef.current) window.clearInterval(pollRef.current);
    };
  }, [activePos?.pos.id, activePos?.pos.status, loadRecent, onToast]);

  const handleKey = (k: string) => {
    if (preview) setPreview(null);
    if (amountError) setAmountError(null);
    if (k === '⌫') {
      setAmountStr((prev) => (prev.length <= 1 ? '0' : prev.slice(0, -1)));
      return;
    }
    if (k === '.') {
      setAmountStr((prev) => (prev.includes('.') ? prev : `${prev}.`));
      return;
    }
    setAmountStr((prev) => {
      if (prev === '0') return k;
      const parts = prev.split('.');
      if (parts[1] && parts[1].length >= 2) return prev;
      if (prev.length >= 8) return prev;
      return prev + k;
    });
  };

  // POS charges are created from the merchant's currency amount. The endpoint does not accept Pi,
  // so the merchant previews the Pi the buyer will pay and must confirm before any charge or QR exists.
  const handlePreviewPos = async () => {
    const usd = parseFloat(amountStr);
    if (!Number.isFinite(usd) || usd <= 0) {
      setAmountError('Enter an amount greater than zero using the keypad.');
      return;
    }
    setAmountError(null);
    setPreviewing(true);
    setError(null);
    try {
      const price = await getPrice();
      if (!price.piUsdRate || price.piUsdRate <= 0) throw new Error('Live Pi rate is unavailable. Try again in a moment.');
      const pi = ceilMicroPi(usd, price.piUsdRate, 0.02);
      setPreview({ usd, pi: formatExactPi(pi) });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Unable to preview the Pi amount.');
      setFailedOp('preview');
    } finally {
      setPreviewing(false);
    }
  };

  const handleCreatePos = async () => {
    if (!preview) return;
    const usd = preview.usd;
    if (!Number.isFinite(usd) || usd <= 0) {
      setAmountError('Enter an amount greater than zero using the keypad.');
      return;
    }
    setAmountError(null);
    setCreating(true);
    setError(null);
    try {
      const res = await createPosCharge({ usdAmount: usd, note: note.trim() || undefined, mode });
      const finalPi = res.posCharge.piAmount ?? res.posCharge.pi_amount;
      const previewStroops = BigInt(Math.round(Number(preview.pi) * 10_000_000));
      const finalStroops = finalPi === undefined ? previewStroops : BigInt(Math.round(finalPi * 10_000_000));
      const difference = finalStroops > previewStroops ? finalStroops - previewStroops : previewStroops - finalStroops;
      // Show the banner only when the server amount differs by more than 0.5% of the preview.
      const rateMoved = finalPi !== undefined && difference * 1000n > previewStroops * 5n;
      setActivePos({ pos: res.posCharge, payUrl: res.payUrl, ...(rateMoved ? { rateMovedPi: finalPi } : {}) });
      setPreview(null);
      onToast('Live POS QR ready');
      loadRecent();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Unable to lock live Pi quote.');
      setFailedOp('create');
    } finally {
      setCreating(false);
    }
  };

  const handleSimulate = async () => {
    if (!activePos || mode !== 'test') return;
    setSimulating(true);
    try {
      const res = await simulatePosCharge(activePos.pos.id);
      setActivePos({ ...activePos, pos: res.posCharge });
      onToast('Simulated POS sale paid');
      loadRecent();
    } catch (e) {
      onToast(e instanceof Error ? e.message : 'Simulation failed');
    } finally {
      setSimulating(false);
    }
  };

  const handleNewSale = () => {
    setActivePos(null);
    setPreview(null);
    setAmountStr('0');
    setNote('');
  };

  const origin = typeof window !== 'undefined' ? window.location.origin : 'https://pi-gateway-app.pages.dev';
  const fullPayUrl = activePos ? `${origin}${activePos.payUrl}` : '';

  const content = (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-2">
        <div>
          <h2 className="text-[16px] font-semibold text-[#0F172A]">POS QR Terminal</h2>
          <p className="text-[13px] text-[#475569]">Counter &amp; tablet checkout with live Pi pricing.</p>
        </div>
        <span className={`px-2.5 py-1 rounded-full text-[12px] font-semibold ${mode === 'live' ? 'bg-[#ECFDF5] text-[#047857]' : 'bg-[#F5EFE6] text-[#0F6B70]'}`}>
          {mode === 'live' ? 'LIVE POS' : 'TEST POS'}
        </span>
      </div>

      {error && (
        <ErrorState
          title="POS quote unavailable"
          message={error}
          onRetry={() => {
            if (failedOp === 'preview') return handlePreviewPos();
            if (failedOp === 'recent') return loadRecent();
            return handleCreatePos();
          }}
        />
      )}

      {activePos ? (
        <section className="rounded-2xl bg-[#F5EFE6] border border-[#E6DAC8] p-5 space-y-4 text-center">
          {activePos.pos.status === 'completed' ? (
            <div className="space-y-3 py-2">
              <div className="w-12 h-12 mx-auto rounded-full bg-[#047857] text-white flex items-center justify-center">
                <CheckIcon className="w-6 h-6" />
              </div>
              <p className="text-[20px] font-bold text-[#0F172A]">Paid ✓</p>
              <p className="text-[15px] font-semibold text-[#047857]">
                {formatExactPi(activePos.pos.piAmount ?? activePos.pos.pi_amount ?? 0)} Pi
              </p>
              {activePos.pos.note && <p className="text-[13px] text-[#475569]">{activePos.pos.note}</p>}
              <div className="flex flex-col gap-2 pt-2">
                <a
                  href={`/receipt/${activePos.pos.chargeId ?? activePos.pos.charge_id}`}
                  className="w-full min-h-[44px] leading-[44px] rounded-xl bg-white border border-[#E2E8F0] text-[14px] font-semibold text-[#0F172A]"
                >
                  View Customer Receipt
                </a>
                <button
                  type="button"
                  onClick={handleNewSale}
                  className="w-full min-h-[48px] rounded-xl bg-[#0F6B70] hover:bg-[#0D5C63] text-white text-[15px] font-semibold"
                >
                  New Sale
                </button>
              </div>
            </div>
          ) : (
            <>
              {activePos.rateMovedPi !== undefined && (
                <p role="alert" data-pos-rate-moved className="rounded-xl border border-[#D97706] bg-[#FFFBEB] px-4 py-3 text-[15px] font-semibold text-[#92400E]">
                  Rate moved: buyer pays {formatExactPi(activePos.pos.piAmount ?? activePos.pos.pi_amount ?? activePos.rateMovedPi)} Pi.
                </p>
              )}
              <div>
                <p className="text-[12px] font-medium uppercase tracking-wider text-[#475569]">Customer scans to pay</p>
                <p className="text-[28px] font-bold text-[#0F172A] mt-0.5">
                  {formatExactPi(activePos.pos.piAmount ?? activePos.pos.pi_amount ?? 0)} Pi
                </p>
                {activePos.pos.note && <p className="text-[13px] text-[#475569] mt-1">{activePos.pos.note}</p>}
              </div>

              <div className="inline-block bg-white p-3.5 rounded-2xl border border-[#E2E8F0] shadow-xs">
                <QrCodeSvg value={fullPayUrl} size={184} />
              </div>

              <div className="flex items-center justify-center gap-2 text-[12px] text-[#475569]">
                <span className="w-2 h-2 rounded-full bg-[#0F6B70] animate-pulse" />
                <span>Listening for settlement...</span>
              </div>

              <div className="flex flex-col gap-2">
                <button
                  type="button"
                  onClick={() => {
                    navigator.clipboard?.writeText(fullPayUrl);
                    onToast('POS link copied');
                  }}
                  className="w-full min-h-[44px] px-3 rounded-xl bg-white border border-[#E2E8F0] text-[13px] font-semibold text-[#0F172A] flex items-center justify-center gap-1.5"
                >
                  <CopyIcon className="w-4 h-4" />
                  Copy payment link
                </button>

                <RequestMessageButton
                  merchant={merchantName}
                  piAmount={activePos.pos.piAmount ?? activePos.pos.pi_amount ?? 0}
                  item={activePos.pos.note || 'POS payment'}
                  url={fullPayUrl}
                  lockWindow="1:30"
                />

                {mode === 'test' && (
                  <button
                    type="button"
                    disabled={simulating}
                    onClick={handleSimulate}
                    className="w-full min-h-[48px] px-4 rounded-xl bg-[#0F6B70] hover:bg-[#0D5C63] disabled:opacity-60 text-white text-[14px] font-semibold"
                  >
                    {simulating ? 'Simulating...' : 'Simulate Customer Payment (Test Mode)'}
                  </button>
                )}

                <button
                  type="button"
                  onClick={handleNewSale}
                  className="w-full min-h-[44px] text-[13px] font-medium text-[#475569] hover:text-[#0F172A]"
                >
                  Cancel &amp; enter new amount
                </button>
              </div>
            </>
          )}
        </section>
      ) : (
        <section className="rounded-2xl bg-white border border-[#E2E8F0] p-4 space-y-4">
          <div className="rounded-xl bg-[#F5EFE6] border border-[#E6DAC8] px-4 py-4 text-center">
            <p className="text-[12px] font-semibold uppercase tracking-wider text-[#475569]">Price (set in your currency; buyers see and pay Pi)</p>
            <p className="text-[36px] font-bold text-[#0F172A] tracking-tight tabular-nums mt-0.5 flex items-baseline justify-center gap-2">
              <span>{amountStr || '0'}</span>
              <span data-pos-unit-badge className="text-[13px] font-semibold uppercase tracking-wider text-[#475569] border border-[#E6DAC8] rounded-full px-2 py-0.5">your currency</span>
            </p>
          </div>

          <input
            type="text"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="Optional item or table note (e.g. Iced Latte)"
            maxLength={120}
            className="w-full min-h-[44px] px-3.5 rounded-xl border border-[#E2E8F0] bg-[#F8FAFC] text-[14px] text-[#0F172A]"
          />

          <div className="grid grid-cols-3 gap-2">
            {KEYS.map((k) => (
              <button
                key={k}
                type="button"
                onClick={() => handleKey(k)}
                className="min-h-[52px] rounded-xl bg-[#F8FAFC] hover:bg-[#E2E8F0]/70 active:scale-[0.98] border border-[#E2E8F0] text-[20px] font-semibold text-[#0F172A] transition"
              >
                {k}
              </button>
            ))}
          </div>

          <FieldError message={amountError} />
          <button
            type="button"
            disabled={previewing || creating}
            onClick={handlePreviewPos}
            className="w-full min-h-[52px] rounded-2xl bg-[#0F6B70] hover:bg-[#0D5C63] disabled:opacity-60 text-white text-[16px] font-semibold shadow-sm transition"
          >
            {previewing ? 'Checking live Pi quote...' : 'Generate Pi QR'}
          </button>
        </section>
      )}


      {preview && !activePos && (
        <section data-pos-confirm className="rounded-2xl bg-white border border-[#E2E8F0] p-4 space-y-3">
          <p className="text-[18px] font-bold text-[#0F172A]" data-pos-confirm-amount>
            Buyer pays about {preview.pi} Pi. The final amount locks when you confirm.
          </p>
          <p className="text-[13px] text-[#475569]">
            Entered {preview.usd} in your currency. No QR or charge is created until you confirm.
          </p>
          <button
            type="button"
            disabled={creating}
            onClick={handleCreatePos}
            data-pos-confirm-cta
            className="w-full min-h-[52px] rounded-2xl bg-[#0F6B70] hover:bg-[#0D5C63] disabled:opacity-60 text-white text-[16px] font-semibold shadow-sm"
          >
            {creating ? 'Locking live Pi quote...' : 'Confirm'}
          </button>
          <button
            type="button"
            disabled={creating}
            onClick={() => setPreview(null)}
            className="w-full min-h-[44px] text-[13px] font-medium text-[#475569]"
          >
            Back
          </button>
        </section>
      )}

      <OfflineVerifier onToast={onToast} />

      {/* Recent POS sales */}
      <section className="space-y-2">
        <h3 className="text-[14px] font-semibold text-[#0F172A]">Recent POS sales</h3>
        {loadingRecent ? (
          <LoadingSkeleton variant="list" />
        ) : recent.length === 0 ? (
          <EmptyState icon={<span className="text-[20px]">✦</span>} title="No POS sales yet"
            description="Enter an amount above to generate a live-priced Pi QR code for in-person customers."
          />
        ) : (
          <div className="space-y-2">
            {recent.slice(0, 6).map((p) => {
              const pi = p.piAmount ?? p.pi_amount ?? 0;
              return (
                <div key={p.id} className="rounded-xl bg-white border border-[#E2E8F0] px-3.5 py-3 flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <p className="text-[14px] font-semibold text-[#0F172A] truncate">
                      {formatExactPi(pi)} Pi
                    </p>
                    <p className="text-[12px] text-[#475569] truncate">{p.note || 'POS Counter Sale'}</p>
                  </div>
                  <span
                    className={`px-2.5 py-1 rounded-full text-[12px] font-semibold shrink-0 ${
                      p.status === 'completed' ? 'bg-[#ECFDF5] text-[#047857]' : 'bg-[#F5EFE6] text-[#0F6B70]'
                    }`}
                  >
                    {p.status === 'completed' ? 'Paid' : p.status}
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );

  if (standalone) {
    return (
      <div className="min-h-screen bg-[#F8FAFC] flex flex-col">
        <div className="w-full max-w-[430px] mx-auto px-4 safe-top safe-bottom py-5 flex-1 flex flex-col">
          <header className="mb-4 flex items-center justify-between">
            <nav aria-label="POS" className="flex items-center">
              {authed ? <a href="/" aria-current={ariaCurrentPage('/')} className="inline-flex items-center min-h-[44px] text-[13px] font-semibold text-[#0F6B70]">← Dashboard</a> : <a href="/" aria-current={ariaCurrentPage('/')} className="inline-flex items-center min-h-[44px] text-[13px] font-semibold text-[#0F6B70]">← PegPay</a>}
            </nav>
            <a href="/pos" aria-current={ariaCurrentPage('/pos')} className="inline-flex items-center min-h-[44px] text-[13px] font-bold text-[#0F172A]">PegPay POS</a>
          </header>
          <main id="main" tabIndex={-1} className={authed ? 'focus:outline-none flex-1' : 'focus:outline-none flex-1 flex flex-col justify-center py-4'}>
          {!authed ? (
            <section className="rounded-2xl bg-white border border-[#E2E8F0] p-6 text-center space-y-4" aria-labelledby="pos-signin-title">
              <div className="w-14 h-14 mx-auto rounded-2xl bg-[#F5EFE6] text-[#0F6B70] flex items-center justify-center text-[18px] font-bold" aria-hidden="true">Pi</div>
              <h1 id="pos-signin-title" className="text-[20px] font-bold text-[#0F172A]">Sign in to open your POS</h1>
              <p className="text-[14px] text-[#475569] leading-relaxed">Use your Pi account to take counter payments and check offline receipts for your shop.</p>
              {signInError && <p role="alert" className="text-[13px] font-medium text-[#B91C1C]">{signInError}</p>}
              <button
                type="button"
                onClick={handlePiSignIn}
                disabled={signingIn}
                className="w-full min-h-[52px] rounded-2xl bg-[#0F6B70] text-white text-[16px] font-semibold disabled:opacity-60"
              >
                {signingIn ? 'Opening Pi Wallet...' : 'Sign in with Pi'}
              </button>
              <p className="text-[13px] text-[#475569]">PegPay never asks for your wallet passphrase.</p>
            </section>
          ) : (
            content
          )}
          </main>
          <footer className="mt-6 border-t border-[#E2E8F0] pt-2 flex flex-wrap justify-center gap-2" aria-label="Legal">
            <a href="/playground" className="inline-flex items-center justify-center min-h-[44px] min-w-[44px] px-2 text-[13px] font-medium text-[#475569]">Playground</a>
            <a href="/terms" aria-current={ariaCurrentPage('/terms')} className="inline-flex items-center justify-center min-h-[44px] min-w-[44px] px-2 text-[13px] font-medium text-[#475569]">Terms</a>
            <a href="/privacy" aria-current={ariaCurrentPage('/privacy')} className="inline-flex items-center justify-center min-h-[44px] min-w-[44px] px-2 text-[13px] font-medium text-[#475569]">Privacy</a>
          </footer>
        </div>
      </div>
    );
  }

  return content;
};
