import React, { useMemo, useState } from 'react';
import { getPrice, verifyWebhookSignature, type ApiKey, type CheckoutLink, type MerchantPiAppStatus } from '../api';
import { CopyIcon } from './Icons';

type SnippetTab = 'html' | 'react' | 'rest';

const CANONICAL_BASE = 'https://pi-gateway-app.pages.dev';

function appOrigin(): string {
  if (typeof window === 'undefined') return CANONICAL_BASE;
  const o = window.location.origin;
  // Local previews and PiNet mirrors still hand developers the stable public API base.
  return /^https:\/\//.test(o) ? o : CANONICAL_BASE;
}

function fmtPi(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  return n >= 100 ? n.toFixed(2) : n >= 1 ? n.toFixed(4).replace(/\.?0+$/, '') : n.toFixed(6).replace(/\.?0+$/, '');
}

const CopyRow: React.FC<{
  label: string;
  value: string;
  display?: string;
  hint?: string;
  onCopy: (text: string, msg: string) => void;
  action?: { label: string; onClick: () => void };
  testId: string;
}> = ({ label, value, display, hint, onCopy, action, testId }) => (
  <div className="rounded-xl bg-[#F8FAFC] border border-[var(--pp-border-inset)] px-3 py-2.5" data-copy-row={testId}>
    <p className="text-[12px] font-semibold text-[var(--pp-ink-secondary)]">{label}</p>
    <div className="mt-1 flex items-center gap-2">
      <code className="flex-1 min-w-0 text-[13px] font-mono text-[var(--pp-ink-primary)] truncate">{display ?? value}</code>
      {value ? (
        <button
          type="button"
          onClick={() => onCopy(value, label + ' copied')}
          aria-label={'Copy ' + label}
          className="min-h-[44px] min-w-[44px] px-3 rounded-xl bg-white border border-[var(--pp-border-hairline)] text-[13px] font-semibold text-[var(--pp-accent-teal)] inline-flex items-center justify-center gap-1.5 shrink-0"
        >
          <CopyIcon className="w-4 h-4" />
          <span>Copy</span>
        </button>
      ) : action ? (
        <button
          type="button"
          onClick={action.onClick}
          className="min-h-[44px] px-3 rounded-xl bg-white border border-[var(--pp-accent-teal)]/40 text-[13px] font-semibold text-[var(--pp-accent-teal)] shrink-0"
        >
          {action.label}
        </button>
      ) : null}
    </div>
    {hint && <p className="text-[12px] text-[var(--pp-ink-muted)] mt-1 leading-snug">{hint}</p>}
  </div>
);

export const DeveloperPluginHub: React.FC<{
  mode: 'test' | 'live';
  piApp: MerchantPiAppStatus | null;
  keys: ApiKey[];
  links: CheckoutLink[];
  onToast: (msg: string) => void;
  onOpenVault: () => void;
  onOpenKeys: () => void;
  onOpenWebhooks: () => void;
  onGoToLinks?: () => void;
}> = ({ mode, piApp, keys, links, onToast, onOpenVault, onOpenKeys, onOpenWebhooks, onGoToLinks }) => {
  const origin = appOrigin();
  const sdkUrl = origin + '/sdk/pegpay.js';

  const publishable = useMemo(() => {
    const active = keys.filter((k) => k.status === 'active' && k.key_type === 'public');
    return active.find((k) => (k.env ?? (k.key_prefix.includes('_live_') ? 'live' : 'test')) === mode) ?? active[0] ?? null;
  }, [keys, mode]);

  const [tab, setTab] = useState<SnippetTab>('html');
  const [itemLabel, setItemLabel] = useState('Pro upgrade');
  const [piAmount, setPiAmount] = useState('5');
  const [callbackUrl, setCallbackUrl] = useState('');
  const [slugChoice, setSlugChoice] = useState(links[0]?.slug ?? '');

  const [ping, setPing] = useState<{ state: 'idle' | 'loading' | 'pass' | 'fail'; ms?: number; detail?: string }>({ state: 'idle' });
  const [whSecret, setWhSecret] = useState('');
  const [showWhSecret, setShowWhSecret] = useState(false);
  const [whHeader, setWhHeader] = useState('');
  const [whBody, setWhBody] = useState('{"event":"charge.completed","chargeId":"chg_demo_1"}');
  const [whBusy, setWhBusy] = useState(false);
  const [whResult, setWhResult] = useState<{ ok: boolean; text: string } | null>(null);

  const copyText = async (text: string, msg: string) => {
    try {
      await navigator.clipboard.writeText(text);
      onToast(msg);
    } catch {
      onToast('Copy not supported in this browser');
    }
  };

  const slug = slugChoice || links[0]?.slug || 'your-link-slug';
  const keyPlaceholder = publishable ? publishable.key_prefix + '...' : mode === 'live' ? 'pk_live_...' : 'pk_test_...';
  const safeLabel = (itemLabel.trim() || 'Order').replace(/['"<>\\]/g, '');
  const piNum = Number(piAmount);
  const piText = Number.isFinite(piNum) && piNum > 0 ? fmtPi(piNum) + ' Pi' : 'the Pi amount';
  const cb = callbackUrl.trim();

  const htmlSnippet = [
    '<!-- PegPay plugin: let your users pay in Pi -->',
    '<script src="' + sdkUrl + '"></script>',
    '<div id="pegpay-pay"></div>',
    '<script>',
    "  PegPay.init({ publishableKey: '" + keyPlaceholder + "', apiBase: '" + origin + "' });",
    "  PegPay.mountButton('#pegpay-pay', {",
    "    productSlug: '" + slug + "',",
    "    memo: '" + safeLabel + " (" + piText + ")',",
    "    onSuccess: function (res) { console.log('Paid in Pi', res); }",
    '  });',
    '</script>',
  ].join('\n');

  const reactSnippet = [
    "import { useEffect, useState } from 'react';",
    '',
    "const API_BASE = '" + origin + "';",
    '',
    'function loadPegPay() {',
    '  return new Promise((resolve, reject) => {',
    '    if (window.PegPay) return resolve(window.PegPay);',
    "    const s = document.createElement('script');",
    "    s.src = API_BASE + '/sdk/pegpay.js';",
    '    s.onload = () => resolve(window.PegPay);',
    "    s.onerror = () => reject(new Error('PegPay SDK failed to load'));",
    '    document.head.appendChild(s);',
    '  });',
    '}',
    '',
    'export function PayWithPi() {',
    "  const [status, setStatus] = useState('idle');",
    '  useEffect(() => {',
    '    loadPegPay().then((PegPay) =>',
    "      PegPay.init({ publishableKey: '" + keyPlaceholder + "', apiBase: API_BASE }),",
    '    );',
    '  }, []);',
    '',
    '  async function pay() {',
    "    setStatus('opening');",
    '    const PegPay = await loadPegPay();',
    '    await PegPay.pay({',
    "      productSlug: '" + slug + "',",
    "      memo: '" + safeLabel + " (" + piText + ")',",
    "      onSuccess: () => setStatus('paid'),",
    "      onCancel: () => setStatus('cancelled'),",
    "      onError: () => setStatus('error'),",
    '    });',
    '  }',
    '',
    '  return (',
    '    <button onClick={pay} disabled={status === \'opening\'}>',
    "      {status === 'paid' ? 'Paid in Pi' : 'Pay with Pi'}",
    '    </button>',
    '  );',
    '}',
  ].join('\n');

  const restSnippet = [
    '# 1. Your server starts a Pi checkout for this order',
    'curl -X POST ' + origin + '/v1/public/sdk/checkout \\',
    '  -H "Authorization: Bearer ' + keyPlaceholder + '" \\',
    '  -H "Content-Type: application/json" \\',
    '  -d \'{"productSlug":"' + slug + '","memo":"' + safeLabel + '"}\'',
    '',
    '// Node: verify the X-PegPay-Signature webhook before unlocking the order',
    "import crypto from 'node:crypto';",
    '',
    'export function verifyPegPayWebhook(rawBody, header, secret) {',
    "  const parts = Object.fromEntries(String(header).split(',').map((p) => p.trim().split('=')));",
    "  const expected = crypto.createHmac('sha256', secret).update(parts.t + '.' + rawBody).digest('hex');",
    '  const a = Buffer.from(expected);',
    "  const b = Buffer.from(parts.v1 || '');",
    '  return a.length === b.length && crypto.timingSafeEqual(a, b);',
    '}',
    cb ? '\n// Callback / webhook endpoint for this integration: ' + cb : '',
  ].join('\n');

  const snippet = tab === 'html' ? htmlSnippet : tab === 'react' ? reactSnippet : restSnippet;
  const payload = JSON.stringify(
    { productSlug: slug, memo: safeLabel, item: safeLabel, piAmount: Number.isFinite(piNum) && piNum > 0 ? piNum : null, callbackUrl: cb || null },
    null,
    2,
  );

  const runPing = async () => {
    setPing({ state: 'loading' });
    const started = performance.now();
    try {
      const res = await getPrice();
      const ms = Math.round(performance.now() - started);
      if (res && (res.piUsdRate || res.isLive !== undefined)) {
        setPing({
          state: 'pass',
          ms,
          detail: res.isLive === false ? 'API reachable · Pi rate feed paused' : 'API reachable · live Pi rate feed',
        });
      } else {
        setPing({ state: 'fail', ms, detail: 'Unexpected response from the price feed' });
      }
    } catch (e) {
      setPing({ state: 'fail', ms: Math.round(performance.now() - started), detail: e instanceof Error ? e.message : 'API unreachable' });
    }
  };

  const runWebhookCheck = async () => {
    if (!whSecret.trim() || !whHeader.trim()) {
      setWhResult({ ok: false, text: 'Paste your whsec_ secret and the X-PegPay-Signature header.' });
      return;
    }
    setWhBusy(true);
    setWhResult(null);
    try {
      const res = await verifyWebhookSignature({ mode: 'verify', payload: whBody, signature: whHeader.trim(), secret: whSecret.trim() });
      const ok = Boolean(res.valid ?? res.signatureValid);
      setWhResult({ ok, text: ok ? 'Signature valid. Your webhook secret matches.' : res.reason || 'Signature did not match.' });
    } catch (e) {
      setWhResult({ ok: false, text: e instanceof Error ? e.message : 'Could not verify signature.' });
    } finally {
      setWhBusy(false);
    }
  };

  const vaultConnected = Boolean(mode === 'live' ? piApp?.liveKeyConfigured : piApp?.testKeyConfigured);
  const tabs: Array<{ key: SnippetTab; label: string }> = [
    { key: 'html', label: 'Drop-in Plugin' },
    { key: 'react', label: 'React / Next.js' },
    { key: 'rest', label: 'REST API' },
  ];

  return (
    <section
      aria-label="Connect Your App (Plugin & API)"
      data-plugin-hub
      className="rounded-2xl bg-white border border-[var(--pp-border-hairline)] shadow-sm overflow-hidden"
    >
      <div className="bg-[var(--pp-accent-teal)] text-white px-4 py-4">
        <p className="text-[12px] font-semibold uppercase tracking-wide text-white/80">App Plugin &amp; API Hub</p>
        <h2 className="text-[20px] leading-tight font-bold mt-1">Connect Your App (Plugin &amp; API)</h2>
        <p className="text-[13px] text-white/90 mt-1.5 leading-snug">
          Plug PegPay into your own app so your users pay in Pi. Your users stay in your app; Pi settles straight to your Pi app wallet.
        </p>
      </div>

      <div className="p-4 space-y-4">
        {/* Step checklist */}
        <ol className="grid grid-cols-3 gap-2" aria-label="Integration steps">
          {[
            { n: 1, t: 'API key', done: Boolean(publishable) },
            { n: 2, t: 'Pi vault', done: vaultConnected },
            { n: 3, t: 'Copy plugin', done: false },
          ].map((s) => (
            <li
              key={s.n}
              className={
                'rounded-xl px-2 py-2 text-center border ' +
                (s.done ? 'bg-[var(--pp-status-paid-bg)] border-[#A7F3D0]' : 'bg-[#F8FAFC] border-[var(--pp-border-inset)]')
              }
            >
              <p className="text-[12px] font-semibold text-[var(--pp-ink-secondary)]">Step {s.n}</p>
              <p className="text-[13px] font-semibold text-[var(--pp-ink-primary)]">{s.t}</p>
              <p className={'text-[12px] font-semibold ' + (s.done ? 'text-[#047857]' : 'text-[var(--pp-ink-muted)]')}>
                {s.n === 3 ? 'Below' : s.done ? 'Done' : 'To do'}
              </p>
            </li>
          ))}
        </ol>

        <div className="space-y-2">
          <CopyRow label="PegPay API Base URL" value={origin} onCopy={copyText} testId="base" />
          <CopyRow label="SDK Script URL" value={sdkUrl} onCopy={copyText} testId="sdk" />
          <CopyRow
            label="Pi App ID / Slug"
            value={piApp?.piAppId ?? ''}
            hint={piApp?.piAppId ? undefined : 'Add your Pi App ID in the key vault below so payments settle to your app.'}
            onCopy={copyText}
            action={{ label: 'Add', onClick: onOpenVault }}
            testId="appid"
          />
          <CopyRow
            label={'Publishable key (' + (mode === 'live' ? 'Live' : 'Test') + ')'}
            value={publishable ? publishable.key_prefix : ''}
            display={publishable ? publishable.key_prefix + '••••' : undefined}
            hint={
              publishable
                ? 'Only the prefix is stored for display. The full publishable key was shown once when you created it.'
                : 'Create a publishable key (pk_) to use in browser plugin code. Secret keys stay on your server.'
            }
            onCopy={copyText}
            action={{ label: publishable ? 'Manage' : 'Create key', onClick: onOpenKeys }}
            testId="pk"
          />
        </div>

        {/* Mini plugin builder */}
        <div className="rounded-2xl bg-[var(--pp-bg-warm)] border border-[var(--pp-bg-warm-border)] p-3.5 space-y-3" data-plugin-builder>
          <div>
            <h3 className="text-[16px] font-semibold text-[var(--pp-ink-primary)]">Plugin builder</h3>
            <p className="text-[12px] text-[var(--pp-ink-secondary)] mt-0.5">
              Name the item, set the Pi amount, and the code below updates as you type.
            </p>
          </div>
          <label className="block">
            <span className="text-[13px] font-semibold text-[var(--pp-ink-primary)]">Item label</span>
            <input
              type="text"
              value={itemLabel}
              maxLength={60}
              onChange={(e) => setItemLabel(e.target.value)}
              placeholder="e.g. Pro upgrade"
              className="mt-1 w-full min-h-[44px] px-3 rounded-xl border border-[#CBD5E1] text-[15px] bg-white"
            />
          </label>
          <div className="grid grid-cols-2 gap-2">
            <label className="block min-w-0">
              <span className="text-[13px] font-semibold text-[var(--pp-ink-primary)]">Amount (Pi)</span>
              <input
                type="number"
                inputMode="decimal"
                min="0"
                step="0.01"
                value={piAmount}
                onChange={(e) => setPiAmount(e.target.value)}
                placeholder="5"
                className="mt-1 w-full min-h-[44px] px-3 rounded-xl border border-[#CBD5E1] text-[15px] bg-white tabular-nums"
              />
            </label>
            <label className="block min-w-0">
              <span className="text-[13px] font-semibold text-[var(--pp-ink-primary)]">Payment link</span>
              {links.length > 0 ? (
                <select
                  value={slug}
                  onChange={(e) => setSlugChoice(e.target.value)}
                  className="mt-1 w-full min-h-[44px] px-2 rounded-xl border border-[#CBD5E1] text-[14px] bg-white"
                >
                  {links.map((l) => (
                    <option key={l.id} value={l.slug}>
                      {l.title}
                    </option>
                  ))}
                </select>
              ) : (
                <button
                  type="button"
                  onClick={onGoToLinks}
                  className="mt-1 w-full min-h-[44px] px-2 rounded-xl bg-white border border-[var(--pp-accent-teal)]/40 text-[13px] font-semibold text-[var(--pp-accent-teal)]"
                >
                  Create a link
                </button>
              )}
            </label>
          </div>
          <label className="block">
            <span className="text-[13px] font-semibold text-[var(--pp-ink-primary)]">Callback URL (optional)</span>
            <input
              type="url"
              value={callbackUrl}
              onChange={(e) => setCallbackUrl(e.target.value)}
              placeholder="https://yourapp.com/pegpay/callback"
              className="mt-1 w-full min-h-[44px] px-3 rounded-xl border border-[#CBD5E1] text-[14px] bg-white"
            />
          </label>
          {cb && (
            <button
              type="button"
              onClick={onOpenWebhooks}
              className="w-full min-h-[44px] px-3 rounded-xl bg-white border border-[var(--pp-bg-warm-border)] text-[13px] font-semibold text-[var(--pp-accent-teal)]"
            >
              Save this callback as your webhook endpoint
            </button>
          )}
        </div>

        {/* Framework tabs */}
        <div>
          <div role="tablist" aria-label="Plugin code" className="grid grid-cols-3 gap-1 p-1 rounded-xl bg-[#F1F5F9]">
            {tabs.map((t) => (
              <button
                key={t.key}
                type="button"
                role="tab"
                aria-selected={tab === t.key}
                onClick={() => setTab(t.key)}
                className={
                  'min-h-[44px] px-1 rounded-lg text-[12px] font-semibold leading-tight ' +
                  (tab === t.key ? 'bg-white text-[var(--pp-accent-teal)] shadow-sm' : 'text-[var(--pp-ink-secondary)]')
                }
              >
                {t.label}
              </button>
            ))}
          </div>
          <pre
            data-plugin-snippet={tab}
            className="mt-2 rounded-xl bg-[#0F172A] text-[#E2E8F0] text-[12px] font-mono p-3 overflow-x-auto whitespace-pre-wrap break-all max-h-[320px] overflow-y-auto"
          >
            {snippet}
          </pre>
          <button
            type="button"
            onClick={() => copyText(snippet, 'Plugin code copied')}
            className="mt-2 w-full min-h-[48px] px-4 rounded-xl bg-[var(--pp-accent-teal)] text-white text-[15px] font-semibold inline-flex items-center justify-center gap-2"
          >
            <CopyIcon className="w-4 h-4" />
            <span>Copy {tabs.find((t) => t.key === tab)?.label} code</span>
          </button>
          <details className="mt-2 rounded-xl border border-[var(--pp-border-inset)] bg-[#F8FAFC]">
            <summary className="min-h-[44px] px-3 flex items-center text-[13px] font-semibold text-[var(--pp-accent-teal)] cursor-pointer">
              API payload preview
            </summary>
            <pre className="px-3 pb-3 text-[12px] font-mono text-[var(--pp-ink-primary)] whitespace-pre-wrap break-all">{payload}</pre>
          </details>
        </div>

        <div className="grid grid-cols-2 gap-2">
          <a
            href={links.length > 0 ? '/pay/' + encodeURIComponent(slug) : '/playground'}
            target="_blank"
            rel="noopener noreferrer"
            className="min-h-[48px] px-3 rounded-xl bg-white border border-[var(--pp-accent-teal)] text-[14px] font-semibold text-[var(--pp-accent-teal)] inline-flex items-center justify-center text-center"
          >
            Open test checkout
          </a>
          <a
            href="/docs"
            className="min-h-[48px] px-3 rounded-xl bg-white border border-[var(--pp-border-hairline)] text-[14px] font-semibold text-[var(--pp-ink-primary)] inline-flex items-center justify-center text-center"
          >
            Docs &amp; Playground
          </a>
        </div>

        {/* Live connection tester */}
        <div className="rounded-2xl border border-[var(--pp-border-hairline)] p-3.5 space-y-3" data-connection-tester>
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-[16px] font-semibold text-[var(--pp-ink-primary)]">Live connection test</h3>
            <span
              role="status"
              aria-live="polite"
              data-ping-status={ping.state}
              className={
                'px-2.5 py-1 rounded-full text-[12px] font-semibold shrink-0 ' +
                (ping.state === 'pass'
                  ? 'bg-[var(--pp-status-paid-bg)] text-[#047857]'
                  : ping.state === 'fail'
                    ? 'bg-[var(--pp-status-failed-bg)] text-[var(--pp-status-failed-ink)]'
                    : 'bg-[#F1F5F9] text-[var(--pp-ink-secondary)]')
              }
            >
              {ping.state === 'pass' ? 'Pass' : ping.state === 'fail' ? 'Fail' : ping.state === 'loading' ? 'Testing…' : 'Not tested'}
              {ping.ms != null && ping.state !== 'loading' ? ' · ' + ping.ms + ' ms' : ''}
            </span>
          </div>
          {ping.detail && <p className="text-[12px] text-[var(--pp-ink-secondary)]">{ping.detail}</p>}
          <button
            type="button"
            onClick={() => void runPing()}
            disabled={ping.state === 'loading'}
            className="w-full min-h-[48px] px-4 rounded-xl bg-[var(--pp-accent-teal)] text-white text-[15px] font-semibold disabled:opacity-60"
          >
            {ping.state === 'loading' ? 'Pinging API…' : 'Test API connection'}
          </button>

          <div className="pt-2 border-t border-[var(--pp-border-inset)] space-y-2">
            <p className="text-[14px] font-semibold text-[var(--pp-ink-primary)]">Webhook signature check</p>
            <div className="flex gap-2 items-stretch">
              <input
                type={showWhSecret ? 'text' : 'password'}
                value={whSecret}
                onChange={(e) => setWhSecret(e.target.value)}
                placeholder="whsec_ signing secret"
                aria-label="Webhook signing secret"
                autoComplete="off"
                spellCheck={false}
                className="min-w-0 flex-1 min-h-[44px] px-3 rounded-xl border border-[#CBD5E1] text-[14px] font-mono bg-white"
              />
              <button
                type="button"
                onClick={() => setShowWhSecret((v) => !v)}
                aria-pressed={showWhSecret}
                aria-label={showWhSecret ? 'Hide webhook signing secret' : 'Show webhook signing secret'}
                className="shrink-0 min-h-[44px] min-w-[44px] px-3 rounded-xl border border-[var(--pp-border-hairline)] text-[13px] font-semibold text-[var(--pp-ink-primary)] bg-white"
              >
                {showWhSecret ? 'Hide' : 'Show'}
              </button>
            </div>
            <input
              type="text"
              value={whHeader}
              onChange={(e) => setWhHeader(e.target.value)}
              placeholder="X-PegPay-Signature header"
              aria-label="X-PegPay-Signature header"
              autoComplete="off"
              className="w-full min-h-[44px] px-3 rounded-xl border border-[#CBD5E1] text-[14px] font-mono bg-white"
            />
            <textarea
              value={whBody}
              onChange={(e) => setWhBody(e.target.value)}
              aria-label="Webhook raw body"
              rows={2}
              className="w-full min-h-[64px] px-3 py-2 rounded-xl border border-[#CBD5E1] text-[13px] font-mono bg-white"
            />
            <button
              type="button"
              onClick={() => void runWebhookCheck()}
              disabled={whBusy}
              className="w-full min-h-[48px] px-4 rounded-xl bg-white border border-[var(--pp-accent-teal)] text-[var(--pp-accent-teal)] text-[15px] font-semibold disabled:opacity-60"
            >
              {whBusy ? 'Checking…' : 'Verify webhook signature'}
            </button>
            {whResult && (
              <p
                role="status"
                aria-live="polite"
                data-webhook-result={whResult.ok ? 'pass' : 'fail'}
                className={
                  'rounded-xl px-3 py-2 text-[13px] font-semibold ' +
                  (whResult.ok ? 'bg-[var(--pp-status-paid-bg)] text-[#047857]' : 'bg-[var(--pp-status-failed-bg)] text-[var(--pp-status-failed-ink)]')
                }
              >
                {whResult.ok ? 'Pass · ' : 'Fail · '}
                {whResult.text}
              </p>
            )}
          </div>
        </div>
      </div>
    </section>
  );
};
