import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { generateQrMatrix } from '../utils/qr';
import { reconcilePiDisplay, NETWORK_FEE_NOTE } from '../utils/piDisplay';
import { RequestMessageButton } from './RequestMessageButton';
import { SiteFooter, ariaCurrentPage } from './SitePages';
import { PiMarkIcon } from './Icons';
import {
  PLAYGROUND_DEFAULT_ITEM,
  PLAYGROUND_DEFAULT_MERCHANT,
  PLAYGROUND_DEFAULT_USD,
  QUOTE_TTL_SECONDS,
  buildCheckoutPreviewUrl,
  buildEmbedSnippet,
  ceilMicroPi,
  type EmbedFlavor,
} from '../utils/playgroundLinks';
import {
  PLAYGROUND_DEFAULT_SECRET,
  PLAYGROUND_WEBHOOK_EVENTS,
  WEBHOOK_SIGNATURE_HEADER,
  buildSampleWebhookPayload,
  buildTimestampedSignatureHeader,
  verifyPlaygroundSignature,
  buildWebhookCurlCommand,
  type PlaygroundVerifyResult,
  type PlaygroundWebhookEvent,
} from '../utils/playgroundWebhook';

// PegPay Playground: zero-login Checkout QR playground + Webhook simulator/verifier.
// Everything except the public live-rate lookup runs in the browser.

const inputCls =
  'block w-full min-h-[48px] px-3 rounded-xl border border-[#E2E8F0] bg-white text-[16px] text-[#0F172A] placeholder:text-[#596475] focus:outline-none focus:border-[#0F6B70] focus-visible:ring-2 focus-visible:ring-[#0F6B70]';
const labelCls = 'block text-[13px] font-semibold text-[#475569] mb-1.5';
const primaryBtn =
  'inline-flex items-center justify-center w-full min-h-[48px] px-4 rounded-2xl bg-[#0F6B70] hover:bg-[#0D5C63] text-white text-[15px] font-semibold transition active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0F6B70] focus-visible:ring-offset-2 disabled:opacity-60';
const secondaryBtn =
  'inline-flex items-center justify-center w-full min-h-[48px] px-4 rounded-2xl border border-[#0F6B70] bg-white text-[#0F6B70] text-[15px] font-semibold transition active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0F6B70] focus-visible:ring-offset-2';
const cardCls = 'rounded-2xl bg-white border border-[#E2E8F0] p-4 space-y-3';

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to legacy copy
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

function useCopied(): [string | null, (key: string, text: string) => Promise<void>] {
  const [copied, setCopied] = useState<string | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const run = useCallback(async (key: string, text: string) => {
    const ok = await copyText(text);
    setCopied(ok ? key : key + ':fail');
    if (timer.current) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCopied(null), 2200);
  }, []);
  useEffect(() => () => { if (timer.current) window.clearTimeout(timer.current); }, []);
  return [copied, run];
}

function parseUsd(raw: string): { ok: true; usd: number } | { ok: false; note: string } {
  const cleaned = raw.replace(/[$,\s]/g, '');
  if (!cleaned) return { ok: false, note: 'Enter an amount, like 8.50.' };
  if (!/^\d*\.?\d*$/.test(cleaned) || cleaned === '.') return { ok: false, note: 'Enter an amount like 8.50.' };
  const n = Number(cleaned);
  if (!isFinite(n) || n <= 0) return { ok: false, note: 'Amount must be greater than 0.' };
  if (n < 0.01) return { ok: false, note: 'Minimum amount is 0.01.' };
  if (n > 10000) return { ok: false, note: 'Maximum amount is 10,000.' };
  return { ok: true, usd: Math.round(n * 100) / 100 };
}

type RateState = { status: 'loading' } | { status: 'live'; rate: number; source: string | null } | { status: 'unavailable' };

async function fetchLiveRate(signal: AbortSignal): Promise<{ rate: number; source: string | null } | null> {
  for (const url of ['/v1/rate', '/v1/dashboard/price']) {
    try {
      const res = await fetch(url, { headers: { Accept: 'application/json' }, signal });
      if (!res.ok) continue;
      const data = (await res.json()) as { piUsdRate?: number | null; priceUsd?: number | null; source?: string | null };
      const r = data.piUsdRate ?? data.priceUsd ?? null;
      if (r && isFinite(r) && r > 0) return { rate: r, source: data.source ?? null };
    } catch (e) {
      if (signal.aborted) throw e;
    }
  }
  return null;
}

function drawQr(ctx: CanvasRenderingContext2D, matrix: boolean[][], x: number, y: number, px: number) {
  const n = matrix.length;
  const quiet = 4;
  const cell = px / (n + quiet * 2);
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(x, y, px, px);
  ctx.fillStyle = '#0F172A';
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (matrix[r]![c]) ctx.fillRect(Math.floor(x + (c + quiet) * cell), Math.floor(y + (r + quiet) * cell), Math.ceil(cell), Math.ceil(cell));
    }
  }
}

const QrCanvas: React.FC<{ value: string; label: string }> = ({ value, label }) => {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const matrix = generateQrMatrix(value);
    const size = 240;
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    canvas.width = size * dpr;
    canvas.height = size * dpr;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    drawQr(ctx, matrix, 0, 0, size);
  }, [value]);
  return <canvas ref={ref} role="img" aria-label={label} data-playground-qr className="w-[240px] h-[240px] max-w-full rounded-xl border border-[#E6DAC8] bg-white" style={{ imageRendering: 'pixelated' }} />;
};

function wrapText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let cur = '';
  for (const w of words) {
    const next = cur ? cur + ' ' + w : w;
    if (ctx.measureText(next).width <= maxWidth) cur = next;
    else {
      if (cur) lines.push(cur);
      cur = w;
    }
  }
  if (cur) lines.push(cur);
  return lines.slice(0, 3);
}

async function renderPosCard(opts: { merchant: string; item: string; usd: number; piTotal: string | null; url: string }): Promise<Blob> {
  const W = 720;
  const H = 1080;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas unavailable');
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = '#0F6B70';
  ctx.fillRect(0, 0, W, 150);
  ctx.fillStyle = '#FFFFFF';
  ctx.textAlign = 'center';
  ctx.font = '700 52px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
  ctx.fillText('PegPay', W / 2, 78);
  ctx.font = '500 24px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
  ctx.fillText('Dollar-pegged Pi checkout', W / 2, 118);

  ctx.fillStyle = '#0F172A';
  ctx.font = '700 44px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
  const merchantLines = wrapText(ctx, opts.merchant, W - 80);
  merchantLines.forEach((l, i) => ctx.fillText(l, W / 2, 220 + i * 50));
  let y = 220 + merchantLines.length * 50;
  ctx.fillStyle = '#475569';
  ctx.font = '500 30px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
  wrapText(ctx, opts.item, W - 100).forEach((l, i) => ctx.fillText(l, W / 2, y + 6 + i * 38));
  y += 60;
  ctx.fillStyle = '#0F172A';
  ctx.font = '700 40px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
  ctx.fillText('$' + opts.usd.toFixed(2) + ' USD  ·  ' + (opts.piTotal ? opts.piTotal + ' Pi' : 'Pi quote at checkout'), W / 2, y + 10);

  const qrSize = 520;
  const matrix = generateQrMatrix(opts.url);
  drawQr(ctx, matrix, (W - qrSize) / 2, y + 40, qrSize);

  ctx.fillStyle = '#475569';
  ctx.font = '600 24px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
  ctx.fillText('Scan with Pi Browser · 100% Non-Custodial · 0% PegPay Fee', W / 2, H - 48);

  return new Promise<Blob>((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('PNG export failed'))), 'image/png'));
}

const EMBED_TABS: Array<{ key: EmbedFlavor; label: string }> = [
  { key: 'html', label: 'HTML' },
  { key: 'react', label: 'React' },
  { key: 'vanilla', label: 'Vanilla JS' },
];

const CheckoutPlayground: React.FC = () => {
  const [merchant, setMerchant] = useState(PLAYGROUND_DEFAULT_MERCHANT);
  const [item, setItem] = useState(PLAYGROUND_DEFAULT_ITEM);
  const [usdRaw, setUsdRaw] = useState(PLAYGROUND_DEFAULT_USD);
  const [rateState, setRateState] = useState<RateState>({ status: 'loading' });
  const [quotedAt, setQuotedAt] = useState<number>(() => Date.now());
  const [now, setNow] = useState<number>(() => Date.now());
  const [flavor, setFlavor] = useState<EmbedFlavor>('html');
  const [downloadMsg, setDownloadMsg] = useState<string | null>(null);
  const [copied, copy] = useCopied();

  const loadRate = useCallback(async () => {
    const ctrl = new AbortController();
    const timer = window.setTimeout(() => ctrl.abort(), 8000);
    try {
      const r = await fetchLiveRate(ctrl.signal);
      setRateState(r ? { status: 'live', rate: r.rate, source: r.source } : { status: 'unavailable' });
    } catch {
      setRateState({ status: 'unavailable' });
    } finally {
      window.clearTimeout(timer);
    }
    setQuotedAt(Date.now());
  }, []);

  useEffect(() => { void loadRate(); }, [loadRate]);
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  const ttlLeft = Math.max(0, QUOTE_TTL_SECONDS - Math.floor((now - quotedAt) / 1000));
  useEffect(() => {
    if (ttlLeft === 0 && rateState.status !== 'loading') void loadRate();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ttlLeft]);

  const parsed = parseUsd(usdRaw);
  const usd = parsed.ok ? parsed.usd : null;
  const rate = rateState.status === 'live' ? rateState.rate : null;
  const quote = useMemo(() => {
    if (usd === null || !rate) return null;
    return reconcilePiDisplay(ceilMicroPi(usd, rate, 0), ceilMicroPi(usd, rate, 0.02));
  }, [usd, rate]);

  const merchantName = merchant.trim() || PLAYGROUND_DEFAULT_MERCHANT;
  const itemName = item.trim() || PLAYGROUND_DEFAULT_ITEM;
  const checkoutUrl = buildCheckoutPreviewUrl(typeof window !== 'undefined' ? window.location.origin : '', merchantName, itemName, usd ?? 8.5);
  const snippet = buildEmbedSnippet(flavor, merchantName, itemName, usd ?? 8.5);
  const ttlLabel = Math.floor(ttlLeft / 60) + ':' + String(ttlLeft % 60).padStart(2, '0');

  const download = async () => {
    if (usd === null) return;
    try {
      const blob = await renderPosCard({ merchant: merchantName, item: itemName, usd, piTotal: quote ? quote.total : null, url: checkoutUrl });
      const href = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = href;
      a.download = 'pegpay-pos-qr-card.png';
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(href), 4000);
      setDownloadMsg('Downloaded pegpay-pos-qr-card.png');
    } catch {
      setDownloadMsg('Could not create the PNG card. Please try again.');
    }
  };

  const onTabKey = (e: React.KeyboardEvent<HTMLButtonElement>, idx: number) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    e.preventDefault();
    const next = (idx + (e.key === 'ArrowRight' ? 1 : EMBED_TABS.length - 1)) % EMBED_TABS.length;
    setFlavor(EMBED_TABS[next]!.key);
    document.getElementById('embed-tab-' + EMBED_TABS[next]!.key)?.focus();
  };

  return (
    <div className="space-y-4">
      <section className={cardCls} aria-labelledby="pg-details-title">
        <h2 id="pg-details-title" className="text-[17px] font-semibold text-[#0F172A]">Order details</h2>
        <div>
          <label htmlFor="pg-merchant" className={labelCls}>Merchant Display Name</label>
          <input id="pg-merchant" className={inputCls} value={merchant} maxLength={60} placeholder="Demo Coffee Co." onChange={(e) => setMerchant(e.target.value)} autoComplete="organization" />
        </div>
        <div>
          <label htmlFor="pg-item" className={labelCls}>Item / Order Description</label>
          <input id="pg-item" className={inputCls} value={item} maxLength={80} placeholder="Iced Latte + Pastry" onChange={(e) => setItem(e.target.value)} />
        </div>
        <div>
          <label htmlFor="pg-usd" className={labelCls}>Amount in USD</label>
          <input id="pg-usd" className={inputCls} value={usdRaw} inputMode="decimal" placeholder="8.50" aria-invalid={!parsed.ok} aria-describedby="pg-usd-hint" onChange={(e) => setUsdRaw(e.target.value)} />
          <p id="pg-usd-hint" role="status" aria-live="polite" className={'mt-1 text-[12px] ' + (parsed.ok ? 'text-[#475569]' : 'text-[#B91C1C] font-medium')}>
            {parsed.ok ? 'Dollar price locked in Pi at the live rate, plus the 2% quote buffer.' : parsed.note}
          </p>
        </div>
      </section>

      <section className="rounded-2xl bg-[#F5EFE6] border border-[#E6DAC8] p-4" aria-labelledby="pg-quote-title" data-playground-quote data-state={rateState.status}>
        <div className="flex items-center justify-between gap-2">
          <h2 id="pg-quote-title" className="text-[15px] font-semibold text-[#0F172A]">Live PegPay Pi quote</h2>
          {rateState.status === 'live' && usd !== null && (
            <span data-playground-ttl className="shrink-0 px-2.5 py-1 rounded-full bg-white border border-[#E6DAC8] text-[#0F6B70] text-[12px] font-semibold whitespace-nowrap tabular-nums">Quote refreshes in {ttlLabel}</span>
          )}
        </div>
        <p className="mt-3 text-[30px] leading-tight font-bold text-[#0F172A] tabular-nums" data-playground-total>
          {usd === null ? '— Pi' : quote ? quote.total + ' Pi' : rateState.status === 'unavailable' ? 'Rate unavailable' : 'Loading live rate…'}
        </p>
        {quote && usd !== null && (
          <dl className="mt-2 divide-y divide-[#E6DAC8] text-[14px]">
            <div className="flex justify-between gap-3 py-1.5"><dt className="text-[#475569]">Item price (${usd.toFixed(2)} USD)</dt><dd className="font-semibold text-[#0F172A] tabular-nums">{quote.base} Pi</dd></div>
            <div className="flex justify-between gap-3 py-1.5"><dt className="text-[#475569]">Price protection (2%)</dt><dd className="font-semibold text-[#0F172A] tabular-nums">+{quote.protection} Pi</dd></div>
            <div className="flex justify-between gap-3 py-1.5"><dt className="font-semibold text-[#0F172A]">Total</dt><dd className="font-bold text-[#0F172A] tabular-nums">{quote.total} Pi</dd></div>
          </dl>
        )}
        <p className="mt-2 text-[12px] text-[#475569] tabular-nums">
          {rate ? '1 Pi = $' + rate.toFixed(4) + ' · Live median rate · 90s quote TTL' : rateState.status === 'unavailable' ? 'Live Pi rate temporarily unavailable. No estimated rate is substituted — the QR and checkout link still work, and checkout shows the live quote.' : 'Fetching live Pi rate…'}
        </p>
        <p className="mt-1 text-[12px] text-[#475569]">{NETWORK_FEE_NOTE}</p>
        {rateState.status === 'unavailable' && (
          <button type="button" onClick={() => void loadRate()} className={secondaryBtn + ' mt-3'}>Retry live rate</button>
        )}
      </section>

      <section className={cardCls + ' flex flex-col items-center text-center'} aria-labelledby="pg-qr-title">
        <h2 id="pg-qr-title" className="text-[17px] font-semibold text-[#0F172A] self-start">Scannable checkout QR</h2>
        <QrCanvas value={checkoutUrl} label={'QR code for ' + merchantName + ' checkout preview'} />
        <p className="text-[13px] text-[#475569]">Scan with Pi Browser · 100% Non-Custodial · 0% PegPay Fee</p>
        <div className="w-full text-left">
          <p className={labelCls} id="pg-link-label">Live checkout preview link</p>
          <a href={checkoutUrl} data-playground-link aria-describedby="pg-link-label" className="block min-h-[44px] px-3 py-2.5 rounded-xl bg-[#F8FAFC] border border-[#E2E8F0] text-[13px] text-[#0F6B70] break-all">{checkoutUrl}</a>
        </div>
        <button type="button" onClick={() => void copy('link', checkoutUrl)} className={secondaryBtn} data-copy-link>
          {copied === 'link' ? 'Copied' : copied === 'link:fail' ? 'Copy failed — select the link' : 'Copy Checkout Link'}
        </button>
        <RequestMessageButton merchant={merchantName} piAmount={quote ? quote.total : '0.00'} item={itemName} url={checkoutUrl} lockWindow={ttlLabel} />
        <button type="button" onClick={() => void download()} className={primaryBtn} disabled={usd === null} data-download-card>
          Download Printable POS Table-Tent Card (PNG)
        </button>
        <p role="status" className="text-[12px] text-[#475569] min-h-[16px]">{downloadMsg ?? ''}</p>
      </section>

      <section className={cardCls} aria-labelledby="pg-embed-title">
        <h2 id="pg-embed-title" className="text-[17px] font-semibold text-[#0F172A]">1-click embed snippet</h2>
        <p className="text-[13px] text-[#475569]">Uses PegPay's Drop-in SDK (<code>PegPay.init</code> + <code>PegPay.mountButton</code>) with your item and USD amount. Replace <code>pk_test_YOUR_PUBLISHABLE_KEY</code> with your publishable key.</p>
        <div role="tablist" aria-label="Embed snippet language" className="flex gap-1 p-1 rounded-xl bg-[#F1F5F9]">
          {EMBED_TABS.map((t, i) => (
            <button
              key={t.key}
              id={'embed-tab-' + t.key}
              type="button"
              role="tab"
              aria-selected={flavor === t.key}
              aria-controls="embed-panel"
              tabIndex={flavor === t.key ? 0 : -1}
              onClick={() => setFlavor(t.key)}
              onKeyDown={(e) => onTabKey(e, i)}
              className={'flex-1 min-h-[44px] rounded-lg text-[14px] font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0F6B70] ' + (flavor === t.key ? 'bg-white text-[#0F172A] shadow-sm' : 'text-[#475569]')}
            >
              {t.label}
            </button>
          ))}
        </div>
        <div role="tabpanel" id="embed-panel" aria-labelledby={'embed-tab-' + flavor} tabIndex={0} className="focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0F6B70] rounded-xl">
          <pre data-embed-snippet className="m-0 p-3 rounded-xl bg-[#0F172A] text-[#E2E8F0] text-[12.5px] leading-relaxed whitespace-pre-wrap break-words overflow-x-hidden"><code>{snippet}</code></pre>
        </div>
        <button type="button" onClick={() => void copy('snippet', snippet)} className={primaryBtn} data-copy-snippet>
          {copied === 'snippet' ? 'Copied' : copied === 'snippet:fail' ? 'Copy failed — select the snippet' : 'Copy Snippet'}
        </button>
      </section>
    </div>
  );
};

const WebhookPlayground: React.FC = () => {
  const [event, setEvent] = useState<PlaygroundWebhookEvent>('payment.completed');
  const [genSecret, setGenSecret] = useState(PLAYGROUND_DEFAULT_SECRET);
  const [payload, setPayload] = useState('');
  const [signature, setSignature] = useState('');
  const [vSecret, setVSecret] = useState(PLAYGROUND_DEFAULT_SECRET);
  const [vSig, setVSig] = useState('');
  const [vBody, setVBody] = useState('');
  const [result, setResult] = useState<PlaygroundVerifyResult | null>(null);
  const [copied, copy] = useCopied();
  const verifierRef = useRef<HTMLElement>(null);

  const generate = async () => {
    const body = JSON.stringify(buildSampleWebhookPayload(event), null, 2);
    const sig = await buildTimestampedSignatureHeader(body, genSecret || PLAYGROUND_DEFAULT_SECRET);
    setPayload(body);
    setSignature(sig);
    setResult(null);
  };

  const sendToVerifier = () => {
    setVSecret(genSecret);
    setVSig(signature);
    setVBody(payload);
    setResult(null);
    verifierRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  const verify = async () => {
    setResult(await verifyPlaygroundSignature(vBody, vSig, vSecret));
  };

  return (
    <div className="space-y-4">
      <p className="px-3 py-2.5 rounded-xl bg-[#ECFDF5] border border-[#A7F3D0] text-[13px] font-medium text-[#065F46]" data-privacy-note>
        Runs 100% locally in your browser — your test secret never leaves this page.
      </p>

      <section className={cardCls} aria-labelledby="wh-gen-title">
        <h2 id="wh-gen-title" className="text-[17px] font-semibold text-[#0F172A]">Sample payload generator</h2>
        <div>
          <label htmlFor="wh-event" className={labelCls}>Event type</label>
          <select id="wh-event" className={inputCls} value={event} onChange={(e) => setEvent(e.target.value as PlaygroundWebhookEvent)}>
            {PLAYGROUND_WEBHOOK_EVENTS.map((ev) => <option key={ev.value} value={ev.value}>{ev.label}</option>)}
          </select>
          <p className="mt-1 text-[12px] text-[#475569]">Live PegPay deliveries use <code>charge.completed</code>, <code>charge.failed</code> and <code>charge.refunded</code>; the <code>payment.*</code> samples use the same payload schema.</p>
        </div>
        <div>
          <label htmlFor="wh-gen-secret" className={labelCls}>Test webhook secret</label>
          <input id="wh-gen-secret" className={inputCls} value={genSecret} placeholder="whsec_test_pegpay_demo_secret" onChange={(e) => setGenSecret(e.target.value)} autoComplete="off" spellCheck={false} />
        </div>
        <button type="button" onClick={() => void generate()} className={primaryBtn} data-generate>Generate Signed Payload</button>
        {payload && (
          <div className="space-y-3">
            <div>
              <p className={labelCls}>Raw JSON body</p>
              <pre data-generated-payload className="m-0 p-3 rounded-xl bg-[#0F172A] text-[#E2E8F0] text-[12.5px] leading-relaxed whitespace-pre-wrap break-words">{payload}</pre>
            </div>
            <button type="button" onClick={() => void copy('payload', payload)} className={secondaryBtn}>{copied === 'payload' ? 'Copied' : 'Copy Payload'}</button>
            <div>
              <p className={labelCls}>{WEBHOOK_SIGNATURE_HEADER} header</p>
              <pre data-generated-signature className="m-0 p-3 rounded-xl bg-[#0F172A] text-[#E2E8F0] text-[12.5px] leading-relaxed break-all whitespace-pre-wrap">{signature}</pre>
            </div>
            <button type="button" onClick={() => void copy('sig', signature)} className={secondaryBtn}>{copied === 'sig' ? 'Copied' : 'Copy Signature'}</button>
            <button type="button" onClick={() => void copy('curl', buildWebhookCurlCommand({ signature, body: payload }))} className={secondaryBtn} data-copy-curl>{copied === 'curl' ? 'Copied' : 'Copy curl command'}</button>
            <button type="button" onClick={sendToVerifier} className={primaryBtn} data-send-verifier>Send to Verifier</button>
          </div>
        )}
      </section>

      <section ref={verifierRef} className={cardCls} aria-labelledby="wh-verify-title">
        <h2 id="wh-verify-title" className="text-[17px] font-semibold text-[#0F172A]">HMAC signature verifier</h2>
        <p className="text-[13px] text-[#475569]">Recomputes HMAC-SHA256 over <code>t + "." + raw body</code> and compares in constant time, exactly like PegPay's server-side verifier. Legacy <code>sha256=</code> headers are supported too.</p>
        <div>
          <label htmlFor="wh-v-secret" className={labelCls}>Webhook Secret</label>
          <input id="wh-v-secret" className={inputCls} value={vSecret} placeholder="whsec_..." onChange={(e) => setVSecret(e.target.value)} autoComplete="off" spellCheck={false} />
        </div>
        <div>
          <label htmlFor="wh-v-sig" className={labelCls}>Signature Header</label>
          <input id="wh-v-sig" className={inputCls} value={vSig} placeholder="t=1766700000,v1=…" onChange={(e) => setVSig(e.target.value)} autoComplete="off" spellCheck={false} />
        </div>
        <div>
          <label htmlFor="wh-v-body" className={labelCls}>Raw JSON Body</label>
          <textarea id="wh-v-body" className={inputCls + ' min-h-[180px] py-2 font-mono text-[13px]'} value={vBody} placeholder='{"event":"payment.completed", ...}' onChange={(e) => setVBody(e.target.value)} spellCheck={false} data-verify-body />
        </div>
        <button type="button" onClick={() => void verify()} className={primaryBtn} data-verify>Verify Signature</button>
        {result && (
          <div
            role={result.valid ? 'status' : 'alert'}
            data-verify-result={result.valid ? 'valid' : 'invalid'}
            className={'px-3 py-3 rounded-xl border text-[14px] ' + (result.valid ? 'bg-[#ECFDF5] border-[#6EE7B7] text-[#065F46]' : 'bg-[#FEF2F2] border-[#FCA5A5] text-[#991B1B]')}
          >
            <p className="font-bold">{result.valid ? 'Valid signature' : 'Signature mismatch'}</p>
            {result.valid ? (
              <p className="mt-1">{result.format === 'legacy' ? 'Legacy sha256= HMAC matches the raw body.' : 'HMAC-SHA256 matches and t is within the ±5 minute replay window.'}</p>
            ) : (
              <>
                <p className="mt-1 font-medium">{result.reason}</p>
                {result.hint && <p className="mt-1">{result.hint}</p>}
              </>
            )}
          </div>
        )}
      </section>
    </div>
  );
};

type PlaygroundTab = 'checkout' | 'webhooks';
const PG_TABS: Array<{ key: PlaygroundTab; label: string }> = [
  { key: 'checkout', label: 'Checkout QR' },
  { key: 'webhooks', label: 'Webhook Verifier' },
];

export const PlaygroundPage: React.FC = () => {
  const [tab, setTab] = useState<PlaygroundTab>(() => (typeof window !== 'undefined' && window.location.hash === '#webhooks' ? 'webhooks' : 'checkout'));
  const onKey = (e: React.KeyboardEvent<HTMLButtonElement>, idx: number) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    e.preventDefault();
    const next = (idx + (e.key === 'ArrowRight' ? 1 : PG_TABS.length - 1)) % PG_TABS.length;
    setTab(PG_TABS[next]!.key);
    document.getElementById('pg-tab-' + PG_TABS[next]!.key)?.focus();
  };
  return (
    <div className="min-h-screen bg-[#F8FAFC] flex flex-col">
      <div className="w-full max-w-[430px] lg:max-w-[720px] mx-auto px-4 safe-bottom flex-1 flex flex-col">
        <header className="sticky top-0 z-30 -mx-4 px-4 safe-top flex items-center justify-between min-h-[56px] bg-[#F8FAFC]/95 backdrop-blur border-b border-[#E2E8F0]">
          <a href="/" aria-current={ariaCurrentPage('/')} className="inline-flex items-center gap-2 min-h-[44px] text-[17px] font-bold text-[#0F172A]">
            <PiMarkIcon className="w-8 h-8" /> PegPay
          </a>
          <a href="/playground" aria-current="page" className="inline-flex items-center min-h-[44px] px-2 text-[14px] font-semibold text-[#0F6B70]">Playground</a>
        </header>
        <main id="main" tabIndex={-1} className="focus:outline-none flex-1 pt-4 pb-6 space-y-4">
          <div>
            <h1 className="text-[26px] leading-tight font-bold tracking-tight text-[#0F172A]">PegPay Playground</h1>
            <p className="mt-2 text-[15px] text-[#475569] leading-relaxed">Build a live Pi checkout link and printable POS QR, copy a Drop-in SDK embed, and test webhook signatures — no sign-in required.</p>
          </div>
          <div role="tablist" aria-label="Playground tools" className="flex gap-1 p-1 rounded-xl bg-[#F1F5F9]">
            {PG_TABS.map((t, i) => (
              <button
                key={t.key}
                id={'pg-tab-' + t.key}
                type="button"
                role="tab"
                aria-selected={tab === t.key}
                aria-controls={'pg-panel-' + t.key}
                tabIndex={tab === t.key ? 0 : -1}
                onClick={() => setTab(t.key)}
                onKeyDown={(e) => onKey(e, i)}
                className={'flex-1 min-h-[44px] px-2 rounded-lg text-[14px] font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0F6B70] ' + (tab === t.key ? 'bg-white text-[#0F172A] shadow-sm' : 'text-[#475569]')}
              >
                {t.label}
              </button>
            ))}
          </div>
          <div role="tabpanel" id={'pg-panel-' + tab} aria-labelledby={'pg-tab-' + tab}>
            {tab === 'checkout' ? <CheckoutPlayground /> : <WebhookPlayground />}
          </div>
        </main>
        <SiteFooter />
      </div>
    </div>
  );
};
