import React, { useCallback, useEffect, useState } from 'react';
import {
  createPirc2Plan,
  listPirc2Plans,
  updatePirc2Plan,
  type Pirc2Config,
  type Pirc2Plan,
} from '../api';
import {
  PIRC2_MAX_APPROVE_DAYS,
  PIRC2_PERIOD_LIMITS,
  PIRC2_TESTNET_BADGE,
  type Pirc2BillingPeriod,
} from '../utils/pirc2';

export const Pirc2PlansSection: React.FC<{ onToast: (msg: string) => void }> = ({ onToast }) => {
  const [plans, setPlans] = useState<Pirc2Plan[]>([]);
  const [config, setConfig] = useState<Pirc2Config | null>(null);
  const [loading, setLoading] = useState(true);
  const [unavailableMsg, setUnavailableMsg] = useState<string | null>(null);

  const [showForm, setShowForm] = useState(false);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [piAmount, setPiAmount] = useState('10');
  const [billingPeriod, setBillingPeriod] = useState<Pirc2BillingPeriod>('monthly');
  const [trialDays, setTrialDays] = useState('0');
  const [approvePeriods, setApprovePeriods] = useState('3');
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setUnavailableMsg(null);
    try {
      const res = await listPirc2Plans();
      setPlans(res.plans);
      setConfig(res.config);
    } catch (err) {
      setUnavailableMsg(err instanceof Error ? err.message : 'Unable to load PiRC2 plans.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const limit = PIRC2_PERIOD_LIMITS[billingPeriod];

  const handlePeriodChange = (next: Pirc2BillingPeriod) => {
    setBillingPeriod(next);
    const nextMax = PIRC2_PERIOD_LIMITS[next].maxApprovePeriods;
    if (Number(approvePeriods) > nextMax) {
      setApprovePeriods(String(nextMax));
    }
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    const amt = Number(piAmount);
    const periods = Number(approvePeriods);
    const trial = Number(trialDays || '0');
    if (!name.trim()) return setFormError('Enter a plan name.');
    if (!Number.isFinite(amt) || amt <= 0) return setFormError('Enter a Pi amount greater than 0.');
    if (!Number.isInteger(trial) || trial < 0 || trial > 30) {
      return setFormError('Trial days must be a whole number from 0 to 30.');
    }
    if (!Number.isInteger(periods) || periods < 1 || periods > limit.maxApprovePeriods) {
      return setFormError(
        `Approved periods for ${billingPeriod} plans must be 1–${limit.maxApprovePeriods} (within Testnet v1's ${PIRC2_MAX_APPROVE_DAYS}-day window).`,
      );
    }

    setSaving(true);
    try {
      const res = await createPirc2Plan({
        name: name.trim(),
        description: description.trim(),
        piAmount: amt,
        billingPeriod,
        trialDays: trial,
        approvePeriods: periods,
      });
      setPlans((prev) => [res.plan, ...prev]);
      setName('');
      setDescription('');
      setShowForm(false);
      onToast('PiRC2 subscription plan created');
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Could not create plan.');
    } finally {
      setSaving(false);
    }
  };

  const copyText = (text: string, label: string) => {
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(text).then(() => onToast(label)).catch(() => onToast(label));
    } else {
      onToast(label);
    }
  };

  const handleToggleActive = async (plan: Pirc2Plan) => {
    try {
      const res = await updatePirc2Plan(plan.id, { active: !plan.active });
      setPlans((prev) => prev.map((p) => (p.id === plan.id ? { ...p, active: res.plan.active } : p)));
      onToast(res.plan.active ? 'Plan reactivated' : 'Plan paused');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not update plan');
    }
  };

  const origin = typeof window !== 'undefined' ? window.location.origin : 'https://pi-gateway-app.pages.dev';

  return (
    <section
      aria-label="PiRC2 Smart-Contract Subscription Plans"
      className="rounded-2xl bg-white border border-[var(--pp-border-hairline)] p-4 space-y-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-[15px] font-semibold text-[#0F172A]">
              PiRC2 Smart-Contract Subscriptions
            </h3>
            <span className="inline-flex items-center px-2.5 py-0.5 rounded-full bg-[#E6F4F4] border border-[#0F6B70]/30 text-[#0B5357] text-[11px] font-semibold">
              {config?.badge || PIRC2_TESTNET_BADGE}
            </span>
          </div>
          <p className="text-[13px] text-[#475569]">
            100% non-custodial recurring Pi plans · 0% PegPay transaction fee · Funds stay in your subscriber&apos;s Pi Wallet until each authorized cycle.
          </p>
        </div>
        <button
          type="button"
          onClick={() => setShowForm((v) => !v)}
          className="min-h-[44px] px-3.5 rounded-xl bg-[#0F6B70] text-white text-[13px] font-semibold whitespace-nowrap"
        >
          {showForm ? 'Close' : '+ New PiRC2 Plan'}
        </button>
      </div>

      {showForm && (
        <form onSubmit={handleCreate} className="rounded-xl bg-[#F8FAFC] border border-[#E2E8F0] p-4 space-y-3">
          {formError && (
            <p role="alert" className="text-[13px] font-medium text-[#DC2626]">
              {formError}
            </p>
          )}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label htmlFor="pirc2-plan-name" className="block text-[13px] font-semibold text-[#0F172A] mb-1">
                Plan name
              </label>
              <input
                id="pirc2-plan-name"
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. Pioneer Club Monthly"
                className="w-full min-h-[44px] px-3 rounded-xl border border-[#CBD5E1] bg-white text-[14px] text-[#0F172A]"
              />
            </div>
            <div>
              <label htmlFor="pirc2-plan-amount" className="block text-[13px] font-semibold text-[#0F172A] mb-1">
                Amount per cycle (Pi)
              </label>
              <input
                id="pirc2-plan-amount"
                type="number"
                step="0.01"
                min="0.01"
                value={piAmount}
                onChange={(e) => setPiAmount(e.target.value)}
                className="w-full min-h-[44px] px-3 rounded-xl border border-[#CBD5E1] bg-white text-[14px] text-[#0F172A] tabular-nums"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label htmlFor="pirc2-plan-period" className="block text-[13px] font-semibold text-[#0F172A] mb-1">
                Billing period
              </label>
              <select
                id="pirc2-plan-period"
                value={billingPeriod}
                onChange={(e) => handlePeriodChange(e.target.value as Pirc2BillingPeriod)}
                className="w-full min-h-[44px] px-3 rounded-xl border border-[#CBD5E1] bg-white text-[14px] text-[#0F172A]"
              >
                <option value="monthly">Monthly (up to 5 cycles)</option>
                <option value="weekly">Weekly (up to 25 cycles)</option>
                <option value="daily">Daily (up to 180 cycles)</option>
              </select>
            </div>
            <div>
              <label htmlFor="pirc2-plan-trial" className="block text-[13px] font-semibold text-[#0F172A] mb-1">
                Trial days (0–30)
              </label>
              <input
                id="pirc2-plan-trial"
                type="number"
                min="0"
                max="30"
                value={trialDays}
                onChange={(e) => setTrialDays(e.target.value)}
                className="w-full min-h-[44px] px-3 rounded-xl border border-[#CBD5E1] bg-white text-[14px] text-[#0F172A] tabular-nums"
              />
            </div>
            <div>
              <label htmlFor="pirc2-plan-approve" className="block text-[13px] font-semibold text-[#0F172A] mb-1">
                Approved periods (max {limit.maxApprovePeriods})
              </label>
              <input
                id="pirc2-plan-approve"
                type="number"
                min="1"
                max={limit.maxApprovePeriods}
                value={approvePeriods}
                onChange={(e) => setApprovePeriods(e.target.value)}
                className="w-full min-h-[44px] px-3 rounded-xl border border-[#CBD5E1] bg-white text-[14px] text-[#0F172A] tabular-nums"
              />
            </div>
          </div>

          <p className="text-[12px] text-[#475569]">
            Testnet v1 cap: up to 5 monthly (150 days), 25 weekly (175 days), or 180 daily periods within the {PIRC2_MAX_APPROVE_DAYS}-day approval window.
          </p>

          <div>
            <label htmlFor="pirc2-plan-desc" className="block text-[13px] font-semibold text-[#0F172A] mb-1">
              Description (optional)
            </label>
            <input
              id="pirc2-plan-desc"
              type="text"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="What subscribers receive each cycle"
              className="w-full min-h-[44px] px-3 rounded-xl border border-[#CBD5E1] bg-white text-[14px] text-[#0F172A]"
            />
          </div>

          <button
            type="submit"
            disabled={saving}
            className="min-h-[44px] px-4 rounded-xl bg-[#0F6B70] text-white text-[14px] font-semibold disabled:opacity-60"
          >
            {saving ? 'Creating…' : 'Create Subscribe Link'}
          </button>
        </form>
      )}

      {loading && <p className="text-[13px] text-[#475569]">Loading PiRC2 plans…</p>}

      {!loading && unavailableMsg && (
        <p className="text-[13px] text-[#92400E] bg-[#FEF3C7] border border-[#F59E0B]/40 rounded-xl px-3 py-2">
          {unavailableMsg}
        </p>
      )}

      {!loading && !unavailableMsg && plans.length === 0 && (
        <p className="text-[13px] text-[#475569]">
          No PiRC2 subscription plans yet. Create a recurring Pi plan to generate a shareable <code>/subscribe/…</code> link and button snippet.
        </p>
      )}

      {!loading && plans.length > 0 && (
        <div className="space-y-2.5">
          {plans.map((p) => {
            const url = `${origin}/subscribe/${p.slug}`;
            const snippet = `<a href="${url}" style="display:inline-block;padding:12px 20px;border-radius:12px;background:#0F6B70;color:#fff;font-weight:600;text-decoration:none">Subscribe (${p.piAmount} Pi / ${PIRC2_PERIOD_LIMITS[p.billingPeriod].label})</a>`;
            return (
              <div
                key={p.id}
                className="rounded-xl border border-[#E2E8F0] p-3.5 flex flex-col gap-2 bg-[#F8FAFC]"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <p className="text-[14px] font-semibold text-[#0F172A]">
                      {p.name}{' '}
                      <span className="font-normal text-[#475569]">
                        · {p.piAmount} Pi / {PIRC2_PERIOD_LIMITS[p.billingPeriod].label}
                      </span>
                    </p>
                    <p className="text-[12px] text-[#475569]">
                      Up to {p.approvePeriods} {PIRC2_PERIOD_LIMITS[p.billingPeriod].plural}
                      {p.trialDays > 0 ? ` · ${p.trialDays}d trial` : ''} · {p.subscriberCount ?? 0} active
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleToggleActive(p)}
                    className="min-h-[36px] px-3 rounded-lg border border-[#CBD5E1] bg-white text-[12px] font-semibold text-[#0F172A]"
                  >
                    {p.active ? 'Active (Pause)' : 'Paused (Activate)'}
                  </button>
                </div>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => copyText(url, 'Subscribe link copied')}
                    className="min-h-[40px] px-3 rounded-lg bg-[#0F6B70] text-white text-[12px] font-semibold"
                  >
                    Copy Subscribe Link
                  </button>
                  <button
                    type="button"
                    onClick={() => copyText(snippet, 'Subscribe button HTML copied')}
                    className="min-h-[40px] px-3 rounded-lg bg-white border border-[#CBD5E1] text-[#0F172A] text-[12px] font-semibold"
                  >
                    Copy Button Snippet
                  </button>
                  <a
                    href={p.sharePath}
                    target="_blank"
                    rel="noreferrer"
                    className="min-h-[40px] px-3 rounded-lg bg-white border border-[#CBD5E1] text-[#0F6B70] text-[12px] font-semibold inline-flex items-center"
                  >
                    Preview ↗
                  </a>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
};
