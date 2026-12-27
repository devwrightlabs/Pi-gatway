import React, { useEffect, useState, useCallback } from 'react';
import {
  getAnalytics,
  getPrice,
  listLedger,
  listCheckoutLinks,
  getPiAppConfig,
  simulateSandboxPayment,
  type AnalyticsResult,
  type PriceResult,
  type LedgerEntry,
  type CheckoutLink,
  type MerchantPiAppStatus,
} from '../api';
import { EmptyState, ErrorState, FieldError, LoadingSkeleton } from './States';
import { humanItemTitle } from '../utils/itemTitle';
import { BottomSheet } from './BottomSheet';
import {
  ChevronRightIcon,
  HomeIcon,
} from './Icons';
import { ProUpgradeCard } from './ProUpgradeCard';

function fmtPi(n: number): string {
  return n >= 100 ? n.toFixed(2) : n >= 1 ? n.toFixed(4).replace(/\.?0+$/, '') : n.toFixed(6).replace(/\.?0+$/, '');
}

function fmtRelative(ts: number): string {
  const diffMin = Math.max(0, Math.round((Date.now() - ts) / 60000));
  if (diffMin < 1) return 'Just now';
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function statusMeta(status: string, directSettlement = false): { label: string; badge: string; explain: string } {
  switch (status) {
    case 'completed':
      return {
        label: 'Paid',
        badge: 'bg-[var(--pp-status-paid-bg)] text-[#047857]',
        explain: directSettlement ? 'Sent directly to your Pi Developer Portal app wallet. No funds are held by PegPay.' : 'Completed in Sandbox / platform mode. Connect your Pi App API key in Developers for direct settlement.',
      };
    case 'pending':
    case 'approved':
      return {
        label: 'Pending',
        badge: 'bg-[var(--pp-status-pending-bg)] text-[var(--pp-status-pending-ink)]',
        explain: 'Waiting for your customer to confirm in Pi Wallet.',
      };
    case 'expired':
      return {
        label: 'Expired',
        badge: 'bg-[#F1F5F9] text-[var(--pp-ink-secondary)]',
        explain: 'The 90-second rate lock expired before payment completed. The customer was not charged.',
      };
    case 'failed':
    case 'rejected':
      return {
        label: 'Failed',
        badge: 'bg-[var(--pp-status-failed-bg)] text-[var(--pp-status-failed-ink)]',
        explain: 'Payment did not go through. Your customer was not charged.',
      };
    case 'refunded':
      return {
        label: 'Refunded',
        badge: 'bg-[#F1F5F9] text-[var(--pp-ink-secondary)]',
        explain: 'Refund recorded on this payment.',
      };
    default:
      return {
        label: status,
        badge: 'bg-[#F1F5F9] text-[var(--pp-ink-secondary)]',
        explain: 'Status updated from Pi Network.',
      };
  }
}

export const HomeTab: React.FC<{
  mode: 'test' | 'live';
  onToast: (msg: string) => void;
  onNavigate: (tab: 'home' | 'links' | 'activity' | 'developers' | 'pos') => void;
  onOpenCreateLink: () => void;
  onOpenBilling: () => void;
  onFilterActivity: (status: string) => void;
  tier?: 'free' | 'pro' | 'studio';
  piApp?: MerchantPiAppStatus | null;
  onUpgraded?: () => void;
}> = ({
  mode,
  onToast,
  onNavigate,
  onOpenCreateLink,
  onOpenBilling,
  onFilterActivity,
  tier = 'free',
  piApp = null,
  onUpgraded,
}) => {
  const [analytics, setAnalytics] = useState<AnalyticsResult | null>(null);
  const [price, setPrice] = useState<PriceResult | null>(null);
  const [recent, setRecent] = useState<LedgerEntry[]>([]);
  const [lastLink, setLastLink] = useState<CheckoutLink | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedEntry, setSelectedEntry] = useState<LedgerEntry | null>(null);
  const [simSheetOpen, setSimSheetOpen] = useState(false);

  // Sandbox simulator state (Test Mode ONLY, tucked inside sheet)
  const [simAmount, setSimAmount] = useState('12.50');
  const [simProduct, setSimProduct] = useState('espresso-bag');
  const [simCustomer, setSimCustomer] = useState('@keisha_pi');
  const [simOutcome, setSimOutcome] = useState<'completed' | 'failed' | 'partial_refund' | 'full_refund'>('completed');
  const [simRunning, setSimRunning] = useState(false);
  const [simError, setSimError] = useState<string | null>(null);
  const [lastReceipt, setLastReceipt] = useState<string | null>(null);
  const [vault, setVault] = useState<MerchantPiAppStatus | null>(piApp);
  const [priceCheckedAt, setPriceCheckedAt] = useState<number | null>(null);
  const [nowTick, setNowTick] = useState(Date.now());

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [a, p, led, lks] = await Promise.all([
        getAnalytics(mode),
        getPrice().catch(() => null),
        listLedger({ mode }).catch(() => ({ entries: [] as LedgerEntry[] })),
        listCheckoutLinks(mode).catch(() => ({ checkoutLinks: [] as CheckoutLink[] })),
      ]);
      setAnalytics(a);
      setPrice(p);
      setRecent(led.entries.slice(0, 5));
      setLastLink(lks.checkoutLinks[0] ?? null);
      if (p) setPriceCheckedAt(Date.now());
      const cfg = await getPiAppConfig().catch(() => null);
      if (cfg?.piApp) setVault(cfg.piApp);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Unable to load merchant activity.');
    } finally {
      setLoading(false);
    }
  }, [mode]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const id = window.setInterval(() => setNowTick(Date.now()), 5000);
    return () => window.clearInterval(id);
  }, []);

  // Lightweight visibility-aware polling (15s) + focus/visibilitychange refresh
  useEffect(() => {
    const refreshQuiet = async () => {
      if (document.visibilityState !== 'visible') return;
      try {
        const [a, p, led, lks] = await Promise.all([
          getAnalytics(mode),
          getPrice().catch(() => null),
          listLedger({ mode }).catch(() => ({ entries: [] as LedgerEntry[] })),
          listCheckoutLinks(mode).catch(() => ({ checkoutLinks: [] as CheckoutLink[] })),
        ]);
        setAnalytics(a);
        setPrice(p);
        setRecent(led.entries.slice(0, 5));
        setLastLink(lks.checkoutLinks[0] ?? null);
      } catch {
        // silent background refresh
      }
    };
    const interval = window.setInterval(() => { void refreshQuiet(); }, 15_000);
    const onVis = () => { if (document.visibilityState === 'visible') void refreshQuiet(); };
    const onFocus = () => { void refreshQuiet(); };
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('focus', onFocus);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('focus', onFocus);
    };
  }, [mode]);

  const runSimulation = async () => {
    if (mode !== 'test') return;
    const usd = parseFloat(simAmount);
    if (!isFinite(usd) || usd <= 0) {
      setSimError('Enter a test amount greater than 0 to simulate.');
      return;
    }
    setSimError(null);
    setSimRunning(true);
    try {
      const res = await simulateSandboxPayment({
        mode: 'test',
        usdAmount: usd,
        productRef: simProduct.trim() || 'sandbox-item',
        customerHandle: simCustomer.trim() || '@sandbox_pioneer',
        outcome: simOutcome,
      });
      setLastReceipt(res.receiptPath);
      onToast('Test payment completed');
      setSimSheetOpen(false);
      await load();
    } catch (e) {
      setSimError(e instanceof Error ? e.message : 'Simulation failed');
    } finally {
      setSimRunning(false);
    }
  };

  if (loading) return <LoadingSkeleton variant="home" />;
  if (error) return <ErrorState title="Could not load Home" message={error} onRetry={load} />;

  const m = analytics?.metrics;
  const paidCount = m?.completedCharges ?? 0;
  const pendingCount = m?.pendingCharges ?? 0;
  const failedCount = m?.failedCharges ?? 0;
  const hasCharges = (m?.totalCharges ?? 0) > 0 || recent.length > 0;
  const directSettlementEnabled = Boolean(mode === 'live' ? vault?.liveKeyConfigured : vault?.testKeyConfigured);
  const corsSet = Boolean(vault?.allowedOrigins && vault.allowedOrigins.length > 0);
  const freshness = (() => {
    const ts = price?.fetchedAt ?? priceCheckedAt;
    if (!ts) return 'Not checked yet';
    const sec = Math.max(0, Math.round((nowTick - ts) / 1000));
    if (sec < 5) return 'Updated just now';
    if (sec < 60) return `Updated ${sec}s ago`;
    return `Updated ${Math.round(sec / 60)}m ago`;
  })();
  const launchpad = [
    { label: 'Connect Pi API key', done: directSettlementEnabled, go: () => onNavigate('developers') },
    { label: 'Set CORS allowlist', done: corsSet, go: () => onNavigate('developers') },
    { label: 'Create first checkout link', done: Boolean(lastLink), go: onOpenCreateLink },
    {
      label: 'Copy SDK embed',
      done: false,
      go: async () => {
        const origin = window.location.origin;
        const slug = lastLink?.slug ?? 'your-link-slug';
        const snippet = `<script src="${origin}/sdk/pegpay.js"><\/script>\n<div id="pegpay-pay"></div>\n<script>PegPay.init({ publishableKey: 'pk_test_...' }); PegPay.mountButton('#pegpay-pay', { productSlug: '${slug}' });<\/script>`;
        try {
          await navigator.clipboard.writeText(snippet);
          onToast('SDK embed copied');
        } catch {
          onNavigate('developers');
        }
      },
    },
  ];
  const launchDone = launchpad.filter((x) => x.done).length;
  const firstPending = recent.find((r) => r.status === 'pending' || r.status === 'approved') ?? null;

  return (
    <div className="space-y-4">
      {/* Proactive Top Nudge Card (Problem-First + Settlement Honesty) */}
      {firstPending ? (
        <section
          aria-label="Pending payment alert"
          className="rounded-2xl bg-[#FEF3C7] border border-[#F59E0B]/40 px-4 py-3 flex items-center justify-between gap-3"
        >
          <div className="min-w-0">
            <p className="text-[13px] font-semibold text-[#92400E] leading-snug">
              {pendingCount > 0 ? pendingCount : 1} pending payment waiting — {firstPending.itemTitle || 'Pi Payment'} ({fmtPi(firstPending.pi_amount_quoted)} Pi)
            </p>
            <p className="text-[12px] text-[#B45309] mt-0.5">
              Check live status so you never wonder if Pi cleared.
            </p>
          </div>
          <button
            type="button"
            onClick={() => setSelectedEntry(firstPending)}
            className="min-h-[44px] px-3.5 rounded-xl bg-white text-[#92400E] border border-[#F59E0B]/40 text-[13px] font-semibold shrink-0 hover:bg-[#FFFBEB] transition"
          >
            Check status ›
          </button>
        </section>
      ) : !directSettlementEnabled ? (
        <section
          aria-label="Connect Pi API key nudge"
          className="rounded-2xl bg-[#FEF3C7] border border-[#F59E0B]/40 px-4 py-3 flex items-center justify-between gap-3"
        >
          <div className="min-w-0">
            <p className="text-[13px] font-semibold text-[#92400E] leading-snug">
              Connect your Pi App API Key in Developers to accept direct live Pi payments (currently in Sandbox test mode)
            </p>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('developers')}
            className="min-h-[44px] px-3.5 rounded-xl bg-white text-[#92400E] border border-[#F59E0B]/40 text-[13px] font-semibold shrink-0 hover:bg-[#FFFBEB] transition"
          >
            Connect key ›
          </button>
        </section>
      ) : (
        <section
          aria-label="Quick setup nudge"
          className="rounded-2xl bg-[#E6F4F4] border border-[var(--pp-accent-teal)]/25 px-4 py-3 flex items-center justify-between gap-3"
        >
          <div className="min-w-0">
            <p className="text-[13px] font-semibold text-[var(--pp-accent-teal)] leading-snug">
              {lastLink ? 'Test your checkout live on sandbox.minepi.com in 30 seconds' : 'Create your first rate-locked payment link in 15 seconds'}
            </p>
          </div>
          <button
            type="button"
            onClick={lastLink ? () => setSimSheetOpen(true) : onOpenCreateLink}
            className="min-h-[44px] px-3.5 rounded-xl bg-white text-[var(--pp-accent-teal)] border border-[var(--pp-accent-teal)]/30 text-[13px] font-semibold shrink-0 hover:bg-[#F0FDFA] transition"
          >
            {lastLink ? 'Run test ›' : 'Create link ›'}
          </button>
        </section>
      )}

      {/* Slim Test-Mode Banner (100% honest) */}
      {mode === 'test' && (
        <div className="rounded-xl bg-[var(--pp-status-pending-bg)] border border-[#FDE68A] px-3.5 py-2.5 flex items-center justify-between gap-2">
          <p className="text-[13px] font-medium text-[var(--pp-status-pending-ink)]">
            Pi Sandbox Test Mode (Test-Pi on sandbox.minepi.com or simulated tests — no Mainnet Pi moves)
          </p>
        </div>
      )}

      {/* Today Summary Card (Warm Sand, zero stored-value/balance wording) */}
      <section className="rounded-2xl bg-[var(--pp-bg-warm)] border border-[var(--pp-bg-warm-border)] p-4 space-y-4">
        <div className="flex items-start justify-between gap-3">
          <div>
            <p className="text-[13px] font-semibold text-[var(--pp-ink-secondary)]">Today</p>
            <p className="text-[28px] leading-[34px] font-bold text-[var(--pp-ink-primary)] tabular-nums mt-1">
              {fmtPi(m?.grossPiVolume ?? 0)} Pi
            </p>
            <p className="text-[14px] text-[var(--pp-ink-secondary)] mt-0.5">
              Pi received today · non-custodial
            </p>
          </div>
          <span className="px-2.5 py-1 rounded-full bg-white/90 border border-[var(--pp-bg-warm-border)] text-[12px] font-semibold text-[var(--pp-accent-teal)] shrink-0">
            {directSettlementEnabled ? 'Direct to Pi Wallet' : 'Sandbox Test Mode'}
          </span>
        </div>

        {/* 3 Separate Tappable Status Counts: Paid · Pending · Failed */}
        <div className="grid grid-cols-3 gap-2">
          <button
            type="button"
            onClick={() => onFilterActivity('completed')}
            className="min-h-[56px] rounded-xl bg-white/95 border border-[var(--pp-bg-warm-border)] px-3 py-2 text-left hover:border-[var(--pp-accent-teal)] transition"
          >
            <p className="text-[12px] font-medium text-[#047857]">Paid</p>
            <p className="text-[18px] font-bold text-[var(--pp-ink-primary)] tabular-nums mt-0.5">{paidCount}</p>
          </button>
          <button
            type="button"
            onClick={() => onFilterActivity('pending')}
            className="min-h-[56px] rounded-xl bg-white/95 border border-[var(--pp-bg-warm-border)] px-3 py-2 text-left hover:border-[var(--pp-accent-teal)] transition"
          >
            <p className="text-[12px] font-medium text-[var(--pp-status-pending-ink)]">Pending</p>
            <p className="text-[18px] font-bold text-[var(--pp-ink-primary)] tabular-nums mt-0.5">{pendingCount}</p>
          </button>
          <button
            type="button"
            onClick={() => onFilterActivity('failed')}
            className="min-h-[56px] rounded-xl bg-white/95 border border-[var(--pp-bg-warm-border)] px-3 py-2 text-left hover:border-[var(--pp-accent-teal)] transition"
          >
            <p className="text-[12px] font-medium text-[var(--pp-status-failed-ink)]">Failed</p>
            <p className="text-[18px] font-bold text-[var(--pp-ink-primary)] tabular-nums mt-0.5">{failedCount}</p>
          </button>
        </div>
      </section>

      {/* Compact Live Rate Line */}
      <section className="rounded-2xl bg-white border border-[var(--pp-border-hairline)] px-4 py-3 flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[13px] font-semibold text-[var(--pp-ink-primary)] tabular-nums truncate">
            {price?.piUsdRate ? 'Live Pi rate ready' : 'Pi price feed paused'}
          </p>
          <p className="text-[12px] text-[var(--pp-ink-muted)] truncate mt-0.5">
            {price?.isLive ? `${freshness} · median of Gate.io, OKX, Bitget` : 'Quoting resumes when live feeds respond'}
          </p>
        </div>
        <span
          className={`px-2.5 py-1 rounded-full text-[12px] font-semibold shrink-0 ${
            price?.isLive
              ? 'bg-[var(--pp-status-paid-bg)] text-[#047857]'
              : 'bg-[var(--pp-status-failed-bg)] text-[var(--pp-status-failed-ink)]'
          }`}
        >
          {price?.isLive ? 'Live' : 'Paused'}
        </span>
      </section>

      {/* Merchant Launchpad checklist */}
      <section aria-label="Merchant Launchpad" data-launchpad className="rounded-2xl bg-white border border-[var(--pp-border-hairline)] p-4 space-y-2">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-[16px] font-semibold text-[var(--pp-ink-primary)]">Merchant Launchpad</h2>
          <span className="text-[12px] font-semibold text-[var(--pp-accent-teal)] tabular-nums">{launchDone} of {launchpad.length} done</span>
        </div>
        <ul className="divide-y divide-[var(--pp-border-inset)]">
          {launchpad.map((item) => (
            <li key={item.label}>
              <button
                type="button"
                onClick={() => { void item.go(); }}
                className="w-full min-h-[48px] py-2 flex items-center gap-3 text-left"
              >
                <span
                  aria-hidden="true"
                  className={`w-6 h-6 rounded-full inline-flex items-center justify-center text-[12px] font-bold shrink-0 ${
                    item.done ? 'bg-[var(--pp-status-paid-bg)] text-[#047857]' : 'bg-[#F1F5F9] text-[var(--pp-ink-secondary)]'
                  }`}
                >
                  {item.done ? '✓' : '·'}
                </span>
                <span className="flex-1 text-[14px] font-semibold text-[var(--pp-ink-primary)]">{item.label}</span>
                <span className="text-[12px] font-semibold text-[var(--pp-ink-muted)]">{item.done ? 'Done' : 'Start'}</span>
              </button>
            </li>
          ))}
        </ul>
      </section>

      {/* Quick Actions: New Link, POS QR, Copy Plugin Snippet, Test API */}
      <section aria-label="Quick actions" className="grid grid-cols-2 gap-2">
        {[
          { label: 'New Link', go: onOpenCreateLink },
          { label: 'POS QR', go: () => onNavigate('pos') },
          {
            label: 'Copy Plugin Snippet',
            go: async () => {
              const origin = window.location.origin;
              const slug = lastLink?.slug ?? 'your-link-slug';
              const snippet = `<script src="${origin}/sdk/pegpay.js"><\/script>\n<div id="pegpay-pay"></div>\n<script>PegPay.init({ publishableKey: 'pk_test_...' }); PegPay.mountButton('#pegpay-pay', { productSlug: '${slug}' });<\/script>`;
              try {
                await navigator.clipboard.writeText(snippet);
                onToast('Plugin snippet copied');
              } catch {
                onNavigate('developers');
              }
            },
          },
          { label: 'Test API', go: () => onNavigate('developers') },
        ].map((a) => (
          <button
            key={a.label}
            type="button"
            onClick={() => { void a.go(); }}
            className="min-h-[56px] rounded-2xl bg-white border border-[var(--pp-border-hairline)] px-3 py-3 text-[14px] font-semibold text-[var(--pp-ink-primary)] hover:border-[var(--pp-accent-teal)] transition"
          >
            {a.label}
          </button>
        ))}
      </section>

      <button
        type="button"
        onClick={onOpenBilling}
        className="w-full min-h-[44px] px-3 rounded-xl text-[13px] font-semibold text-[var(--pp-accent-teal)]"
      >
        Plans &amp; billing
      </button>

      {/* Recent Activity (1px Inset List) */}
      <section className="space-y-2">
        <div className="flex items-center justify-between px-0.5">
          <h2 className="text-[16px] font-semibold text-[var(--pp-ink-primary)]">Recent activity</h2>
          <button
            type="button"
            onClick={() => onFilterActivity('all')}
            className="min-h-[44px] px-2 text-[13px] font-semibold text-[var(--pp-accent-teal)] inline-flex items-center"
          >
            See all
          </button>
        </div>

        {!hasCharges ? (
          <EmptyState
            icon={<HomeIcon className="w-6 h-6" />}
            title="No payments yet"
            description="Create a payment link or open POS to accept your first Pi payment directly to your wallet."
            actionLabel="Create payment link"
            onAction={onOpenCreateLink}
          />
        ) : (
          <div className="bg-white border border-[var(--pp-border-hairline)] rounded-2xl divide-y divide-[var(--pp-border-inset)] overflow-hidden">
            {recent.map((entry) => {
              const sm = statusMeta(entry.status, directSettlementEnabled);
              return (
                <button
                  key={entry.id}
                  type="button"
                  onClick={() => setSelectedEntry(entry)}
                  className="w-full min-h-[64px] px-4 py-3 flex items-center justify-between gap-3 text-left hover:bg-[#F8FAFC] transition"
                >
                  <div className="min-w-0">
                    <p className="text-[15px] font-semibold text-[var(--pp-ink-primary)] truncate">
                      {humanItemTitle(entry)}
                    </p>
                    <div className="flex items-center gap-2 mt-0.5">
                      <span className={`px-2 py-0.5 rounded-full text-[12px] font-semibold ${sm.badge}`}>
                        {sm.label}
                      </span>
                      <span className="text-[12px] text-[var(--pp-ink-muted)]">{fmtRelative(entry.created_at)}</span>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <div className="text-right">
                      <p className="text-[15px] font-semibold text-[var(--pp-ink-primary)] tabular-nums">
                        {fmtPi(entry.pi_amount_paid ?? entry.pi_amount_quoted)} Pi
                      </p>
                    </div>
                    <ChevronRightIcon className="w-4 h-4 text-[var(--pp-ink-muted)]" />
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </section>

      {/* Collapsed Test-Mode Sandbox Simulator Row (Expands in Sheet) */}
      {mode === 'test' && (
        <section className="bg-white border border-[var(--pp-border-hairline)] rounded-2xl overflow-hidden">
          <button
            type="button"
            onClick={() => setSimSheetOpen(true)}
            className="w-full min-h-[56px] px-4 py-3 flex items-center justify-between gap-3 text-left hover:bg-[#F8FAFC] transition"
          >
            <div className="min-w-0">
              <p className="text-[15px] font-semibold text-[var(--pp-ink-primary)]">Sandbox simulator</p>
              <p className="text-[12px] text-[var(--pp-ink-muted)]">
                Simulate a test payment, receipt, or refund
              </p>
            </div>
            <ChevronRightIcon className="w-4 h-4 text-[var(--pp-ink-muted)] shrink-0" />
          </button>
        </section>
      )}

      {/* Quiet Pro Plan Inset Row */}
      <ProUpgradeCard tier={tier} onToast={onToast} onUpgraded={onUpgraded ?? (() => {})} />

      {/* Single Thumb-Zone Primary CTA */}
      <div className="pt-1">
        <button
          type="button"
          onClick={onOpenCreateLink}
          className="w-full min-h-[52px] px-4 py-3.5 rounded-2xl bg-[var(--pp-accent-teal)] hover:bg-[var(--pp-accent-teal-hover)] text-white text-[16px] font-semibold shadow-sm transition"
        >
          Create payment link
        </button>
      </div>

      {/* Payment Detail Slide-Up Sheet */}
      <BottomSheet
        open={!!selectedEntry}
        onClose={() => setSelectedEntry(null)}
        title={selectedEntry ? humanItemTitle(selectedEntry) : 'Payment details'}
        subtitle={selectedEntry ? fmtRelative(selectedEntry.created_at) : undefined}
      >
        {selectedEntry && (() => {
          const sm = statusMeta(selectedEntry.status, directSettlementEnabled);
          return (
            <div className="space-y-4">
              <div className="rounded-2xl bg-[var(--pp-bg-warm)] border border-[var(--pp-bg-warm-border)] p-4">
                <span className={`inline-block px-2.5 py-1 rounded-full text-[12px] font-semibold ${sm.badge}`}>
                  {sm.label}
                </span>
                <p className="text-[26px] font-bold text-[var(--pp-ink-primary)] tabular-nums mt-2">
                  {fmtPi(selectedEntry.pi_amount_paid ?? selectedEntry.pi_amount_quoted)} Pi
                </p>
                <p className="text-[13px] text-[var(--pp-ink-secondary)] mt-2">{sm.explain}</p>
              </div>
              <div className="space-y-2">
                <a
                  href={`/receipt/${selectedEntry.id}`}
                  className="w-full min-h-[48px] px-4 rounded-xl bg-[var(--pp-accent-teal)] text-white text-[15px] font-semibold flex items-center justify-center"
                >
                  View receipt
                </a>
                <button
                  type="button"
                  onClick={() => {
                    setSelectedEntry(null);
                    onFilterActivity('all');
                  }}
                  className="w-full min-h-[44px] px-4 rounded-xl text-[14px] font-medium text-[var(--pp-ink-secondary)]"
                >
                  Open in Activity
                </button>
              </div>
            </div>
          );
        })()}
      </BottomSheet>

      {/* Sandbox Simulator Slide-Up Sheet (Test Mode only) */}
      <BottomSheet
        open={simSheetOpen}
        onClose={() => setSimSheetOpen(false)}
        title="Sandbox simulator"
        subtitle="Test checkout, receipts & refunds — no real Pi moves"
      >
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-3">
            <label className="block">
              <span className="text-[13px] font-medium text-[var(--pp-ink-secondary)]">Test amount</span>
              <input
                type="number"
                step="0.01"
                min="0.50"
                value={simAmount}
                onChange={(e) => setSimAmount(e.target.value)}
                className="mt-1 w-full min-h-[44px] px-3 rounded-xl border border-[#CBD5E1] text-[15px] bg-white tabular-nums"
              />
            </label>
            <label className="block">
              <span className="text-[13px] font-medium text-[var(--pp-ink-secondary)]">Outcome</span>
              <select
                value={simOutcome}
                onChange={(e) => setSimOutcome(e.target.value as typeof simOutcome)}
                className="mt-1 w-full min-h-[44px] px-3 rounded-xl border border-[#CBD5E1] text-[15px] bg-white"
              >
                <option value="completed">Completed</option>
                <option value="partial_refund">Partial refund</option>
                <option value="full_refund">Full refund</option>
                <option value="failed">Failed</option>
              </select>
            </label>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <label className="block">
              <span className="text-[13px] font-medium text-[var(--pp-ink-secondary)]">Item name</span>
              <input
                type="text"
                value={simProduct}
                onChange={(e) => setSimProduct(e.target.value)}
                className="mt-1 w-full min-h-[44px] px-3 rounded-xl border border-[#CBD5E1] text-[15px] bg-white"
              />
            </label>
            <label className="block">
              <span className="text-[13px] font-medium text-[var(--pp-ink-secondary)]">Customer</span>
              <input
                type="text"
                value={simCustomer}
                onChange={(e) => setSimCustomer(e.target.value)}
                className="mt-1 w-full min-h-[44px] px-3 rounded-xl border border-[#CBD5E1] text-[15px] bg-white"
              />
            </label>
          </div>
          <FieldError message={simError} />
          <button
            type="button"
            disabled={simRunning}
            onClick={runSimulation}
            className="w-full min-h-[52px] px-4 rounded-2xl bg-[var(--pp-accent-teal)] hover:bg-[var(--pp-accent-teal-hover)] disabled:opacity-60 text-white text-[15px] font-semibold transition"
          >
            {simRunning ? 'Running test payment...' : 'Simulate test payment'}
          </button>
          {lastReceipt && (
            <a
              href={lastReceipt}
              className="w-full min-h-[44px] flex items-center justify-center text-[14px] font-semibold text-[var(--pp-accent-teal)]"
            >
              Open last test receipt
            </a>
          )}
        </div>
      </BottomSheet>
    </div>
  );
};
