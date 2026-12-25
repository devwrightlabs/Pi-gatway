import React, { useState } from 'react';
import { confirmPlanUpgrade, initiatePlanUpgrade, PRO_PLAN_SUBTITLE } from '../api';
import { useProPlanLabel } from './SitePages';
import { initPiSdk } from '../utils/piPayments';

type PiPaymentCallbacks = {
  onReadyForServerApproval: (paymentId: string) => void;
  onReadyForServerCompletion: (paymentId: string, txid: string) => void;
  onCancel: (paymentId: string) => void;
  onError: (error: Error) => void;
};

export const ProUpgradeCard: React.FC<{
  tier: 'free' | 'pro' | 'studio';
  daysRemaining?: number | null;
  onToast: (msg: string) => void;
  onUpgraded: () => void;
}> = ({ tier, daysRemaining = null, onToast, onUpgraded }) => {
  const proLabel = useProPlanLabel();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  const handleUpgrade = async (plan: 'pro' | 'studio', renew = false) => {
    setBusy(true);
    setNote(null);
    const label = plan === 'studio' ? 'Studio' : 'Pro';
    try {
      const res = await initiatePlanUpgrade(plan, renew);
      const piAmt = res.piAmount ?? 0;
      if (res.mock && res.success) {
        onToast(`${label} is active — paid ${piAmt.toFixed(2)} Pi`);
        onUpgraded();
        setBusy(false);
        return;
      }
      const piSdk = (window as unknown as {
        Pi?: {
          init: (o: { version: string }) => Promise<void>;
          createPayment: (payment: { amount: number; memo: string; metadata: Record<string, string> }, callbacks: PiPaymentCallbacks) => void;
        };
      }).Pi;
      if (!piSdk?.createPayment || !res.paymentDescriptor) {
        setNote(`Quote locked at ${piAmt.toFixed(2)} Pi. Open PegPay in Pi Browser to pay ${label} in Pi.`);
        setBusy(false);
        return;
      }
      setNote(`Confirm the ${label} payment in your Pi Wallet.`);
      await initPiSdk();
      piSdk.createPayment(
        {
          amount: res.paymentDescriptor.amount,
          memo: res.paymentDescriptor.memo,
          metadata: {
            type: 'pipeg_pro_upgrade',
            plan,
            currency: 'PI',
          },
        },
        {
          onReadyForServerApproval: (paymentId) => {
            void confirmPlanUpgrade(paymentId, plan).catch((err: unknown) => {
              setNote(err instanceof Error ? err.message : 'Pi approval failed. You were not charged.');
              setBusy(false);
            });
          },
          onReadyForServerCompletion: (paymentId, txid) => {
            void confirmPlanUpgrade(paymentId, plan, txid)
              .then(() => {
                onToast(`${label} is active — paid ${piAmt.toFixed(2)} Pi`);
                onUpgraded();
                setBusy(false);
              })
              .catch((err: unknown) => {
                setNote(err instanceof Error ? err.message : 'Could not confirm upgrade.');
                setBusy(false);
              });
          },
          onCancel: () => {
            setNote('Cancelled in Pi Wallet. You were not charged.');
            setBusy(false);
          },
          onError: (err) => {
            setNote(err.message || 'Pi Wallet could not complete the payment.');
            setBusy(false);
          },
        },
      );
    } catch (e) {
      setNote(e instanceof Error ? e.message : 'Could not start plan upgrade.');
      setBusy(false);
    }
  };

  if (tier === 'studio') {
    return (
      <div className="rounded-2xl bg-[#ECFDF5] border border-[#A7F3D0] p-4 space-y-2">
        <div className="flex items-center justify-between gap-2">
          <div>
            <p className="text-[15px] font-bold text-[#065F46]">PegPay Studio active</p>
            <p className="text-[13px] text-[#047857]">0% transaction fee · Unlimited Live checkouts · Multi-app &amp; x402</p>
          </div>
          {daysRemaining != null && (
            <span className="px-2.5 py-1 rounded-full bg-white text-[12px] font-semibold text-[#065F46]">
              {daysRemaining}d left
            </span>
          )}
        </div>
        <button
          type="button"
          disabled={busy}
          onClick={() => void handleUpgrade('studio', true)}
          className="min-h-[44px] px-4 rounded-xl bg-white border border-[#A7F3D0] text-[#065F46] text-[13px] font-semibold"
        >
          {busy ? 'Opening Pi Wallet…' : 'Renew Studio (+30 days in Pi)'}
        </button>
        {note && <p className="text-[12px] text-[#065F46]">{note}</p>}
      </div>
    );
  }

  return (
    <div className="rounded-2xl bg-[#F5EFE6] border border-[#E6DAC8] p-4 space-y-3">
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="text-[15px] font-bold text-[#0F172A]">
            {tier === 'pro' ? 'PegPay Pro active' : 'Upgrade your PegPay plan'}
          </p>
          <p className="text-[13px] text-[#475569]">
            {tier === 'pro'
              ? `Unlimited Live checkouts, branding & CSV export${daysRemaining != null ? ` · ${daysRemaining}d left` : ''}`
              : `0% PegPay transaction fee · ${PRO_PLAN_SUBTITLE}`}
          </p>
        </div>
        <span className="text-[13px] font-bold text-[#0F6B70] whitespace-nowrap">{proLabel}</span>
      </div>

      <div className="grid grid-cols-1 gap-2">
        {tier === 'free' ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleUpgrade('pro', false)}
            className="w-full min-h-[44px] px-4 rounded-xl bg-[#0F6B70] text-white text-[14px] font-semibold disabled:opacity-60"
          >
            {busy ? 'Opening Pi Wallet…' : 'Upgrade to Pro ($14.99/mo in Pi)'}
          </button>
        ) : (
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleUpgrade('pro', true)}
            className="w-full min-h-[44px] px-4 rounded-xl bg-white border border-[#CBD5E1] text-[#0F172A] text-[13px] font-semibold disabled:opacity-60"
          >
            {busy ? 'Opening Pi Wallet…' : 'Renew Pro (+30 days in Pi)'}
          </button>
        )}
        <button
          type="button"
          disabled={busy}
          onClick={() => void handleUpgrade('studio', false)}
          className="w-full min-h-[44px] px-4 rounded-xl bg-white border border-[#0F6B70] text-[#0F6B70] text-[14px] font-semibold disabled:opacity-60"
        >
          {busy ? 'Opening Pi Wallet…' : 'Upgrade to Studio ($49/mo in Pi · Multi-app + x402)'}
        </button>
      </div>
      {note && <p className="text-[12px] text-[#475569]">{note}</p>}
    </div>
  );
};
