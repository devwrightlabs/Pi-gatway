import React, { useEffect, useState, useCallback } from 'react';
import {
  listWebhooks,
  updateWebhookConfig,
  retryWebhook,
  verifyWebhookSignature,
  listKeys,
  createScopedKey,
  rotateApiKey,
  revokeKey,
  runX402Test,
  listAlertChannels,
  createAlertChannel,
  deleteAlertChannel,
  sendTestAlert,
  listAlertFeed,
  type WebhookDeliveryRow,
  type ApiKey,
  type ScopedKeyResult,
  type IssuedKeys,
  type AlertChannel,
  type AlertEventRow,
} from '../api';
import { EmptyState, ErrorState, FieldError, LoadingSkeleton } from './States';
import { CopyIcon } from './Icons';

export const DevTab: React.FC<{
  mode?: 'test' | 'live';
  initialSubTab?: 'keys' | 'webhooks' | 'x402' | 'plugins' | 'alerts';
  onToast: (msg: string) => void;
}> = ({ mode = 'test', initialSubTab = 'keys', onToast }) => {
  const [subTab, setSubTab] = useState<'keys' | 'webhooks' | 'x402' | 'plugins' | 'alerts'>(initialSubTab);
  const [webhookUrl, setWebhookUrl] = useState('');
  const [webhookSecret, setWebhookSecret] = useState('');
  const [deliveries, setDeliveries] = useState<WebhookDeliveryRow[]>([]);
  const [keys, setKeys] = useState<ApiKey[]>([]);
  const [revealedKey, setRevealedKey] = useState<ScopedKeyResult | null>(null);
  const [revealedPair, setRevealedPair] = useState<IssuedKeys | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Scoped key creation form
  const [keyLabel, setKeyLabel] = useState('');
  const [keyEnv, setKeyEnv] = useState<'test' | 'live'>(mode);
  const [keyType, setKeyType] = useState<'publishable' | 'secret' | 'pair'>('publishable');
  const [creatingKey, setCreatingKey] = useState(false);
  const [keyError, setKeyError] = useState<string | null>(null);
  const [webhookError, setWebhookError] = useState<string | null>(null);
  const [alertErrors, setAlertErrors] = useState<{ label?: string; target?: string; form?: string }>({});

  // Signature verifier state
  const [sigPayload, setSigPayload] = useState(
    JSON.stringify({ event: 'charge.completed', chargeId: 'chg_demo_1', timestamp: Date.now() }),
  );
  const [sigSecret, setSigSecret] = useState('');
  const [sigHeader, setSigHeader] = useState('');
  const [sigResult, setSigResult] = useState<{ valid?: boolean; reason?: string } | null>(null);

  // x402 tester state
  const [x402Price, setX402Price] = useState('0.25');
  const [x402Status, setX402Status] = useState<number | null>(null);
  const [x402Result, setX402Result] = useState<Record<string, unknown> | null>(null);
  const [x402Busy, setX402Busy] = useState(false);

  // Alerts state
  const [channels, setChannels] = useState<AlertChannel[]>([]);
  const [alertFeed, setAlertFeed] = useState<AlertEventRow[]>([]);
  const [alertType, setAlertType] = useState<'telegram' | 'discord' | 'push'>('discord');
  const [alertLabel, setAlertLabel] = useState('');
  const [alertTarget, setAlertTarget] = useState('');
  const [pushEnabled, setPushEnabled] = useState(false);

  useEffect(() => {
    setSubTab(initialSubTab);
  }, [initialSubTab]);

  useEffect(() => {
    setKeyEnv(mode);
  }, [mode]);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [wh, ks, ch, fd] = await Promise.all([
        listWebhooks(),
        listKeys(),
        listAlertChannels(),
        listAlertFeed(),
      ]);
      setWebhookUrl(wh.webhookUrl ?? '');
      setWebhookSecret(wh.webhookSecret ?? '');
      if (wh.webhookSecret) setSigSecret((prev) => prev || wh.webhookSecret!);
      setDeliveries(wh.deliveries);
      setKeys(ks.keys);
      setChannels(ch.channels);
      setAlertFeed(fd.events);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Unable to load developer tools.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const copyText = (text: string, msg: string) => {
    navigator.clipboard?.writeText(text);
    onToast(msg);
  };

  const handleCreateScopedKey = async (e: React.FormEvent) => {
    e.preventDefault();
    setKeyError(null);
    if (keyLabel.length > 64) {
      setKeyError('Key label must be 64 characters or fewer.');
      return;
    }
    setCreatingKey(true);
    try {
      const res = await createScopedKey({
        label: keyLabel.trim() || undefined,
        env: keyEnv,
        keyType,
      });
      if (res.key) {
        setRevealedKey(res.key);
        setRevealedPair(null);
      } else if (res.keys) {
        setRevealedPair(res.keys);
        setRevealedKey(null);
      }
      setKeyLabel('');
      onToast('API key created (copy once above)');
      await load();
    } catch (err) {
      setKeyError(err instanceof Error ? err.message : 'Could not create key');
    } finally {
      setCreatingKey(false);
    }
  };

  const handleRotate = async (id: string) => {
    try {
      const res = await rotateApiKey(id);
      setRevealedKey(res.key);
      setRevealedPair(null);
      onToast('Key rotated — old key revoked');
      await load();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not rotate key');
    }
  };

  const handleRevoke = async (id: string) => {
    try {
      await revokeKey(id);
      onToast('Key revoked');
      await load();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not revoke key');
    }
  };

  const saveWebhookUrl = async (e: React.FormEvent) => {
    e.preventDefault();
    setWebhookError(null);
    const url = webhookUrl.trim();
    if (url && !/^https:\/\/[^\s/]+/i.test(url)) {
      setWebhookError('Enter a valid HTTPS webhook URL (https://...), or leave it empty to disable.');
      return;
    }
    try {
      await updateWebhookConfig(url || null);
      onToast('Webhook URL saved');
      await load();
    } catch (err) {
      setWebhookError(err instanceof Error ? err.message : 'Invalid or blocked webhook URL');
    }
  };

  const handleRetry = async (id: string) => {
    try {
      const res = await retryWebhook(id);
      onToast(res.delivered ? 'Webhook delivered' : 'Retry logged (see status)');
      await load();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Retry failed');
    }
  };

  const handleSignSample = async () => {
    try {
      const res = await verifyWebhookSignature({ mode: 'sign', payload: sigPayload, secret: sigSecret || webhookSecret });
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
        secret: sigSecret || webhookSecret,
        maxSkewSeconds: 300,
      });
      setSigResult(res);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Verification failed');
    }
  };

  const handleX402 = async (action: 'challenge' | 'simulate_and_verify') => {
    setX402Busy(true);
    try {
      const priceUsd = parseFloat(x402Price) || 0.25;
      const chargeId =
        action === 'simulate_and_verify'
          ? ((x402Result?.paymentRequired as { chargeId?: string } | undefined)?.chargeId ?? undefined)
          : undefined;
      const res = await runX402Test({ priceUsd, mode, action, chargeId });
      setX402Status(res.status);
      setX402Result(res.data);
      onToast(res.status === 402 ? '402 Payment Required challenge received' : res.status === 200 ? '200 OK — X-Payment-Settled: true' : `HTTP ${res.status}`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'x402 test failed');
    } finally {
      setX402Busy(false);
    }
  };

  const handleAddAlertChannel = async (e: React.FormEvent) => {
    e.preventDefault();
    const errs: { label?: string; target?: string } = {};
    if (!alertLabel.trim()) errs.label = 'Enter a channel label.';
    if (!alertTarget.trim()) errs.target = alertType === 'discord' ? 'Enter your Discord webhook URL.' : alertType === 'telegram' ? 'Enter the Telegram bot token and chat ID.' : 'Enter the push channel target.';
    else if (alertType === 'discord' && !/^https:\/\//i.test(alertTarget.trim())) errs.target = 'Discord webhook URL must start with https://.';
    setAlertErrors(errs);
    if (errs.label || errs.target) return;
    try {
      await createAlertChannel({ type: alertType, label: alertLabel.trim(), target: alertTarget.trim() });
      setAlertLabel('');
      setAlertTarget('');
      onToast('Alert channel added');
      await load();
    } catch (err) {
      setAlertErrors({ form: err instanceof Error ? err.message : 'Could not add channel' });
    }
  };

  const handleEnableBrowserPush = async () => {
    if (typeof window === 'undefined' || !('Notification' in window)) {
      onToast('Browser notifications not supported here');
      return;
    }
    const perm = await Notification.requestPermission();
    if (perm === 'granted') {
      setPushEnabled(true);
      await createAlertChannel({ type: 'push', label: 'This Browser', target: 'browser-notification-api' });
      onToast('Browser push alerts enabled');
      await load();
    } else {
      onToast('Notification permission declined');
    }
  };

  const origin = typeof window !== 'undefined' ? window.location.origin : 'https://pi-gateway-app.pages.dev';
  const activePubKey = keys.find((k) => k.key_type === 'public' && k.status === 'active');
  const sdkKeyPlaceholder = revealedKey?.keyType === 'public'
    ? revealedKey.rawKey
    : revealedPair?.publicKey
      ? revealedPair.publicKey
      : activePubKey
        ? `${activePubKey.key_prefix}...`
        : 'pk_test_YOUR_KEY';

  const scriptSnippet = `<script src="${origin}/sdk/v1/pipeg.js"></script>
<div id="pi-pay-btn"></div>
<script>
  PiPeg.init({ publishableKey: '${sdkKeyPlaceholder}', apiBase: '${origin}' });
  PiPeg.mountButton('#pi-pay-btn', { usdAmount: 19.99, label: 'Pay $19.99 with Pi' });
</script>`;

  const esmSnippet = `import PegPay from '@devwrightlabs/pipeg-sdk';
PiPeg.init({ publishableKey: '${sdkKeyPlaceholder}', apiBase: '${origin}' });
await PiPeg.pay({ usdAmount: 19.99, customerHandle: '@pioneer' });`;

  const x402Snippet = `import { pipegX402 } from '@devwrightlabs/pipeg-x402';
app.get('/api/agent-feed', pipegX402({
  secretKey: process.env.PIPEG_SECRET_KEY,
  priceUsd: 0.25,
  apiBase: '${origin}',
}), (req, res) => res.json({ unlocked: true }));`;

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-[16px] font-semibold text-[#0F172A]">Developer Platform</h2>
        <p className="text-[13px] text-[#64748B]">API keys, drop-in SDK, x402, plugins &amp; alerts.</p>
      </div>

      {/* Wrap-safe sub-tabs for 375px phones */}
      <div className="flex flex-wrap gap-1.5">
        {(
          [
            ['keys', 'Keys & SDK'],
            ['webhooks', 'Webhooks'],
            ['x402', 'x402'],
            ['plugins', 'Plugins'],
            ['alerts', 'Alerts'],
          ] as const
        ).map(([k, label]) => (
          <button
            key={k}
            type="button"
            onClick={() => setSubTab(k)}
            className={`min-h-[38px] px-3 rounded-xl text-[12px] font-semibold transition ${
              subTab === k
                ? 'bg-[#0F6B70] text-white'
                : 'bg-white border border-[#E2E8F0] text-[#475569]'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {loading ? (
        <LoadingSkeleton variant="list" />
      ) : error ? (
        <ErrorState title="Could not load developer data" message={error} onRetry={load} />
      ) : subTab === 'keys' ? (
        <div className="space-y-4">
          {/* One-time reveal banner */}
          {revealedKey && (
            <section className="rounded-2xl bg-[#F5EFE6] border border-[#E6DAC8] p-4 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <p className="text-[13px] font-bold text-[#0F172A]">Copy once — never shown again</p>
                <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-[#0F6B70] text-white uppercase">
                  {revealedKey.env} · {revealedKey.keyType === 'public' ? 'pk' : 'sk'}
                </span>
              </div>
              <p className="text-[11px] font-mono break-all bg-white border border-[#E2E8F0] rounded-xl p-2.5 text-[#0F172A]">
                {revealedKey.rawKey}
              </p>
              <button
                type="button"
                onClick={() => copyText(revealedKey.rawKey, 'API key copied')}
                className="w-full min-h-[42px] rounded-xl bg-[#0F6B70] text-white text-[13px] font-semibold flex items-center justify-center gap-1.5"
              >
                <CopyIcon className="w-4 h-4" />
                Copy key
              </button>
            </section>
          )}

          {revealedPair && (
            <section className="rounded-2xl bg-[#F5EFE6] border border-[#E6DAC8] p-4 space-y-2.5">
              <p className="text-[13px] font-bold text-[#0F172A]">New key pair — copy once</p>
              <div className="space-y-1">
                <p className="text-[11px] font-semibold text-[#64748B]">Publishable (pk_*)</p>
                <p className="text-[11px] font-mono break-all bg-white border border-[#E2E8F0] rounded-xl p-2">{revealedPair.publicKey}</p>
                <button
                  type="button"
                  onClick={() => copyText(revealedPair.publicKey, 'Publishable key copied')}
                  className="text-[12px] font-semibold text-[#0F6B70]"
                >
                  Copy publishable key
                </button>
              </div>
              <div className="space-y-1">
                <p className="text-[11px] font-semibold text-[#64748B]">Secret (sk_* — server only)</p>
                <p className="text-[11px] font-mono break-all bg-white border border-[#E2E8F0] rounded-xl p-2">{revealedPair.secretKey}</p>
                <button
                  type="button"
                  onClick={() => copyText(revealedPair.secretKey, 'Secret key copied')}
                  className="text-[12px] font-semibold text-[#0F6B70]"
                >
                  Copy secret key
                </button>
              </div>
            </section>
          )}

          {/* Create Scoped Key Form (Non-destructive!) */}
          <form onSubmit={handleCreateScopedKey} className="rounded-2xl bg-white border border-[#E2E8F0] p-4 space-y-3">
            <p className="text-[14px] font-semibold text-[#0F172A]">Generate API key</p>
            <input
              type="text"
              value={keyLabel}
              onChange={(e) => setKeyLabel(e.target.value)}
              placeholder="Label (e.g. Storefront Web, Backend Worker)"
              maxLength={64}
              className="w-full min-h-[44px] px-3 rounded-xl border border-[#E2E8F0] bg-[#F8FAFC] text-[13px]"
            />
            <p className="text-[12px] text-[#64748B]">Label is optional — we'll name the key for you if left blank.</p>
            <div className="grid grid-cols-2 gap-2">
              <select
                value={keyEnv}
                onChange={(e) => setKeyEnv(e.target.value as 'test' | 'live')}
                className="min-h-[44px] px-3 rounded-xl border border-[#E2E8F0] bg-[#F8FAFC] text-[13px]"
              >
                <option value="test">Test Mode</option>
                <option value="live">Live Mode</option>
              </select>
              <select
                value={keyType}
                onChange={(e) => setKeyType(e.target.value as 'publishable' | 'secret' | 'pair')}
                className="min-h-[44px] px-3 rounded-xl border border-[#E2E8F0] bg-[#F8FAFC] text-[13px]"
              >
                <option value="publishable">Publishable (pk_*)</option>
                <option value="secret">Secret (sk_*)</option>
                <option value="pair">Key Pair (pk + sk)</option>
              </select>
            </div>
            <FieldError message={keyError} />
            <button
              type="submit"
              disabled={creatingKey}
              className="w-full min-h-[44px] rounded-xl bg-[#0F6B70] text-white text-[13px] font-semibold disabled:opacity-60"
            >
              {creatingKey ? 'Generating...' : 'Create API key (keeps existing keys active)'}
            </button>
          </form>

          {/* Existing keys list */}
          <div className="space-y-2">
            <h3 className="text-[14px] font-semibold text-[#0F172A]">Your API keys</h3>
            {keys.length === 0 ? (
              <EmptyState icon={<span className="text-[20px]">✦</span>} title="No API keys" description="Generate a publishable or secret key above." />
            ) : (
              keys.map((k) => (
                <div key={k.id} className="rounded-xl bg-white border border-[#E2E8F0] p-3.5 space-y-2">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-[13px] font-semibold text-[#0F172A] truncate">
                        {k.label || (k.key_type === 'public' ? 'Publishable Key' : 'Secret Key')}
                      </p>
                      <p className="text-[12px] font-mono text-[#475569]">{k.key_prefix}••••••••</p>
                      <p className="text-[11px] text-[#64748B] mt-0.5">
                        {(k.env ?? (k.key_prefix.includes('_live_') ? 'live' : 'test')).toUpperCase()} · {k.key_type === 'public' ? 'Publishable' : 'Secret'}
                        {k.last_used_at ? ` · Used ${new Date(k.last_used_at).toLocaleDateString()}` : ' · Never used'}
                      </p>
                    </div>
                    <span className={`px-2 py-0.5 rounded-full text-[11px] font-semibold shrink-0 ${k.status === 'active' ? 'bg-[#ECFDF5] text-[#047857]' : 'bg-[#F1F5F9] text-[#64748B]'}`}>
                      {k.status}
                    </span>
                  </div>
                  {k.status === 'active' && (
                    <div className="flex gap-2">
                      <button
                        type="button"
                        onClick={() => handleRotate(k.id)}
                        className="flex-1 min-h-[36px] rounded-lg border border-[#E2E8F0] bg-[#F8FAFC] text-[12px] font-semibold text-[#0F6B70]"
                      >
                        Rotate
                      </button>
                      <button
                        type="button"
                        onClick={() => handleRevoke(k.id)}
                        className="flex-1 min-h-[36px] rounded-lg border border-[#FECACA] bg-[#FEF2F2] text-[12px] font-semibold text-[#B91C1C]"
                      >
                        Revoke
                      </button>
                    </div>
                  )}
                </div>
              ))
            )}
          </div>

          {/* Embeddable JS SDK Quickstart */}
          <section className="rounded-2xl bg-white border border-[#E2E8F0] p-4 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <p className="text-[14px] font-semibold text-[#0F172A]">Drop-in JS SDK (/sdk/v1/pipeg.js)</p>
              <button
                type="button"
                onClick={() => copyText(scriptSnippet, 'Script snippet copied')}
                className="text-[12px] font-semibold text-[#0F6B70]"
              >
                Copy HTML
              </button>
            </div>
            <pre className="text-[11px] font-mono bg-[#F8FAFC] border border-[#E2E8F0] rounded-xl p-3 overflow-x-auto whitespace-pre-wrap break-all text-[#0F172A]">
              {scriptSnippet}
            </pre>
            <div className="flex items-center justify-between gap-2 pt-1">
              <p className="text-[13px] font-semibold text-[#0F172A]">ESM / TypeScript SDK</p>
              <button
                type="button"
                onClick={() => copyText(esmSnippet, 'ESM snippet copied')}
                className="text-[12px] font-semibold text-[#0F6B70]"
              >
                Copy ESM
              </button>
            </div>
            <pre className="text-[11px] font-mono bg-[#F8FAFC] border border-[#E2E8F0] rounded-xl p-3 overflow-x-auto whitespace-pre-wrap break-all text-[#0F172A]">
              {esmSnippet}
            </pre>
          </section>
        </div>
      ) : subTab === 'webhooks' ? (
        <div className="space-y-4">
          <section className="rounded-2xl bg-[#F5EFE6] border border-[#E6DAC8] p-4 space-y-2">
            <div className="flex items-center justify-between">
              <p className="text-[13px] font-semibold text-[#0F172A]">Webhook Signing Secret (whsec_*)</p>
              {webhookSecret && (
                <button
                  type="button"
                  onClick={() => copyText(webhookSecret, 'Webhook secret copied')}
                  className="text-[12px] font-semibold text-[#0F6B70]"
                >
                  Copy
                </button>
              )}
            </div>
            <p className="text-[11px] font-mono break-all bg-white border border-[#E2E8F0] rounded-xl p-2.5 text-[#0F172A]">
              {webhookSecret || 'Configured automatically on first webhook'}
            </p>
          </section>

          <form onSubmit={saveWebhookUrl} noValidate className="rounded-2xl bg-white border border-[#E2E8F0] p-4 space-y-3">
            <label className="block text-[13px] font-semibold text-[#0F172A]">Webhook Endpoint URL (SSRF-protected)</label>
            <input
              type="url"
              value={webhookUrl}
              onChange={(e) => setWebhookUrl(e.target.value)}
              placeholder="https://yourapp.com/webhooks/pipeg"
              aria-invalid={!!webhookError}
              className={`w-full min-h-[44px] px-3 rounded-xl border bg-[#F8FAFC] text-[13px] ${webhookError ? 'border-[#DC2626]' : 'border-[#E2E8F0]'}`}
            />
            <FieldError message={webhookError} />
            <button type="submit" className="w-full min-h-[44px] rounded-xl bg-[#0F6B70] text-white text-[13px] font-semibold">
              Save webhook URL
            </button>
          </form>

          <section className="rounded-2xl bg-white border border-[#E2E8F0] p-4 space-y-2.5">
            <p className="text-[13px] font-semibold text-[#0F172A]">HMAC-SHA256 Signature Tester</p>
            <textarea
              value={sigPayload}
              onChange={(e) => setSigPayload(e.target.value)}
              rows={2}
              className="w-full p-2.5 rounded-xl border border-[#E2E8F0] bg-[#F8FAFC] text-[11px] font-mono"
            />
            <input
              type="text"
              value={sigHeader}
              onChange={(e) => setSigHeader(e.target.value)}
              placeholder="X-PiPeg-Signature header"
              className="w-full min-h-[40px] px-3 rounded-xl border border-[#E2E8F0] bg-[#F8FAFC] text-[11px] font-mono"
            />
            <div className="grid grid-cols-2 gap-2">
              <button type="button" onClick={handleSignSample} className="min-h-[40px] rounded-xl bg-[#F5EFE6] text-[#0F6B70] text-[12px] font-semibold">
                Sign payload
              </button>
              <button type="button" onClick={handleVerify} className="min-h-[40px] rounded-xl bg-[#0F6B70] text-white text-[12px] font-semibold">
                Verify header
              </button>
            </div>
            {sigResult && (
              <p className={`text-[12px] font-semibold ${sigResult.valid ? 'text-[#047857]' : 'text-[#B91C1C]'}`}>
                {sigResult.valid ? 'Valid HMAC-SHA256 signature ✓' : `Invalid: ${sigResult.reason ?? 'mismatch'}`}
              </p>
            )}
          </section>

          <div className="space-y-2">
            <h3 className="text-[14px] font-semibold text-[#0F172A]">Recent deliveries</h3>
            {deliveries.length === 0 ? (
              <EmptyState icon={<span className="text-[20px]">✦</span>} title="No webhook deliveries yet" description="Completed charges, renewals, and refunds will log deliveries here." />
            ) : (
              deliveries.slice(0, 10).map((d) => (
                <div key={d.id} className="rounded-xl bg-white border border-[#E2E8F0] p-3.5 space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[13px] font-semibold text-[#0F172A]">{d.event_type}</span>
                    <span className={`px-2 py-0.5 rounded-full text-[11px] font-semibold ${d.status === 'delivered' ? 'bg-[#ECFDF5] text-[#047857]' : 'bg-[#FEF2F2] text-[#B91C1C]'}`}>
                      {d.status} ({d.attempt_count})
                    </span>
                  </div>
                  {d.last_error && <p className="text-[11px] text-[#B91C1C] break-all">{d.last_error}</p>}
                  <button
                    type="button"
                    onClick={() => handleRetry(d.id)}
                    className="min-h-[34px] px-3 rounded-lg bg-[#F8FAFC] border border-[#E2E8F0] text-[12px] font-semibold text-[#0F6B70]"
                  >
                    Retry delivery
                  </button>
                </div>
              ))
            )}
          </div>
        </div>
      ) : subTab === 'x402' ? (
        <div className="space-y-4">
          <section className="rounded-2xl bg-[#F5EFE6] border border-[#E6DAC8] p-4 space-y-3">
            <div>
              <p className="text-[14px] font-bold text-[#0F172A]">x402 HTTP 402 AI-Agent Tester</p>
              <p className="text-[12px] text-[#475569]">Test programmatic Pi micro-payment challenges &amp; X-Payment-Proof verification.</p>
            </div>
            <div className="flex items-center gap-2">
              <label className="text-[12px] font-semibold text-[#475569] shrink-0">Price (USD)</label>
              <input
                type="number"
                step="0.05"
                min="0.01"
                value={x402Price}
                onChange={(e) => setX402Price(e.target.value)}
                className="flex-1 min-h-[40px] px-3 rounded-xl border border-[#E2E8F0] bg-white text-[13px]"
              />
            </div>
            <div className="grid grid-cols-1 gap-2">
              <button
                type="button"
                disabled={x402Busy}
                onClick={() => handleX402('challenge')}
                className="w-full min-h-[44px] rounded-xl bg-[#0F6B70] text-white text-[13px] font-semibold disabled:opacity-60"
              >
                1. Trigger HTTP 402 Challenge
              </button>
              {mode === 'test' && (
                <button
                  type="button"
                  disabled={x402Busy}
                  onClick={() => handleX402('simulate_and_verify')}
                  className="w-full min-h-[44px] rounded-xl bg-white border border-[#0F6B70] text-[#0F6B70] text-[13px] font-semibold disabled:opacity-60"
                >
                  2. Simulate Payment &amp; Verify 200 OK (Test Mode)
                </button>
              )}
            </div>
            {x402Status !== null && (
              <div className="rounded-xl bg-white border border-[#E2E8F0] p-3 space-y-1">
                <p className={`text-[12px] font-bold ${x402Status === 200 ? 'text-[#047857]' : 'text-[#0F6B70]'}`}>
                  HTTP {x402Status} {x402Status === 402 ? 'Payment Required' : x402Status === 200 ? 'OK (X-Payment-Settled: true)' : ''}
                </p>
                <pre className="text-[11px] font-mono whitespace-pre-wrap break-all text-[#334155]">
                  {JSON.stringify(x402Result, null, 2)}
                </pre>
              </div>
            )}
          </section>

          <section className="rounded-2xl bg-white border border-[#E2E8F0] p-4 space-y-2">
            <div className="flex items-center justify-between">
              <p className="text-[13px] font-semibold text-[#0F172A]">Express Middleware (@devwrightlabs/pipeg-x402)</p>
              <button type="button" onClick={() => copyText(x402Snippet, 'x402 snippet copied')} className="text-[12px] font-semibold text-[#0F6B70]">
                Copy
              </button>
            </div>
            <pre className="text-[11px] font-mono bg-[#F8FAFC] border border-[#E2E8F0] rounded-xl p-3 whitespace-pre-wrap break-all">
              {x402Snippet}
            </pre>
          </section>
        </div>
      ) : subTab === 'plugins' ? (
        <div className="space-y-4">
          <section className="rounded-2xl bg-white border border-[#E2E8F0] p-4 space-y-2.5">
            <div className="flex items-center justify-between">
              <p className="text-[14px] font-bold text-[#0F172A]">WooCommerce Plugin</p>
              <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-[#ECFDF5] text-[#047857]">PHP Ready</span>
            </div>
            <p className="text-[12px] text-[#475569]">
              Drop <code className="font-mono">integrations/woocommerce/pipeg-woocommerce-gateway.php</code> into your WordPress plugins folder.
            </p>
            <div className="rounded-xl bg-[#F8FAFC] border border-[#E2E8F0] p-3 text-[11px] font-mono space-y-1 break-all">
              <p>API Base: {origin}</p>
              <p>Webhook Secret: {webhookSecret || 'whsec_...'}</p>
              <p>Store Webhook URL: https://yourstore.com/?wc-api=wc_gateway_pipeg</p>
            </div>
            <button
              type="button"
              onClick={() => copyText(`API Base: ${origin}\nWebhook Secret: ${webhookSecret}`, 'WooCommerce config copied')}
              className="w-full min-h-[42px] rounded-xl bg-[#0F6B70] text-white text-[13px] font-semibold"
            >
              Copy WooCommerce Config
            </button>
          </section>

          <section className="rounded-2xl bg-white border border-[#E2E8F0] p-4 space-y-2.5">
            <div className="flex items-center justify-between">
              <p className="text-[14px] font-bold text-[#0F172A]">Shopify Checkout Extension</p>
              <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-[#F5EFE6] text-[#0F6B70]">TS Ready</span>
            </div>
            <p className="text-[12px] text-[#475569]">
              Deploy <code className="font-mono">integrations/shopify/</code> via Shopify CLI with your publishable key and webhook secret.
            </p>
            <div className="rounded-xl bg-[#F8FAFC] border border-[#E2E8F0] p-3 text-[11px] font-mono space-y-1 break-all">
              <p>Publishable Key: {sdkKeyPlaceholder}</p>
              <p>Checkout Endpoint: {origin}/v1/public/sdk/checkout</p>
            </div>
            <button
              type="button"
              onClick={() => copyText(`apiBase="${origin}"\npublishableKey="${sdkKeyPlaceholder}"`, 'Shopify config copied')}
              className="w-full min-h-[42px] rounded-xl bg-[#0F6B70] text-white text-[13px] font-semibold"
            >
              Copy Shopify Config
            </button>
          </section>
        </div>
      ) : (
        <div className="space-y-4">
          <form onSubmit={handleAddAlertChannel} noValidate className="rounded-2xl bg-white border border-[#E2E8F0] p-4 space-y-3">
            <div className="flex items-center justify-between">
              <p className="text-[14px] font-semibold text-[#0F172A]">Instant Payment Alerts</p>
              <button
                type="button"
                onClick={async () => {
                  try {
                    await sendTestAlert();
                    onToast('Test alert dispatched');
                    await load();
                  } catch (err) {
                    onToast(err instanceof Error ? err.message : 'Test alert failed');
                  }
                }}
                className="text-[12px] font-semibold text-[#0F6B70]"
              >
                Send Test Alert
              </button>
            </div>
            <select
              value={alertType}
              onChange={(e) => setAlertType(e.target.value as 'telegram' | 'discord' | 'push')}
              className="w-full min-h-[44px] px-3 rounded-xl border border-[#E2E8F0] bg-[#F8FAFC] text-[13px]"
            >
              <option value="discord">Discord Webhook</option>
              <option value="telegram">Telegram Bot (botToken:chatId)</option>
              <option value="push">In-App / Push Channel</option>
            </select>
            <input
              type="text"
              value={alertLabel}
              onChange={(e) => setAlertLabel(e.target.value)}
              placeholder="Channel label (e.g. #sales-alerts)"
              aria-invalid={!!alertErrors.label}
              className={`w-full min-h-[44px] px-3 rounded-xl border bg-[#F8FAFC] text-[13px] ${alertErrors.label ? 'border-[#DC2626]' : 'border-[#E2E8F0]'}`}
            />
            <FieldError message={alertErrors.label} />
            <input
              type="text"
              value={alertTarget}
              onChange={(e) => setAlertTarget(e.target.value)}
              placeholder={alertType === 'discord' ? 'https://discord.com/api/webhooks/...' : alertType === 'telegram' ? '123456:ABC-botToken:chatId' : 'push-endpoint'}
              aria-invalid={!!alertErrors.target}
              className={`w-full min-h-[44px] px-3 rounded-xl border bg-[#F8FAFC] text-[13px] ${alertErrors.target ? 'border-[#DC2626]' : 'border-[#E2E8F0]'}`}
            />
            <FieldError message={alertErrors.target} />
            <FieldError message={alertErrors.form} />
            <div className="grid grid-cols-2 gap-2">
              <button type="submit" className="min-h-[44px] rounded-xl bg-[#0F6B70] text-white text-[13px] font-semibold">
                Add channel
              </button>
              <button
                type="button"
                onClick={handleEnableBrowserPush}
                className="min-h-[44px] rounded-xl bg-[#F5EFE6] text-[#0F6B70] text-[12px] font-semibold"
              >
                {pushEnabled ? 'Push Enabled ✓' : 'Enable Push'}
              </button>
            </div>
          </form>

          {channels.length > 0 && (
            <div className="space-y-2">
              <h3 className="text-[14px] font-semibold text-[#0F172A]">Connected channels</h3>
              {channels.map((ch) => (
                <div key={ch.id} className="rounded-xl bg-white border border-[#E2E8F0] p-3 flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <p className="text-[13px] font-semibold text-[#0F172A] truncate">{ch.label}</p>
                    <p className="text-[11px] text-[#64748B] uppercase">{ch.type}</p>
                  </div>
                  <button
                    type="button"
                    onClick={async () => {
                      await deleteAlertChannel(ch.id);
                      onToast('Channel removed');
                      await load();
                    }}
                    className="px-2.5 py-1 rounded-lg text-[11px] font-semibold text-[#B91C1C] bg-[#FEF2F2]"
                  >
                    Remove
                  </button>
                </div>
              ))}
            </div>
          )}

          <div className="space-y-2">
            <h3 className="text-[14px] font-semibold text-[#0F172A]">Real-time alert feed</h3>
            {alertFeed.length === 0 ? (
              <EmptyState icon={<span className="text-[20px]">✦</span>} title="No alerts yet" description="Payments, renewals, and refunds will appear here instantly." />
            ) : (
              alertFeed.slice(0, 12).map((ev) => (
                <div key={ev.id} className="rounded-xl bg-white border border-[#E2E8F0] p-3 space-y-0.5">
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-[13px] font-semibold text-[#0F172A] truncate">{ev.title}</p>
                    <span className="text-[10px] font-semibold uppercase px-2 py-0.5 rounded-full bg-[#F5EFE6] text-[#0F6B70]">
                      {ev.channel_type}
                    </span>
                  </div>
                  <p className="text-[12px] text-[#475569]">{ev.message}</p>
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
};
