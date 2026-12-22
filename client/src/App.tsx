import React, { useEffect, useState, useCallback } from 'react';
import { getMe, isLoggedIn, signIn, signOut, type MeResult } from './api';
import { authenticateWithPi, authenticateWithPiOnPageLoad, isPiSdkLoaded, recordSignInExchange } from './utils/piPayments';
import { PiDebugPage } from './components/PiDebugPage';
import { PublicCheckoutPage, PublicInvoicePage, PublicPosPage, PublicReceiptPage } from './components/PublicPages';
import { PosTab } from './components/PosTab';
import { HomeTab } from './components/HomeTab';
import { CheckoutTab } from './components/CheckoutTab';
import { BillingTab } from './components/BillingTab';
import { LedgerTab } from './components/LedgerTab';
import { DevTab } from './components/DevTab';
import { ErrorState, LoadingSkeleton, SuccessToast } from './components/States';
import { HomeIcon, LinkIcon, PiMarkIcon, ReceiptIcon, RepeatIcon, TerminalIcon } from './components/Icons';
import { DocsPage, NotFoundPage, PricingCard, PricingPage, RefundPolicyPage, SandboxCheckoutPreviewPage, SiteFooter } from './components/SitePages';

type TabKey = 'home' | 'pos' | 'checkout' | 'billing' | 'ledger' | 'dev';

declare global {
  interface Window {
    Pi?: {
      init: (opts: { version: string }) => Promise<void>;
      authenticate: (
        scopes: string[],
        onIncompletePaymentFound: (payment: unknown) => void,
      ) => Promise<{ accessToken: string }>;
    };
  }
}

type PublicRoute =
  | { type: 'checkout' | 'invoice' | 'receipt' | 'pos_pay' | 'pos_terminal'; param: string }
  | { type: 'pricing' | 'docs' | 'checkout_preview' | 'refund' | 'home' | 'not_found' | 'pi_debug'; param: string };

// Known SPA routes only. Anything else renders the styled "Page not found" view
// (the server also answers unknown paths with HTTP 404).
function resolvePublicRoute(): PublicRoute {
  const raw = window.location.pathname;
  const path = raw.length > 1 ? raw.replace(/\/+$/, '') || '/' : raw;
  // /login and /signup: Pi-only auth lives on the home sign-in screen.
  if (path === '/' || path === '/login' || path === '/signup') return { type: 'home', param: '' };
  if (path === '/pricing') return { type: 'pricing', param: '' };
  if (path === '/docs') return { type: 'docs', param: '' };
  if (path === '/checkout') return { type: 'checkout_preview', param: '' };
  if (path === '/refund') return { type: 'refund', param: '' };
  if (path === '/pos') return { type: 'pos_terminal', param: '' };
  if (path === '/pi-debug') return { type: 'pi_debug', param: '' };
  const posPayMatch = path.match(/^\/pay\/pos\/([^/]+)$/);
  if (posPayMatch) return { type: 'pos_pay', param: decodeURIComponent(posPayMatch[1]) };
  const payMatch = path.match(/^\/pay\/([^/]+)$/);
  if (payMatch) return { type: 'checkout', param: decodeURIComponent(payMatch[1]) };
  const invMatch = path.match(/^\/invoice\/([^/]+)$/);
  if (invMatch) return { type: 'invoice', param: decodeURIComponent(invMatch[1]) };
  const rcptMatch = path.match(/^\/receipt\/([^/]+)$/);
  if (rcptMatch) return { type: 'receipt', param: decodeURIComponent(rcptMatch[1]) };
  return { type: 'not_found', param: path };
}

export default function App() {
  const publicRoute = resolvePublicRoute();
  if (publicRoute.type === 'pos_pay') return <PublicPosPage id={publicRoute.param} />;
  if (publicRoute.type === 'pos_terminal') return <PosTab mode="test" onToast={() => {}} standalone />;
  if (publicRoute.type === 'checkout') return <PublicCheckoutPage slug={publicRoute.param} />;
  if (publicRoute.type === 'invoice') return <PublicInvoicePage id={publicRoute.param} />;
  if (publicRoute.type === 'receipt') return <PublicReceiptPage id={publicRoute.param} />;
  if (publicRoute.type === 'pricing') return <PricingPage />;
  if (publicRoute.type === 'docs') return <DocsPage />;
  if (publicRoute.type === 'checkout_preview') return <SandboxCheckoutPreviewPage />;
  if (publicRoute.type === 'refund') return <RefundPolicyPage />;
  if (publicRoute.type === 'pi_debug') return <PiDebugPage />;
  if (publicRoute.type === 'not_found') return <NotFoundPage />;
  return <MerchantShell />;
}

const MerchantShell: React.FC = () => {
  const [authed, setAuthed] = useState<boolean>(isLoggedIn());
  const [me, setMe] = useState<MeResult | null>(null);
  const [loadingMe, setLoadingMe] = useState<boolean>(isLoggedIn());
  const [authError, setAuthError] = useState<string | null>(null);
  const [signingIn, setSigningIn] = useState(false);

  const [tab, setTab] = useState<TabKey>('home');
  const [devSubTab, setDevSubTab] = useState<'keys' | 'webhooks' | 'x402' | 'plugins' | 'alerts'>('keys');
  const [mode, setMode] = useState<'test' | 'live'>('test');
  const [toast, setToast] = useState<string | null>(null);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => setToast((cur) => (cur === msg ? null : cur)), 2800);
  }, []);

  const loadMe = useCallback(async () => {
    setLoadingMe(true);
    setAuthError(null);
    try {
      const profile = await getMe();
      setMe(profile);
      setAuthed(true);
    } catch {
      setAuthed(false);
      setMe(null);
    } finally {
      setLoadingMe(false);
    }
  }, []);

  useEffect(() => {
    if (isLoggedIn()) loadMe();
  }, [loadMe]);

  // Completes PegPay sign-in from a Pi SDK auth result: keeps ONLY the accessToken
  // (browser uid/username are ignored) and exchanges it server-side with Pi App Studio.
  const completePiSignIn = async (auth: { accessToken?: string }) => {
    if (!auth?.accessToken) {
      throw new Error('Pi Wallet did not return an access token. Please try again.');
    }
    try {
      await signIn(auth.accessToken);
      recordSignInExchange('ok — PegPay session issued');
    } catch (e) {
      recordSignInExchange(`failed — ${e instanceof Error ? e.message : String(e)}`);
      throw e;
    }
    await loadMe();
    showToast('Signed in with Pi');
  };

  // Pi App Studio flow: on page load, when the Pi SDK is present, automatically call
  // Pi.authenticate(['username', 'payments'], handleIncompletePiPayment) so the Allow
  // dialog syncs the verified Pi account and the page holds the 'payments' scope.
  useEffect(() => {
    if (!isPiSdkLoaded()) return;
    let cancelled = false;
    const alreadySignedIn = isLoggedIn();
    if (!alreadySignedIn) setSigningIn(true);
    authenticateWithPiOnPageLoad()
      .then(async (auth) => {
        if (cancelled || alreadySignedIn) return;
        await completePiSignIn(auth);
      })
      .catch((e: unknown) => {
        if (cancelled || alreadySignedIn) return;
        setAuthError(e instanceof Error ? e.message : 'Sign-in could not complete.');
      })
      .finally(() => {
        if (!cancelled) setSigningIn(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handlePiSignIn = async () => {
    setSigningIn(true);
    setAuthError(null);
    try {
      // Sandbox-aware Pi.init (sandbox: true only inside sandbox.minepi.com), then
      // Pi.authenticate(['username', 'payments'], onIncompletePaymentFound).
      const auth = await authenticateWithPi();
      if (!auth?.accessToken) {
        throw new Error('Pi Wallet did not return an access token. Please try again.');
      }
      await completePiSignIn(auth);
    } catch (e) {
      setAuthError(e instanceof Error ? e.message : 'Sign-in could not complete.');
    } finally {
      setSigningIn(false);
    }
  };

  const handleSignOut = async () => {
    await signOut();
    setAuthed(false);
    setMe(null);
    showToast('Signed out');
  };

  // ── Unauthenticated Phone-Native Pi-Only Sign-In Screen ────────────────────
  if (!authed && !loadingMe) {
    return (
      <div className="min-h-screen bg-[#F8FAFC] flex flex-col">
        <div className="w-full max-w-[430px] mx-auto px-4 safe-top safe-bottom flex-1 flex flex-col justify-between py-6">
          <header className="flex items-center justify-between">
            <div className="flex items-center gap-2.5">
              <PiMarkIcon className="w-8 h-8" />
              <span className="text-[17px] font-bold tracking-tight text-[#0F172A]">PegPay</span>
            </div>
            <div className="flex items-center gap-3 text-[13px] font-medium text-[#475569]">
              <a href="/terms" className="min-h-[44px] leading-[44px] hover:text-[#0F6B70]">Terms</a>
              <a href="/privacy" className="min-h-[44px] leading-[44px] hover:text-[#0F6B70]">Privacy</a>
            </div>
          </header>

          <main className="my-8 space-y-6">
            <div className="space-y-2.5">
              <h1 className="text-[28px] font-bold text-[#0F172A] leading-tight tracking-tight">
                Dollar-pegged Pi payments for merchants
              </h1>
              <p className="text-[15px] text-[#475569] leading-relaxed">
                Quote prices in USD, settle in Pi at the live median exchange rate, and share hosted checkout links or QR codes in seconds.
              </p>
            </div>

            {/* Warm sand feature proof card */}
            <section className="rounded-2xl bg-[#F5EFE6] border border-[#E6DAC8] p-5 space-y-3">
              <div className="flex items-center justify-between text-[14px]">
                <span className="text-[#475569]">Price feed</span>
                <span className="font-semibold text-[#0F172A]">Gate.io · OKX · Bitget median</span>
              </div>
              <div className="h-px bg-[#E6DAC8]" />
              <div className="flex items-center justify-between text-[14px]">
                <span className="text-[#475569]">Quote protection</span>
                <span className="font-semibold text-[#0F172A]">2% buffer · single-use lock</span>
              </div>
              <div className="h-px bg-[#E6DAC8]" />
              <div className="flex items-center justify-between text-[14px]">
                <span className="text-[#475569]">Merchant onboarding</span>
                <span className="font-semibold text-[#0F172A]">Pi Auth only · instant test keys</span>
              </div>
            </section>

            {/* Upfront pricing & fee disclosure (never buried only in /terms) */}
            <section aria-labelledby="pricing-heading">
              <div className="flex items-center justify-between">
                <h2 id="pricing-heading" className="text-[16px] font-semibold text-[#0F172A]">Pricing &amp; fees, upfront</h2>
                <a href="/pricing" className="inline-flex items-center min-h-[44px] text-[13px] font-semibold text-[#0F6B70]">Details</a>
              </div>
              <PricingCard />
            </section>

            {authError && <ErrorState title="Pi sign-in required" message={authError} onRetry={handlePiSignIn} />}
          </main>

          <footer className="space-y-3">
            <button
              type="button"
              disabled={signingIn}
              onClick={handlePiSignIn}
              className="w-full min-h-[52px] px-4 py-3.5 rounded-2xl bg-[#0F6B70] hover:bg-[#0D5C63] disabled:opacity-60 text-white text-[16px] font-semibold shadow-sm transition"
            >
              {signingIn ? 'Opening Pi Wallet...' : 'Sign in with Pi'}
            </button>
            <p className="text-center text-[12px] text-[#64748B]">
              Uses official Pi Network authentication. PegPay never asks for your passphrase.
            </p>
            <SiteFooter />
          </footer>
        </div>
        <SuccessToast message={toast} />
      </div>
    );
  }

  // ── Authenticated Phone-Native 5-Tab Merchant App ──────────────────────────
  const merchantName = me?.merchant?.name ?? 'PegPay Merchant';

  const navItems: Array<{ key: TabKey; label: string; icon: React.ReactNode }> = [
    { key: 'home', label: 'Home', icon: <HomeIcon className="w-5 h-5" /> },
    { key: 'checkout', label: 'Checkout', icon: <LinkIcon className="w-5 h-5" /> },
    { key: 'billing', label: 'Billing', icon: <RepeatIcon className="w-5 h-5" /> },
    { key: 'ledger', label: 'Ledger', icon: <ReceiptIcon className="w-5 h-5" /> },
    { key: 'dev', label: 'Dev', icon: <TerminalIcon className="w-5 h-5" /> },
  ];

  return (
    <div className="min-h-screen bg-[#F8FAFC] flex flex-col">
      {/* Top Centered Header */}
      <header className="sticky top-0 z-30 bg-[#F8FAFC]/95 backdrop-blur border-b border-[#E2E8F0]">
        <div className="w-full max-w-[430px] mx-auto px-4 safe-top py-2.5 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <PiMarkIcon className="w-7 h-7 shrink-0" />
            <div className="min-w-0">
              <p className="text-[14px] font-bold text-[#0F172A] truncate">{merchantName}</p>
              <p className="text-[11px] text-[#64748B] truncate">@{me?.piUsername ?? 'pioneer'}</p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => setTab('pos')}
              className={`min-h-[30px] px-2.5 rounded-full text-[11px] font-bold transition ${tab === 'pos' ? 'bg-[#0F6B70] text-white' : 'bg-[#F5EFE6] text-[#0F6B70]'}`}
            >
              POS
            </button>
            <button
              type="button"
              aria-label="Alerts"
              onClick={() => { setDevSubTab('alerts'); setTab('dev'); }}
              className="min-h-[30px] px-2 rounded-full bg-white border border-[#E2E8F0] text-[12px]"
            >
              🔔
            </button>
            {/* Feature 7: Test-Mode vs Live-Mode Toggle */}
            <div className="inline-flex p-0.5 rounded-full bg-[#E2E8F0]" role="group" aria-label="Environment mode">
              <button
                type="button"
                onClick={() => {
                  setMode('test');
                  showToast('Switched to Test mode');
                }}
                className={`min-h-[32px] px-2.5 rounded-full text-[12px] font-semibold transition ${
                  mode === 'test' ? 'bg-[#FEF3C7] text-[#92400E] shadow-sm' : 'text-[#475569]'
                }`}
              >
                Test
              </button>
              <button
                type="button"
                onClick={() => {
                  setMode('live');
                  showToast('Switched to Live mode');
                }}
                className={`min-h-[32px] px-2.5 rounded-full text-[12px] font-semibold transition ${
                  mode === 'live' ? 'bg-[#0F6B70] text-white shadow-sm' : 'text-[#475569]'
                }`}
              >
                Live
              </button>
            </div>

            <button
              type="button"
              onClick={handleSignOut}
              className="min-h-[36px] px-2 text-[12px] font-medium text-[#475569] hover:text-[#0F172A]"
            >
              Sign out
            </button>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="w-full max-w-[430px] mx-auto px-4 pt-4 pb-28 flex-1">
        {loadingMe ? (
          <LoadingSkeleton variant="cards" />
        ) : (
          <>
            {tab === 'home' && <HomeTab mode={mode} onToast={showToast} onNavigate={setTab} tier={me?.tier ?? 'free'} onUpgraded={() => { void loadMe(); }} />}
            {tab === 'checkout' && <CheckoutTab mode={mode} merchantName={merchantName} onToast={showToast} />}
            {tab === 'billing' && <BillingTab mode={mode} onToast={showToast} tier={me?.tier ?? 'free'} onUpgraded={() => { void loadMe(); }} />}
            {tab === 'ledger' && <LedgerTab mode={mode} onToast={showToast} />}
            {tab === 'pos' && <PosTab mode={mode} onToast={showToast} />}
        {tab === 'dev' && <DevTab mode={mode} initialSubTab={devSubTab} onToast={showToast} />}
          </>
        )}
      </main>

      {/* Phone-Native 5-Tab Bottom Bar */}
      <nav
        aria-label="Primary navigation"
        className="fixed bottom-0 inset-x-0 z-30 bg-white/95 backdrop-blur border-t border-[#E2E8F0] safe-bottom"
      >
        <div className="w-full max-w-[430px] mx-auto px-2 grid grid-cols-5">
          {navItems.map((item) => {
            const active = tab === item.key;
            return (
              <button
                key={item.key}
                type="button"
                onClick={() => setTab(item.key)}
                className={`min-h-[52px] py-1.5 flex flex-col items-center justify-center gap-0.5 text-[11px] font-semibold transition ${
                  active ? 'text-[#0F6B70]' : 'text-[#64748B]'
                }`}
              >
                {item.icon}
                <span>{item.label}</span>
              </button>
            );
          })}
        </div>
      </nav>

      <SuccessToast message={toast} />
    </div>
  );
};
