import React, { useEffect, useState } from 'react';
import {
  cancelPublicPirc2Subscription,
  extendPublicPirc2Subscription,
  getPublicPirc2Plan,
  recordPublicPirc2Subscription,
  type Pirc2Config,
  type Pirc2PublicPlan,
  type Pirc2SubscriptionRecord,
} from '../api';
import { authenticateWithPi } from '../utils/piPayments';
import {
  PIRC2_MAX_APPROVE_DAYS,
  PIRC2_PERIOD_LIMITS,
  PIRC2_TESTNET_BADGE,
  callPirc2Cancel,
  callPirc2Extend,
  callPirc2Subscribe,
  getPirc2UnavailableMessage,
  isPirc2SdkAvailable,
} from '../utils/pirc2';

const STORAGE_KEY_PREFIX = 'pegpay_pirc2_sub_v1:';

function loadSavedSub(slug: string): Pirc2SubscriptionRecord | null {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY_PREFIX + slug);
    if (!raw) return null;
    return JSON.parse(raw) as Pirc2SubscriptionRecord;
  } catch {
    return null;
  }
}

function saveSub(slug: string, sub: Pirc2SubscriptionRecord | null): void {
  try {
    if (!sub) window.localStorage.removeItem(STORAGE_KEY_PREFIX + slug);
    else window.localStorage.setItem(STORAGE_KEY_PREFIX + slug, JSON.stringify(sub));
  } catch {
    // ignore storage quota errors
  }
}

async function verifiedPiAccessToken(): Promise<string | undefined> {
  try {
    const auth = await authenticateWithPi();
    const token = auth?.accessToken?.trim();
    return token || undefined;
  } catch {
    // Fall back to an existing PegPay session cookie/bearer if Pi.authenticate is unavailable.
    return undefined;
  }
}

export const Pirc2SubscribePage: React.FC<{ slug: string }> = ({ slug }) => {
  const [plan, setPlan] = useState<Pirc2PublicPlan | null>(null);
  const [config, setConfig] = useState<Pirc2Config | null>(null);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [sdkReady, setSdkReady] = useState<boolean>(() => isPirc2SdkAvailable());
  const [approvePeriods, setApprovePeriods] = useState<number>(1);
  const [submitting, setSubmitting] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [statusNote, setStatusNote] = useState<string | null>(null);

  const [activeSub, setActiveSub] = useState<Pirc2SubscriptionRecord | null>(() => loadSavedSub(slug));
  const [extendPeriods, setExtendPeriods] = useState<number>(1);

  useEffect(() => {
    document.title = 'Subscribe with Pi — PegPay';
    setSdkReady(isPirc2SdkAvailable());
    let cancelled = false;
    setLoading(true);
    setNotFound(false);
    setLoadError(null);

    getPublicPirc2Plan(slug)
      .then((res) => {
        if (cancelled) return;
        setPlan(res.plan);
        setConfig(res.config);
        setApprovePeriods(res.plan.approvePeriods);
        document.title = `Subscribe to ${res.plan.name} — PegPay`;
      })
      .catch((err) => {
        if (cancelled) return;
        const msg = err instanceof Error ? err.message : 'Unable to load subscription plan.';
        const robotsMeta = document.querySelector('meta[name="robots"]')?.getAttribute('content') || '';
        if (/not found|404/i.test(msg) || /noindex/i.test(robotsMeta)) {
          setNotFound(true);
          document.title = 'Subscription not found — PegPay';
        } else {
          setLoadError(msg);
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [slug]);

  const periodRule = plan ? PIRC2_PERIOD_LIMITS[plan.billingPeriod] : PIRC2_PERIOD_LIMITS.monthly;
  const maxExtendable = activeSub && plan ? Math.max(0, periodRule.maxApprovePeriods - activeSub.approvedPeriods) : 0;

  const handleSubscribe = async () => {
    if (!plan || !config) return;
    setActionError(null);
    setStatusNote(null);

    if (!isPirc2SdkAvailable()) {
      setSdkReady(false);
      setActionError(getPirc2UnavailableMessage());
      return;
    }

    setSubmitting(true);
    try {
      const onchain = await callPirc2Subscribe({
        contractAddress: config.contractAddress,
        networkPassphrase: config.networkPassphrase,
        merchantRecipient: plan.merchantPiUsername || plan.merchantId,
        planId: plan.id,
        planName: plan.name,
        amount: plan.piAmount,
        billingPeriod: plan.billingPeriod,
        trialDays: plan.trialDays,
        approvePeriods,
        metadata: { slug: plan.slug },
      });

      const piAccessToken = await verifiedPiAccessToken();
      const recorded = await recordPublicPirc2Subscription({
        planSlug: plan.slug,
        piAccessToken,
        onchainSubscriptionId: onchain.subscriptionId,
        txId: onchain.txId,
        approvedPeriods: approvePeriods,
      });

      setActiveSub(recorded.subscription);
      saveSub(slug, recorded.subscription);
      setStatusNote(
        `Subscription authorized on-chain (${recorded.subscription.onchainSubscriptionId}). Funds stay in your Pi Wallet until each cycle comes due.`,
      );
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Subscription could not be completed.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleCancel = async () => {
    if (!activeSub || !config) return;
    setActionError(null);
    setStatusNote(null);

    if (!isPirc2SdkAvailable()) {
      setSdkReady(false);
      setActionError(getPirc2UnavailableMessage());
      return;
    }

    setSubmitting(true);
    try {
      const onchain = await callPirc2Cancel({
        contractAddress: config.contractAddress,
        networkPassphrase: config.networkPassphrase,
        subscriptionId: activeSub.onchainSubscriptionId,
      });
      const piAccessToken = await verifiedPiAccessToken();
      const res = await cancelPublicPirc2Subscription(activeSub.id, {
        piAccessToken,
        txId: onchain.txId,
      });
      setActiveSub(res.subscription);
      saveSub(slug, res.subscription);
      setStatusNote('Subscription cancelled on-chain. No further cycles will be drawn.');
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Could not cancel subscription.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleExtend = async () => {
    if (!activeSub || !config || !plan) return;
    setActionError(null);
    setStatusNote(null);

    if (!isPirc2SdkAvailable()) {
      setSdkReady(false);
      setActionError(getPirc2UnavailableMessage());
      return;
    }

    if (extendPeriods < 1 || extendPeriods > maxExtendable) {
      setActionError(
        `You can extend by up to ${maxExtendable} more ${periodRule.plural} within Testnet v1's ${PIRC2_MAX_APPROVE_DAYS}-day window.`,
      );
      return;
    }

    setSubmitting(true);
    try {
      const onchain = await callPirc2Extend({
        contractAddress: config.contractAddress,
        networkPassphrase: config.networkPassphrase,
        subscriptionId: activeSub.onchainSubscriptionId,
        additionalPeriods: extendPeriods,
      });
      const piAccessToken = await verifiedPiAccessToken();
      const res = await extendPublicPirc2Subscription(activeSub.id, {
        piAccessToken,
        additionalPeriods: extendPeriods,
        txId: onchain.txId,
      });
      setActiveSub(res.subscription);
      saveSub(slug, res.subscription);
      setStatusNote(
        `Subscription extended on-chain — now approved for ${res.subscription.approvedPeriods} ${periodRule.plural}.`,
      );
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Could not extend subscription.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#F8FAFC] text-[#0F172A] flex flex-col">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:px-4 focus:py-2 focus:rounded-xl focus:bg-[#0F172A] focus:text-white focus:font-semibold"
      >
        Skip to content
      </a>

      <header className="sticky top-0 z-20 bg-white/95 backdrop-blur border-b border-[#E2E8F0]">
        <div className="max-w-lg mx-auto px-4 h-14 flex items-center justify-between gap-2">
          <a
            href="/"
            className="inline-flex items-center min-h-[44px] text-[15px] font-bold tracking-tight text-[#0F172A] hover:text-[#0F6B70]"
          >
            PegPay
          </a>
          <span
            data-pirc2-badge
            className="inline-flex items-center px-2.5 py-1 rounded-full bg-[#E6F4F4] border border-[#0F6B70]/30 text-[#0B5357] text-[11px] font-semibold leading-tight"
          >
            {config?.badge || PIRC2_TESTNET_BADGE}
          </span>
        </div>
      </header>

      <main id="main" className="flex-1 w-full max-w-lg mx-auto px-4 py-6 space-y-5">
        {loading && (
          <div className="rounded-2xl bg-white border border-[#E2E8F0] p-6 space-y-3" role="status">
            <div className="h-5 w-40 bg-[#E2E8F0] rounded animate-pulse" />
            <div className="h-8 w-56 bg-[#E2E8F0] rounded animate-pulse" />
            <div className="h-4 w-full bg-[#E2E8F0] rounded animate-pulse" />
          </div>
        )}

        {!loading && notFound && (
          <section className="rounded-2xl bg-white border border-[#E2E8F0] p-6 space-y-4">
            <h1 className="text-[22px] font-bold text-[#0F172A]">Subscription plan not found</h1>
            <p className="text-[14px] text-[#334155] leading-relaxed">
              This recurring Pi subscription link does not exist or is no longer active. Double-check the URL with the merchant or reach out if you need help.
            </p>
            <nav aria-label="Missing subscription options" className="flex flex-wrap gap-2 pt-1">
              <a
                href="/"
                className="inline-flex items-center justify-center min-h-[44px] px-4 rounded-xl bg-[#0F6B70] text-white text-[14px] font-semibold"
              >
                Back to PegPay
              </a>
              <a
                href="/support"
                className="inline-flex items-center justify-center min-h-[44px] px-4 rounded-xl bg-white border border-[#CBD5E1] text-[#0F172A] text-[14px] font-semibold"
              >
                Contact support
              </a>
            </nav>
          </section>
        )}

        {!loading && loadError && !notFound && (
          <section className="rounded-2xl bg-white border border-[#DC2626]/30 p-6 space-y-3" role="alert">
            <h1 className="text-[20px] font-bold text-[#991B1B]">Unable to load subscription</h1>
            <p className="text-[14px] text-[#334155]">{loadError}</p>
            <a
              href="/"
              className="inline-flex items-center justify-center min-h-[44px] px-4 rounded-xl bg-[#0F6B70] text-white text-[14px] font-semibold"
            >
              Back to PegPay
            </a>
          </section>
        )}

        {!loading && plan && config && (
          <>
            <section className="space-y-1.5">
              <p className="text-[13px] font-semibold text-[#0B5357] uppercase tracking-wide">
                PiRC2 Smart-Contract Subscription
              </p>
              <h1 className="text-[26px] leading-tight font-bold text-[#0F172A]">{plan.name}</h1>
              <p className="text-[14px] text-[#334155]">
                Offered by <strong className="text-[#0F172A]">{plan.merchantName}</strong>
                {plan.merchantPiUsername ? ` (@${plan.merchantPiUsername})` : ''}
              </p>
              {plan.description && (
                <p className="text-[14px] text-[#475569] pt-1 leading-relaxed">{plan.description}</p>
              )}
            </section>

            {/* Warm Sand Plan Summary */}
            <section
              aria-label="Subscription terms"
              className="rounded-2xl bg-[#FDF9F2] border border-[#E6DAC8] p-5 space-y-3"
            >
              <div className="flex items-baseline justify-between gap-3">
                <span className="text-[30px] font-bold tracking-tight text-[#0F172A] tabular-nums">
                  {plan.piAmount} Pi
                </span>
                <span className="text-[14px] font-semibold text-[#334155]">
                  per {periodRule.label}
                </span>
              </div>

              <dl className="space-y-2 text-[14px] border-t border-[#E6DAC8] pt-3">
                <div className="flex justify-between gap-2">
                  <dt className="text-[#475569]">Billing cycle</dt>
                  <dd className="font-semibold text-[#0F172A] capitalize">{plan.billingPeriod}</dd>
                </div>
                <div className="flex justify-between gap-2">
                  <dt className="text-[#475569]">Trial period</dt>
                  <dd className="font-semibold text-[#0F172A]">
                    {plan.trialDays > 0 ? `${plan.trialDays} days free` : 'None'}
                  </dd>
                </div>
                <div className="flex justify-between gap-2">
                  <dt className="text-[#475569]">Authorized cycles cap</dt>
                  <dd className="font-semibold text-[#0F172A] tabular-nums">
                    Up to {periodRule.maxApprovePeriods} {periodRule.plural} (≤ {PIRC2_MAX_APPROVE_DAYS} days)
                  </dd>
                </div>
                <div className="flex justify-between gap-2">
                  <dt className="text-[#475569]">PegPay transaction fee</dt>
                  <dd className="font-semibold text-[#0B5357]">0%</dd>
                </div>
                <div className="flex justify-between gap-2">
                  <dt className="text-[#475569]">Network</dt>
                  <dd className="font-mono text-[12px] font-semibold text-[#0F172A]">
                    {config.networkPassphrase}
                  </dd>
                </div>
              </dl>
            </section>

            {/* Non-custodial & zero-passphrase disclosure */}
            <p className="text-[13px] text-[#334155] leading-relaxed">
              100% non-custodial: funds stay in your Pi Wallet until each authorized billing cycle. You can cancel or extend anytime on-chain.{' '}
              <strong className="text-[#0F172A]">PegPay never asks for your passphrase.</strong>
            </p>

            {/* Graceful fallback when Pi.SmartContract.Subscription is absent */}
            {!sdkReady && (
              <div
                data-pirc2-fallback
                role="status"
                className="rounded-2xl bg-[#FEF3C7] border border-[#D97706]/40 p-4 text-[13px] text-[#78350F] leading-relaxed"
              >
                <p className="font-semibold mb-1">Pi Browser required for smart-contract approval</p>
                <p>{getPirc2UnavailableMessage()}</p>
              </div>
            )}

            {actionError && (
              <div
                role="alert"
                className="rounded-2xl bg-[#FEF2F2] border border-[#DC2626]/40 p-4 text-[13px] text-[#991B1B] font-medium"
              >
                {actionError}
              </div>
            )}

            {statusNote && (
              <div
                role="status"
                aria-live="polite"
                className="rounded-2xl bg-[#ECFDF5] border border-[#059669]/40 p-4 text-[13px] text-[#065F46] font-medium"
              >
                {statusNote}
              </div>
            )}

            {/* Subscribe Form (when no active subscription yet) */}
            {(!activeSub || activeSub.status === 'cancelled') && (
              <section className="rounded-2xl bg-white border border-[#E2E8F0] p-5 space-y-4">
                <div>
                  <label
                    htmlFor="pirc2-approve-periods"
                    className="block text-[14px] font-semibold text-[#0F172A] mb-1.5"
                  >
                    Approved billing periods ({periodRule.plural})
                  </label>
                  <select
                    id="pirc2-approve-periods"
                    value={approvePeriods}
                    onChange={(e) => setApprovePeriods(Number(e.target.value))}
                    className="w-full min-h-[44px] px-3 rounded-xl border border-[#CBD5E1] bg-white text-[14px] text-[#0F172A] font-medium"
                  >
                    {Array.from({ length: periodRule.maxApprovePeriods }, (_, i) => i + 1).map((n) => (
                      <option key={n} value={n}>
                        {n} {n === 1 ? periodRule.label : periodRule.plural} ({n * periodRule.daysPerPeriod} days · {(n * plan.piAmount).toFixed(2)} Pi max budget)
                      </option>
                    ))}
                  </select>
                </div>

                <button
                  type="button"
                  data-pirc2-subscribe-btn
                  disabled={submitting}
                  onClick={handleSubscribe}
                  className="w-full min-h-[48px] px-4 py-3 rounded-2xl bg-[#0F6B70] hover:bg-[#0B5357] disabled:opacity-60 text-white text-[16px] font-semibold shadow-sm transition"
                >
                  {submitting
                    ? 'Waiting for Pi Wallet…'
                    : `Subscribe for ${plan.piAmount} Pi / ${periodRule.label}`}
                </button>
              </section>
            )}

            {/* Subscriber Management Card (Cancel & Extend) */}
            {activeSub && (
              <section
                data-pirc2-manage
                aria-label="Manage subscription"
                className="rounded-2xl bg-white border border-[#E2E8F0] p-5 space-y-4"
              >
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-[16px] font-bold text-[#0F172A]">Your Subscription</h2>
                  <span
                    className={
                      activeSub.status === 'active'
                        ? 'px-2.5 py-1 rounded-full bg-[#ECFDF5] text-[#065F46] text-[12px] font-semibold'
                        : 'px-2.5 py-1 rounded-full bg-[#F1F5F9] text-[#334155] text-[12px] font-semibold'
                    }
                  >
                    {activeSub.status === 'active' ? 'Active' : 'Cancelled'}
                  </span>
                </div>

                <dl className="space-y-1.5 text-[13px]">
                  <div className="flex justify-between gap-2">
                    <dt className="text-[#475569]">On-chain ID</dt>
                    <dd className="font-mono text-[#0F172A] truncate max-w-[200px]">
                      {activeSub.onchainSubscriptionId}
                    </dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt className="text-[#475569]">Approved periods</dt>
                    <dd className="font-semibold text-[#0F172A] tabular-nums">
                      {activeSub.approvedPeriods} / {periodRule.maxApprovePeriods} {periodRule.plural}
                    </dd>
                  </div>
                </dl>

                {activeSub.status === 'active' && (
                  <div className="space-y-3 pt-2 border-t border-[#E2E8F0]">
                    {maxExtendable > 0 && (
                      <div className="flex items-end gap-2">
                        <div className="flex-1">
                          <label
                            htmlFor="pirc2-extend-periods"
                            className="block text-[13px] font-semibold text-[#0F172A] mb-1"
                          >
                            Extend by ({periodRule.plural})
                          </label>
                          <select
                            id="pirc2-extend-periods"
                            value={extendPeriods}
                            onChange={(e) => setExtendPeriods(Number(e.target.value))}
                            className="w-full min-h-[44px] px-3 rounded-xl border border-[#CBD5E1] bg-white text-[14px] text-[#0F172A]"
                          >
                            {Array.from({ length: maxExtendable }, (_, i) => i + 1).map((n) => (
                              <option key={n} value={n}>
                                +{n} {n === 1 ? periodRule.label : periodRule.plural}
                              </option>
                            ))}
                          </select>
                        </div>
                        <button
                          type="button"
                          data-pirc2-extend-btn
                          disabled={submitting}
                          onClick={handleExtend}
                          className="min-h-[44px] px-4 rounded-xl bg-[#0F6B70] hover:bg-[#0B5357] disabled:opacity-60 text-white text-[14px] font-semibold whitespace-nowrap"
                        >
                          Extend subscription
                        </button>
                      </div>
                    )}

                    <button
                      type="button"
                      data-pirc2-cancel-btn
                      disabled={submitting}
                      onClick={handleCancel}
                      className="w-full min-h-[44px] px-4 rounded-xl bg-white border border-[#DC2626] text-[#B91C1C] hover:bg-[#FEF2F2] disabled:opacity-60 text-[14px] font-semibold"
                    >
                      Cancel subscription
                    </button>
                  </div>
                )}
              </section>
            )}
          </>
        )}
      </main>

      <footer className="border-t border-[#E2E8F0] bg-white">
        <div className="max-w-lg mx-auto px-4 py-4 flex flex-wrap items-center justify-between gap-3 text-[13px] text-[#475569]">
          <span>PegPay · Non-custodial Pi payments</span>
          <nav aria-label="Footer links" className="flex items-center gap-4">
            <a href="/pricing" className="min-h-[44px] inline-flex items-center hover:text-[#0F172A]">
              Pricing
            </a>
            <a href="/docs" className="min-h-[44px] inline-flex items-center hover:text-[#0F172A]">
              Docs
            </a>
            <a href="/support" className="min-h-[44px] inline-flex items-center hover:text-[#0F172A]">
              Support
            </a>
            <a href="/terms" className="min-h-[44px] inline-flex items-center hover:text-[#0F172A]">
              Terms
            </a>
            <a href="/privacy" className="min-h-[44px] inline-flex items-center hover:text-[#0F172A]">
              Privacy
            </a>
          </nav>
        </div>
      </footer>
    </div>
  );
};
