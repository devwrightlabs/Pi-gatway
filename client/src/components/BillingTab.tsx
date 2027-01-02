import React, { useEffect, useState, useCallback } from 'react';
import {
  listInvoices,
  createInvoice,
  remindInvoice,
  updateInvoiceStatus,
  listSubscriptions,
  createSubscription,
  renewSubscriptionNow,
  runDueSubscriptions,
  pauseSubscription,
  resumeSubscription,
  cancelSubscription,
  type Invoice,
  type SubscriptionItem,
  getMerchantBranding,
  updateMerchantBranding,
} from '../api';
import { EmptyState, ErrorState, FieldError, LoadingSkeleton } from './States';
import { formatExactPi } from '../utils/piFormat';
import { CopyIcon, RepeatIcon } from './Icons';
import { ProUpgradeCard } from './ProUpgradeCard';
import { Pirc2PlansSection } from './Pirc2PlansSection';

// Pure SaaS Subscription Tiers: Starter (Free), Pro (paid in Pi), Studio (paid in Pi) — 0% PegPay transaction fee
export const BillingTab: React.FC<{
  mode: 'test' | 'live';
  onToast: (msg: string) => void;
  tier?: 'free' | 'pro' | 'studio';
  onUpgraded?: () => void;
}> = ({ mode, onToast, tier = 'free', onUpgraded }) => {
  const [section, setSection] = useState<'subscriptions' | 'invoices' | 'branding'>('subscriptions');
  const [brandLogo, setBrandLogo] = useState('');
  const [brandAccent, setBrandAccent] = useState('#0F6B70');
  const [brandThankYou, setBrandThankYou] = useState('');
  const [brandSaving, setBrandSaving] = useState(false);
  const [brandError, setBrandError] = useState<string | null>(null);
  const [lastReminder, setLastReminder] = useState<{ invoiceId: string; shareUrl: string; shareText: string } | null>(null);
  const [invoices, setInvoices] = useState<Invoice[]>([]);
  const [subs, setSubs] = useState<SubscriptionItem[]>([]);
  const [mainnetFlag, setMainnetFlag] = useState<string>('PI_MAINNET_PIRC2_ENABLED');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Invoice form
  const [showInvForm, setShowInvForm] = useState(false);
  const [customerHandle, setCustomerHandle] = useState('@');
  const [title, setTitle] = useState('');
  const [usdAmount, setUsdAmount] = useState('25.00');
  const [interval, setIntervalVal] = useState<'monthly' | 'weekly' | 'yearly' | 'one_time'>('monthly');
  const [dueDays, setDueDays] = useState('7');

  // Subscription form
  const [showSubForm, setShowSubForm] = useState(false);
  const [subCustomer, setSubCustomer] = useState('@pioneer');
  const [subPlan, setSubPlan] = useState('Pro Monthly');
  const [subUsd, setSubUsd] = useState('25.00');
  const [subInterval, setSubInterval] = useState<'weekly' | 'monthly' | 'yearly'>('monthly');
  const [saving, setSaving] = useState(false);
  const [subErrors, setSubErrors] = useState<{ customer?: string; plan?: string; usd?: string; form?: string }>({});
  const [invErrors, setInvErrors] = useState<{ customer?: string; title?: string; usd?: string; form?: string }>({});

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [invRes, subRes, brandRes] = await Promise.all([
        listInvoices(mode),
        listSubscriptions(),
        getMerchantBranding().catch(() => null),
      ]);
      if (brandRes?.branding) {
        setBrandLogo(brandRes.branding.logoUrl ?? '');
        setBrandAccent(brandRes.branding.accentColor ?? '#0F6B70');
        setBrandThankYou(brandRes.branding.thankYou ?? '');
      }
      setInvoices(invRes.invoices);
      setSubs(subRes.subscriptions);
      if (subRes.mainnetHook?.featureFlag) setMainnetFlag(subRes.mainnetHook.featureFlag);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Unable to load billing data.');
    } finally {
      setLoading(false);
    }
  }, [mode]);

  useEffect(() => {
    load();
  }, [load]);

  const handleCreateSub = async (e: React.FormEvent) => {
    e.preventDefault();
    const usd = parseFloat(subUsd);
    const errs: { customer?: string; plan?: string; usd?: string } = {};
    if (!subCustomer.trim() || subCustomer.trim() === '@') errs.customer = 'Enter the customer Pi handle (e.g. @pioneer).';
    if (!subPlan.trim()) errs.plan = 'Enter a plan name.';
    if (!subUsd.trim() || !isFinite(usd) || usd <= 0) errs.usd = 'Enter an amount greater than 0.';
    setSubErrors(errs);
    if (errs.customer || errs.plan || errs.usd) return;
    setSaving(true);
    try {
      await createSubscription({
        customerHandle: subCustomer.trim(),
        planName: subPlan.trim(),
        usdAmount: usd,
        interval: subInterval,
        mode,
      });
      setShowSubForm(false);
      onToast('Recurring subscription created');
      await load();
    } catch (err) {
      setSubErrors({ form: err instanceof Error ? err.message : 'Could not create subscription' });
    } finally {
      setSaving(false);
    }
  };

  const handleRenewNow = async (id: string) => {
    try {
      const res = await renewSubscriptionNow(id);
      onToast(`Renewed (${formatExactPi(res.renewal.piAmount)} Pi) — receipt ready`);
      await load();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Renewal failed');
    }
  };

  const handleRunDue = async () => {
    try {
      const res = await runDueSubscriptions();
      onToast(`Processed ${res.processed} due renewal(s)`);
      await load();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Batch renewal failed');
    }
  };

  const handleCreateInv = async (e: React.FormEvent) => {
    e.preventDefault();
    const usd = parseFloat(usdAmount);
    const days = parseInt(dueDays, 10) || 7;
    const errs: { customer?: string; title?: string; usd?: string } = {};
    if (!customerHandle.trim() || customerHandle.trim() === '@') errs.customer = 'Enter the customer Pi handle (e.g. @pioneer).';
    if (!title.trim()) errs.title = 'Enter an invoice title.';
    if (!usdAmount.trim() || !isFinite(usd) || usd <= 0) errs.usd = 'Enter an amount greater than 0.';
    setInvErrors(errs);
    if (errs.customer || errs.title || errs.usd) return;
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
      setShowInvForm(false);
      onToast('Invoice link created');
      await load();
    } catch (err) {
      setInvErrors({ form: err instanceof Error ? err.message : 'Could not create invoice' });
    } finally {
      setSaving(false);
    }
  };

  const origin = typeof window !== 'undefined' ? window.location.origin : 'https://pi-gateway-app.pages.dev';

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-2">
        <div>
          <h2 className="text-[16px] font-semibold text-[#0F172A]">Subscriptions &amp; Invoices</h2>
          <p className="text-[13px] text-[#475569]">Automated renewals + shareable invoice links.</p>
        </div>
        <button
          type="button"
          onClick={() => (section === 'subscriptions' ? setShowSubForm((v) => !v) : setShowInvForm((v) => !v))}
          className="min-h-[44px] px-3.5 rounded-xl bg-[#0F6B70] text-white text-[13px] font-semibold shrink-0"
        >
          + New
        </button>
      </div>

      {/* Section toggle */}
      <div className="grid grid-cols-3 gap-1.5">
        <button
          type="button"
          onClick={() => setSection('subscriptions')}
          className={`min-h-[44px] rounded-xl text-[13px] font-semibold ${section === 'subscriptions' ? 'bg-[#0F6B70] text-white' : 'bg-white border border-[#E2E8F0] text-[#475569]'}`}
        >
          Subscriptions ({subs.length})
        </button>
        <button
          type="button"
          onClick={() => setSection('invoices')}
          className={`min-h-[44px] rounded-xl text-[13px] font-semibold ${section === 'invoices' ? 'bg-[#0F6B70] text-white' : 'bg-white border border-[#E2E8F0] text-[#475569]'}`}
        >
          Invoices ({invoices.length})
        </button>
        <button
          type="button"
          onClick={() => setSection('branding')}
          className={`min-h-[44px] rounded-xl text-[13px] font-semibold transition ${
            section === 'branding'
              ? 'bg-[var(--pp-accent-teal)] text-white'
              : 'bg-white border border-[var(--pp-border-hairline)] text-[var(--pp-ink-secondary)]'
          }`}
        >
          Branding
        </button>
      </div>

      <ProUpgradeCard tier={tier} onToast={onToast} onUpgraded={onUpgraded ?? (() => {})} />

      {loading ? (
        <LoadingSkeleton variant="list" />
      ) : error ? (
        <ErrorState title="Could not load billing" message={error} onRetry={load} />
      ) : section === 'subscriptions' ? (
        <div className="space-y-3">
          <Pirc2PlansSection onToast={onToast} />
          <div className="rounded-xl bg-[#F5EFE6] border border-[#E6DAC8] px-3.5 py-2.5 flex items-center justify-between gap-2">
            <div className="min-w-0">
              <p className="text-[12px] font-semibold text-[#0F172A]">Simulated PiRC2 Adapter Active</p>
              <p className="text-[12px] text-[#475569] truncate">Mainnet hook parked ({mainnetFlag})</p>
            </div>
            <button
              type="button"
              onClick={handleRunDue}
              className="px-3 min-h-[44px] rounded-lg bg-white border border-[#E2E8F0] text-[12px] font-semibold text-[#0F6B70] shrink-0"
            >
              Run Due
            </button>
          </div>

          {showSubForm && (
            <form onSubmit={handleCreateSub} noValidate className="rounded-2xl bg-white border border-[#E2E8F0] p-4 space-y-3">
              <p className="text-[14px] font-semibold text-[#0F172A]">New recurring subscription</p>
              <input
                type="text"
                value={subCustomer}
                onChange={(e) => setSubCustomer(e.target.value)}
                placeholder="Customer handle (@pioneer)"
                aria-invalid={!!subErrors.customer}
                className={`w-full min-h-[44px] px-3 rounded-xl border bg-[#F8FAFC] text-[13px] ${subErrors.customer ? 'border-[#DC2626]' : 'border-[#E2E8F0]'}`}
              />
              <FieldError message={subErrors.customer} />
              <input
                type="text"
                value={subPlan}
                onChange={(e) => setSubPlan(e.target.value)}
                placeholder="Plan name (e.g. Pro Monthly)"
                aria-invalid={!!subErrors.plan}
                className={`w-full min-h-[44px] px-3 rounded-xl border bg-[#F8FAFC] text-[13px] ${subErrors.plan ? 'border-[#DC2626]' : 'border-[#E2E8F0]'}`}
              />
              <FieldError message={subErrors.plan} />
              <div className="grid grid-cols-2 gap-2">
                <input
                  type="number"
                  step="0.01"
                  value={subUsd}
                  onChange={(e) => setSubUsd(e.target.value)}
                  placeholder="Amount"
                  aria-label="Subscription amount"
                  aria-invalid={!!subErrors.usd}
                  className={`min-h-[44px] px-3 rounded-xl border bg-[#F8FAFC] text-[13px] ${subErrors.usd ? 'border-[#DC2626]' : 'border-[#E2E8F0]'}`}
                />
                <select
                  value={subInterval}
                  onChange={(e) => setSubInterval(e.target.value as 'weekly' | 'monthly' | 'yearly')}
                  className="min-h-[44px] px-3 rounded-xl border border-[#E2E8F0] bg-[#F8FAFC] text-[13px]"
                >
                  <option value="weekly">Weekly</option>
                  <option value="monthly">Monthly</option>
                  <option value="yearly">Yearly</option>
                </select>
              </div>
              <FieldError message={subErrors.usd} />
              <FieldError message={subErrors.form} />
              <button
                type="submit"
                disabled={saving}
                className="w-full min-h-[44px] rounded-xl bg-[#0F6B70] text-white text-[13px] font-semibold disabled:opacity-60"
              >
                {saving ? 'Saving...' : 'Create subscription'}
              </button>
            </form>
          )}

          {subs.length === 0 ? (
            <EmptyState
              icon={<RepeatIcon className="w-6 h-6" />}
              title="No recurring subscriptions yet"
              description="Create a subscription to test automated PiRC2-ready renewals with receipts and alerts."
              actionLabel="Create subscription"
              onAction={() => setShowSubForm(true)}
            />
          ) : (
            subs.map((s) => (
              <div key={s.id} className="rounded-2xl bg-white border border-[#E2E8F0] p-4 space-y-2.5">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="text-[14px] font-semibold text-[#0F172A] truncate">{s.plan_name}</p>
                    <p className="text-[12px] text-[#475569]">
                      {s.customer_handle} · Billed {s.interval} in Pi · {s.renewal_count} renewal(s)
                    </p>
                  </div>
                  <span
                    className={`px-2.5 py-0.5 rounded-full text-[12px] font-semibold shrink-0 ${
                      s.status === 'active'
                        ? 'bg-[#ECFDF5] text-[#047857]'
                        : s.status === 'paused'
                          ? 'bg-[#FEF3C7] text-[#B45309]'
                          : 'bg-[#F1F5F9] text-[#475569]'
                    }`}
                  >
                    {s.status}
                  </span>
                </div>

                <div className="flex flex-wrap gap-1.5">
                  {s.status === 'active' && (
                    <>
                      <button
                        type="button"
                        onClick={() => handleRenewNow(s.id)}
                        className="min-h-[44px] px-3 rounded-lg bg-[#0F6B70] text-white text-[12px] font-semibold"
                      >
                        Run Renewal Now
                      </button>
                      <button
                        type="button"
                        onClick={async () => {
                          await pauseSubscription(s.id);
                          onToast('Subscription paused');
                          await load();
                        }}
                        className="min-h-[44px] px-3 rounded-lg bg-[#F8FAFC] border border-[#E2E8F0] text-[12px] font-semibold text-[#475569]"
                      >
                        Pause
                      </button>
                    </>
                  )}
                  {s.status === 'paused' && (
                    <button
                      type="button"
                      onClick={async () => {
                        await resumeSubscription(s.id);
                        onToast('Subscription resumed');
                        await load();
                      }}
                      className="min-h-[44px] px-3 rounded-lg bg-[#0F6B70] text-white text-[12px] font-semibold"
                    >
                      Resume
                    </button>
                  )}
                  {s.status !== 'cancelled' && (
                    <button
                      type="button"
                      onClick={async () => {
                        await cancelSubscription(s.id);
                        onToast('Subscription cancelled');
                        await load();
                      }}
                      className="min-h-[44px] px-3 rounded-lg bg-[#FEF2F2] text-[12px] font-semibold text-[#B91C1C]"
                    >
                      Cancel
                    </button>
                  )}
                </div>

                {s.renewals && s.renewals.length > 0 && (
                  <div className="pt-1 border-t border-[#F1F5F9] space-y-1">
                    {s.renewals.slice(0, 3).map((r) => (
                      <div key={r.id} className="flex items-center justify-between text-[12px] text-[#475569]">
                        <span>
                          {formatExactPi(r.pi_amount)} Pi · {r.adapter}
                        </span>
                        {r.charge_id && (
                          <a href={`/receipt/${r.charge_id}`} className="font-semibold text-[#0F6B70]">
                            Receipt →
                          </a>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ))
          )}
        </div>
      ) : (
        <div className="space-y-3">
          {showInvForm && (
            <form onSubmit={handleCreateInv} noValidate className="rounded-2xl bg-white border border-[#E2E8F0] p-4 space-y-3">
              <p className="text-[14px] font-semibold text-[#0F172A]">New invoice link</p>
              <input
                type="text"
                value={customerHandle}
                onChange={(e) => setCustomerHandle(e.target.value)}
                placeholder="Customer handle (@pioneer)"
                aria-invalid={!!invErrors.customer}
                className={`w-full min-h-[44px] px-3 rounded-xl border bg-[#F8FAFC] text-[13px] ${invErrors.customer ? 'border-[#DC2626]' : 'border-[#E2E8F0]'}`}
              />
              <FieldError message={invErrors.customer} />
              <input
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="Invoice title"
                aria-invalid={!!invErrors.title}
                className={`w-full min-h-[44px] px-3 rounded-xl border bg-[#F8FAFC] text-[13px] ${invErrors.title ? 'border-[#DC2626]' : 'border-[#E2E8F0]'}`}
              />
              <FieldError message={invErrors.title} />
              <div className="grid grid-cols-3 gap-2">
                <input
                  type="number"
                  step="0.01"
                  value={usdAmount}
                  onChange={(e) => setUsdAmount(e.target.value)}
                  aria-label="Invoice amount"
                  className="min-h-[44px] px-2.5 rounded-xl border border-[#E2E8F0] bg-[#F8FAFC] text-[13px]"
                />
                <select
                  value={interval}
                  onChange={(e) => setIntervalVal(e.target.value as Invoice['interval'])}
                  className="min-h-[44px] px-2 rounded-xl border border-[#E2E8F0] bg-[#F8FAFC] text-[12px]"
                >
                  <option value="one_time">One-time</option>
                  <option value="weekly">Weekly</option>
                  <option value="monthly">Monthly</option>
                  <option value="yearly">Yearly</option>
                </select>
                <input
                  type="number"
                  value={dueDays}
                  onChange={(e) => setDueDays(e.target.value)}
                  placeholder="Days"
                  className="min-h-[44px] px-2.5 rounded-xl border border-[#E2E8F0] bg-[#F8FAFC] text-[13px]"
                />
              </div>
              <FieldError message={invErrors.usd} />
              <FieldError message={invErrors.form} />
              <button
                type="submit"
                disabled={saving}
                className="w-full min-h-[44px] rounded-xl bg-[#0F6B70] text-white text-[13px] font-semibold disabled:opacity-60"
              >
                {saving ? 'Creating...' : 'Create invoice link'}
              </button>
            </form>
          )}

          {invoices.length === 0 ? (
            <EmptyState icon={<span className="text-[20px]">✦</span>} title="No invoices yet" description="Create a shareable invoice link for one-time or recurring Pi billing." />
          ) : (
            invoices.map((inv) => (
              <div key={inv.id} className="rounded-2xl bg-white border border-[#E2E8F0] p-4 space-y-2">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="text-[14px] font-semibold text-[#0F172A] truncate">{inv.title}</p>
                    <p className="text-[12px] text-[#475569]">
                      {inv.customer_handle} · Paid in Pi · {inv.interval}
                    </p>
                  </div>
                  <span className="px-2.5 py-0.5 rounded-full text-[12px] font-semibold bg-[#F5EFE6] text-[#0F6B70]">
                    {inv.status}
                  </span>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      navigator.clipboard?.writeText(`${origin}/invoice/${inv.id}`);
                      onToast('Invoice link copied');
                    }}
                    className="min-h-[44px] px-3 rounded-lg bg-[#F8FAFC] border border-[#E2E8F0] text-[12px] font-semibold text-[#0F172A] inline-flex items-center gap-1"
                  >
                    <CopyIcon className="w-3.5 h-3.5" /> Copy Link
                  </button>
                  {inv.status === 'open' && (
                    <>
                      <button
                        type="button"
                        onClick={async () => {
                          await remindInvoice(inv.id);
                          onToast('Reminder logged');
                          await load();
                        }}
                        className="min-h-[44px] px-3 rounded-lg bg-[#F5EFE6] text-[12px] font-semibold text-[#0F6B70]"
                      >
                        Remind ({inv.reminder_count})
                      </button>
                      <button
                        type="button"
                        onClick={async () => {
                          await updateInvoiceStatus(inv.id, 'cancelled');
                          onToast('Invoice cancelled');
                          await load();
                        }}
                        className="min-h-[44px] px-3 rounded-lg bg-[#FEF2F2] text-[12px] font-semibold text-[#B91C1C]"
                      >
                        Cancel
                      </button>
                    </>
                  )}
                </div>
              </div>
            ))
          )}
        </div>
      )}

      {lastReminder && (
        <div className="rounded-2xl bg-[#ECFDF5] border border-[#A7F3D0] p-4 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <p className="text-[14px] font-semibold text-[#065F46]">Shareable reminder ready</p>
            <button
              type="button"
              onClick={() => setLastReminder(null)}
              className="min-h-[44px] px-2 text-[12px] font-semibold text-[#047857]"
            >
              Dismiss
            </button>
          </div>
          <p className="text-[13px] text-[#065F46] bg-white/80 rounded-xl p-2.5 border border-[#A7F3D0]">
            {lastReminder.shareText}
          </p>
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={async () => {
                await navigator.clipboard.writeText(lastReminder.shareText);
                onToast('Reminder message copied');
              }}
              className="min-h-[44px] px-3 rounded-xl bg-[#0F6B70] text-white text-[13px] font-semibold"
            >
              Copy message
            </button>
            <button
              type="button"
              onClick={async () => {
                await navigator.clipboard.writeText(lastReminder.shareUrl);
                onToast('Invoice link copied');
              }}
              className="min-h-[44px] px-3 rounded-xl bg-white border border-[#A7F3D0] text-[#065F46] text-[13px] font-semibold"
            >
              Copy invoice link
            </button>
          </div>
        </div>
      )}

      {section === 'branding' && (
        <div className="bg-white border border-[var(--pp-border-hairline)] rounded-2xl p-4 space-y-3">
          <div>
            <h3 className="text-[15px] font-semibold text-[var(--pp-ink-primary)]">Branded Checkout &amp; Receipts</h3>
            <p className="text-[13px] text-[var(--pp-ink-secondary)]">
              Show your store logo, brand color, and thank-you note on buyer checkout links and receipts.
            </p>
          </div>
          {tier === 'free' && (
            <div className="rounded-xl bg-[#FEF3C7] border border-[#F59E0B]/40 px-3 py-2.5 text-[13px] text-[#92400E]">
              Upgrade to <strong>PegPay Pro</strong> or <strong>Studio</strong> above to publish custom checkout &amp; receipt branding.
            </div>
          )}
          <div className="space-y-2.5">
            <div>
              <label className="block text-[13px] font-medium text-[var(--pp-ink-primary)] mb-1">Store logo URL (https://)</label>
              <input
                type="url"
                value={brandLogo}
                onChange={(e) => setBrandLogo(e.target.value)}
                placeholder="https://example.com/logo.png"
                className="w-full min-h-[44px] px-3 rounded-xl border border-[#CBD5E1] text-[14px]"
              />
            </div>
            <div>
              <label className="block text-[13px] font-medium text-[var(--pp-ink-primary)] mb-1">Brand accent color (#RRGGBB)</label>
              <input
                type="text"
                value={brandAccent}
                onChange={(e) => setBrandAccent(e.target.value)}
                placeholder="#0F6B70"
                className="w-full min-h-[44px] px-3 rounded-xl border border-[#CBD5E1] text-[14px]"
              />
            </div>
            <div>
              <label className="block text-[13px] font-medium text-[var(--pp-ink-primary)] mb-1">Custom thank-you message</label>
              <textarea
                rows={2}
                value={brandThankYou}
                onChange={(e) => setBrandThankYou(e.target.value)}
                placeholder="Thank you for supporting our Pi store!"
                className="w-full px-3 py-2 rounded-xl border border-[#CBD5E1] text-[14px]"
              />
            </div>
            {brandError && <p className="text-[13px] text-[#DC2626]">{brandError}</p>}
            <button
              type="button"
              disabled={brandSaving || tier === 'free'}
              onClick={async () => {
                setBrandSaving(true);
                setBrandError(null);
                try {
                  await updateMerchantBranding({
                    logoUrl: brandLogo.trim() || null,
                    accentColor: brandAccent.trim() || null,
                    thankYou: brandThankYou.trim() || null,
                  });
                  onToast('Checkout & receipt branding saved');
                } catch (e) {
                  setBrandError(e instanceof Error ? e.message : 'Could not save branding');
                } finally {
                  setBrandSaving(false);
                }
              }}
              className="w-full min-h-[44px] rounded-xl bg-[var(--pp-accent-teal)] text-white text-[14px] font-semibold disabled:opacity-50"
            >
              {brandSaving ? 'Saving…' : 'Save branding'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
