import React, { useEffect, useState, useCallback } from 'react';
import { getAnalytics, getPrice, simulateSandboxPayment, type AnalyticsResult, type PriceResult } from '../api';
import { EmptyState, ErrorState, FieldError, LoadingSkeleton } from './States';
import { HomeIcon } from './Icons';
import { ProUpgradeCard } from './ProUpgradeCard';

function fmtPi(n: number): string {
  return n >= 100 ? n.toFixed(2) : n >= 1 ? n.toFixed(4).replace(/\.?0+$/, '') : n.toFixed(6).replace(/\.?0+$/, '');
}

export const HomeTab: React.FC<{
  mode: 'test' | 'live';
  onToast: (msg: string) => void;
  onNavigate: (tab: 'home' | 'checkout' | 'billing' | 'ledger' | 'dev') => void;
  tier?: 'free' | 'pro';
  onUpgraded?: () => void;
}> = ({ mode, onToast, onNavigate, tier = 'free', onUpgraded }) => {
  const [analytics, setAnalytics] = useState<AnalyticsResult | null>(null);
  const [price, setPrice] = useState<PriceResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Sandbox simulator state (Test Mode ONLY)
  const [simAmount, setSimAmount] = useState('12.50');
  const [simProduct, setSimProduct] = useState('espresso-bag');
  const [simCustomer, setSimCustomer] = useState('@keisha_pi');
  const [simOutcome, setSimOutcome] = useState<'completed' | 'failed' | 'partial_refund' | 'full_refund'>('completed');
  const [simRunning, setSimRunning] = useState(false);
  const [simError, setSimError] = useState<string | null>(null);
  const [lastReceipt, setLastReceipt] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [a, p] = await Promise.all([getAnalytics(mode), getPrice().catch(() => null)]);
      setAnalytics(a);
      setPrice(p);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Unable to load merchant metrics.');
    } finally {
      setLoading(false);
    }
  }, [mode]);

  useEffect(() => {
    load();
  }, [load]);

  const runSimulation = async () => {
    if (mode !== 'test') return;
    const usd = parseFloat(simAmount);
    if (!isFinite(usd) || usd <= 0) {
      setSimError('Enter a USD amount greater than $0 to simulate.');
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
      onToast(`Simulated ${simOutcome.replace('_', ' ')} payment`);
      await load();
    } catch (e) {
      onToast(e instanceof Error ? e.message : 'Simulation failed');
    } finally {
      setSimRunning(false);
    }
  };

  if (loading) return <LoadingSkeleton variant="cards" />;
  if (error) return <ErrorState title="Could not load analytics" message={error} onRetry={load} />;

  const m = analytics?.metrics;
  const hasCharges = (m?.totalCharges ?? 0) > 0;

  return (
    <div className="space-y-4">
      <ProUpgradeCard tier={tier} onToast={onToast} onUpgraded={onUpgraded ?? (() => {})} />

      {/* Live Pi/USD Rate strip */}
      <section className="rounded-2xl bg-[#F5EFE6] border border-[#E6DAC8] p-4 flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[12px] font-medium text-[#475569]">Live Pi reference rate</p>
          <p className="text-[20px] font-bold text-[#0F172A] mt-0.5">
            {price?.piUsdRate ? `$${price.piUsdRate.toFixed(4)} / Pi` : 'Price feed unavailable'}
          </p>
          <p className="text-[12px] text-[#64748B] truncate mt-0.5">
            {price?.isLive ? `Source: ${price.source} · 2% quote buffer` : 'Quoting paused until live feeds respond'}
          </p>
        </div>
        <span
          className={`px-2.5 py-1 rounded-full text-[12px] font-semibold shrink-0 ${
            price?.isLive ? 'bg-white text-[#0F6B70] border border-[#E6DAC8]' : 'bg-[#FEF2F2] text-[#B91C1C]'
          }`}
        >
          {price?.isLive ? 'Live' : 'Paused'}
        </span>
      </section>

      {/* Merchant Analytics (Feature 8) */}
      {!hasCharges ? (
        <EmptyState
          icon={<HomeIcon className="w-6 h-6" />}
          title={mode === 'test' ? 'No test payments yet' : 'No live payments yet'}
          description={
            mode === 'test'
              ? 'Run a sandbox payment below or create a hosted checkout link to see your metrics fill in.'
              : 'Create a hosted checkout link or embed a Pay with Pi button to accept your first live payment.'
          }
          actionLabel="Create checkout link"
          onAction={() => onNavigate('checkout')}
        />
      ) : (
        <>
          <section className="grid grid-cols-2 gap-3">
            <div className="bg-white border border-[#E2E8F0] rounded-2xl p-4">
              <p className="text-[12px] text-[#64748B]">Gross Pi volume</p>
              <p className="text-[20px] font-bold text-[#0F172A] mt-1">{fmtPi(m!.grossPiVolume)} Pi</p>
              <p className="text-[12px] text-[#475569] mt-0.5">${m!.grossUsdVolume.toFixed(2)} USD</p>
            </div>
            <div className="bg-white border border-[#E2E8F0] rounded-2xl p-4">
              <p className="text-[12px] text-[#64748B]">Conversion rate</p>
              <p className="text-[20px] font-bold text-[#0F172A] mt-1">{m!.conversionRate}%</p>
              <p className="text-[12px] text-[#475569] mt-0.5">
                {m!.completedCharges} of {m!.totalCharges} paid
              </p>
            </div>
            <div className="bg-white border border-[#E2E8F0] rounded-2xl p-4">
              <p className="text-[12px] text-[#64748B]">Refund rate</p>
              <p className="text-[20px] font-bold text-[#0F172A] mt-1">{m!.refundRate}%</p>
              <p className="text-[12px] text-[#475569] mt-0.5">${m!.refundedUsd.toFixed(2)} recorded</p>
            </div>
            <div className="bg-white border border-[#E2E8F0] rounded-2xl p-4">
              <p className="text-[12px] text-[#64748B]">Failed / Pending</p>
              <p className="text-[20px] font-bold text-[#0F172A] mt-1">
                {m!.failedCharges} / {m!.pendingCharges}
              </p>
              <p className="text-[12px] text-[#475569] mt-0.5 capitalize">{mode} mode</p>
            </div>
          </section>

          {/* Top Products Breakdown */}
          {analytics && analytics.topProducts.length > 0 && (
            <section className="bg-white border border-[#E2E8F0] rounded-2xl p-4 space-y-3">
              <h2 className="text-[15px] font-semibold text-[#0F172A]">Top products</h2>
              <div className="divide-y divide-[#F1F5F9]">
                {analytics.topProducts.map((p) => (
                  <div key={p.productRef} className="py-2.5 first:pt-0 last:pb-0 flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-[14px] font-medium text-[#0F172A] truncate">{p.productRef}</p>
                      <p className="text-[12px] text-[#64748B]">
                        {p.count} {p.count === 1 ? 'payment' : 'payments'}
                      </p>
                    </div>
                    <div className="text-right shrink-0">
                      <p className="text-[14px] font-semibold text-[#0F172A]">${p.usdVolume.toFixed(2)}</p>
                      <p className="text-[12px] text-[#64748B]">{fmtPi(p.piVolume)} Pi</p>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}
        </>
      )}

      {/* Test-Mode Sandbox Payment Simulator (Feature 7 — STRICTLY Test Mode ONLY) */}
      {mode === 'test' && (
        <section className="bg-white border border-[#E2E8F0] rounded-2xl p-4 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h2 className="text-[15px] font-semibold text-[#0F172A]">Sandbox payment simulator</h2>
              <p className="text-[13px] text-[#64748B]">
                Test checkout, webhooks, receipts, and refunds without moving real Pi.
              </p>
            </div>
            <span className="px-2.5 py-1 rounded-full text-[11px] font-semibold bg-[#FEF3C7] text-[#92400E] shrink-0">
              Test only
            </span>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <label className="block">
              <span className="text-[12px] font-medium text-[#475569]">USD amount</span>
              <input
                type="number"
                step="0.01"
                min="0.50"
                value={simAmount}
                onChange={(e) => setSimAmount(e.target.value)}
                className="mt-1 w-full min-h-[44px] px-3 rounded-xl border border-[#CBD5E1] text-[14px] bg-white"
              />
            </label>
            <label className="block">
              <span className="text-[12px] font-medium text-[#475569]">Outcome</span>
              <select
                value={simOutcome}
                onChange={(e) => setSimOutcome(e.target.value as typeof simOutcome)}
                className="mt-1 w-full min-h-[44px] px-3 rounded-xl border border-[#CBD5E1] text-[14px] bg-white"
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
              <span className="text-[12px] font-medium text-[#475569]">Item slug</span>
              <input
                type="text"
                value={simProduct}
                onChange={(e) => setSimProduct(e.target.value)}
                className="mt-1 w-full min-h-[44px] px-3 rounded-xl border border-[#CBD5E1] text-[14px] bg-white"
              />
            </label>
            <label className="block">
              <span className="text-[12px] font-medium text-[#475569]">Customer</span>
              <input
                type="text"
                value={simCustomer}
                onChange={(e) => setSimCustomer(e.target.value)}
                className="mt-1 w-full min-h-[44px] px-3 rounded-xl border border-[#CBD5E1] text-[14px] bg-white"
              />
            </label>
          </div>

          <FieldError message={simError} />
          <button
            type="button"
            disabled={simRunning}
            onClick={runSimulation}
            className="w-full min-h-[44px] px-4 py-3 rounded-xl bg-[#0F6B70] hover:bg-[#0D5C63] disabled:opacity-60 text-white text-[15px] font-semibold transition"
          >
            {simRunning ? 'Running sandbox flow...' : `Simulate $${parseFloat(simAmount || '0').toFixed(2)} test payment`}
          </button>

          {lastReceipt && (
            <div className="pt-1 flex items-center justify-between text-[13px]">
              <span className="text-[#475569]">Receipt ready for inspection</span>
              <a href={lastReceipt} className="font-semibold text-[#0F6B70] underline">
                Open receipt
              </a>
            </div>
          )}
        </section>
      )}
    </div>
  );
};
