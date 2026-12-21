import React, { useEffect, useState, useCallback } from 'react';
import { listLedger, downloadLedgerCsv, refundCharge, type LedgerEntry } from '../api';
import { EmptyState, ErrorState, LoadingSkeleton } from './States';
import { ReceiptIcon } from './Icons';

export const LedgerTab: React.FC<{
  mode: 'test' | 'live';
  onToast: (msg: string) => void;
}> = ({ mode, onToast }) => {
  const [entries, setEntries] = useState<LedgerEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const [exporting, setExporting] = useState(false);

  // Refund drawer state (Feature 6)
  const [refundingId, setRefundingId] = useState<string | null>(null);
  const [refundType, setRefundType] = useState<'full' | 'partial'>('partial');
  const [refundAmount, setRefundAmount] = useState('');
  const [refundReason, setRefundReason] = useState('');
  const [submittingRefund, setSubmittingRefund] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await listLedger({ q: query.trim() || undefined, status: statusFilter, mode });
      setEntries(res.entries);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Unable to load payment ledger.');
    } finally {
      setLoading(false);
    }
  }, [query, statusFilter, mode]);

  useEffect(() => {
    load();
  }, [load]);

  const handleExport = async () => {
    setExporting(true);
    try {
      await downloadLedgerCsv({ q: query.trim() || undefined, status: statusFilter, mode });
      onToast('CSV exported');
    } catch (e) {
      onToast(e instanceof Error ? e.message : 'CSV export failed');
    } finally {
      setExporting(false);
    }
  };

  const handleRefundSubmit = async (entry: LedgerEntry) => {
    setSubmittingRefund(true);
    try {
      const payload =
        refundType === 'full'
          ? { fullRefund: true, reason: refundReason.trim() || undefined }
          : { usdAmount: parseFloat(refundAmount), reason: refundReason.trim() || undefined };
      if (refundType === 'partial' && (!isFinite(payload.usdAmount ?? NaN) || (payload.usdAmount ?? 0) <= 0)) {
        onToast('Enter a valid partial refund USD amount');
        setSubmittingRefund(false);
        return;
      }
      await refundCharge(entry.id, payload);
      setRefundingId(null);
      setRefundAmount('');
      setRefundReason('');
      onToast('Refund recorded (manual Pi payout required)');
      await load();
    } catch (e) {
      onToast(e instanceof Error ? e.message : 'Refund failed');
    } finally {
      setSubmittingRefund(false);
    }
  };

  const statusPill = (s: string) => {
    if (s === 'completed') return 'bg-[#ECFDF5] text-[#047857]';
    if (s === 'refunded' || s === 'partially_refunded') return 'bg-[#FEF3C7] text-[#92400E]';
    if (s === 'failed' || s === 'rejected') return 'bg-[#FEF2F2] text-[#B91C1C]';
    return 'bg-[#F1F5F9] text-[#475569]';
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-2">
        <div>
          <h2 className="text-[16px] font-semibold text-[#0F172A]">Payment ledger</h2>
          <p className="text-[13px] text-[#64748B]">Search customers, issue refunds, and export CSV.</p>
        </div>
        <button
          type="button"
          disabled={exporting}
          onClick={handleExport}
          className="min-h-[44px] px-3.5 rounded-xl bg-[#F5EFE6] border border-[#E6DAC8] text-[#0F6B70] text-[13px] font-semibold shrink-0"
        >
          {exporting ? 'Exporting...' : 'Export CSV'}
        </button>
      </div>

      {/* Search & Filter Controls */}
      <div className="flex gap-2">
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search customer, item, or ID"
          className="flex-1 min-w-0 min-h-[44px] px-3 rounded-xl border border-[#CBD5E1] bg-white text-[14px]"
        />
        <select
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
          aria-label="Filter by status"
          className="min-h-[44px] px-2.5 rounded-xl border border-[#CBD5E1] bg-white text-[13px] shrink-0"
        >
          <option value="all">All</option>
          <option value="completed">Completed</option>
          <option value="partially_refunded">Partial refund</option>
          <option value="refunded">Refunded</option>
          <option value="failed">Failed</option>
          <option value="pending">Pending</option>
        </select>
      </div>

      {loading && <LoadingSkeleton variant="list" />}
      {!loading && error && <ErrorState message={error} onRetry={load} />}
      {!loading && !error && entries.length === 0 && (
        <EmptyState
          icon={<ReceiptIcon className="w-6 h-6" />}
          title="No payments found"
          description={
            query || statusFilter !== 'all'
              ? 'Try clearing your search filter to see all charges.'
              : 'Completed and pending Pi charges will appear here with shareable receipt links.'
          }
          actionLabel={query || statusFilter !== 'all' ? 'Clear filters' : undefined}
          onAction={
            query || statusFilter !== 'all'
              ? () => {
                  setQuery('');
                  setStatusFilter('all');
                }
              : undefined
          }
        />
      )}

      {!loading && !error && entries.length > 0 && (
        <div className="space-y-3">
          {entries.map((entry) => {
            const remainingUsd = Math.max(0, Math.round((entry.usd_amount - entry.refunded_usd) * 100) / 100);
            const canRefund = (entry.status === 'completed' || entry.status === 'partially_refunded') && remainingUsd > 0;
            const isRefunding = refundingId === entry.id;

            return (
              <article key={entry.id} className="bg-white border border-[#E2E8F0] rounded-2xl p-4 space-y-2.5">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="text-[15px] font-semibold text-[#0F172A] truncate">
                      {entry.product_ref ?? 'Pi Checkout Payment'}
                    </p>
                    <p className="text-[13px] text-[#475569] truncate">
                      {entry.customerHandle} · {new Date(entry.created_at).toLocaleDateString()}
                    </p>
                  </div>
                  <div className="text-right shrink-0">
                    <p className="text-[15px] font-bold text-[#0F172A]">${entry.usd_amount.toFixed(2)}</p>
                    <p className="text-[12px] text-[#64748B]">
                      {(entry.pi_amount_paid ?? entry.pi_amount_quoted).toFixed(4)} Pi
                    </p>
                  </div>
                </div>

                <div className="flex items-center justify-between gap-2">
                  <span className={`px-2.5 py-0.5 rounded-full text-[12px] font-semibold capitalize ${statusPill(entry.status)}`}>
                    {entry.status.replace('_', ' ')}
                  </span>
                  {entry.refunded_usd > 0 && (
                    <span className="text-[12px] text-[#92400E]">
                      ${entry.refunded_usd.toFixed(2)} recorded refund
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-2 pt-1">
                  <a
                    href={entry.receiptPath}
                    className="min-h-[40px] px-3 leading-[40px] rounded-xl bg-[#F5EFE6] text-[#0F6B70] text-[13px] font-semibold"
                  >
                    View receipt
                  </a>
                  {canRefund && (
                    <button
                      type="button"
                      onClick={() => {
                        setRefundingId(isRefunding ? null : entry.id);
                        setRefundType('partial');
                        setRefundAmount(remainingUsd.toFixed(2));
                      }}
                      className="min-h-[40px] px-3 rounded-xl bg-[#F1F5F9] text-[#0F172A] text-[13px] font-semibold"
                    >
                      {isRefunding ? 'Close' : 'Refund'}
                    </button>
                  )}
                </div>

                {isRefunding && (
                  <div className="pt-3 mt-2 border-t border-[#F1F5F9] space-y-2.5">
                    <p className="text-[12px] text-[#64748B]">
                      Refunds are marked <strong>Recorded</strong> (manual Pi payout required). Full refunds revoke entitlement.
                    </p>
                    <div className="grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        onClick={() => setRefundType('partial')}
                        className={`min-h-[40px] rounded-xl text-[13px] font-semibold border ${
                          refundType === 'partial'
                            ? 'bg-[#0F6B70] text-white border-[#0F6B70]'
                            : 'bg-white text-[#475569] border-[#CBD5E1]'
                        }`}
                      >
                        Partial USD
                      </button>
                      <button
                        type="button"
                        onClick={() => setRefundType('full')}
                        className={`min-h-[40px] rounded-xl text-[13px] font-semibold border ${
                          refundType === 'full'
                            ? 'bg-[#0F6B70] text-white border-[#0F6B70]'
                            : 'bg-white text-[#475569] border-[#CBD5E1]'
                        }`}
                      >
                        Full (${remainingUsd.toFixed(2)})
                      </button>
                    </div>
                    {refundType === 'partial' && (
                      <input
                        type="number"
                        step="0.01"
                        max={remainingUsd}
                        min="0.01"
                        value={refundAmount}
                        onChange={(e) => setRefundAmount(e.target.value)}
                        placeholder="Refund amount in USD"
                        className="w-full min-h-[44px] px-3 rounded-xl border border-[#CBD5E1] text-[14px]"
                      />
                    )}
                    <input
                      type="text"
                      value={refundReason}
                      onChange={(e) => setRefundReason(e.target.value)}
                      placeholder="Reason (optional)"
                      className="w-full min-h-[44px] px-3 rounded-xl border border-[#CBD5E1] text-[14px]"
                    />
                    <button
                      type="button"
                      disabled={submittingRefund}
                      onClick={() => handleRefundSubmit(entry)}
                      className="w-full min-h-[44px] rounded-xl bg-[#0F6B70] hover:bg-[#0D5C63] text-white text-[14px] font-semibold"
                    >
                      {submittingRefund
                        ? 'Recording refund...'
                        : refundType === 'full'
                          ? `Record full $${remainingUsd.toFixed(2)} refund`
                          : `Record $${parseFloat(refundAmount || '0').toFixed(2)} refund`}
                    </button>
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
};
