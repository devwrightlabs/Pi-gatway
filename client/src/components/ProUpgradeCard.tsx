import React, { useState } from 'react';
import { confirmProUpgrade, startProUpgrade, PRO_PLAN_SUBTITLE } from '../api';
import { useProPlanLabel } from './SitePages';
import { ensurePiPaymentsScope } from '../utils/piPayments';

type PiPaymentCallbacks = {
  onReadyForServerApproval: (paymentId: string) => void;
  onReadyForServerCompletion: (paymentId: string, txid: string) => void;
  onCancel: (paymentId: string) => void;
  onError: (error: Error) => void;
};

export const ProUpgradeCard: React.FC<{
  tier: 'free' | 'pro';
  onToast: (msg: string) => void;
  onUpgraded: () => void;
}> = ({ tier, onToast, onUpgraded }) => {
  const proLabel = useProPlanLabel();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  const handleUpgrade = async () => {
    setBusy(true);
    setNote(null);
    try {
      const res = await startProUpgrade();
      if (res.mock && res.success) {
        onToast(`Pro is active — paid ${res.piAmount.toFixed(2)} π`);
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
      if (!piSdk?.createPayment) {
        setNote(`Quote locked at ${res.piAmount.toFixed(2)} π (${res.stroops} stroops). Open PegPay in the Pi Browser to pay in Pi.`);
        setBusy(false);
        return;
      }
      setNote('Confirm the Pro payment in your Pi Wallet.');
      await piSdk.init({ version: '2.0' });
      await ensurePiPaymentsScope();
      piSdk.createPayment(
        {
          amount: res.paymentDescriptor.amount,
          memo: res.paymentDescriptor.memo,
          metadata: {
            type: res.paymentDescriptor.metadata.type,
            currency: 'PI',
            quoteId: res.paymentDescriptor.metadata.quoteId,
          },
        },
        {
          onReadyForServerApproval: (paymentId) => {
            void confirmProUpgrade({ piPaymentId: paymentId }).catch((err: unknown) => {
              setNote(err instanceof Error ? err.message : 'Pi approval failed. You were not charged.');
              setBusy(false);
            });
          },
          onReadyForServerCompletion: (paymentId, txid) => {
            void confirmProUpgrade({ piPaymentId: paymentId, txid })
              .then(() => {
                onToast(`Pro is active — paid ${res.piAmount.toFixed(2)} π`);
                onUpgraded();
                setBusy(false);
              })
              .catch((err: unknown) => {
                setNote(err instanceof Error ? err.message : 'Pi payment could not be confirmed.');
                setBusy(false);
              });
          },
          onCancel: () => {
            setNote('Payment cancelled. You were not charged.');
            setBusy(false);
          },
          onError: () => {
            setNote('Payment did not go through. You were not charged.');
            setBusy(false);
          },
        },
      );
    } catch (err) {
      setNote(err instanceof Error ? err.message : 'Could not start the Pi upgrade.');
      setBusy(false);
    }
  };

  return (
    <section aria-label="Upgrade to Pro" className="rounded-2xl bg-white border border-[#E2E8F0] p-4 space-y-2">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[12px] font-medium text-[#64748B]">PegPay Pro</p>
          <p className="text-[18px] font-bold text-[#0F172A] leading-tight">{proLabel}</p>
          <p className="text-[13px] text-[#475569] mt-1">{PRO_PLAN_SUBTITLE}</p>
        </div>
        <span className={`px-2.5 py-1 rounded-full text-[12px] font-semibold shrink-0 ${tier === 'pro' ? 'bg-[#ECFDF5] text-[#047857]' : 'bg-[#F5EFE6] text-[#0F6B70]'}`}>
          {tier === 'pro' ? 'Pro' : 'Free'}
        </span>
      </div>
      {tier === 'pro' ? (
        <p className="text-[13px] text-[#475569]">Your merchant account is on Pro. Renewals are billed in Pi.</p>
      ) : (
        <button
          type="button"
          disabled={busy}
          onClick={() => { void handleUpgrade(); }}
          className="w-full min-h-[44px] rounded-xl bg-[#0F6B70] text-white text-[15px] font-semibold disabled:opacity-60"
        >
          {busy ? 'Opening Pi Wallet...' : 'Upgrade — pay in Pi'}
        </button>
      )}
      {note && <p role="status" className="text-[13px] text-[#475569]">{note}</p>}
    </section>
  );
};
