import React, { useEffect, useState, useCallback } from 'react';
import { listInvoices, createInvoice, remindInvoice, updateInvoiceStatus, type Invoice } from '../api';
import { EmptyState, ErrorState, LoadingSkeleton } from './States';
import { CopyIcon, RepeatIcon } from './Icons';

export const BillingTab: React.FC<{
  mode: 'test' | 'live';
  onToast: (msg: string) => void;
}> = ({ mode, onToast }) => {
  const [invoices, setInvoices] = useState<Invoice[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);

  const [customerHandle, setCustomerHandle] = useState('@');
  const [title, setTitle] = useState('');
  const [usdAmount, setUsdAmount] = useState('25.00');
  const [interval, setIntervalVal] = useState<'monthly' | 'weekly' | 'yearly' | 'one_time'>('monthly');
  const [dueDays, setDueDays] = useState('7');
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await listInvoices(mode);
      setInvoices(res.invoices);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Unable to load invoices.');
    } finally {
      setLoading(false);
    }
  }, [mode]);

  useEffect(() => {
    load();
  }, [load]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    const usd = parseFloat(usdAmount);
    const days = parseInt(dueDays, 10) || 7;
    if (!title.trim() || !customerHandle.trim() || !isFinite(usd) || usd <= 0) {
      onToast('Fill in customer, title, and valid amount');
      return;
    }
    setSaving(true);
    try {
      await createInvoice({
        customerHandle: customerHandle.trim(),
        title: title.trim(),
        usdAmount: usd,
        interval,
        dueDate: Date.now() + days * 86_400_000,
        mode,
      });
      setTitle('');
      setShowForm(false);
      onToast('Billing link created');
      await load();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not create invoice');
    } finally {
      setSaving(false);
    }
  };

  const handleRemind = async (id: string) => {
    try {
      await remindInvoice(id);
      onToast('Due-date reminder logged');
      await load();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not log reminder');
    }
  };

  const handleCancel = async (id: string) => {
    try {
      await updateInvoiceStatus(id, 'cancelled');
      onToast('Invoice cancelled');
      await load();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not update invoice');
    }
  };

  const origin = typeof window !== 'undefined' ? window.location.origin : 'https://pi-gateway-app.pages.dev';

  const badgeClass = (status: Invoice['status']) => {
    if (status === 'paid') return 'bg-[#ECFDF5] text-[#047857]';
    if (status === 'overdue') return 'bg-[#FEF2F2] text-[#B91C1C]';
    if (status === 'cancelled') return 'bg-[#F1F5F9] text-[#64748B]';
    return 'bg-[#F5EFE6] text-[#0F6B70]';
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-2">
        <div>
          <h2 className="text-[16px] font-semibold text-[#0F172A]">Subscriptions &amp; invoices</h2>
          <p className="text-[13px] text-[#64748B]">Recurring Pi billing links with due-date tracking.</p>
        </div>
        <button
          type="button"
          onClick={() => setShowForm((v) => !v)}
          className="min-h-[44px] px-3.5 rounded-xl bg-[#0F6B70] hover:bg-[#0D5C63] text-white text-[14px] font-semibold shrink-0"
        >
          {showForm ? 'Close' : 'New invoice'}
        </button>
      </div>

      {showForm && (
        <form onSubmit={handleCreate} className="bg-white border border-[#E2E8F0] rounded-2xl p-4 space-y-3">
          <label className="block">
            <span className="text-[12px] font-medium text-[#475569]">Customer Pi handle</span>
            <input
              type="text"
              required
              placeholder="@keisha_pi"
              value={customerHandle}
              onChange={(e) => setCustomerHandle(e.target.value)}
              className="mt-1 w-full min-h-[44px] px-3 rounded-xl border border-[#CBD5E1] text-[14px]"
            />
          </label>
          <label className="block">
            <span className="text-[12px] font-medium text-[#475569]">Plan or invoice title</span>
            <input
              type="text"
              required
              placeholder="Monthly Coffee Club"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              className="mt-1 w-full min-h-[44px] px-3 rounded-xl border border-[#CBD5E1] text-[14px]"
            />
          </label>
          <div className="grid grid-cols-3 gap-2">
            <label className="block">
              <span className="text-[12px] font-medium text-[#475569]">USD</span>
              <input
                type="number"
                step="0.01"
                min="0.50"
                required
                value={usdAmount}
                onChange={(e) => setUsdAmount(e.target.value)}
                className="mt-1 w-full min-h-[44px] px-2.5 rounded-xl border border-[#CBD5E1] text-[14px]"
              />
            </label>
            <label className="block">
              <span className="text-[12px] font-medium text-[#475569]">Interval</span>
              <select
                value={interval}
                onChange={(e) => setIntervalVal(e.target.value as typeof interval)}
                className="mt-1 w-full min-h-[44px] px-2 rounded-xl border border-[#CBD5E1] text-[13px] bg-white"
              >
                <option value="monthly">Monthly</option>
                <option value="weekly">Weekly</option>
                <option value="yearly">Yearly</option>
                <option value="one_time">One-time</option>
              </select>
            </label>
            <label className="block">
              <span className="text-[12px] font-medium text-[#475569]">Due in days</span>
              <input
                type="number"
                min="1"
                max="365"
                value={dueDays}
                onChange={(e) => setDueDays(e.target.value)}
                className="mt-1 w-full min-h-[44px] px-2.5 rounded-xl border border-[#CBD5E1] text-[14px]"
              />
            </label>
          </div>
          <button
            type="submit"
            disabled={saving}
            className="w-full min-h-[44px] px-4 py-3 rounded-xl bg-[#0F6B70] hover:bg-[#0D5C63] text-white text-[15px] font-semibold"
          >
            {saving ? 'Creating...' : 'Create billing link'}
          </button>
        </form>
      )}

      {loading && <LoadingSkeleton variant="list" />}
      {!loading && error && <ErrorState message={error} onRetry={load} />}
      {!loading && !error && invoices.length === 0 && !showForm && (
        <EmptyState
          icon={<RepeatIcon className="w-6 h-6" />}
          title="No invoices or subscriptions"
          description="Send recurring or one-time Pi billing links with due dates and payment reminders."
          actionLabel="Create invoice"
          onAction={() => setShowForm(true)}
        />
      )}

      {!loading && !error && invoices.length > 0 && (
        <div className="space-y-3">
          {invoices.map((inv) => {
            const shareUrl = `${origin}/invoice/${inv.id}`;
            return (
              <article key={inv.id} className="bg-white border border-[#E2E8F0] rounded-2xl p-4 space-y-2.5">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="text-[15px] font-semibold text-[#0F172A] truncate">{inv.title}</p>
                    <p className="text-[13px] text-[#475569]">
                      {inv.customer_handle} · ${inv.usd_amount.toFixed(2)} · {inv.interval.replace('_', ' ')}
                    </p>
                  </div>
                  <span className={`px-2.5 py-1 rounded-full text-[12px] font-semibold capitalize shrink-0 ${badgeClass(inv.status)}`}>
                    {inv.status}
                  </span>
                </div>

                <p className="text-[12px] text-[#64748B]">
                  Due {new Date(inv.due_date).toLocaleDateString()}
                  {inv.reminder_count > 0 ? ` · ${inv.reminder_count} reminder(s) logged` : ''}
                </p>

                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <button
                    type="button"
                    onClick={async () => {
                      await navigator.clipboard?.writeText(shareUrl).catch(() => null);
                      onToast('Invoice link copied');
                    }}
                    className="min-h-[40px] px-3 rounded-xl bg-[#F5EFE6] text-[#0F6B70] text-[13px] font-semibold inline-flex items-center gap-1.5"
                  >
                    <CopyIcon className="w-3.5 h-3.5" />
                    Copy link
                  </button>
                  <a
                    href={`/invoice/${inv.id}`}
                    className="min-h-[40px] px-3 leading-[40px] rounded-xl bg-[#F1F5F9] text-[#0F172A] text-[13px] font-semibold"
                  >
                    Open
                  </a>
                  {(inv.status === 'open' || inv.status === 'overdue') && (
                    <>
                      <button
                        type="button"
                        onClick={() => handleRemind(inv.id)}
                        className="min-h-[40px] px-3 rounded-xl bg-[#F1F5F9] text-[#0F6B70] text-[13px] font-semibold"
                      >
                        Send reminder
                      </button>
                      <button
                        type="button"
                        onClick={() => handleCancel(inv.id)}
                        className="min-h-[40px] px-2 text-[13px] text-[#B91C1C] ml-auto"
                      >
                        Cancel
                      </button>
                    </>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
};
