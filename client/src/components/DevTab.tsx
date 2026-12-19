import React, { useEffect, useState, useCallback } from 'react';
import {
  listWebhooks,
  updateWebhookConfig,
  retryWebhook,
  verifyWebhookSignature,
  listKeys,
  createKeys,
  revokeKey,
  type WebhookDeliveryRow,
  type ApiKey,
  type IssuedKeys,
} from '../api';
import { EmptyState, ErrorState, LoadingSkeleton } from './States';
import { TerminalIcon } from './Icons';

export const DevTab: React.FC<{ onToast: (msg: string) => void }> = ({ onToast }) => {
  const [subTab, setSubTab] = useState<'webhooks' | 'verify' | 'keys'>('webhooks');
  const [webhookUrl, setWebhookUrl] = useState('');
  const [deliveries, setDeliveries] = useState<WebhookDeliveryRow[]>([]);
  const [keys, setKeys] = useState<ApiKey[]>([]);
  const [newKeys, setNewKeys] = useState<IssuedKeys | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Signature verifier state
  const [sigPayload, setSigPayload] = useState(
    JSON.stringify({ event: 'charge.completed', chargeId: 'chg_demo_1', timestamp: Date.now() }),
  );
  const [sigSecret, setSigSecret] = useState('whsec_demo_secret');
  const [sigHeader, setSigHeader] = useState('');
  const [sigResult, setSigResult] = useState<{ valid?: boolean; reason?: string; skewMs?: number | null } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [wh, ks] = await Promise.all([listWebhooks(), listKeys()]);
      setWebhookUrl(wh.webhookUrl ?? '');
      setDeliveries(wh.deliveries);
      setKeys(ks.keys);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Unable to load developer tools.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const saveWebhookUrl = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await updateWebhookConfig(webhookUrl.trim() || null);
      onToast('Webhook URL saved');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Invalid webhook URL');
    }
  };

  const handleRetry = async (id: string) => {
    try {
      const res = await retryWebhook(id);
      onToast(res.delivered ? 'Webhook delivered' : 'Retry attempted (see status)');
      await load();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Retry failed');
    }
  };

  const handleSignSample = async () => {
    try {
      const res = await verifyWebhookSignature({ mode: 'sign', payload: sigPayload, secret: sigSecret });
      if (res.signature) setSigHeader(res.signature);
      setSigResult(null);
      onToast('HMAC-SHA256 signature generated');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not sign payload');
    }
  };

  const handleVerify = async () => {
    try {
      const res = await verifyWebhookSignature({
        mode: 'verify',
        payload: sigPayload,
        signature: sigHeader,
        secret: sigSecret,
        maxSkewSeconds: 300,
      });
      setSigResult(res);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Verification failed');
    }
  };

  const handleCreateKeys = async () => {
    try {
      const res = await createKeys();
      setNewKeys(res.keys);
      onToast('New API keys generated');
      await load();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not create keys');
    }
  };

  const handleRevoke = async (id: string) => {
    try {
      await revokeKey(id);
      onToast('API key revoked');
      await load();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not revoke key');
    }
  };

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-3 gap-1 p-1 rounded-xl bg-[#E2E8F0]/70">
        {(['webhooks', 'verify', 'keys'] as const).map((t) => (
          <button
            key={t}
            type="button"
            onClick={() => setSubTab(t)}
            className={`min-h-[40px] rounded-lg text-[13px] font-semibold transition ${
              subTab === t ? 'bg-white text-[#0F172A] shadow-sm' : 'text-[#475569]'
            }`}
          >
            {t === 'webhooks' ? 'Webhooks' : t === 'verify' ? 'Sig tester' : 'API keys'}
          </button>
        ))}
      </div>

      {loading && <LoadingSkeleton variant="list" />}
      {!loading && error && <ErrorState message={error} onRetry={load} />}

      {!loading && !error && subTab === 'webhooks' && (
        <div className="space-y-4">
          <form onSubmit={saveWebhookUrl} className="bg-white border border-[#E2E8F0] rounded-2xl p-4 space-y-2.5">
            <label className="block">
              <span className="text-[13px] font-semibold text-[#0F172A]">Webhook endpoint URL</span>
              <input
                type="url"
                value={webhookUrl}
                onChange={(e) => setWebhookUrl(e.target.value)}
                placeholder="https://your-app.com/webhooks/pipeg"
                className="mt-1.5 w-full min-h-[44px] px-3 rounded-xl border border-[#CBD5E1] text-[14px]"
              />
            </label>
            <button
              type="submit"
              className="w-full min-h-[44px] rounded-xl bg-[#0F6B70] hover:bg-[#0D5C63] text-white text-[14px] font-semibold"
            >
              Save webhook URL
            </button>
          </form>

          {deliveries.length === 0 ? (
            <EmptyState
              icon={<TerminalIcon className="w-6 h-6" />}
              title="No webhook deliveries yet"
              description="Simulate a test payment on Home or accept a checkout to inspect signed webhook deliveries."
            />
          ) : (
            <div className="space-y-3">
              {deliveries.map((d) => (
                <article key={d.id} className="bg-white border border-[#E2E8F0] rounded-2xl p-4 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[14px] font-semibold text-[#0F172A]">{d.event_type}</span>
                    <span
                      className={`px-2.5 py-0.5 rounded-full text-[12px] font-semibold capitalize ${
                        d.status === 'delivered'
                          ? 'bg-[#ECFDF5] text-[#047857]'
                          : d.status === 'exhausted'
                            ? 'bg-[#FEF2F2] text-[#B91C1C]'
                            : 'bg-[#FEF3C7] text-[#92400E]'
                      }`}
                    >
                      {d.status}
                    </span>
                  </div>
                  <p className="text-[12px] text-[#64748B]">
                    Attempts: {d.attempt_count} · {new Date(d.created_at).toLocaleString()}
                  </p>
                  {d.last_error && <p className="text-[12px] text-[#B91C1C]">Last error: {d.last_error}</p>}
                  <pre className="p-2.5 rounded-xl bg-[#F8FAFC] border border-[#E2E8F0] text-[11px] font-mono overflow-x-auto whitespace-pre-wrap break-all">
                    {d.payload}
                  </pre>
                  <button
                    type="button"
                    onClick={() => handleRetry(d.id)}
                    className="min-h-[40px] px-3.5 rounded-xl bg-[#F5EFE6] text-[#0F6B70] text-[13px] font-semibold"
                  >
                    Retry delivery
                  </button>
                </article>
              ))}
            </div>
          )}
        </div>
      )}

      {!loading && !error && subTab === 'verify' && (
        <section className="bg-white border border-[#E2E8F0] rounded-2xl p-4 space-y-3">
          <div>
            <h2 className="text-[15px] font-semibold text-[#0F172A]">HMAC-SHA256 &amp; replay verifier</h2>
            <p className="text-[13px] text-[#64748B]">Verify X-PiPeg-Signature headers with ±5 min replay protection.</p>
          </div>
          <label className="block">
            <span className="text-[12px] font-medium text-[#475569]">Raw JSON payload</span>
            <textarea
              rows={3}
              value={sigPayload}
              onChange={(e) => setSigPayload(e.target.value)}
              className="mt-1 w-full p-3 rounded-xl border border-[#CBD5E1] text-[12px] font-mono"
            />
          </label>
          <label className="block">
            <span className="text-[12px] font-medium text-[#475569]">Signing secret</span>
            <input
              type="text"
              value={sigSecret}
              onChange={(e) => setSigSecret(e.target.value)}
              className="mt-1 w-full min-h-[44px] px-3 rounded-xl border border-[#CBD5E1] text-[13px] font-mono"
            />
          </label>
          <label className="block">
            <span className="text-[12px] font-medium text-[#475569]">X-PiPeg-Signature header</span>
            <input
              type="text"
              value={sigHeader}
              onChange={(e) => setSigHeader(e.target.value)}
              placeholder="sha256=..."
              className="mt-1 w-full min-h-[44px] px-3 rounded-xl border border-[#CBD5E1] text-[13px] font-mono"
            />
          </label>
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={handleSignSample}
              className="min-h-[44px] rounded-xl bg-[#F5EFE6] text-[#0F6B70] text-[14px] font-semibold"
            >
              Generate signature
            </button>
            <button
              type="button"
              onClick={handleVerify}
              className="min-h-[44px] rounded-xl bg-[#0F6B70] text-white text-[14px] font-semibold"
            >
              Verify signature
            </button>
          </div>
          {sigResult && (
            <div
              className={`rounded-xl p-3 text-[13px] ${
                sigResult.valid
                  ? 'bg-[#ECFDF5] text-[#047857] border border-[#A7F3D0]'
                  : 'bg-[#FEF2F2] text-[#B91C1C] border border-[#FECACA]'
              }`}
            >
              {sigResult.valid
                ? `Signature and timestamp valid (skew: ${sigResult.skewMs ?? 0}ms)`
                : `Verification failed: ${sigResult.reason ?? 'Invalid signature'}`}
            </div>
          )}
        </section>
      )}

      {!loading && !error && subTab === 'keys' && (
        <div className="space-y-4">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h2 className="text-[15px] font-semibold text-[#0F172A]">Merchant API keys</h2>
              <p className="text-[12px] text-[#64748B]">pk_* for quotes/checkout only; sk_* for server reads &amp; refunds.</p>
            </div>
            <button
              type="button"
              onClick={handleCreateKeys}
              className="min-h-[44px] px-3.5 rounded-xl bg-[#0F6B70] text-white text-[13px] font-semibold shrink-0"
            >
              New pair
            </button>
          </div>

          {newKeys && (
            <div className="rounded-2xl bg-[#F5EFE6] border border-[#E6DAC8] p-4 space-y-2">
              <p className="text-[13px] font-semibold text-[#0F172A]">Copy your new secret key now (shown once)</p>
              <p className="text-[12px] font-mono break-all text-[#0F172A]">Public: {newKeys.publicKey}</p>
              <p className="text-[12px] font-mono break-all text-[#0F6B70]">Secret: {newKeys.secretKey}</p>
            </div>
          )}

          <div className="space-y-2.5">
            {keys.map((k) => (
              <div key={k.id} className="bg-white border border-[#E2E8F0] rounded-2xl p-3.5 flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <p className="text-[14px] font-mono font-semibold text-[#0F172A]">{k.key_prefix}...</p>
                  <p className="text-[12px] text-[#64748B] capitalize">
                    {k.key_type} · {k.status}
                  </p>
                </div>
                {k.status === 'active' && (
                  <button
                    type="button"
                    onClick={() => handleRevoke(k.id)}
                    className="min-h-[40px] px-3 rounded-xl text-[13px] font-medium text-[#B91C1C]"
                  >
                    Revoke
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};
