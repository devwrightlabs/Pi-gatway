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
  listCheckoutLinks,
  getPiAppConfig,
  savePiAppConfig,
  clearPiAppKey,
  verifyPiAppKey,
  type MerchantPiAppStatus,
  type WebhookDeliveryRow,
  type ApiKey,
  type ScopedKeyResult,
  type IssuedKeys,
  type AlertChannel,
  type AlertEventRow,
  type CheckoutLink,
} from '../api';
import { EmptyState, ErrorState, FieldError, LoadingSkeleton } from './States';
import { DeveloperPluginHub } from './DeveloperPluginHub';
import { BottomSheet, ConfirmSheet } from './BottomSheet';
import {
  BellIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CodeIcon,
  CopyIcon,
  KeyIcon,
  PlugIcon,
  TerminalIcon,
  WebhookIcon,
} from './Icons';

export type DevSection = 'hub' | 'piapp' | 'keys' | 'embed' | 'webhooks' | 'plugins' | 'alerts' | 'advanced';

function fmtUsed(ts?: number | null): string {
  if (!ts) return 'Never used';
  const diffMin = Math.max(0, Math.round((Date.now() - ts) / 60000));
  if (diffMin < 1) return 'Used just now';
  if (diffMin < 60) return `Used ${diffMin}m ago`;
  return `Used ${new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}`;
}

export const DevTab: React.FC<{
  mode?: 'test' | 'live';
  initialSection?: DevSection;
  initialEmbedSlug?: string;
  onToast: (msg: string) => void;
  onGoToLinks?: () => void;
}> = ({ mode = 'test', initialSection = 'hub', initialEmbedSlug = '', onToast, onGoToLinks }) => {
  const [section, setSection] = useState<DevSection>(initialSection);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Data
  const [keys, setKeys] = useState<ApiKey[]>([]);
  const [links, setLinks] = useState<CheckoutLink[]>([]);
  const [webhookUrl, setWebhookUrl] = useState('');
  const [webhookSecret, setWebhookSecret] = useState('');
  const [showWhSecret, setShowWhSecret] = useState(false);
  const [deliveries, setDeliveries] = useState<WebhookDeliveryRow[]>([]);
  const [channels, setChannels] = useState<AlertChannel[]>([]);
  const [alertFeed, setAlertFeed] = useState<AlertEventRow[]>([]);
  const [piApp, setPiApp] = useState<MerchantPiAppStatus | null>(null);
  const [piAppIdInput, setPiAppIdInput] = useState('');
  const [piOriginsInput, setPiOriginsInput] = useState('');
  const [piKeyMode, setPiKeyMode] = useState<'test' | 'live'>(mode);
  const [piKeyInput, setPiKeyInput] = useState('');
  const [piAppSaving, setPiAppSaving] = useState(false);
  const [piAppMsg, setPiAppMsg] = useState<string | null>(null);

  // API Key Sheets & Confirmations
  const [createKeyOpen, setCreateKeyOpen] = useState(false);
  const [keyLabel, setKeyLabel] = useState('');
  const [keyEnv, setKeyEnv] = useState<'test' | 'live'>(mode);
  const [keyType, setKeyType] = useState<'publishable' | 'secret' | 'pair'>('publishable');
  const [creatingKey, setCreatingKey] = useState(false);
  const [keyError, setKeyError] = useState<string | null>(null);

  const [revealedKey, setRevealedKey] = useState<ScopedKeyResult | null>(null);
  const [revealedPair, setRevealedPair] = useState<IssuedKeys | null>(null);
  const [selectedKey, setSelectedKey] = useState<ApiKey | null>(null);
  const [confirmAction, setConfirmAction] = useState<{ kind: 'rotate' | 'revoke'; key: ApiKey } | null>(null);
  const [keyActionBusy, setKeyActionBusy] = useState(false);

  // Embed state (Preview-first, raw code tucked behind "View code")
  const [selectedSlug, setSelectedSlug] = useState(initialEmbedSlug);
  const [buttonLabel, setButtonLabel] = useState('Pay with Pi');
  const [showEmbedCode, setShowEmbedCode] = useState(false);

  // Webhooks / Alerts / Advanced state
  const [webhookError, setWebhookError] = useState<string | null>(null);
  const [addAlertOpen, setAddAlertOpen] = useState(false);
  const [alertType, setAlertType] = useState<'telegram' | 'discord' | 'push'>('discord');
  const [alertLabel, setAlertLabel] = useState('');
  const [alertTarget, setAlertTarget] = useState('');
  const [alertErrors, setAlertErrors] = useState<{ label?: string; target?: string; form?: string }>({});

  const [x402Price, setX402Price] = useState('0.25');
  const [x402Status, setX402Status] = useState<number | null>(null);
  const [x402Result, setX402Result] = useState<Record<string, unknown> | null>(null);
  const [x402Busy, setX402Busy] = useState(false);

  const [sigPayload, setSigPayload] = useState(
    JSON.stringify({ event: 'charge.completed', chargeId: 'chg_demo_1', timestamp: Date.now() }),
  );
  const [sigSecret, setSigSecret] = useState('');
  const [sigHeader, setSigHeader] = useState('');
  const [sigResult, setSigResult] = useState<{ valid?: boolean; reason?: string } | null>(null);

  useEffect(() => {
    setSection(initialSection);
  }, [initialSection]);

  useEffect(() => {
    if (initialEmbedSlug) setSelectedSlug(initialEmbedSlug);
  }, [initialEmbedSlug]);

  useEffect(() => {
    setKeyEnv(mode);
  }, [mode]);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [wh, ks, ch, fd, lks, appCfg] = await Promise.all([
        listWebhooks(),
        listKeys(),
        listAlertChannels(),
        listAlertFeed(),
        listCheckoutLinks(mode).catch(() => ({ checkoutLinks: [] as CheckoutLink[] })),
        getPiAppConfig().catch(() => ({ piApp: null as MerchantPiAppStatus | null })),
      ]);
      setWebhookUrl(wh.webhookUrl ?? '');
      setWebhookSecret(wh.webhookSecret ?? '');
      setDeliveries(wh.deliveries ?? []);
      setKeys(ks.keys ?? []);
      setChannels(ch.channels ?? []);
      setAlertFeed(fd.events ?? []);
      setLinks(lks.checkoutLinks ?? []);
      if (appCfg?.piApp) {
        setPiApp(appCfg.piApp);
        setPiAppIdInput(appCfg.piApp.piAppId ?? '');
        setPiOriginsInput((appCfg.piApp.allowedOrigins ?? []).join(', '));
      }
      if (lks.checkoutLinks.length > 0 && !selectedSlug) {
        setSelectedSlug(lks.checkoutLinks[0].slug);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Unable to load developer tools.');
    } finally {
      setLoading(false);
    }
  }, [mode, selectedSlug]);

  useEffect(() => {
    void load();
  }, [load]);

  const copyText = async (text: string, msg: string) => {
    try {
      await navigator.clipboard.writeText(text);
      onToast(msg);
    } catch {
      onToast('Copy not supported in this browser');
    }
  };

  const handleCreateKey = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreatingKey(true);
    setKeyError(null);
    try {
      const res = await createScopedKey({
        label: keyLabel.trim() || `${keyEnv === 'live' ? 'Live' : 'Test'} ${keyType}`,
        env: keyEnv,
        keyType,
      });
      if (res.keys) {
        setRevealedPair(res.keys);
        setRevealedKey(null);
      } else if (res.key) {
        setRevealedKey(res.key);
        setRevealedPair(null);
      }
      setKeyLabel('');
      setCreateKeyOpen(false);
      onToast('API key created');
      await load();
    } catch (err) {
      setKeyError(err instanceof Error ? err.message : 'Could not create API key');
    } finally {
      setCreatingKey(false);
    }
  };

  const handleConfirmedKeyAction = async () => {
    if (!confirmAction) return;
    setKeyActionBusy(true);
    try {
      if (confirmAction.kind === 'rotate') {
        const res = await rotateApiKey(confirmAction.key.id);
        setRevealedKey(res.key);
        setRevealedPair(null);
        onToast('Key rotated');
      } else {
        await revokeKey(confirmAction.key.id);
        onToast('Key revoked');
      }
      setConfirmAction(null);
      setSelectedKey(null);
      await load();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Key action failed');
    } finally {
      setKeyActionBusy(false);
    }
  };

  const handleSaveWebhook = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!webhookUrl.trim()) {
      setWebhookError('Enter your HTTPS webhook endpoint URL.');
      return;
    }
    setWebhookError(null);
    try {
      await updateWebhookConfig(webhookUrl.trim());
      onToast('Webhook saved');
      await load();
    } catch (err) {
      setWebhookError(err instanceof Error ? err.message : 'Could not save webhook');
    }
  };

  const handleCreateAlert = async (e: React.FormEvent) => {
    e.preventDefault();
    const errs: { label?: string; target?: string } = {};
    if (!alertLabel.trim()) errs.label = 'Enter a channel name.';
    if (alertType !== 'push' && !alertTarget.trim()) errs.target = 'Enter the webhook URL or chat ID.';
    setAlertErrors(errs);
    if (errs.label || errs.target) return;
    try {
      await createAlertChannel({
        type: alertType,
        label: alertLabel.trim(),
        target: alertType === 'push' ? 'in-app' : alertTarget.trim(),
      });
      setAlertLabel('');
      setAlertTarget('');
      setAddAlertOpen(false);
      onToast('Alert channel added');
      await load();
    } catch (err) {
      setAlertErrors({ form: err instanceof Error ? err.message : 'Could not add channel' });
    }
  };

  const origin = typeof window !== 'undefined' ? window.location.origin : 'https://pi-gateway-app.pages.dev';
  const activeEmbedLink = links.find((l) => l.slug === selectedSlug) ?? links[0] ?? null;
  const embedUrl = activeEmbedLink ? `${origin}/pay/${activeEmbedLink.slug}` : `${origin}/pay/your-link`;
  const embedSnippet = `<!-- PegPay Payment Button -->
<a href="${embedUrl}" style="display:inline-flex;align-items:center;justify-content:center;padding:12px 20px;border-radius:12px;background:#0F6B70;color:#FFFFFF;font-family:-apple-system,BlinkMacSystemFont,sans-serif;font-weight:600;text-decoration:none;">
  ${buttonLabel || 'Pay with Pi'}
</a>
<script src="${origin}/sdk/v1/pegpay.js" async></script>`;

  const activeKeysCount = keys.filter((k) => k.status === 'active').length;
  const lastDeliveryStatus = deliveries[0]?.status ?? 'No deliveries yet';

  if (loading) return <LoadingSkeleton variant="list" />;
  if (error) return <ErrorState title="Could not load Developers" message={error} onRetry={load} />;

  // ── Hub View (1px Inset List — Progressive Disclosure) ────────────────────
  if (section === 'hub') {
    const piKeyStatus = piApp?.liveKeyConfigured || piApp?.testKeyConfigured
      ? `${piApp.liveKeyConfigured ? 'Live ' + (piApp.liveKeyMasked ?? 'set') : 'Live unset'} · ${piApp.testKeyConfigured ? 'Test ' + (piApp.testKeyMasked ?? 'set') : 'Test unset'}`
      : 'Connect your Pi Developer Portal key for direct settlement';

    const hubRows: Array<{
      key: DevSection;
      label: string;
      status: string;
      icon: React.ReactNode;
    }> = [
      {
        key: 'embed',
        label: 'Embed Pay with Pi button',
        status: links.length > 0 ? 'Live preview · /sdk/v1/pegpay.js one-tap copy' : 'Preview & copy 1-line pegpay.js embed',
        icon: <CodeIcon className="w-5 h-5 text-[var(--pp-accent-teal)]" />,
      },
      {
        key: 'piapp',
        label: 'Connect your Pi Developer Portal app',
        status: piKeyStatus,
        icon: <PlugIcon className="w-5 h-5 text-[var(--pp-accent-teal)]" />,
      },
      {
        key: 'webhooks',
        label: 'Auto-confirm orders with webhooks',
        status: webhookUrl ? `Endpoint set · ${lastDeliveryStatus}` : 'Dual X-PegPay-Signature + whsec_ secret',
        icon: <WebhookIcon className="w-5 h-5 text-[var(--pp-accent-teal)]" />,
      },
      {
        key: 'keys',
        label: 'Manage Live & Sandbox keys',
        status: `${activeKeysCount} active ${activeKeysCount === 1 ? 'key' : 'keys'}`,
        icon: <KeyIcon className="w-5 h-5 text-[var(--pp-accent-teal)]" />,
      },
      {
        key: 'plugins',
        label: 'Store plugins',
        status: 'WooCommerce & Shopify setup',
        icon: <PlugIcon className="w-5 h-5 text-[var(--pp-accent-teal)]" />,
      },
      {
        key: 'alerts',
        label: 'Payment alerts',
        status: `${channels.length} ${channels.length === 1 ? 'channel' : 'channels'} connected`,
        icon: <BellIcon className="w-5 h-5 text-[var(--pp-accent-teal)]" />,
      },
      {
        key: 'advanced',
        label: 'Advanced tools',
        status: 'x402 micro-payments & signature verifier',
        icon: <TerminalIcon className="w-5 h-5 text-[var(--pp-accent-teal)]" />,
      },
    ];

    return (
      <div className="space-y-4">
        <div className="px-0.5">
          <h1 className="text-[20px] font-semibold text-[var(--pp-ink-primary)]">Developers</h1>
          <p className="text-[13px] text-[var(--pp-ink-muted)] mt-0.5">
            Connect your app with the PegPay plugin and API, then manage keys and webhooks.
          </p>
        </div>

        <DeveloperPluginHub
          mode={mode}
          piApp={piApp}
          keys={keys}
          links={links}
          onToast={onToast}
          onOpenVault={() => setSection('piapp')}
          onOpenKeys={() => setSection('keys')}
          onOpenWebhooks={() => setSection('webhooks')}
          onGoToLinks={onGoToLinks}
        />

        {/* Proactive Setup Status Nudge */}
        <section
          aria-label="Developer next step"
          className="rounded-2xl bg-[#E6F4F4] border border-[var(--pp-accent-teal)]/25 px-4 py-3.5 flex items-center justify-between gap-3"
        >
          <div className="min-w-0">
            <p className="text-[13px] font-semibold text-[var(--pp-accent-teal)] leading-snug">
              Next step: copy your 1-line embed — test live on sandbox.minepi.com
            </p>
            <p className="text-[12px] text-[var(--pp-ink-secondary)] mt-0.5">
              Zero boilerplate with /sdk/v1/pegpay.js and AES-256-GCM key isolation.
            </p>
          </div>
          <button
            type="button"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(embedSnippet);
                onToast('1-line embed copied');
              } catch {
                setSection('embed');
              }
            }}
            className="min-h-[44px] px-3.5 rounded-xl bg-white text-[var(--pp-accent-teal)] border border-[var(--pp-accent-teal)]/30 text-[13px] font-semibold shrink-0 hover:bg-[#F0FDFA] transition"
          >
            Copy 1-line embed ›
          </button>
        </section>

        <section className="bg-white border border-[var(--pp-border-hairline)] rounded-2xl divide-y divide-[var(--pp-border-inset)] overflow-hidden">
          {hubRows.map((row) => (
            <button
              key={row.key}
              type="button"
              onClick={() => setSection(row.key)}
              className="w-full min-h-[64px] px-4 py-3 flex items-center justify-between gap-3 text-left hover:bg-[#F8FAFC] transition"
            >
              <div className="flex items-center gap-3 min-w-0">
                <div className="w-10 h-10 rounded-xl bg-[var(--pp-bg-warm)] flex items-center justify-center shrink-0">
                  {row.icon}
                </div>
                <div className="min-w-0">
                  <p className="text-[15px] font-semibold text-[var(--pp-ink-primary)] truncate">{row.label}</p>
                  <p className="text-[13px] text-[var(--pp-ink-muted)] truncate mt-0.5">{row.status}</p>
                </div>
              </div>
              <ChevronRightIcon className="w-4 h-4 text-[var(--pp-ink-muted)] shrink-0" />
            </button>
          ))}
        </section>
      </div>
    );
  }

  // ── Detail Header with Back Chevron ───────────────────────────────────────
  const sectionTitles: Record<Exclude<DevSection, 'hub'>, string> = {
    piapp: 'Pi Developer Portal Vault',
    keys: 'API keys',
    embed: 'Embed button',
    webhooks: 'Webhooks',
    plugins: 'Store plugins',
    alerts: 'Payment alerts',
    advanced: 'Advanced tools',
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => setSection('hub')}
          className="min-h-[44px] px-2 -ml-2 inline-flex items-center gap-1 text-[14px] font-semibold text-[var(--pp-accent-teal)]"
        >
          <ChevronLeftIcon className="w-5 h-5" />
          <span>Developers</span>
        </button>
      </div>

      <h1 className="text-[20px] font-semibold text-[var(--pp-ink-primary)] px-0.5">
        {sectionTitles[section]}
      </h1>

      {/* ── API KEYS DETAIL (List First, Create & Confirm Sheets) ──────────── */}
      {section === 'piapp' && (
        <div className="space-y-4">
          <section className="rounded-2xl bg-[var(--pp-bg-warm)] border border-[var(--pp-bg-warm-border)] p-4 space-y-2">
            <p className="text-[14px] font-semibold text-[var(--pp-ink-primary)]">
              Direct buyer → merchant settlement (AES-256-GCM vault)
            </p>
            <p className="text-[13px] text-[var(--pp-ink-secondary)]">
              Connect your own Pi Developer Portal API key so payments settle directly into your Pi app wallet with zero commingling. Keys are encrypted at rest and never returned in plaintext.
            </p>
            <div className="grid grid-cols-2 gap-2 pt-1 text-[12px]">
              <div className="rounded-xl bg-white border border-[var(--pp-bg-warm-border)] px-3 py-2">
                <p className="text-[var(--pp-ink-muted)]">Sandbox (Test) key</p>
                <p className="font-semibold text-[var(--pp-ink-primary)] font-mono mt-0.5">
                  {piApp?.testKeyConfigured ? (piApp.testKeyMasked ?? 'Configured') : 'Not connected'}
                </p>
              </div>
              <div className="rounded-xl bg-white border border-[var(--pp-bg-warm-border)] px-3 py-2">
                <p className="text-[var(--pp-ink-muted)]">Mainnet (Live) key</p>
                <p className="font-semibold text-[var(--pp-ink-primary)] font-mono mt-0.5">
                  {piApp?.liveKeyConfigured ? (piApp.liveKeyMasked ?? 'Configured') : 'Not connected'}
                </p>
              </div>
            </div>
          </section>

          <section className="rounded-2xl bg-white border border-[var(--pp-border-hairline)] p-4 space-y-3">
            <label className="block">
              <span className="text-[13px] font-semibold text-[var(--pp-ink-primary)]">Pi App ID / Slug</span>
              <input
                type="text"
                value={piAppIdInput}
                onChange={(e) => setPiAppIdInput(e.target.value)}
                placeholder="e.g. cherri-hosting"
                className="mt-1 w-full min-h-[44px] px-3 rounded-xl border border-[#CBD5E1] text-[15px]"
              />
            </label>

            <label className="block">
              <span className="text-[13px] font-semibold text-[var(--pp-ink-primary)]">Allowed SDK Origins (CORS allowlist)</span>
              <input
                type="text"
                value={piOriginsInput}
                onChange={(e) => setPiOriginsInput(e.target.value)}
                placeholder="https://yourapp.com"
                className="mt-1 w-full min-h-[44px] px-3 rounded-xl border border-[#CBD5E1] text-[14px]"
              />
              <span className="text-[12px] text-[var(--pp-ink-muted)] mt-1 block">
                Comma-separated origins allowed to call /v1/public/sdk/*. Leave blank to allow any origin.
              </span>
            </label>

            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setPiKeyMode('test')}
                className={`min-h-[44px] rounded-xl text-[13px] font-semibold border ${piKeyMode === 'test' ? 'bg-[var(--pp-accent-teal)] text-white border-[var(--pp-accent-teal)]' : 'bg-white text-[var(--pp-ink-secondary)] border-[#CBD5E1]'}`}
              >
                Sandbox (Test) Key
              </button>
              <button
                type="button"
                onClick={() => setPiKeyMode('live')}
                className={`min-h-[44px] rounded-xl text-[13px] font-semibold border ${piKeyMode === 'live' ? 'bg-[var(--pp-accent-teal)] text-white border-[var(--pp-accent-teal)]' : 'bg-white text-[var(--pp-ink-secondary)] border-[#CBD5E1]'}`}
              >
                Mainnet (Live) Key
              </button>
            </div>

            <label className="block">
              <span className="text-[13px] font-semibold text-[var(--pp-ink-primary)]">
                Pi Developer Portal API Key ({piKeyMode === 'live' ? 'Live' : 'Sandbox'})
              </span>
              <input
                type="password"
                value={piKeyInput}
                onChange={(e) => setPiKeyInput(e.target.value)}
                placeholder="Paste key (blank keeps saved)"
                className="mt-1 w-full min-h-[44px] px-3 rounded-xl border border-[#CBD5E1] text-[14px] font-mono"
              />
            </label>

            {piAppMsg && (
              <p role="status" className="text-[13px] text-[var(--pp-accent-teal)] font-medium">{piAppMsg}</p>
            )}

            <div className="flex flex-wrap gap-2 pt-1">
              <button
                type="button"
                disabled={piAppSaving}
                onClick={async () => {
                  setPiAppSaving(true);
                  setPiAppMsg(null);
                  try {
                    const res = await savePiAppConfig({
                      piAppId: piAppIdInput.trim() || null,
                      allowedOrigins: piOriginsInput,
                      mode: piKeyMode,
                      ...(piKeyInput.trim() ? { piApiKey: piKeyInput.trim() } : {}),
                    });
                    setPiApp(res.piApp);
                    setPiKeyInput('');
                    setPiAppMsg('Saved & encrypted in vault.');
                    onToast('Pi App config saved');
                  } catch (e) {
                    setPiAppMsg(e instanceof Error ? e.message : 'Could not save Pi App config.');
                  } finally {
                    setPiAppSaving(false);
                  }
                }}
                className="flex-1 min-w-[148px] min-h-[48px] px-4 rounded-xl bg-[var(--pp-accent-teal)] text-white text-[14px] font-semibold disabled:opacity-60 whitespace-nowrap"
              >
                {piAppSaving ? 'Saving...' : 'Save encrypted config'}
              </button>
              <button
                type="button"
                onClick={async () => {
                  try {
                    const v = await verifyPiAppKey(piKeyMode);
                    setPiAppMsg(v.message);
                  } catch (e) {
                    setPiAppMsg(e instanceof Error ? e.message : 'Verification failed.');
                  }
                }}
                className="min-h-[48px] px-4 rounded-xl bg-white border border-[#CBD5E1] text-[var(--pp-ink-primary)] text-[14px] font-semibold"
              >
                Verify
              </button>
              {(piKeyMode === 'live' ? piApp?.liveKeyConfigured : piApp?.testKeyConfigured) && (
                <button
                  type="button"
                  onClick={async () => {
                    try {
                      const res = await clearPiAppKey(piKeyMode);
                      setPiApp(res.piApp);
                      setPiAppMsg(`Cleared ${piKeyMode} key.`);
                      onToast(`Cleared ${piKeyMode} Pi API key`);
                    } catch (e) {
                      setPiAppMsg(e instanceof Error ? e.message : 'Could not clear key.');
                    }
                  }}
                  className="min-h-[48px] px-4 rounded-xl bg-[#FEE2E2] text-[#B91C1C] text-[14px] font-semibold"
                >
                  Clear {piKeyMode} key
                </button>
              )}
            </div>
          </section>
        </div>
      )}

      {section === 'keys' && (
        <div className="space-y-4">
          {keys.length === 0 ? (
            <EmptyState
              icon={<KeyIcon className="w-6 h-6" />}
              title="No API keys yet"
              description="Create a publishable or secret key to integrate PegPay into your app."
              actionLabel="Create API key"
              onAction={() => setCreateKeyOpen(true)}
            />
          ) : (
            <section className="bg-white border border-[var(--pp-border-hairline)] rounded-2xl divide-y divide-[var(--pp-border-inset)] overflow-hidden">
              {keys.map((k) => {
                const isLive = k.key_prefix.includes('_live_');
                const isActive = k.status === 'active';
                return (
                  <button
                    key={k.id}
                    type="button"
                    onClick={() => setSelectedKey(k)}
                    className="w-full min-h-[68px] px-4 py-3 flex items-center justify-between gap-3 text-left hover:bg-[#F8FAFC] transition"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <p className="text-[15px] font-semibold text-[var(--pp-ink-primary)] truncate">
                          {k.label || (k.key_type === 'public' ? 'Publishable key' : 'Secret key')}
                        </p>
                        <span
                          className={`px-2 py-0.5 rounded-full text-[12px] font-semibold ${
                            isLive
                              ? 'bg-[var(--pp-status-paid-bg)] text-[#047857]'
                              : 'bg-[var(--pp-status-pending-bg)] text-[var(--pp-status-pending-ink)]'
                          }`}
                        >
                          {isLive ? 'LIVE' : 'TEST'}
                        </span>
                        {!isActive && (
                          <span className="px-2 py-0.5 rounded-full text-[12px] font-semibold bg-[var(--pp-status-failed-bg)] text-[var(--pp-status-failed-ink)]">
                            Revoked
                          </span>
                        )}
                      </div>
                      <p className="text-[12px] font-mono text-[var(--pp-ink-secondary)] mt-1 truncate">
                        {k.key_prefix}•••• · {fmtUsed(k.last_used_at)}
                      </p>
                    </div>
                    <ChevronRightIcon className="w-4 h-4 text-[var(--pp-ink-muted)] shrink-0" />
                  </button>
                );
              })}
            </section>
          )}

          <button
            type="button"
            onClick={() => {
              setKeyError(null);
              setCreateKeyOpen(true);
            }}
            className="w-full min-h-[52px] px-4 rounded-2xl bg-[var(--pp-accent-teal)] hover:bg-[var(--pp-accent-teal-hover)] text-white text-[16px] font-semibold transition"
          >
            Create API key
          </button>
        </div>
      )}

      {/* ── EMBED BUTTON DETAIL (Preview-First, Raw Code Behind Toggle) ────── */}
      {section === 'embed' && (
        <div className="space-y-4">
          {links.length === 0 ? (
            <EmptyState
              icon={<CodeIcon className="w-6 h-6" />}
              title="Create a payment link first"
              description="Once you have a payment link, you can generate an embeddable Pay with Pi button here."
              actionLabel="Go to Links"
              onAction={onGoToLinks}
            />
          ) : (
            <>
              <div className="bg-white border border-[var(--pp-border-hairline)] rounded-2xl p-4 space-y-3">
                <label className="block">
                  <span className="text-[13px] font-semibold text-[var(--pp-ink-primary)]">Payment link</span>
                  <select
                    value={activeEmbedLink?.slug ?? ''}
                    onChange={(e) => setSelectedSlug(e.target.value)}
                    className="mt-1.5 w-full min-h-[44px] px-3 rounded-xl border border-[#CBD5E1] text-[15px] bg-white"
                  >
                    {links.map((l) => (
                      <option key={l.id} value={l.slug}>
                        {l.title}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="block">
                  <span className="text-[13px] font-semibold text-[var(--pp-ink-primary)]">Button label</span>
                  <input
                    type="text"
                    value={buttonLabel}
                    onChange={(e) => setButtonLabel(e.target.value)}
                    className="mt-1.5 w-full min-h-[44px] px-3 rounded-xl border border-[#CBD5E1] text-[15px] bg-white"
                  />
                </label>
              </div>

              {/* Live Button Preview First */}
              <div className="rounded-2xl bg-[var(--pp-bg-warm)] border border-[var(--pp-bg-warm-border)] p-5 flex flex-col items-center gap-3">
                <p className="text-[12px] font-semibold text-[var(--pp-ink-secondary)]">Live button preview</p>
                <span className="inline-flex items-center justify-center min-h-[48px] px-6 rounded-xl bg-[var(--pp-accent-teal)] text-white text-[15px] font-semibold shadow-sm">
                  {buttonLabel || 'Pay with Pi'}
                </span>
                <p className="text-[12px] text-[var(--pp-ink-muted)] text-center">
                  Opens hosted PegPay checkout for {activeEmbedLink?.title}
                </p>
              </div>

              <button
                type="button"
                onClick={() => copyText(embedSnippet, 'Embed code copied')}
                className="w-full min-h-[52px] px-4 rounded-2xl bg-[var(--pp-accent-teal)] hover:bg-[var(--pp-accent-teal-hover)] text-white text-[16px] font-semibold flex items-center justify-center gap-2"
              >
                <CopyIcon className="w-4 h-4" />
                <span>Copy embed code</span>
              </button>

              <div className="bg-white border border-[var(--pp-border-hairline)] rounded-2xl overflow-hidden">
                <button
                  type="button"
                  onClick={() => setShowEmbedCode((v) => !v)}
                  className="w-full min-h-[48px] px-4 flex items-center justify-between text-[14px] font-semibold text-[var(--pp-accent-teal)]"
                >
                  <span>{showEmbedCode ? 'Hide code' : 'View code'}</span>
                  <ChevronRightIcon className={`w-4 h-4 transition-transform ${showEmbedCode ? 'rotate-90' : ''}`} />
                </button>
                {showEmbedCode && (
                  <pre className="px-4 pb-4 text-[12px] font-mono text-[var(--pp-ink-primary)] overflow-x-auto whitespace-pre-wrap break-all bg-[#F8FAFC] border-t border-[var(--pp-border-inset)] pt-3">
                    {embedSnippet}
                  </pre>
                )}
              </div>
            </>
          )}
        </div>
      )}

      {/* ── WEBHOOKS DETAIL ────────────────────────────────────────────────── */}
      {section === 'webhooks' && (
        <div className="space-y-4">
          <form onSubmit={handleSaveWebhook} className="bg-white border border-[var(--pp-border-hairline)] rounded-2xl p-4 space-y-3">
            <label className="block">
              <span className="text-[13px] font-semibold text-[var(--pp-ink-primary)]">Endpoint URL (HTTPS)</span>
              <input
                type="url"
                value={webhookUrl}
                onChange={(e) => setWebhookUrl(e.target.value)}
                placeholder="https://api.yourstore.com/pegpay/webhooks"
                className="mt-1.5 w-full min-h-[44px] px-3 rounded-xl border border-[#CBD5E1] text-[14px] bg-white"
              />
            </label>
            <FieldError message={webhookError} />
            <button
              type="submit"
              className="w-full min-h-[48px] px-4 rounded-xl bg-[var(--pp-accent-teal)] text-white text-[15px] font-semibold"
            >
              Save endpoint
            </button>
          </form>

          {webhookSecret && (
            <div className="bg-white border border-[var(--pp-border-hairline)] rounded-2xl p-4 space-y-2">
              <p className="text-[13px] font-semibold text-[var(--pp-ink-primary)]">Signing secret</p>
              <p className="text-[12px] font-mono text-[var(--pp-ink-secondary)] break-all">
                {showWhSecret ? webhookSecret : 'whsec_••••••••••••••••••••'}
              </p>
              <div className="flex gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setShowWhSecret((v) => !v)}
                  className="min-h-[44px] px-3.5 rounded-xl border border-[var(--pp-border-hairline)] text-[13px] font-semibold text-[var(--pp-ink-primary)]"
                >
                  {showWhSecret ? 'Hide' : 'Reveal'}
                </button>
                <button
                  type="button"
                  onClick={() => copyText(webhookSecret, 'Webhook secret copied')}
                  className="min-h-[44px] px-3.5 rounded-xl border border-[var(--pp-border-hairline)] text-[13px] font-semibold text-[var(--pp-accent-teal)]"
                >
                  Copy secret
                </button>
              </div>
            </div>
          )}

          {deliveries.length > 0 && (
            <section className="bg-white border border-[var(--pp-border-hairline)] rounded-2xl divide-y divide-[var(--pp-border-inset)] overflow-hidden">
              {deliveries.slice(0, 8).map((d) => (
                <div key={d.id} className="px-4 py-3 flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <p className="text-[14px] font-semibold text-[var(--pp-ink-primary)] truncate">{d.event_type}</p>
                    <p className="text-[12px] text-[var(--pp-ink-muted)]">
                      {d.status} {d.attempt_count ? `· ${d.attempt_count} attempts` : ''}
                    </p>
                  </div>
                  {d.status !== 'delivered' && (
                    <button
                      type="button"
                      onClick={async () => {
                        await retryWebhook(d.id);
                        onToast('Webhook retry queued');
                        await load();
                      }}
                      className="min-h-[44px] px-3 rounded-xl text-[13px] font-semibold text-[var(--pp-accent-teal)]"
                    >
                      Retry
                    </button>
                  )}
                </div>
              ))}
            </section>
          )}
        </div>
      )}

      {/* ── STORE PLUGINS DETAIL ───────────────────────────────────────────── */}
      {section === 'plugins' && (
        <div className="space-y-3">
          <div className="bg-white border border-[var(--pp-border-hairline)] rounded-2xl p-4 space-y-2">
            <h2 className="text-[16px] font-semibold text-[var(--pp-ink-primary)]">WooCommerce</h2>
            <p className="text-[13px] text-[var(--pp-ink-secondary)]">
              Accept USD-pegged Pi payments directly in WordPress WooCommerce checkout.
            </p>
            <ol className="list-decimal list-inside text-[13px] text-[var(--pp-ink-secondary)] space-y-1">
              <li>Download <code>pegpay-woocommerce.php</code> below and upload it into <code>wp-content/plugins/pegpay-woocommerce/</code>.</li>
              <li>Activate PegPay in WordPress → Plugins, then paste your publishable and secret keys in WooCommerce → Payments.</li>
              <li>Add your webhook endpoint for automatic order confirmation.</li>
            </ol>
            <a
              href="/downloads/pegpay-woocommerce.php"
              download="pegpay-woocommerce.php"
              className="inline-flex items-center justify-center min-h-[44px] px-4 rounded-xl bg-[var(--pp-accent-teal)] text-white text-[14px] font-semibold mt-1"
            >
              Download pegpay-woocommerce.php
            </a>
          </div>
          <div className="bg-white border border-[var(--pp-border-hairline)] rounded-2xl p-4 space-y-2">
            <h2 className="text-[16px] font-semibold text-[var(--pp-ink-primary)]">Shopify</h2>
            <p className="text-[13px] text-[var(--pp-ink-secondary)]">
              Add a PegPay checkout button to Shopify product pages or order status pages using our hosted links and JS SDK.
            </p>
            <button
              type="button"
              onClick={() => setSection('embed')}
              className="min-h-[44px] px-4 rounded-xl bg-[var(--pp-bg-warm)] text-[var(--pp-accent-teal)] text-[14px] font-semibold"
            >
              Open Embed button builder
            </button>
          </div>
        </div>
      )}

      {/* ── ALERTS DETAIL ──────────────────────────────────────────────────── */}
      {section === 'alerts' && (
        <div className="space-y-4">
          {channels.length === 0 ? (
            <EmptyState
              icon={<BellIcon className="w-6 h-6" />}
              title="No alert channels yet"
              description="Get instant Telegram, Discord, or in-app alerts the moment a customer pays."
              actionLabel="Add alert channel"
              onAction={() => setAddAlertOpen(true)}
            />
          ) : (
            <section className="bg-white border border-[var(--pp-border-hairline)] rounded-2xl divide-y divide-[var(--pp-border-inset)] overflow-hidden">
              {channels.map((ch) => (
                <div key={ch.id} className="px-4 py-3 flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <p className="text-[15px] font-semibold text-[var(--pp-ink-primary)] truncate">{ch.label}</p>
                    <p className="text-[12px] text-[var(--pp-ink-muted)] capitalize">{ch.type}</p>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      onClick={async () => {
                        await sendTestAlert();
                        onToast('Test alert sent');
                        await load();
                      }}
                      className="min-h-[44px] px-3 rounded-xl text-[13px] font-semibold text-[var(--pp-accent-teal)]"
                    >
                      Test
                    </button>
                    <button
                      type="button"
                      onClick={async () => {
                        await deleteAlertChannel(ch.id);
                        onToast('Channel removed');
                        await load();
                      }}
                      className="min-h-[44px] px-3 rounded-xl text-[13px] font-semibold text-[var(--pp-status-failed-ink)]"
                    >
                      Remove
                    </button>
                  </div>
                </div>
              ))}
            </section>
          )}

          <button
            type="button"
            onClick={() => setAddAlertOpen(true)}
            className="w-full min-h-[52px] px-4 rounded-2xl bg-[var(--pp-accent-teal)] text-white text-[15px] font-semibold"
          >
            Add alert channel
          </button>

          {alertFeed.length > 0 && (
            <section className="bg-white border border-[var(--pp-border-hairline)] rounded-2xl divide-y divide-[var(--pp-border-inset)] overflow-hidden">
              {alertFeed.slice(0, 6).map((ev) => (
                <div key={ev.id} className="px-4 py-3">
                  <p className="text-[14px] font-medium text-[var(--pp-ink-primary)]">{ev.message}</p>
                  <p className="text-[12px] text-[var(--pp-ink-muted)] mt-0.5">{ev.event_type}</p>
                </div>
              ))}
            </section>
          )}
        </div>
      )}

      {/* ── ADVANCED TOOLS (x402 + Signature Verifier) ─────────────────────── */}
      {section === 'advanced' && (
        <div className="space-y-4">
          <div className="bg-white border border-[var(--pp-border-hairline)] rounded-2xl p-4 space-y-3">
            <h2 className="text-[16px] font-semibold text-[var(--pp-ink-primary)]">HTTP 402 micro-payment demo</h2>
            <p className="text-[13px] text-[var(--pp-ink-secondary)]">
              Test PegPay&apos;s x402 pay-per-request middleware for AI agents and APIs.
            </p>
            <div className="flex gap-2">
              <input
                type="number"
                step="0.05"
                value={x402Price}
                onChange={(e) => setX402Price(e.target.value)}
                className="flex-1 min-h-[44px] px-3 rounded-xl border border-[#CBD5E1] text-[15px] tabular-nums bg-white"
              />
              <button
                type="button"
                disabled={x402Busy}
                onClick={async () => {
                  setX402Busy(true);
                  try {
                    const r = await runX402Test({ priceUsd: Number(x402Price) || 0.25, mode, action: 'challenge' });
                    setX402Status(r.status);
                    setX402Result(r.data);
                  } finally {
                    setX402Busy(false);
                  }
                }}
                className="min-h-[44px] px-4 rounded-xl bg-[var(--pp-accent-teal)] text-white text-[14px] font-semibold"
              >
                {x402Busy ? 'Testing...' : 'Test 402'}
              </button>
            </div>
            {x402Status !== null && (
              <pre className="p-3 rounded-xl bg-[#F8FAFC] border border-[var(--pp-border-hairline)] text-[12px] font-mono overflow-x-auto">
                HTTP {x402Status}
{JSON.stringify(x402Result, null, 2)}
              </pre>
            )}
          </div>

          <div className="bg-white border border-[var(--pp-border-hairline)] rounded-2xl p-4 space-y-3">
            <h2 className="text-[16px] font-semibold text-[var(--pp-ink-primary)]">Webhook signature verifier</h2>
            <textarea
              rows={3}
              value={sigPayload}
              onChange={(e) => setSigPayload(e.target.value)}
              className="w-full p-3 rounded-xl border border-[#CBD5E1] text-[12px] font-mono bg-white"
            />
            <input
              type="text"
              value={sigSecret}
              onChange={(e) => setSigSecret(e.target.value)}
              placeholder="whsec_..."
              className="w-full min-h-[44px] px-3 rounded-xl border border-[#CBD5E1] text-[13px] font-mono bg-white"
            />
            <input
              type="text"
              value={sigHeader}
              onChange={(e) => setSigHeader(e.target.value)}
              placeholder="X-PegPay-Signature header"
              className="w-full min-h-[44px] px-3 rounded-xl border border-[#CBD5E1] text-[13px] font-mono bg-white"
            />
            <button
              type="button"
              onClick={async () => {
                try {
                  const res = await verifyWebhookSignature({
                    mode: 'verify',
                    payload: sigPayload,
                    secret: sigSecret || webhookSecret,
                    signature: sigHeader,
                  });
                  setSigResult(res);
                } catch (e) {
                  setSigResult({ valid: false, reason: e instanceof Error ? e.message : 'Verification failed' });
                }
              }}
              className="w-full min-h-[44px] px-4 rounded-xl bg-[var(--pp-accent-teal)] text-white text-[14px] font-semibold"
            >
              Verify signature
            </button>
            {sigResult && (
              <p className={`text-[13px] font-semibold ${sigResult.valid ? 'text-[#047857]' : 'text-[var(--pp-status-failed-ink)]'}`}>
                {sigResult.valid ? 'Signature is valid' : sigResult.reason || 'Invalid signature'}
              </p>
            )}
          </div>
        </div>
      )}

      {/* ── SLIDE-UP SHEETS & CONFIRMATIONS ────────────────────────────────── */}

      {/* Create API Key Sheet */}
      <BottomSheet
        open={createKeyOpen}
        onClose={() => setCreateKeyOpen(false)}
        title="Create API key"
        subtitle="Existing keys stay active until you revoke them"
      >
        <form onSubmit={handleCreateKey} className="space-y-4">
          <label className="block">
            <span className="text-[13px] font-semibold text-[var(--pp-ink-primary)]">Key label</span>
            <input
              type="text"
              value={keyLabel}
              onChange={(e) => setKeyLabel(e.target.value)}
              placeholder="e.g. Storefront checkout"
              className="mt-1.5 w-full min-h-[48px] px-3.5 rounded-xl border border-[#CBD5E1] text-[15px] bg-white"
            />
          </label>
          <div className="grid grid-cols-2 gap-3">
            <label className="block">
              <span className="text-[13px] font-semibold text-[var(--pp-ink-primary)]">Environment</span>
              <select
                value={keyEnv}
                onChange={(e) => setKeyEnv(e.target.value as 'test' | 'live')}
                className="mt-1.5 w-full min-h-[44px] px-3 rounded-xl border border-[#CBD5E1] text-[15px] bg-white"
              >
                <option value="test">Test</option>
                <option value="live">Live</option>
              </select>
            </label>
            <label className="block">
              <span className="text-[13px] font-semibold text-[var(--pp-ink-primary)]">Key type</span>
              <select
                value={keyType}
                onChange={(e) => setKeyType(e.target.value as typeof keyType)}
                className="mt-1.5 w-full min-h-[44px] px-3 rounded-xl border border-[#CBD5E1] text-[15px] bg-white"
              >
                <option value="publishable">Publishable</option>
                <option value="secret">Secret</option>
                <option value="pair">Key pair</option>
              </select>
            </label>
          </div>
          <FieldError message={keyError} />
          <button
            type="submit"
            disabled={creatingKey}
            className="w-full min-h-[52px] px-4 rounded-2xl bg-[var(--pp-accent-teal)] hover:bg-[var(--pp-accent-teal-hover)] disabled:opacity-60 text-white text-[16px] font-semibold"
          >
            {creatingKey ? 'Creating...' : 'Create API key'}
          </button>
        </form>
      </BottomSheet>

      {/* One-Time Secret Reveal Sheet */}
      <BottomSheet
        open={!!revealedKey || !!revealedPair}
        onClose={() => {
          setRevealedKey(null);
          setRevealedPair(null);
        }}
        title="Save your new key"
        subtitle="Shown once — store it securely"
      >
        <div className="space-y-4">
          {revealedKey && (
            <div className="rounded-2xl bg-[var(--pp-bg-warm)] border border-[var(--pp-bg-warm-border)] p-4 space-y-2">
              <p className="text-[12px] font-semibold text-[var(--pp-ink-secondary)]">API key</p>
              <p className="text-[13px] font-mono text-[var(--pp-ink-primary)] break-all">{revealedKey.rawKey}</p>
              <button
                type="button"
                onClick={() => copyText(revealedKey.rawKey, 'API key copied')}
                className="w-full min-h-[48px] px-4 rounded-xl bg-[var(--pp-accent-teal)] text-white text-[15px] font-semibold flex items-center justify-center gap-2"
              >
                <CopyIcon className="w-4 h-4" />
                <span>Copy key</span>
              </button>
            </div>
          )}
          {revealedPair && (
            <div className="space-y-3">
              <div className="rounded-2xl bg-[var(--pp-bg-warm)] border border-[var(--pp-bg-warm-border)] p-4 space-y-2">
                <p className="text-[12px] font-semibold text-[var(--pp-ink-secondary)]">Publishable key</p>
                <p className="text-[13px] font-mono text-[var(--pp-ink-primary)] break-all">{revealedPair.publicKey}</p>
                <button
                  type="button"
                  onClick={() => copyText(revealedPair.publicKey, 'Publishable key copied')}
                  className="w-full min-h-[44px] px-4 rounded-xl bg-white border border-[var(--pp-border-hairline)] text-[14px] font-semibold text-[var(--pp-ink-primary)]"
                >
                  Copy publishable key
                </button>
              </div>
              <div className="rounded-2xl bg-[var(--pp-bg-warm)] border border-[var(--pp-bg-warm-border)] p-4 space-y-2">
                <p className="text-[12px] font-semibold text-[var(--pp-ink-secondary)]">Secret key</p>
                <p className="text-[13px] font-mono text-[var(--pp-ink-primary)] break-all">{revealedPair.secretKey}</p>
                <button
                  type="button"
                  onClick={() => copyText(revealedPair.secretKey, 'Secret key copied')}
                  className="w-full min-h-[48px] px-4 rounded-xl bg-[var(--pp-accent-teal)] text-white text-[15px] font-semibold"
                >
                  Copy secret key
                </button>
              </div>
            </div>
          )}
          <button
            type="button"
            onClick={() => {
              setRevealedKey(null);
              setRevealedPair(null);
            }}
            className="w-full min-h-[44px] px-4 rounded-xl text-[14px] font-semibold text-[var(--pp-ink-secondary)]"
          >
            I&apos;ve saved it
          </button>
        </div>
      </BottomSheet>

      {/* Key Actions Sheet */}
      <BottomSheet
        open={!!selectedKey && !confirmAction}
        onClose={() => setSelectedKey(null)}
        title={selectedKey?.label || 'API key'}
        subtitle={selectedKey ? `${selectedKey.key_prefix}•••• · ${fmtUsed(selectedKey.last_used_at)}` : undefined}
      >
        {selectedKey && (
          <div className="space-y-2">
            {selectedKey.status === 'active' ? (
              <>
                <button
                  type="button"
                  onClick={() => setConfirmAction({ kind: 'rotate', key: selectedKey })}
                  className="w-full min-h-[52px] px-4 rounded-2xl bg-[var(--pp-accent-teal)] text-white text-[15px] font-semibold"
                >
                  Rotate key
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmAction({ kind: 'revoke', key: selectedKey })}
                  className="w-full min-h-[44px] px-4 rounded-xl text-[14px] font-semibold text-[var(--pp-status-failed-ink)]"
                >
                  Revoke key
                </button>
              </>
            ) : (
              <p className="text-[14px] text-[var(--pp-ink-secondary)]">
                This key has been revoked and can no longer authenticate requests.
              </p>
            )}
          </div>
        )}
      </BottomSheet>

      {/* Rotate / Revoke Confirmation Sheet */}
      <ConfirmSheet
        open={!!confirmAction}
        onClose={() => setConfirmAction(null)}
        title={confirmAction?.kind === 'rotate' ? 'Rotate API key?' : 'Revoke API key?'}
        description={
          confirmAction?.kind === 'rotate'
            ? `Rotating "${confirmAction.key.label || confirmAction.key.key_prefix}" creates a replacement key and immediately disables the old key.`
            : `Revoking "${confirmAction?.key.label || confirmAction?.key.key_prefix}" immediately blocks any app using this key. This cannot be undone.`
        }
        confirmLabel={confirmAction?.kind === 'rotate' ? 'Rotate key' : 'Revoke key'}
        destructive
        busy={keyActionBusy}
        onConfirm={handleConfirmedKeyAction}
      />

      {/* Add Alert Channel Sheet */}
      <BottomSheet
        open={addAlertOpen}
        onClose={() => setAddAlertOpen(false)}
        title="Add alert channel"
        subtitle="Instant payment notifications"
      >
        <form onSubmit={handleCreateAlert} className="space-y-3">
          <label className="block">
            <span className="text-[13px] font-semibold text-[var(--pp-ink-primary)]">Channel type</span>
            <select
              value={alertType}
              onChange={(e) => setAlertType(e.target.value as typeof alertType)}
              className="mt-1.5 w-full min-h-[44px] px-3 rounded-xl border border-[#CBD5E1] text-[15px] bg-white"
            >
              <option value="discord">Discord webhook</option>
              <option value="telegram">Telegram chat</option>
              <option value="push">In-app feed</option>
            </select>
          </label>
          <label className="block">
            <span className="text-[13px] font-semibold text-[var(--pp-ink-primary)]">Name</span>
            <input
              type="text"
              value={alertLabel}
              onChange={(e) => setAlertLabel(e.target.value)}
              placeholder="e.g. Store sales channel"
              className="mt-1.5 w-full min-h-[44px] px-3 rounded-xl border border-[#CBD5E1] text-[15px] bg-white"
            />
            <FieldError message={alertErrors.label} />
          </label>
          {alertType !== 'push' && (
            <label className="block">
              <span className="text-[13px] font-semibold text-[var(--pp-ink-primary)]">
                {alertType === 'discord' ? 'Discord webhook URL' : 'Telegram bot:chat_id'}
              </span>
              <input
                type="text"
                value={alertTarget}
                onChange={(e) => setAlertTarget(e.target.value)}
                placeholder={alertType === 'discord' ? 'https://discord.com/api/webhooks/...' : 'bot_token:chat_id'}
                className="mt-1.5 w-full min-h-[44px] px-3 rounded-xl border border-[#CBD5E1] text-[14px] bg-white"
              />
              <FieldError message={alertErrors.target} />
            </label>
          )}
          <FieldError message={alertErrors.form} />
          <button
            type="submit"
            className="w-full min-h-[52px] px-4 rounded-2xl bg-[var(--pp-accent-teal)] text-white text-[15px] font-semibold"
          >
            Save alert channel
          </button>
        </form>
      </BottomSheet>
    </div>
  );
};
