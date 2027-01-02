import React, { useEffect, useState, useCallback } from 'react';
import { getMe, isLoggedIn, signIn, signOut, type MeResult } from './api';
import { authenticateWithPi, authenticateWithPiOnPageLoad, isPiSdkLoaded, recordSignInExchange } from './utils/piPayments';
import { PiDebugPage } from './components/PiDebugPage';
import { SupportPage } from './components/SupportPage';
import { AdminFeaturesPage } from './components/AdminFeaturesPage';
import { LandingQuotePreview } from './components/LandingQuotePreview';
import { PublicCheckoutPage, PublicInvoicePage, PublicPosPage, PublicReceiptPage } from './components/PublicPages';
import { Pirc2SubscribePage } from './components/Pirc2SubscribePage';
import { PlaygroundPage } from './components/PlaygroundPage';
import { PosTab } from './components/PosTab';
import { HomeTab } from './components/HomeTab';
import { CheckoutTab } from './components/CheckoutTab';
import { BillingTab } from './components/BillingTab';
import { LedgerTab } from './components/LedgerTab';
import { DevTab, type DevSection } from './components/DevTab';
import { ErrorState, LoadingSkeleton, SuccessToast } from './components/States';
import { BottomSheet } from './components/BottomSheet';
import {
  BellIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CreditCardIcon,
  HomeIcon,
  LinkIcon,
  PegPayLogo,
  ReceiptIcon,
  TerminalIcon,
} from './components/Icons';
import {
  DocsPage,
  NotFoundPage,
  PricingCard,
  PricingPage,
  RefundPolicyPage,
  SandboxCheckoutPreviewPage,
  SiteFooter,
} from './components/SitePages';

type TabKey = 'home' | 'links' | 'activity' | 'developers' | 'pos';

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
  | { type: 'checkout' | 'subscribe' | 'invoice' | 'receipt' | 'pos_pay' | 'pos_terminal'; param: string }
  | { type: 'pricing' | 'docs' | 'playground' | 'checkout_preview' | 'refund' | 'support' | 'admin_features' | 'home' | 'not_found' | 'pi_debug'; param: string };

// Known SPA routes only. Anything else renders the styled "Page not found" view
// (the server also answers unknown paths with HTTP 404).
function resolvePublicRoute(): PublicRoute {
  const raw = window.location.pathname;
  const path = raw.length > 1 ? raw.replace(/\/+$/, '') || '/' : raw;
  if (path === '/' || path === '/login' || path === '/signup') return { type: 'home', param: '' };
  if (path === '/pricing') return { type: 'pricing', param: '' };
  if (path === '/docs') return { type: 'docs', param: '' };
  if (path === '/playground') return { type: 'playground', param: '' };
  if (path === '/checkout') return { type: 'checkout_preview', param: '' };
  if (path === '/refund') return { type: 'refund', param: '' };
  if (path === '/support') return { type: 'support', param: '' };
  if (path === '/admin/features') return { type: 'admin_features', param: '' };
  if (path === '/pos') return { type: 'pos_terminal', param: '' };
  if (path === '/pi-debug') return { type: 'pi_debug', param: '' };
  const posPayMatch = path.match(/^\/pay\/pos\/([^/]+)$/);
  if (posPayMatch) return { type: 'pos_pay', param: decodeURIComponent(posPayMatch[1]) };
  const payMatch = path.match(/^\/pay\/([^/]+)$/);
  if (payMatch) return { type: 'checkout', param: decodeURIComponent(payMatch[1]) };
  const subMatch = path.match(/^\/subscribe\/([^/]+)$/);
  if (subMatch) return { type: 'subscribe', param: decodeURIComponent(subMatch[1]) };
  const invMatch = path.match(/^\/invoice\/([^/]+)$/);
  if (invMatch) return { type: 'invoice', param: decodeURIComponent(invMatch[1]) };
  const rcptMatch = path.match(/^\/receipt\/([^/]+)$/);
  if (rcptMatch) return { type: 'receipt', param: decodeURIComponent(rcptMatch[1]) };
  return { type: 'not_found', param: path };
}

// Unique document titles per route (the SPA shell ships one default <title>).
const ROUTE_TITLES: Record<PublicRoute['type'], string> = {
  home: 'PegPay — Pi quotes locked at checkout',
  pricing: 'Pricing — PegPay (DevWright Labs)',
  docs: 'Docs & Quickstart — PegPay (DevWright Labs)',
  playground: 'PegPay Playground — Checkout QR & Webhook Verifier',
  checkout_preview: 'Sandbox Checkout Preview — PegPay (DevWright Labs)',
  refund: 'Refund Policy — PegPay (DevWright Labs)',
  support: 'Help & Support — PegPay',
  admin_features: 'Feature flags · PegPay',
  pos_terminal: 'Point of Sale — PegPay',
  pi_debug: 'Pi SDK Debug — PegPay',
  pos_pay: 'POS Payment — PegPay',
  checkout: 'Checkout — PegPay',
  subscribe: 'Subscribe with Pi — PegPay',
  invoice: 'Invoice — PegPay',
  receipt: 'Payment Receipt — PegPay',
  not_found: 'Page not found — PegPay (DevWright Labs)',
};

export default function App() {
  const publicRoute = resolvePublicRoute();
  useEffect(() => {
    document.title = ROUTE_TITLES[publicRoute.type];
    if (publicRoute.type === 'docs' || publicRoute.type === 'playground') {
      const description = publicRoute.type === 'docs'
        ? 'PegPay docs and quickstart: Pi quotes locked at checkout, with integration through the REST API, SDK drop-in, webhooks, and sandbox preview.'
        : 'PegPay Playground: build a live Pi checkout link and printable POS QR card, copy a Drop-in SDK embed snippet, and simulate and verify PegPay webhook HMAC signatures — no sign-in required.';
      document.querySelectorAll<HTMLMetaElement>('meta[name="description"], meta[property="og:description"], meta[name="twitter:description"]').forEach((el) => { el.content = description; });
      document.querySelectorAll<HTMLMetaElement>('meta[property="og:title"], meta[name="twitter:title"]').forEach((el) => { el.content = ROUTE_TITLES[publicRoute.type]; });
    }
    // Keep <link rel="canonical"> in sync with the current route (server injects it on first load).
    const canonicalPath = window.location.pathname.replace(/\/+$/, '') || '/';
    let canonical = document.querySelector<HTMLLinkElement>('link[rel="canonical"]');
    // Missing /pay/:slug, /receipt/:id and 404 pages are served with robots "noindex, nofollow" and no canonical:
    // never re-inject a canonical on those pages.
    const robotsMeta = document.querySelector<HTMLMetaElement>('meta[name="robots"]');
    const isNoIndex = publicRoute.type === 'not_found' || /noindex/i.test(robotsMeta?.getAttribute('content') || '');
    if (isNoIndex) {
      canonical?.remove();
      return;
    }
    if (!canonical) {
      canonical = document.createElement('link');
      canonical.rel = 'canonical';
      document.head.appendChild(canonical);
    }
    canonical.href = 'https://pi-gateway-app.pages.dev' + (publicRoute.type === 'home' ? '/' : canonicalPath);
  }, [publicRoute.type]);
  if (publicRoute.type === 'pos_pay') return <PublicPosPage id={publicRoute.param} />;
  if (publicRoute.type === 'pos_terminal') return <PosTab mode="test" onToast={() => {}} standalone />;
  if (publicRoute.type === 'checkout') return <PublicCheckoutPage slug={publicRoute.param} />;
  if (publicRoute.type === 'subscribe') return <Pirc2SubscribePage slug={publicRoute.param} />;
  if (publicRoute.type === 'invoice') return <PublicInvoicePage id={publicRoute.param} />;
  if (publicRoute.type === 'receipt') return <PublicReceiptPage id={publicRoute.param} />;
  if (publicRoute.type === 'pricing') return <PricingPage />;
  if (publicRoute.type === 'docs') return <DocsPage />;
  if (publicRoute.type === 'playground') return <PlaygroundPage />;
  if (publicRoute.type === 'checkout_preview') return <SandboxCheckoutPreviewPage />;
  if (publicRoute.type === 'refund') return <RefundPolicyPage />;
  if (publicRoute.type === 'support') return <SupportPage />;
  if (publicRoute.type === 'admin_features') return <AdminFeaturesPage />;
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
  const [devSection, setDevSection] = useState<DevSection>('hub');
  const [embedSlug, setEmbedSlug] = useState<string>('');
  const [activityFilter, setActivityFilter] = useState<string>('all');
  const [autoCreateLink, setAutoCreateLink] = useState(false);
  const [mode, setMode] = useState<'test' | 'live'>('test');
  const [toast, setToast] = useState<string | null>(null);

  // Slide-up sheets
  const [accountSheetOpen, setAccountSheetOpen] = useState(false);
  const [billingSheetOpen, setBillingSheetOpen] = useState(false);
  const [modeSheetOpen, setModeSheetOpen] = useState(false);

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
    if (isLoggedIn()) void loadMe();
  }, [loadMe]);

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

  useEffect(() => {
    if (!isPiSdkLoaded()) return;
    let cancelled = false;
    const alreadySignedIn = isLoggedIn();
    // Silent restore: keep the "Sign in with Pi" CTA steady instead of flashing
    // "Opening Pi Wallet…" before the visitor has tapped anything.
    let timeoutId: number | undefined;
    const withTimeout = new Promise<{ accessToken?: string }>((resolve, reject) => {
      timeoutId = window.setTimeout(() => {
        reject(new Error('Open in Pi Browser to sign in with Pi Wallet, or try again.'));
      }, 4500);
      authenticateWithPiOnPageLoad().then(resolve, reject);
    });
    withTimeout
      .then(async (auth) => {
        if (cancelled || alreadySignedIn) return;
        await completePiSignIn(auth);
      })
      .catch((e: unknown) => {
        if (cancelled || alreadySignedIn) return;
        // A silent page-load attempt that fails (e.g. outside Pi Browser) is not a
        // user action, so don't show a "Pi sign-in required" error unprompted.
        // The error still appears if the visitor taps "Sign in with Pi" and it fails.
        void e;
      })
      .finally(() => {
        if (timeoutId !== undefined) window.clearTimeout(timeoutId);
      });
    return () => {
      cancelled = true;
      if (timeoutId !== undefined) window.clearTimeout(timeoutId);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handlePiSignIn = async () => {
    setSigningIn(true);
    setAuthError(null);
    if (!isPiSdkLoaded()) {
      setSigningIn(false);
      setAuthError('Open in Pi Browser to sign in with Pi Wallet, or try again.');
      return;
    }
    let timeoutId: number | undefined;
    try {
      const auth = await new Promise<{ accessToken?: string }>((resolve, reject) => {
        timeoutId = window.setTimeout(() => {
          reject(new Error('Open in Pi Browser to sign in with Pi Wallet, or try again.'));
        }, 5500);
        authenticateWithPi().then(resolve, reject);
      });
      if (!auth?.accessToken) {
        throw new Error('Pi Wallet did not return an access token. Please try again.');
      }
      await completePiSignIn(auth);
    } catch (e) {
      setAuthError(e instanceof Error ? e.message : 'Open in Pi Browser to sign in with Pi Wallet, or try again.');
    } finally {
      if (timeoutId !== undefined) window.clearTimeout(timeoutId);
      setSigningIn(false);
    }
  };

  const handleSignOut = async () => {
    await signOut();
    setAccountSheetOpen(false);
    setBillingSheetOpen(false);
    setAuthed(false);
    setMe(null);
    showToast('Signed out');
  };

  // ── Unauthenticated Pi-Only Landing Screen ────────────────────────────────
  if (!authed) {
    return (
      <div className="min-h-screen bg-[var(--pp-bg-canvas)] flex flex-col">
        {/* safe-top lives on the sticky header (not this wrapper) so the top bar starts at y=0 and pins flush to the viewport top. */}
        <div className="w-full max-w-[430px] mx-auto px-4 safe-bottom flex-1 flex flex-col justify-between gap-6">
          <header data-landing-topbar className="sticky top-0 z-30 -mx-4 px-4 safe-top flex items-center justify-between min-h-[56px] bg-[var(--pp-bg-canvas)]/95 backdrop-blur border-b border-[var(--pp-border-hairline)]">
            <div className="flex items-center gap-2.5">
              <PegPayLogo className="w-8 h-8" />
              <span className="text-[18px] font-bold tracking-tight text-[var(--pp-ink-primary)]">PegPay</span>
            </div>
            <div className="flex items-center gap-1">
              <a
                href="/terms"
                className="min-h-[44px] px-2.5 inline-flex items-center text-[13px] font-medium text-[var(--pp-ink-secondary)] hover:text-[var(--pp-accent-teal)]"
              >
                Terms
              </a>
              <a
                href="/privacy"
                className="min-h-[44px] px-2.5 inline-flex items-center text-[13px] font-medium text-[var(--pp-ink-secondary)] hover:text-[var(--pp-accent-teal)]"
              >
                Privacy
              </a>
            </div>
          </header>

          <main id="main" tabIndex={-1} className="focus:outline-none space-y-5">
            <div className="space-y-2.5">
              <h1 className="text-[28px] leading-[34px] font-bold tracking-tight text-[var(--pp-ink-primary)]">
                Stop losing margin to Pi price swings or chasing payment screenshots.
              </h1>
              <p className="text-[15px] leading-relaxed text-[var(--pp-ink-secondary)]">
                Lock your item price in Pi and get verified proof the second your customer pays.
              </p>
            </div>

            <button
              data-landing-cta="true"
              type="button"
              disabled={signingIn}
              onClick={handlePiSignIn}
              className="w-full min-h-[52px] px-4 py-3.5 rounded-2xl bg-[var(--pp-accent-teal)] hover:bg-[var(--pp-accent-teal-hover)] disabled:opacity-60 text-white text-[16px] font-semibold shadow-sm transition active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--pp-accent-teal)] focus-visible:ring-offset-2"
            >
              {signingIn ? 'Opening Pi Wallet…' : 'Sign in with Pi'}
            </button>

            {/* Live quote preview with custom USD amount (reconciled 2-decimal math) */}
            <LandingQuotePreview />

            {/* Upfront pricing & fee disclosure */}
            <section aria-labelledby="pricing-heading">
              <div className="flex items-center justify-between">
                <h2 id="pricing-heading" className="text-[16px] font-semibold text-[var(--pp-ink-primary)]">
                  Pricing &amp; fees, upfront
                </h2>
                <a
                  href="/pricing"
                  className="inline-flex items-center min-h-[44px] px-2 text-[13px] font-semibold text-[var(--pp-accent-teal)]"
                >
                  Details
                </a>
              </div>
              <PricingCard />
            </section>

            {authError && <ErrorState title="Pi sign-in required" message={authError} onRetry={handlePiSignIn} />}
          </main>

          <footer className="space-y-3">

            <p className="text-center text-[12px] text-[var(--pp-ink-muted)]">
              Non-custodial · 0% PegPay transaction fee · PegPay never asks for your passphrase.
            </p>
            <SiteFooter />
          </footer>
        </div>
        <SuccessToast message={toast} />
      </div>
    );
  }

  // ── Authenticated Phone-Native 4-Tab Merchant App ─────────────────────────
  const merchantName = me?.merchant?.name ?? 'PegPay Merchant';
  const screenTitle: Record<TabKey, string> = {
    home: 'Home',
    links: 'Links',
    activity: 'Activity',
    developers: 'Developers',
    pos: 'POS Terminal',
  };

  const navItems: Array<{ key: 'home' | 'links' | 'activity' | 'developers'; label: string; icon: React.ReactNode }> = [
    { key: 'home', label: 'Home', icon: <HomeIcon className="w-5 h-5" /> },
    { key: 'links', label: 'Links', icon: <LinkIcon className="w-5 h-5" /> },
    { key: 'activity', label: 'Activity', icon: <ReceiptIcon className="w-5 h-5" /> },
    { key: 'developers', label: 'Developers', icon: <TerminalIcon className="w-5 h-5" /> },
  ];

  return (
    <div className="min-h-screen bg-[var(--pp-bg-canvas)] flex flex-col">
      {/* Compact Sticky Top Bar (56px + safe-top, max 2 right actions, all >=44px) */}
      <header className="sticky top-0 z-30 bg-[var(--pp-bg-canvas)]/95 backdrop-blur border-b border-[var(--pp-border-hairline)]">
        <div className="w-full max-w-[430px] mx-auto px-4 safe-top min-h-[56px] py-1.5 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            {tab === 'pos' ? (
              <button
                type="button"
                onClick={() => setTab('home')}
                aria-label="Back to Home"
                className="min-h-[44px] min-w-[44px] -ml-2 inline-flex items-center justify-center text-[var(--pp-accent-teal)]"
              >
                <ChevronLeftIcon className="w-5 h-5" />
              </button>
            ) : (
              <button
                type="button"
                onClick={() => setAccountSheetOpen(true)}
                aria-label="Open account and settings"
                className="min-h-[44px] min-w-[44px] -ml-1.5 px-1 inline-flex items-center justify-center rounded-xl hover:bg-white/70 transition"
              >
                <PegPayLogo className="w-8 h-8" />
              </button>
            )}
            <span className="text-[18px] font-bold tracking-tight text-[var(--pp-ink-primary)] truncate">
              {screenTitle[tab]}
            </span>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {/* Mode Pill (>=44px tap target; opens mode sheet) */}
            <button
              type="button"
              onClick={() => setModeSheetOpen(true)}
              aria-label={`Environment mode: ${mode === 'test' ? 'Test' : 'Live'}. Tap to switch.`}
              className={`min-h-[44px] px-3.5 rounded-full text-[13px] font-semibold transition inline-flex items-center gap-1.5 ${
                mode === 'test'
                  ? 'bg-[var(--pp-status-pending-bg)] text-[var(--pp-status-pending-ink)] border border-[#FDE68A]'
                  : 'bg-[var(--pp-accent-teal)] text-white'
              }`}
            >
              <span
                className={`w-2 h-2 rounded-full ${mode === 'test' ? 'bg-[var(--pp-status-pending)]' : 'bg-[#34D399]'}`}
                aria-hidden="true"
              />
              <span>{mode === 'test' ? 'Test' : 'Live'}</span>
            </button>

            {/* Crisp SVG Bell Icon (>=44x44px, zero emoji) */}
            <button
              type="button"
              aria-label="Payment alerts"
              onClick={() => {
                setDevSection('alerts');
                setTab('developers');
              }}
              className="relative min-h-[44px] min-w-[44px] rounded-full bg-white border border-[var(--pp-border-hairline)] text-[var(--pp-ink-primary)] inline-flex items-center justify-center hover:border-[var(--pp-accent-teal)] transition"
            >
              <BellIcon className="w-5 h-5" />
            </button>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main id="main" tabIndex={-1} className="focus:outline-none w-full max-w-[430px] mx-auto px-4 pt-4 pp-tab-clearance flex-1">
        {loadingMe ? (
          <LoadingSkeleton variant="home" />
        ) : (
          <>
            {tab === 'home' && (
              <HomeTab
                mode={mode}
                onToast={showToast}
                onNavigate={(next) => {
                  if (next === 'developers') setDevSection('hub');
                  setTab(next);
                }}
                onOpenCreateLink={() => {
                  setAutoCreateLink(true);
                  setTab('links');
                }}
                onOpenBilling={() => setBillingSheetOpen(true)}
                onFilterActivity={(status) => {
                  setActivityFilter(status);
                  setTab('activity');
                }}
                tier={me?.tier ?? 'free'}
                onUpgraded={() => {
                  void loadMe();
                }}
              />
            )}
            {tab === 'links' && (
              <CheckoutTab
                mode={mode}
                merchantName={merchantName}
                merchantPiUsername={me?.merchant?.piPayeeUsername || me?.piUsername || ''}
                onToast={showToast}
                autoOpenCreate={autoCreateLink}
                onConsumedAutoOpen={() => setAutoCreateLink(false)}
                onOpenEmbed={(slug) => {
                  setEmbedSlug(slug);
                  setDevSection('embed');
                  setTab('developers');
                }}
              />
            )}
            {tab === 'activity' && (
              <LedgerTab
                mode={mode}
                initialStatus={activityFilter}
                onToast={showToast}
                onCreatePaymentLink={() => {
                  setAutoCreateLink(true);
                  setTab('links');
                }}
              />
            )}
            {tab === 'developers' && (
              <DevTab
                mode={mode}
                initialSection={devSection}
                initialEmbedSlug={embedSlug}
                onToast={showToast}
                onGoToLinks={() => {
                  setAutoCreateLink(true);
                  setTab('links');
                }}
              />
            )}
            {tab === 'pos' && <PosTab mode={mode} onToast={showToast} merchantName={merchantName} />}
          </>
        )}
      </main>

      {/* Figma 4-Tab Bottom Bar (Home · Links · Activity · Developers) */}
      <nav
        aria-label="Primary navigation"
        className="fixed bottom-0 inset-x-0 z-30 bg-white/95 backdrop-blur border-t border-[var(--pp-border-hairline)] safe-bottom"
      >
        <div className="w-full max-w-[430px] mx-auto px-2 grid grid-cols-4">
          {navItems.map((item) => {
            const active = tab === item.key;
            return (
              <button
                key={item.key}
                type="button"
                onClick={() => {
                  if (item.key === 'developers') setDevSection('hub');
                  if (item.key === 'activity') setActivityFilter('all');
                  setTab(item.key);
                }}
                className={`min-h-[56px] py-2 flex flex-col items-center justify-center gap-1 text-[12px] font-semibold transition ${
                  active ? 'text-[var(--pp-accent-teal)]' : 'text-[var(--pp-ink-muted)]'
                }`}
              >
                {item.icon}
                <span>{item.label}</span>
              </button>
            );
          })}
        </div>
      </nav>

      {/* Mode Switcher Slide-Up Sheet */}
      <BottomSheet
        open={modeSheetOpen}
        onClose={() => setModeSheetOpen(false)}
        title="Environment mode"
        subtitle="Test and Live data stay completely separate"
      >
        <div className="space-y-2">
          <button
            type="button"
            onClick={() => {
              setMode('test');
              setModeSheetOpen(false);
              showToast('Switched to Test mode');
            }}
            className={`w-full min-h-[64px] px-4 py-3 rounded-2xl border text-left flex items-center justify-between transition ${
              mode === 'test'
                ? 'bg-[var(--pp-status-pending-bg)] border-[#F59E0B]'
                : 'bg-white border-[var(--pp-border-hairline)]'
            }`}
          >
            <div>
              <p className="text-[15px] font-semibold text-[var(--pp-ink-primary)]">Test mode</p>
              <p className="text-[13px] text-[var(--pp-ink-secondary)]">Simulate payments — no real Pi moves</p>
            </div>
            {mode === 'test' && (
              <span className="text-[12px] font-semibold text-[var(--pp-status-pending-ink)]">Active</span>
            )}
          </button>
          <button
            type="button"
            onClick={() => {
              setMode('live');
              setModeSheetOpen(false);
              showToast('Switched to Live mode');
            }}
            className={`w-full min-h-[64px] px-4 py-3 rounded-2xl border text-left flex items-center justify-between transition ${
              mode === 'live'
                ? 'bg-[var(--pp-status-paid-bg)] border-[var(--pp-accent-teal)]'
                : 'bg-white border-[var(--pp-border-hairline)]'
            }`}
          >
            <div>
              <p className="text-[15px] font-semibold text-[var(--pp-ink-primary)]">Live mode</p>
              <p className="text-[13px] text-[var(--pp-ink-secondary)]">Accept real Pi directly to your Pi wallet</p>
            </div>
            {mode === 'live' && (
              <span className="text-[12px] font-semibold text-[#047857]">Active</span>
            )}
          </button>
        </div>
      </BottomSheet>

      {/* Account & Settings Slide-Up Sheet (with Billing & Plans nested inside) */}
      <BottomSheet
        open={accountSheetOpen}
        onClose={() => setAccountSheetOpen(false)}
        title={merchantName}
        subtitle={`@${me?.piUsername ?? 'pioneer'} · ${me?.tier === 'studio' ? 'PegPay Studio' : me?.tier === 'pro' ? 'PegPay Pro' : 'Starter plan'}`}
      >
        <div className="space-y-4">
          <div className="bg-white border border-[var(--pp-border-hairline)] rounded-2xl divide-y divide-[var(--pp-border-inset)] overflow-hidden">
            <button
              type="button"
              onClick={() => {
                setAccountSheetOpen(false);
                setBillingSheetOpen(true);
              }}
              className="w-full min-h-[60px] px-4 py-3 flex items-center justify-between gap-3 text-left hover:bg-[#F8FAFC]"
            >
              <div className="flex items-center gap-3 min-w-0">
                <div className="w-10 h-10 rounded-xl bg-[var(--pp-bg-warm)] text-[var(--pp-accent-teal)] flex items-center justify-center shrink-0">
                  <CreditCardIcon className="w-5 h-5" />
                </div>
                <div className="min-w-0">
                  <p className="text-[15px] font-semibold text-[var(--pp-ink-primary)]">Billing, invoices &amp; plans</p>
                  <p className="text-[12px] text-[var(--pp-ink-muted)]">
                    {me?.tier === 'studio' ? 'PegPay Studio active' : me?.tier === 'pro' ? 'PegPay Pro active' : 'Starter (Free) · Upgrade to Pro or Studio'}
                  </p>
                </div>
              </div>
              <ChevronRightIcon className="w-4 h-4 text-[var(--pp-ink-muted)] shrink-0" />
            </button>

            <a
              href="/support"
              className="w-full min-h-[52px] px-4 py-3 flex items-center justify-between text-[15px] font-semibold text-[#0F6B70] hover:bg-[#F8FAFC]"
            >
              <span>Help &amp; feedback</span>
              <ChevronRightIcon className="w-4 h-4 text-[var(--pp-ink-muted)]" />
            </a>
            <a
              href="/terms"
              className="w-full min-h-[52px] px-4 py-3 flex items-center justify-between text-[15px] font-medium text-[var(--pp-ink-primary)] hover:bg-[#F8FAFC]"
            >
              <span>Terms of Service</span>
              <ChevronRightIcon className="w-4 h-4 text-[var(--pp-ink-muted)]" />
            </a>
            <a
              href="/privacy"
              className="w-full min-h-[52px] px-4 py-3 flex items-center justify-between text-[15px] font-medium text-[var(--pp-ink-primary)] hover:bg-[#F8FAFC]"
            >
              <span>Privacy Policy</span>
              <ChevronRightIcon className="w-4 h-4 text-[var(--pp-ink-muted)]" />
            </a>
            <a
              href="/refund"
              className="w-full min-h-[52px] px-4 py-3 flex items-center justify-between text-[15px] font-medium text-[var(--pp-ink-primary)] hover:bg-[#F8FAFC]"
            >
              <span>Refund Policy</span>
              <ChevronRightIcon className="w-4 h-4 text-[var(--pp-ink-muted)]" />
            </a>
          </div>

          <button
            type="button"
            onClick={handleSignOut}
            className="w-full min-h-[48px] px-4 rounded-xl bg-[var(--pp-status-failed-bg)] text-[var(--pp-status-failed-ink)] text-[15px] font-semibold"
          >
            Sign out
          </button>
        </div>
      </BottomSheet>

      {/* Nested Billing / Plans / Invoices / Subscriptions Sheet */}
      <BottomSheet
        open={billingSheetOpen}
        onClose={() => setBillingSheetOpen(false)}
        title="Billing &amp; plans"
        subtitle="Pro plan, recurring subscriptions &amp; invoices"
      >
        <BillingTab
          mode={mode}
          onToast={showToast}
          tier={me?.tier ?? 'free'}
          onUpgraded={() => {
            void loadMe();
          }}
        />
      </BottomSheet>

      <SuccessToast message={toast} />
    </div>
  );
};
