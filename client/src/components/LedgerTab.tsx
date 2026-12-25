import React, { useEffect, useState, useCallback } from 'react';
import { listLedger, refundCharge, type LedgerEntry } from '../api';
import { EmptyState, ErrorState, FieldError, LoadingSkeleton } from './States';
import { humanItemTitle } from '../utils/itemTitle';
import { BottomSheet, ConfirmSheet } from './BottomSheet';
import { ChevronRightIcon, ReceiptIcon } from './Icons';

function fmtPi(n: number): string {
  return n >= 100 ? n.toFixed(2) : n >= 1 ? n.toFixed(4).replace(/\.?0+$/, '') : n.toFixed(6).replace(/\.?0+$/, '');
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
  { key: 'completed', label: 'Paid' },
  { key: 'pending', label: 'Pending' },
  { key: 'expired', label: 'Expired' },
  { key: 'failed', label: 'Failed' },
  { key: 'refunded', label: 'Refunded' },
];

export const LedgerTab: React.FC<{
  mode: 'test' | 'live';
  initialStatus?: string;
  onToast: (msg: string) => void;
}> = ({ mode, initialStatus = 'all', onToast }) => {
  const [entries, setEntries] = useState<LedgerEntry[]>([]);
  const [statusFilter, setStatusFilter] = useState(initialStatus);
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [selected, setSelected] = useState<LedgerEntry | null>(null);
  const [refundOpen, setRefundOpen] = useState(false);
  const [refundUsd, setRefundUsd] = useState('');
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
    const remaining = Math.max(0, entry.usd_amount - entry.refunded_usd);
    setRefundUsd(remaining.toFixed(2));
    setRefundReason('Customer requested refund');
    setRefundError(null);
    setRefundOpen(true);
  };

  const validateAndAskRefund = () => {
    if (!selected) return;
    const amt = Number(refundUsd.trim());
    const remaining = Math.max(0, selected.usd_amount - selected.refunded_usd);
    if (!isFinite(amt) || amt <= 0 || amt > remaining + 0.001) {
      setRefundError(`Enter an amount between $0.01 and $${remaining.toFixed(2)}.`);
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
        usdAmount: Number(refundUsd.trim()),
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
              className={`min-h-[44px] px-3.5 rounded-full text-[13px] font-semibold shrink-0 transition ${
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
        <LoadingSkeleton variant="list" />
      ) : error ? (
        <ErrorState title="Could not load activity" message={error} onRetry={load} />
      ) : entries.length === 0 ? (
        <EmptyState
          icon={<ReceiptIcon className="w-6 h-6" />}
          title="No matching payments"
          description={
            statusFilter === 'all'
              ? 'Payments made through your links, POS, or API appear here automatically.'
              : 'No payments match this filter right now.'
          }
          actionLabel={statusFilter !== 'all' ? 'Show all payments' : undefined}
          onAction={statusFilter !== 'all' ? () => setStatusFilter('all') : undefined}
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
                  <div className="flex items-center gap-2 mt-0.5">
                    <span className={`px-2 py-0.5 rounded-full text-[12px] font-semibold ${st.cls}`}>
                      {st.label}
                    </span>
                    <span className="text-[12px] text-[var(--pp-ink-muted)] truncate">{fmtDate(entry.created_at)}</span>
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <div className="text-right">
                    <p className="text-[15px] font-semibold text-[var(--pp-ink-primary)] tabular-nums">
                      {fmtPi(entry.pi_amount_paid ?? entry.pi_amount_quoted)} Pi
                    </p>
                    <p className="text-[12px] text-[var(--pp-ink-muted)] tabular-nums">
                      ≈ ${entry.usd_amount.toFixed(2)}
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
          return (
            <div className="space-y-4">
              <div className="rounded-2xl bg-[var(--pp-bg-warm)] border border-[var(--pp-bg-warm-border)] p-4 space-y-2">
                <span className={`inline-block px-2.5 py-1 rounded-full text-[12px] font-semibold ${st.cls}`}>
                  {st.label}
                </span>
                <p className="text-[26px] font-bold text-[var(--pp-ink-primary)] tabular-nums">
                  {fmtPi(selected.pi_amount_paid ?? selected.pi_amount_quoted)} Pi
                </p>
                <p className="text-[14px] text-[var(--pp-ink-secondary)] tabular-nums">
                  ≈ ${selected.usd_amount.toFixed(2)} USD · 1 Pi = ${selected.pi_usd_rate.toFixed(4)}
                </p>
                <p className="text-[13px] text-[var(--pp-ink-secondary)] pt-1">{st.explain}</p>
              </div>

              <div className="bg-white border border-[var(--pp-border-hairline)] rounded-2xl divide-y divide-[var(--pp-border-inset)] text-[13px]">
                <div className="px-4 py-3 flex justify-between gap-2">
                  <span className="text-[var(--pp-ink-muted)]">Payment ID</span>
                  <span className="font-mono text-[var(--pp-ink-primary)] truncate">{selected.id}</span>
                </div>
                {selected.refunded_usd > 0 && (
                  <div className="px-4 py-3 flex justify-between gap-2 tabular-nums">
                    <span className="text-[var(--pp-ink-muted)]">Recorded refunds</span>
                    <span className="font-semibold text-[var(--pp-ink-primary)]">${selected.refunded_usd.toFixed(2)} USD</span>
                  </div>
                )}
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
        subtitle={selected ? `Max $${Math.max(0, selected.usd_amount - selected.refunded_usd).toFixed(2)} USD` : undefined}
      >
        <div className="space-y-3">
          <p className="text-[13px] text-[var(--pp-ink-secondary)]">
            PegPay is non-custodial. Recording a refund updates your ledger and customer receipt after you send Pi back from your Pi Wallet.
          </p>
          <label className="block">
            <span className="text-[13px] font-medium text-[var(--pp-ink-secondary)]">Refund amount (USD)</span>
            <input
              type="number"
              inputMode="decimal"
              step="0.01"
              value={refundUsd}
              onChange={(e) => setRefundUsd(e.target.value)}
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
        description={`Record a $${(Number(refundUsd) || 0).toFixed(2)} USD refund on "${selected ? humanItemTitle(selected) : 'this payment'}". Full refunds revoke entitlement automatically.`}
        confirmLabel="Record refund"
        destructive
        busy={submittingRefund}
        onConfirm={executeRefund}
      />
    </div>
  );
};
