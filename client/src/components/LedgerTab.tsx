import React, { useEffect, useState, useCallback } from 'react';
import { listLedger, listWebhooks, refundCharge, createCheckoutLink, type LedgerEntry, type WebhookDeliveryRow } from '../api';
import { EmptyState, ErrorState, FieldError } from './States';
import { humanItemTitle } from '../utils/itemTitle';
import { BottomSheet, ConfirmSheet } from './BottomSheet';
import { ChevronRightIcon, ReceiptIcon } from './Icons';
import { PaymentTimeline } from './PaymentTimeline';
import { comparePaymentStroops, shortPaymentTopUp, storedAmountForExactPi } from '../utils/stroops';
import { csvCell } from '../utils/csvCell';

function fmtPi(n: number): string {
  return n >= 100 ? n.toFixed(2) : n >= 1 ? n.toFixed(4).replace(/\.?0+$/, '') : n.toFixed(6).replace(/\.?0+$/, '');
}

function piToUsd(pi: number, entry: LedgerEntry): number {
  const quotedPi = entry.pi_amount_quoted;
  if (!quotedPi || !entry.usd_amount) return pi * (entry.pi_usd_rate || 0);
  return (pi / quotedPi) * entry.usd_amount;
}

function fmtDate(ts: number): string {
  return new Date(ts).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function statusInfo(status: string): { label: string; cls: string; explain: string } {
  switch (status) {
    case 'completed':
      return {
        label: 'Paid',
        cls: 'bg-[var(--pp-status-paid-bg)] text-[#047857]',
        explain: 'Payment confirmed on Pi Network. PegPay never holds your funds.',
      };
    case 'pending':
    case 'approved':
      return {
        label: 'Pending',
        cls: 'bg-[var(--pp-status-pending-bg)] text-[var(--pp-status-pending-ink)]',
        explain: 'Waiting for your customer to confirm in Pi Wallet.',
      };
    case 'expired':
      return {
        label: 'Expired',
        cls: 'bg-[#F1F5F9] text-[var(--pp-ink-secondary)]',
        explain: 'The 90-second rate lock expired before completion. The customer was not charged.',
      };
    case 'failed':
    case 'rejected':
      return {
        label: 'Failed',
        cls: 'bg-[var(--pp-status-failed-bg)] text-[var(--pp-status-failed-ink)]',
        explain: 'Payment did not go through. Your customer was not charged.',
      };
    case 'refunded':
      return {
        label: 'Refunded',
        cls: 'bg-[#F1F5F9] text-[var(--pp-ink-secondary)]',
        explain: 'Refund recorded on this payment.',
      };
    default:
      return {
        label: status,
        cls: 'bg-[#F1F5F9] text-[var(--pp-ink-secondary)]',
        explain: 'Payment status updated.',
      };
  }
}

const FILTERS: Array<{ key: string; label: string }> = [
  { key: 'all', label: 'All' },
  { key: 'completed', label: 'Completed' },
  { key: 'pending', label: 'Pending' },
  { key: 'expired', label: 'Expired' },
  { key: 'failed', label: 'Failed' },
  { key: 'refunded', label: 'Refunded' },
];

export interface TopUpLinkPrefill {
  title: string;
  /** Exact Pi shortfall to prefill in the Pi amount field. */
  piAmount: string;
  diffPi: string;
}

export const LedgerTab: React.FC<{
  mode: 'test' | 'live';
  initialStatus?: string;
  onToast: (msg: string) => void;
  onCreatePaymentLink?: () => void;
  onCreateTopUpLink?: (prefill: TopUpLinkPrefill) => void;
}> = ({ mode, initialStatus = 'all', onToast, onCreatePaymentLink, onCreateTopUpLink }) => {
  const [entries, setEntries] = useState<LedgerEntry[]>([]);
  const [statusFilter, setStatusFilter] = useState(initialStatus);
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [selected, setSelected] = useState<LedgerEntry | null>(null);
  const [copiedShortfallFor, setCopiedShortfallFor] = useState<string | null>(null);
  const [topUpCreating, setTopUpCreating] = useState(false);
  const [topUpResult, setTopUpResult] = useState<{ entryId: string; url: string } | null>(null);
  const [topUpError, setTopUpError] = useState<string | null>(null);

  const copyExactShortfall = async (entryId: string, shortfallPi: string) => {
    try {
      await navigator.clipboard.writeText(shortfallPi);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = shortfallPi;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
    }
    setCopiedShortfallFor(entryId);
    onToast('Exact amount copied: ' + shortfallPi + ' Pi');
    window.setTimeout(() => setCopiedShortfallFor((cur) => (cur === entryId ? null : cur)), 2000);
  };

  /** 1-tap: create a top-up payment link for exactly the Pi shortfall. */
  const createExactTopUpLink = async (entry: LedgerEntry, shortfallPi: string) => {
    const stored = storedAmountForExactPi(shortfallPi, entry.pi_usd_rate);
    if (stored <= 0) {
      setTopUpError('The locked rate for this payment is unavailable. Use "Adjust in Links" instead.');
      return;
    }
    setTopUpCreating(true);
    setTopUpError(null);
    try {
      const created = await createCheckoutLink({
        title: 'Top-up for ' + humanItemTitle(entry),
        usdAmount: stored,
        mode: entry.mode ?? mode,
      });
      const url = window.location.origin + '/pay/' + encodeURIComponent(created.checkoutLink.slug);
      setTopUpResult({ entryId: entry.id, url });
      onToast('Top-up link created for ' + shortfallPi + ' Pi');
    } catch (err) {
      setTopUpError(err instanceof Error ? err.message : 'Could not create the top-up link. Try again.');
    } finally {
      setTopUpCreating(false);
    }
  };
  const [deliveries, setDeliveries] = useState<WebhookDeliveryRow[]>([]);
  const [exporting, setExporting] = useState(false);
  const [refundOpen, setRefundOpen] = useState(false);
  const [refundPi, setRefundPi] = useState('');
  const [refundReason, setRefundReason] = useState('Customer requested refund');
  const [refundError, setRefundError] = useState<string | null>(null);
  const [confirmRefund, setConfirmRefund] = useState(false);
  const [submittingRefund, setSubmittingRefund] = useState(false);

  useEffect(() => {
    setStatusFilter(initialStatus);
  }, [initialStatus]);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await listLedger({
        mode,
        status: statusFilter === 'all' ? undefined : statusFilter,
        q: search.trim() || undefined,
      });
      const wh = await listWebhooks().catch(() => ({ deliveries: [] as WebhookDeliveryRow[] }));
      setDeliveries(wh.deliveries ?? []);
      setEntries(res.entries);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Unable to load activity.');
    } finally {
      setLoading(false);
    }
  }, [mode, statusFilter, search]);

  useEffect(() => {
    const t = setTimeout(() => {
      void load();
    }, 150);
    return () => clearTimeout(t);
  }, [load]);

  // Lightweight 15s polling + visibilitychange/focus refresh
  useEffect(() => {
    const refreshQuiet = async () => {
      if (document.visibilityState !== 'visible') return;
      try {
        const res = await listLedger({
          mode,
          status: statusFilter === 'all' ? undefined : statusFilter,
          q: search.trim() || undefined,
        });
        setEntries(res.entries);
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
  }, [mode, statusFilter, search]);

  const openRefundFlow = (entry: LedgerEntry) => {
    const remainingPi = Math.max(0, (entry.pi_amount_paid ?? entry.pi_amount_quoted) - entry.refunded_pi);
    setRefundPi(fmtPi(remainingPi));
    setRefundReason('Customer requested refund');
    setRefundError(null);
    setRefundOpen(true);
  };

  const validateAndAskRefund = () => {
    if (!selected) return;
    const amtPi = Number(refundPi.trim());
    const remainingPi = Math.max(0, (selected.pi_amount_paid ?? selected.pi_amount_quoted) - selected.refunded_pi);
    if (!isFinite(amtPi) || amtPi <= 0 || amtPi > remainingPi + 0.000001) {
      setRefundError('Enter a Pi amount within the remaining refundable amount.');
      return;
    }
    setRefundError(null);
    setConfirmRefund(true);
  };

  const executeRefund = async () => {
    if (!selected) return;
    setSubmittingRefund(true);
    try {
      await refundCharge(selected.id, {
        usdAmount: piToUsd(Number(refundPi.trim()), selected),
        reason: refundReason.trim() || 'Merchant refund',
      });
      setConfirmRefund(false);
      setRefundOpen(false);
      setSelected(null);
      onToast('Refund recorded');
      await load();
    } catch (e) {
      setRefundError(e instanceof Error ? e.message : 'Could not record refund');
      setConfirmRefund(false);
    } finally {
      setSubmittingRefund(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="px-0.5">
        <h1 className="text-[20px] font-semibold text-[var(--pp-ink-primary)]">Activity</h1>
        <p className="text-[13px] text-[var(--pp-ink-muted)] mt-0.5">
          Every {mode === 'test' ? 'test' : 'live'} payment, receipt, and recorded refund.
        </p>
      </div>

      {/* Search */}
      <div>
        <input
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search item, ID, or customer..."
          aria-label="Search activity"
          className="w-full min-h-[44px] px-3.5 rounded-xl bg-white border border-[var(--pp-border-hairline)] text-[15px] text-[var(--pp-ink-primary)] placeholder:text-[var(--pp-ink-muted)]"
        />
      </div>

      <button
        type="button"
        data-csv-export
        disabled={exporting || entries.length === 0}
        onClick={() => {
          setExporting(true);
          try {
            const header = ['payment_id', 'created_at', 'status', 'mode', 'item', 'customer', 'pi_quoted', 'pi_paid', 'pi_refunded'];
            const rows = entries.map((e) => [
              e.id,
              new Date(e.created_at).toISOString(),
              e.status,
              e.mode,
              humanItemTitle(e),
              e.customerHandle || '',
              e.pi_amount_quoted,
              e.pi_amount_paid ?? '',
              e.refunded_pi ?? 0,
            ]);
            const csv = [header, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
            const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = 'pegpay-activity.csv';
            document.body.appendChild(a);
            a.click();
            a.remove();
            URL.revokeObjectURL(url);
            onToast('Activity CSV exported');
          } catch {
            onToast('Could not export CSV');
          } finally {
            setExporting(false);
          }
        }}
        className="w-full min-h-[48px] px-4 rounded-xl bg-white border border-[var(--pp-border-hairline)] text-[14px] font-semibold text-[var(--pp-accent-teal)] disabled:opacity-50"
      >
        {exporting ? 'Exporting…' : 'Export CSV'}
      </button>

      {/* Status Filter Chips (all >=44px, single scrollable row, zero overflow) */}
      <div className="flex gap-2 overflow-x-auto pb-1 -mx-1 px-1" role="tablist" aria-label="Filter by status">
        {FILTERS.map((f) => {
          const active = statusFilter === f.key;
          return (
            <button
              key={f.key}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setStatusFilter(f.key)}
              className={`min-h-[44px] min-w-[44px] px-3.5 rounded-full text-[13px] font-semibold shrink-0 transition ${
                active
                  ? 'bg-[var(--pp-accent-teal)] text-white'
                  : 'bg-white border border-[var(--pp-border-hairline)] text-[var(--pp-ink-secondary)]'
              }`}
            >
              {f.label}
            </button>
          );
        })}
      </div>

      {/* 1px Inset Grouped Activity List */}
      {loading ? (
        <div
          data-activity-loading
          aria-busy="true"
          aria-label="Loading payment matches"
          className="rounded-2xl bg-[#FFFFFF] border border-[#D6CFC4] p-4 space-y-3"
        >
          <div className="w-[72px] h-[24px] rounded-full skeleton-block" />
          <div className="w-full h-5 rounded skeleton-block" />
          <div className="w-full h-5 rounded skeleton-block" />
          <div className="w-full h-5 rounded skeleton-block" />
        </div>
      ) : error ? (
        <ErrorState
          title="We couldn't confirm this payment yet. Your customer's Pi is not affected by this screen."
          message={error}
          actionLabel="Check again"
          onRetry={load}
        />
      ) : entries.length === 0 ? (
        <EmptyState
          icon={<ReceiptIcon className="w-6 h-6" />}
          title={statusFilter === 'all' ? 'No payments to match yet' : 'No matching payments'}
          description={
            statusFilter === 'all'
              ? 'Payments made through your links, POS, or API appear here automatically.'
              : 'No payments match this filter right now.'
          }
          actionLabel={
            statusFilter !== 'all'
              ? 'Show all payments'
              : onCreatePaymentLink
                ? 'Create payment link'
                : undefined
          }
          onAction={
            statusFilter !== 'all'
              ? () => setStatusFilter('all')
              : onCreatePaymentLink
          }
        />
      ) : (
        <section className="bg-white border border-[var(--pp-border-hairline)] rounded-2xl divide-y divide-[var(--pp-border-inset)] overflow-hidden">
          {entries.map((entry) => {
            const st = statusInfo(entry.status);
            return (
              <button
                key={entry.id}
                type="button"
                onClick={() => setSelected(entry)}
                className="w-full min-h-[64px] px-4 py-3 flex items-center justify-between gap-3 text-left hover:bg-[#F8FAFC] transition"
              >
                <div className="min-w-0">
                  <p className="text-[15px] font-semibold text-[var(--pp-ink-primary)] truncate">
                    {humanItemTitle(entry)}
                  </p>
                  <div className="flex flex-wrap items-center gap-1.5 mt-0.5">
                    <span className={`px-2 py-0.5 rounded-full text-[12px] font-semibold ${st.cls}`}>
                      {st.label}
                    </span>
                    {(entry.pi_amount_paid !== null || entry.status === 'completed') && (() => {
                      const match = comparePaymentStroops(entry.pi_amount_quoted, entry.pi_amount_paid ?? entry.pi_amount_quoted);
                      const chipCls =
                        match.status === 'matched'
                          ? 'bg-[#ECFDF5] text-[#0D6E6E]'
                          : 'bg-[#FEF3C7] text-[#92400E]';
                      return (
                        <span
                          data-match-verdict={match.status}
                          className={`px-2 py-0.5 rounded-full text-[12px] font-semibold tabular-nums ${chipCls}`}
                        >
                          {match.label}
                        </span>
                      );
                    })()}
                    <span className="text-[12px] text-[var(--pp-ink-muted)] truncate">{fmtDate(entry.created_at)}</span>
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
        </section>
      )}

      {/* Payment Detail Slide-Up Sheet */}
      <BottomSheet
        open={!!selected && !refundOpen}
        onClose={() => setSelected(null)}
        title={selected ? humanItemTitle(selected) : 'Payment details'}
        subtitle={selected ? fmtDate(selected.created_at) : undefined}
      >
        {selected && (() => {
          const st = statusInfo(selected.status);
          const canRefund = selected.status === 'completed' && selected.usd_amount - selected.refunded_usd > 0.005;
          const hasPaidAmount = selected.pi_amount_paid !== null || selected.status === 'completed';
          const match = hasPaidAmount
            ? comparePaymentStroops(selected.pi_amount_quoted, selected.pi_amount_paid ?? selected.pi_amount_quoted)
            : null;
          return (
            <div className="space-y-4">
              <div className="rounded-2xl bg-[var(--pp-bg-warm)] border border-[var(--pp-bg-warm-border)] p-4 space-y-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className={`inline-block px-2.5 py-1 rounded-full text-[12px] font-semibold ${st.cls}`}>
                    {st.label}
                  </span>
                  {match && (
                    <span
                      data-detail-match-verdict={match.status}
                      className={`inline-block px-2.5 py-1 rounded-full text-[12px] font-semibold tabular-nums ${
                        match.status === 'matched' ? 'bg-[#ECFDF5] text-[#0D6E6E]' : 'bg-[#FEF3C7] text-[#92400E]'
                      }`}
                    >
                      {match.label}
                    </span>
                  )}
                </div>
                <p className="text-[26px] font-bold text-[var(--pp-ink-primary)] tabular-nums">
                  {fmtPi(selected.pi_amount_paid ?? selected.pi_amount_quoted)} Pi
                </p>
                <p className="text-[14px] text-[var(--pp-ink-secondary)] tabular-nums">
                  Quoted {fmtPi(selected.pi_amount_quoted)} Pi
                </p>
                <p className="text-[13px] text-[var(--pp-ink-secondary)] pt-1">{st.explain}</p>
              </div>

              {match && match.status === 'short' && (() => {
                const topUp = shortPaymentTopUp(selected.pi_amount_quoted, selected.pi_amount_paid ?? selected.pi_amount_quoted);
                const created = topUpResult && topUpResult.entryId === selected.id ? topUpResult : null;
                return (
                <div
                  data-short-topup-nudge
                  className="rounded-2xl bg-[#FEF3C7] border border-[#D97706] p-4 space-y-2.5"
                >
                  <p className="text-[14px] font-semibold text-[#92400E]">
                    Buyer paid {topUp.paidPi} Pi of {topUp.quotedPi} Pi. Short by exactly{' '}
                    <span data-exact-shortfall className="tabular-nums">{topUp.shortfallPi} Pi</span>.
                  </p>
                  <p className="text-[13px] text-[#92400E]">
                    Send the buyer a top-up link for the exact difference, matched in integer stroops.
                  </p>
                  <button
                    type="button"
                    data-copy-exact-shortfall
                    onClick={() => void copyExactShortfall(selected.id, topUp.shortfallPi)}
                    className="w-full min-h-[44px] px-4 rounded-xl bg-white border border-[#D97706] text-[#92400E] text-[14px] font-semibold tabular-nums"
                  >
                    {copiedShortfallFor === selected.id ? 'Copied ' + topUp.shortfallPi + ' Pi' : 'Copy exact amount (' + topUp.shortfallPi + ' Pi)'}
                  </button>
                  {!created ? (
                    <button
                      type="button"
                      data-create-topup-link
                      disabled={topUpCreating}
                      onClick={() => void createExactTopUpLink(selected, topUp.shortfallPi)}
                      className="w-full min-h-[44px] px-4 rounded-xl bg-[#0D6E6E] text-white text-[14px] font-semibold disabled:opacity-60"
                    >
                      {topUpCreating ? 'Creating top-up link...' : 'Create top-up link for ' + topUp.shortfallPi + ' Pi'}
                    </button>
                  ) : (
                    <div data-topup-link-ready className="rounded-xl bg-white border border-[#D97706] p-3 space-y-2">
                      <p className="text-[13px] font-semibold text-[#0D6E6E]">Top-up link ready</p>
                      <p className="text-[12px] text-[var(--pp-ink-secondary)] break-all">{created.url}</p>
                      <div className="flex gap-2">
                        <button
                          type="button"
                          onClick={() => {
                            void navigator.clipboard?.writeText(created.url).then(() => onToast('Top-up link copied')).catch(() => onToast('Copy failed'));
                          }}
                          className="flex-1 min-h-[44px] rounded-xl bg-[#0D6E6E] text-white text-[14px] font-semibold"
                        >
                          Copy top-up link
                        </button>
                        <a
                          href={created.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="flex-1 min-h-[44px] inline-flex items-center justify-center rounded-xl border border-[#0D6E6E] text-[#0D6E6E] text-[14px] font-semibold"
                        >
                          Open
                        </a>
                      </div>
                    </div>
                  )}
                  {topUpError && (
                    <p role="alert" data-topup-error className="text-[13px] font-semibold text-[#B91C1C]">{topUpError}</p>
                  )}
                  {onCreateTopUpLink && !created && (
                    <button
                      type="button"
                      data-adjust-topup-in-links
                      onClick={() => {
                        const target = selected;
                        setSelected(null);
                        onCreateTopUpLink({
                          title: 'Top-up for ' + humanItemTitle(target),
                          piAmount: topUp.shortfallPi,
                          diffPi: topUp.shortfallPi,
                        });
                      }}
                      className="w-full min-h-[44px] px-4 rounded-xl text-[#0D6E6E] text-[13px] font-semibold underline"
                    >
                      Adjust in Links before creating
                    </button>
                  )}
                </div>
                );
              })()}

              <PaymentTimeline
                state="populated"
                status={selected.status}
                createdAt={selected.created_at}
                completedAt={selected.completed_at}
              />

              <div className="bg-white border border-[var(--pp-border-hairline)] rounded-2xl divide-y divide-[var(--pp-border-inset)] text-[13px]">
                <div className="px-4 py-3 flex justify-between gap-2">
                  <span className="text-[var(--pp-ink-muted)]">Payment ID</span>
                  <span className="font-mono text-[var(--pp-ink-primary)] truncate">{selected.id}</span>
                </div>
                {selected.refunded_usd > 0 && (
                  <div className="px-4 py-3 flex justify-between gap-2 tabular-nums">
                    <span className="text-[var(--pp-ink-muted)]">Recorded refunds</span>
                    <span className="font-semibold text-[var(--pp-ink-primary)]">{fmtPi(selected.refunded_pi)} Pi</span>
                  </div>
                )}
              </div>

              <div className="bg-white border border-[var(--pp-border-hairline)] rounded-2xl p-4 space-y-2" data-webhook-details>
                <p className="text-[13px] font-semibold text-[var(--pp-ink-primary)]">Webhook delivery</p>
                {(() => {
                  const hits = deliveries.filter((d) => d.charge_id === selected.id);
                  if (hits.length === 0) {
                    return <p className="text-[13px] text-[var(--pp-ink-secondary)]">No webhook delivery recorded for this payment yet.</p>;
                  }
                  return hits.slice(0, 3).map((d) => (
                    <div key={d.id} className="text-[13px] text-[var(--pp-ink-secondary)]">
                      <p className="font-semibold text-[var(--pp-ink-primary)]">{d.event_type} · {d.status}</p>
                      <p>Attempts: {d.attempt_count}{d.last_error ? ` · ${d.last_error}` : ''}</p>
                    </div>
                  ));
                })()}
              </div>

              <div className="space-y-2">
                <a
                  href={`/receipt/${selected.id}`}
                  className="w-full min-h-[52px] px-4 rounded-2xl bg-[var(--pp-accent-teal)] text-white text-[15px] font-semibold flex items-center justify-center"
                >
                  Open receipt
                </a>
                {canRefund && (
                  <button
                    type="button"
                    onClick={() => openRefundFlow(selected)}
                    className="w-full min-h-[44px] px-4 rounded-xl text-[14px] font-semibold text-[var(--pp-status-failed-ink)]"
                  >
                    Record refund
                  </button>
                )}
              </div>
            </div>
          );
        })()}
      </BottomSheet>

      {/* Refund Input Sheet */}
      <BottomSheet
        open={refundOpen && !!selected}
        onClose={() => setRefundOpen(false)}
        title="Record refund"
        subtitle={selected ? `Max ${fmtPi(Math.max(0, (selected.pi_amount_paid ?? selected.pi_amount_quoted) - selected.refunded_pi))} Pi` : undefined}
      >
        <div className="space-y-3">
          <p className="text-[13px] text-[var(--pp-ink-secondary)]">
            PegPay is non-custodial. Recording a refund updates your ledger and customer receipt after you send Pi back from your Pi Wallet.
          </p>
          <label className="block">
            <span className="text-[13px] font-medium text-[var(--pp-ink-secondary)]">Refund amount (Pi)</span>
            <input
              type="number"
              inputMode="decimal"
              step="0.01"
              value={refundPi}
              onChange={(e) => setRefundPi(e.target.value)}
              className="mt-1 w-full min-h-[48px] px-3.5 rounded-xl border border-[#CBD5E1] text-[16px] font-semibold tabular-nums bg-white"
            />
          </label>
          <label className="block">
            <span className="text-[13px] font-medium text-[var(--pp-ink-secondary)]">Reason</span>
            <input
              type="text"
              value={refundReason}
              onChange={(e) => setRefundReason(e.target.value)}
              className="mt-1 w-full min-h-[44px] px-3.5 rounded-xl border border-[#CBD5E1] text-[15px] bg-white"
            />
          </label>
          <FieldError message={refundError} />
          <button
            type="button"
            onClick={validateAndAskRefund}
            className="w-full min-h-[52px] px-4 rounded-2xl bg-[var(--pp-accent-teal)] text-white text-[15px] font-semibold"
          >
            Review refund
          </button>
        </div>
      </BottomSheet>

      {/* Refund Confirmation Sheet */}
      <ConfirmSheet
        open={confirmRefund}
        onClose={() => setConfirmRefund(false)}
        title="Confirm refund record?"
        description={`Record a ${refundPi || '0'} Pi refund on "${selected ? humanItemTitle(selected) : 'this payment'}". Full refunds revoke entitlement automatically.`}
        confirmLabel="Record refund"
        destructive
        busy={submittingRefund}
        onConfirm={executeRefund}
      />
    </div>
  );
};
