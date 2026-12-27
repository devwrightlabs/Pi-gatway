import React, { useEffect, useState, useCallback } from 'react';
import {
  listCheckoutLinks,
  createCheckoutLink,
  deleteCheckoutLink,
  getQuotePreview,
  getPrice,
  type CheckoutLink,
  type QuotePreviewResult,
  type PriceResult,
} from '../api';
import { EmptyState, ErrorState, FieldError, LoadingSkeleton } from './States';
import { BottomSheet, ConfirmSheet } from './BottomSheet';
import { BagIcon, ChevronRightIcon, CopyIcon, QrIcon, ShareIcon } from './Icons';
import { QrCodeSvg } from './QrCode';
import { reconcilePiDisplay, NETWORK_FEE_NOTE } from '../utils/piDisplay';
import { RequestMessageButton } from './RequestMessageButton';
import { ceilMicroPi } from '../utils/playgroundLinks';
import type { TopUpLinkPrefill } from './LedgerTab';
import { MerchantPageSheet } from './MerchantPageSheet';
import { unpaidLinks, buildFollowUpMessage } from '../utils/unpaidNudge';

function fmtPi(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  return n >= 100 ? n.toFixed(2) : n >= 1 ? n.toFixed(4).replace(/\.?0+$/, '') : n.toFixed(6).replace(/\.?0+$/, '');
}

const LINK_TEMPLATES: Array<{ label: string; title: string; pi: string }> = [
  { label: 'Product Checkout', title: 'Product checkout', pi: '10' },
  { label: 'Tip Jar', title: 'Tip jar', pi: '1' },
  { label: 'Service Deposit', title: 'Service deposit', pi: '5' },
  { label: 'Event Pass', title: 'Event pass', pi: '3' },
];

function linkPaymentStatus(link: CheckoutLink): { label: string; cls: string } | null {
  const st = link.paymentStatus;
  if (!st || st === 'none') return (link.paidCount ?? 0) > 0 ? { label: 'Paid', cls: 'bg-[var(--pp-status-paid-bg)] text-[#047857]' } : null;
  if ((link.paidCount ?? 0) > 0 && st !== 'completed') return { label: `Paid · ${link.paidCount}`, cls: 'bg-[var(--pp-status-paid-bg)] text-[#047857]' };
  if (st === 'completed') return { label: 'Paid', cls: 'bg-[var(--pp-status-paid-bg)] text-[#047857]' };
  if (st === 'pending' || st === 'approved') return { label: 'Pending', cls: 'bg-[var(--pp-status-pending-bg)] text-[var(--pp-status-pending-ink)]' };
  if (st === 'expired') return { label: 'Expired', cls: 'bg-[#F1F5F9] text-[var(--pp-ink-secondary)]' };
  if (st === 'failed' || st === 'rejected') return { label: 'Failed', cls: 'bg-[#FEE2E2] text-[var(--pp-status-failed-ink)]' };
  return null;
}

export const CheckoutTab: React.FC<{
  mode: 'test' | 'live';
  merchantName: string;
  onToast: (msg: string) => void;
  autoOpenCreate?: boolean;
  onConsumedAutoOpen?: () => void;
  onOpenEmbed?: (slug: string) => void;
  topUpPrefill?: TopUpLinkPrefill | null;
  onConsumedTopUpPrefill?: () => void;
}> = ({ mode, merchantName, onToast, autoOpenCreate = false, onConsumedAutoOpen, onOpenEmbed, topUpPrefill = null, onConsumedTopUpPrefill }) => {
  const [links, setLinks] = useState<CheckoutLink[]>([]);
  const [price, setPrice] = useState<PriceResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Slide-up sheets
  const [createOpen, setCreateOpen] = useState(false);
  const [shareLink, setShareLink] = useState<CheckoutLink | null>(null);
  const [detailLink, setDetailLink] = useState<CheckoutLink | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<CheckoutLink | null>(null);
  const [merchantPageOpen, setMerchantPageOpen] = useState(false);
  const [copiedNudgeId, setCopiedNudgeId] = useState<string | null>(null);
  const waiting = unpaidLinks(links);
  const [deleting, setDeleting] = useState(false);

  // Create Link form (NO prefilled 12.50 price; accent color tucked under More options)
  const [title, setTitle] = useState('');
  const [usdAmount, setUsdAmount] = useState('');
  const [duplicating, setDuplicating] = useState(false);
  const [moreOptionsOpen, setMoreOptionsOpen] = useState(false);
  const [displayName, setDisplayName] = useState(merchantName);
  const [brandColor, setBrandColor] = useState('#0F6B70');
  const [saving, setSaving] = useState(false);
  const [formErrors, setFormErrors] = useState<{ title?: string; usd?: string; form?: string }>({});

  // Server-computed integer stroops preview (ZERO client-side float math)
  const [preview, setPreview] = useState<QuotePreviewResult | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [res, p] = await Promise.all([listCheckoutLinks(mode), getPrice().catch(() => null)]);
      setLinks(res.checkoutLinks);
      setPrice(p);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Unable to load payment links.');
    } finally {
      setLoading(false);
    }
  }, [mode]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const refreshQuiet = async () => {
      if (document.visibilityState !== 'visible') return;
      try {
        const res = await listCheckoutLinks(mode);
        setLinks(res.checkoutLinks);
      } catch {
        // silent background refresh
      }
    };
    const interval = window.setInterval(() => { void refreshQuiet(); }, 15_000);
    const onVis = () => { if (document.visibilityState === 'visible') void refreshQuiet(); };
    const onFocus = () => { void refreshQuiet(); };
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('focus', onFocus);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('focus', onFocus);
    };
  }, [mode]);

  useEffect(() => {
    if (autoOpenCreate) {
      setCreateOpen(true);
      onConsumedAutoOpen?.();
    }
  }, [autoOpenCreate, onConsumedAutoOpen]);

  useEffect(() => {
    if (topUpPrefill) {
      setTitle(topUpPrefill.title);
      setUsdAmount(topUpPrefill.piAmount);
      setCreateOpen(true);
      onConsumedTopUpPrefill?.();
    }
  }, [topUpPrefill, onConsumedTopUpPrefill]);

  const estimateLinkPi = (usd: number): number => {
    const rate = price?.piUsdRate ?? price?.priceUsd ?? null;
    if (!rate || !Number.isFinite(rate) || rate <= 0) return 0;
    return ceilMicroPi(usd, rate, 0.02);
  };

  // Fetch server-computed integer stroops quote preview whenever USD amount changes
  useEffect(() => {
    const enteredPi = Number(usdAmount.trim());
    const rate = price?.piUsdRate ?? price?.priceUsd ?? null;
    const parsed = rate && rate > 0 ? (enteredPi * rate) / 1.02 : NaN;
    if (!usdAmount.trim() || !isFinite(enteredPi) || enteredPi <= 0 || !isFinite(parsed) || parsed <= 0) {
      setPreview(null);
      setPreviewError(null);
      return;
    }
    let cancelled = false;
    setPreviewLoading(true);
    setPreviewError(null);
    const timer = setTimeout(() => {
      getQuotePreview(parsed)
        .then((res) => {
          if (!cancelled) setPreview(res);
        })
        .catch((err) => {
          if (!cancelled) {
            setPreview(null);
            setPreviewError(err instanceof Error ? err.message : 'Live rate temporarily unavailable');
          }
        })
        .finally(() => {
          if (!cancelled) setPreviewLoading(false);
        });
    }, 220);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [usdAmount, price]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    const enteredPi = Number(usdAmount.trim());
    const rate = price?.piUsdRate ?? price?.priceUsd ?? null;
    const usd = rate && rate > 0 ? (enteredPi * rate) / 1.02 : NaN;
    const errs: { title?: string; usd?: string } = {};
    if (!title.trim()) errs.title = 'Enter what you are selling.';
    if (!usdAmount.trim() || !isFinite(enteredPi) || enteredPi <= 0) errs.usd = 'Enter a Pi amount greater than 0.';
    else if (!isFinite(usd) || usd <= 0) errs.usd = 'Live Pi rate is unavailable. Try again in a moment.';
    setFormErrors(errs);
    if (errs.title || errs.usd) return;
    setSaving(true);
    try {
      const created = await createCheckoutLink({
        title: title.trim(),
        displayName: displayName.trim() || merchantName,
        brandColor,
        usdAmount: usd,
        mode,
      });
      setTitle('');
      setUsdAmount('');
      setMoreOptionsOpen(false);
      setPreview(null);
      setCreateOpen(false);
      setShareLink(created.checkoutLink);
      onToast('Link created');
      await load();
    } catch (err) {
      setFormErrors({ form: err instanceof Error ? err.message : 'Could not create link' });
    } finally {
      setSaving(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!confirmDelete) return;
    setDeleting(true);
    try {
      await deleteCheckoutLink(confirmDelete.id);
      setConfirmDelete(null);
      setDetailLink(null);
      onToast('Link deleted');
      await load();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not delete link');
    } finally {
      setDeleting(false);
    }
  };

  const origin = typeof window !== 'undefined' ? window.location.origin : 'https://pi-gateway-app.pages.dev';
  const linkUrl = (slug: string) => `${origin}/pay/${slug}`;

  const copyText = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      onToast(label);
    } catch {
      onToast('Copy not supported in this browser');
    }
  };

  const nativeShare = async (link: CheckoutLink) => {
    const url = linkUrl(link.slug);
    try {
      if (navigator.share) {
        await navigator.share({ title: link.title, text: `Pay ${fmtPi(estimateLinkPi(link.usd_amount))} Pi for ${link.title}`, url });
        onToast('Link shared');
        return;
      }
      await copyText(url, 'Link copied');
    } catch {
      // User cancelled share sheet
    }
  };

  return (
    <div className="space-y-4">
      <div className="px-0.5">
        <h1 className="text-[20px] font-semibold text-[var(--pp-ink-primary)]">Payment links</h1>
        <p className="text-[13px] text-[var(--pp-ink-muted)] mt-0.5">
          Share a link or QR code to get paid in Pi.
        </p>
      </div>

      <section aria-label="Quick link templates" data-link-templates className="space-y-2">
        <h2 className="text-[14px] font-semibold text-[var(--pp-ink-secondary)] px-0.5">Quick link templates</h2>
        <div className="grid grid-cols-2 gap-2">
          {LINK_TEMPLATES.map((tpl) => (
            <button
              key={tpl.label}
              type="button"
              onClick={() => {
                setTitle(tpl.title);
                setUsdAmount(tpl.pi);
                setFormErrors({});
                setCreateOpen(true);
              }}
              className="min-h-[56px] rounded-2xl bg-[var(--pp-bg-warm)] border border-[var(--pp-bg-warm-border)] px-3 py-2 text-left hover:border-[var(--pp-accent-teal)] transition"
            >
              <span className="block text-[14px] font-semibold text-[var(--pp-ink-primary)]">{tpl.label}</span>
              <span className="block text-[12px] text-[var(--pp-ink-secondary)] tabular-nums">{tpl.pi} Pi starter</span>
            </button>
          ))}
        </div>
      </section>

      {!loading && !error && waiting.length > 0 && (
        <section aria-labelledby="unpaid-nudge-title" data-unpaid-nudge className="rounded-2xl bg-white border border-[var(--pp-border-hairline)] p-4 space-y-3">
          <div>
            <h2 id="unpaid-nudge-title" className="text-[15px] font-semibold text-[var(--pp-ink-primary)]">
              Waiting on payment? {waiting.length} link{waiting.length === 1 ? '' : 's'} not paid yet
            </h2>
            <p className="text-[13px] text-[var(--pp-ink-secondary)] mt-0.5">
              Oldest first. Copy a friendly Pi-only reminder and send it to your customer.
            </p>
          </div>
          <ul className="divide-y divide-[var(--pp-border-inset)]">
            {waiting.slice(0, 5).map((link) => (
              <li key={link.id} className="py-2 flex items-center gap-3">
                <div className="min-w-0 flex-1">
                  <p className="text-[14px] font-semibold text-[var(--pp-ink-primary)] truncate">{link.title}</p>
                  <p className="text-[12px] text-[var(--pp-ink-muted)] tabular-nums">
                    {fmtPi(estimateLinkPi(link.usd_amount))} Pi · {link.daysWaiting === 0 ? 'created today' : 'waiting ' + link.daysWaiting + ' day' + (link.daysWaiting === 1 ? '' : 's')}
                  </p>
                </div>
                <button
                  type="button"
                  data-copy-follow-up={link.id}
                  onClick={() => {
                    const msg = buildFollowUpMessage({
                      title: link.title,
                      piAmount: fmtPi(estimateLinkPi(link.usd_amount)),
                      url: linkUrl(link.slug),
                      merchantName,
                    });
                    void navigator.clipboard?.writeText(msg).then(
                      () => {
                        setCopiedNudgeId(link.id);
                        onToast('Follow-up reminder copied');
                      },
                      () => onToast('Copy failed. Open the link and share it instead.'),
                    );
                  }}
                  className="shrink-0 min-h-[44px] min-w-[44px] px-3 rounded-xl border border-[var(--pp-accent-teal)] text-[13px] font-semibold text-[var(--pp-accent-teal)]"
                >
                  {copiedNudgeId === link.id ? 'Copied' : 'Copy reminder'}
                </button>
              </li>
            ))}
          </ul>
          {waiting.length > 5 && (
            <p className="text-[12px] text-[var(--pp-ink-muted)]">Showing the 5 oldest. {waiting.length - 5} more unpaid link{waiting.length - 5 === 1 ? '' : 's'} below.</p>
          )}
        </section>
      )}

      {loading ? (
        <LoadingSkeleton variant="list" />
      ) : error ? (
        <ErrorState title="Could not load payment links" message={error} onRetry={load} />
      ) : links.length === 0 ? (
        <EmptyState
          icon={<BagIcon className="w-6 h-6" />}
          title="No payment links yet"
          description="Create a hosted checkout link in seconds and share it anywhere."
          actionLabel="Create payment link"
          onAction={() => setCreateOpen(true)}
        />
      ) : (
        <section className="bg-white border border-[var(--pp-border-hairline)] rounded-2xl divide-y divide-[var(--pp-border-inset)] overflow-hidden">
          {links.map((link) => (
            <button
              key={link.id}
              type="button"
              onClick={() => setDetailLink(link)}
              className="w-full min-h-[64px] px-4 py-3 flex items-center justify-between gap-3 text-left hover:bg-[#F8FAFC] transition"
            >
              <div className="min-w-0">
                <p className="text-[15px] font-semibold text-[var(--pp-ink-primary)] truncate">{link.title}</p>
                <p className="text-[13px] text-[var(--pp-ink-muted)] tabular-nums mt-0.5">
                  {fmtPi(estimateLinkPi(link.usd_amount))} Pi · {link.mode === 'test' ? 'Test' : 'Live'}
                </p>
                {(() => {
                  const ps = linkPaymentStatus(link);
                  return ps ? (
                    <span className={`inline-block mt-1 px-2 py-0.5 rounded-full text-[12px] font-semibold ${ps.cls}`} data-link-status={ps.label}>
                      {ps.label}
                    </span>
                  ) : null;
                })()}
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <span className="px-2.5 py-1 rounded-full bg-[var(--pp-bg-warm)] text-[12px] font-semibold text-[var(--pp-accent-teal)]">
                  Share
                </span>
                <ChevronRightIcon className="w-4 h-4 text-[var(--pp-ink-muted)]" />
              </div>
            </button>
          ))}
        </section>
      )}

      {links.length > 0 && !loading && !error && (
        <button
          type="button"
          data-open-merchant-page
          onClick={() => setMerchantPageOpen(true)}
          className="w-full min-h-[52px] px-4 py-3 rounded-2xl bg-[var(--pp-bg-warm)] border border-[var(--pp-bg-warm-border)] text-left hover:border-[var(--pp-accent-teal)] transition"
        >
          <span className="block text-[15px] font-semibold text-[var(--pp-ink-primary)]">Download merchant pay page</span>
          <span className="block text-[13px] text-[var(--pp-ink-secondary)] mt-0.5">
            One page with all your links, a counter QR, and a direct tip jar to your own Pi username.
          </span>
        </button>
      )}

      {/* Single Thumb-Zone Primary CTA */}
      <div className="pt-1">
        <button
          type="button"
          onClick={() => {
            setFormErrors({});
            setCreateOpen(true);
          }}
          className="w-full min-h-[52px] px-4 py-3.5 rounded-2xl bg-[var(--pp-accent-teal)] hover:bg-[var(--pp-accent-teal-hover)] text-white text-[16px] font-semibold shadow-sm transition"
        >
          Create payment link
        </button>
      </div>

      <MerchantPageSheet
        open={merchantPageOpen}
        onClose={() => setMerchantPageOpen(false)}
        links={links}
        merchantName={merchantName}
        origin={origin}
        piForLink={(link) => fmtPi(estimateLinkPi(link.usd_amount))}
        onToast={onToast}
      />

      {/* Create Link Slide-Up Sheet */}
      <BottomSheet
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        title="Create payment link"
        subtitle="Set the Pi amount. PegPay locks the live rate for 90 seconds while the customer pays."
      >
        <form onSubmit={handleCreate} className="space-y-4">
          {/* Proactive 1-Tap Quick-Start Chips (keeps inputs empty-first until tapped) */}
          <div className="flex flex-wrap gap-2" aria-label="Quick start presets">
            {links[0] && (
              <button
                type="button"
                onClick={() => {
                  setTitle(links[0].title);
                  setUsdAmount(fmtPi(estimateLinkPi(links[0].usd_amount)));
                  setFormErrors({});
                }}
                className="min-h-[44px] px-3 rounded-xl bg-[var(--pp-bg-warm)] border border-[var(--pp-bg-warm-border)] text-[13px] font-semibold text-[var(--pp-ink-primary)] hover:border-[var(--pp-accent-teal)] transition"
              >
                Repeat: {links[0].title.slice(0, 18)}
              </button>
            )}
            {[1, 5, 10, 25].map((preset) => (
              <button
                key={preset}
                type="button"
                onClick={() => {
                  if (!title.trim()) setTitle(`Quick ${preset} Pi payment`);
                  setUsdAmount(String(preset));
                  setFormErrors({});
                }}
                className="min-h-[44px] min-w-[48px] px-3.5 rounded-xl bg-white border border-[#CBD5E1] text-[13px] font-semibold text-[var(--pp-accent-teal)] hover:border-[var(--pp-accent-teal)] tabular-nums transition"
              >
                {preset} Pi
              </button>
            ))}
          </div>
          <label className="block">
            <span className="text-[13px] font-semibold text-[var(--pp-ink-primary)]">What are you selling?</span>
            <input
              type="text"
              value={title}
              onChange={(e) => {
                setTitle(e.target.value);
                setFormErrors((prev) => ({ ...prev, title: undefined }));
              }}
              placeholder="e.g. Espresso beans, consultation"
              className="mt-1.5 w-full min-h-[48px] px-3.5 rounded-xl border border-[#CBD5E1] text-[15px] bg-white"
            />
            <FieldError message={formErrors.title} />
          </label>

          <label className="block">
            <span className="text-[13px] font-semibold text-[var(--pp-ink-primary)]">Amount (Pi)</span>
            <div className="mt-1.5 relative">
              <span className="absolute left-3.5 top-1/2 -translate-y-1/2 text-[15px] font-semibold text-[var(--pp-ink-muted)]">
                Pi
              </span>
              <input
                type="number"
                inputMode="decimal"
                step="0.01"
                min="0.01"
                value={usdAmount}
                onChange={(e) => {
                  setUsdAmount(e.target.value);
                  setFormErrors((prev) => ({ ...prev, usd: undefined }));
                }}
                placeholder="0.00"
                className="w-full min-h-[52px] pl-10 pr-3.5 rounded-xl border border-[#CBD5E1] text-[20px] font-bold text-[var(--pp-ink-primary)] bg-white tabular-nums"
              />
            </div>
            <FieldError message={formErrors.usd} />
          </label>

          {/* Server-Computed Integer Stroops Live Preview (Zero Client Float Math) */}
          {previewLoading && (
            <div className="rounded-2xl bg-[var(--pp-bg-warm)] border border-[var(--pp-bg-warm-border)] p-4 space-y-2">
              <div className="h-4 w-36 rounded skeleton-block" />
              <div className="h-6 w-48 rounded skeleton-block" />
            </div>
          )}

          {!previewLoading && preview && (
            <div className="rounded-2xl bg-[var(--pp-bg-warm)] border border-[var(--pp-bg-warm-border)] p-4 space-y-2">
              <div className="flex items-baseline justify-between gap-2">
                <span className="text-[13px] font-semibold text-[var(--pp-ink-secondary)]">Customer pays</span>
                <span className="text-[20px] font-bold text-[var(--pp-ink-primary)] tabular-nums">
                  {reconcilePiDisplay(preview.basePi, preview.totalPi).total} Pi
                </span>
              </div>
              <div className="text-[13px] text-[var(--pp-ink-secondary)] space-y-1 pt-1 border-t border-[var(--pp-bg-warm-border)]">
                <div className="flex justify-between tabular-nums">
                  <span>Item price</span>
                  <span>{reconcilePiDisplay(preview.basePi, preview.totalPi).base} Pi</span>
                </div>
                <div className="flex justify-between tabular-nums">
                  <span>Price protection (2%)</span>
                  <span>+{reconcilePiDisplay(preview.basePi, preview.totalPi).protection} Pi</span>
                </div>
                <div className="flex justify-between gap-2 tabular-nums pt-1 border-t border-[var(--pp-bg-warm-border)] text-[12px]">
                  <span className="font-semibold text-[var(--pp-ink-primary)]">Total</span>
                  <span className="font-semibold text-[var(--pp-ink-primary)]">{reconcilePiDisplay(preview.basePi, preview.totalPi).total} Pi</span>
                </div>
              </div>
              <p className="text-[12px] text-[var(--pp-ink-muted)] tabular-nums">{NETWORK_FEE_NOTE}</p>
              <p className="text-[12px] text-[var(--pp-ink-muted)] tabular-nums pt-1">
                Live rate locked for 1:30 (90s) while paying
              </p>
            </div>
          )}

          {!previewLoading && previewError && (
            <p className="text-[12px] text-[var(--pp-status-pending-ink)]">{previewError}</p>
          )}

          {/* More options disclosure (Merchant display name + Accent color tucked away) */}
          <div className="border-t border-[var(--pp-border-inset)] pt-2">
            <button
              type="button"
              onClick={() => setMoreOptionsOpen((v) => !v)}
              className="min-h-[44px] w-full flex items-center justify-between text-[14px] font-medium text-[var(--pp-ink-secondary)]"
            >
              <span>More options</span>
              <span className="text-[13px] text-[var(--pp-accent-teal)] font-semibold">
                {moreOptionsOpen ? 'Hide' : 'Show'}
              </span>
            </button>
            {moreOptionsOpen && (
              <div className="space-y-3 pt-2">
                <label className="block">
                  <span className="text-[13px] font-medium text-[var(--pp-ink-secondary)]">Store display name</span>
                  <input
                    type="text"
                    value={displayName}
                    onChange={(e) => setDisplayName(e.target.value)}
                    className="mt-1 w-full min-h-[44px] px-3 rounded-xl border border-[#CBD5E1] text-[15px] bg-white"
                  />
                </label>
                <label className="block">
                  <span className="text-[13px] font-medium text-[var(--pp-ink-secondary)]">Accent color</span>
                  <div className="mt-1 flex items-center gap-3">
                    <input
                      type="color"
                      value={brandColor}
                      onChange={(e) => setBrandColor(e.target.value)}
                      className="h-[44px] w-14 rounded-xl border border-[#CBD5E1] bg-white p-1"
                    />
                    <span className="text-[13px] font-mono text-[var(--pp-ink-secondary)]">{brandColor}</span>
                  </div>
                </label>
              </div>
            )}
          </div>

          <FieldError message={formErrors.form} />

          <button
            type="submit"
            disabled={saving}
            className="w-full min-h-[52px] px-4 rounded-2xl bg-[var(--pp-accent-teal)] hover:bg-[var(--pp-accent-teal-hover)] disabled:opacity-60 text-white text-[16px] font-semibold transition"
          >
            {saving ? 'Creating link...' : 'Create link'}
          </button>
        </form>
      </BottomSheet>

      {/* Share Link Slide-Up Sheet (auto-opens after creation or from Detail) */}
      <BottomSheet
        open={!!shareLink}
        onClose={() => setShareLink(null)}
        title="Share payment link"
        subtitle={shareLink ? `${shareLink.title} · ${fmtPi(estimateLinkPi(shareLink.usd_amount))} Pi` : undefined}
      >
        {shareLink && (
          <div className="space-y-4">
            <div className="rounded-2xl bg-[var(--pp-bg-warm)] border border-[var(--pp-bg-warm-border)] p-4 flex flex-col items-center gap-3">
              <div className="bg-white p-3 rounded-2xl border border-[var(--pp-border-hairline)]">
                <QrCodeSvg value={linkUrl(shareLink.slug)} size={176} label={`QR code for ${shareLink.title}`} />
              </div>
              <p className="text-[13px] font-mono text-[var(--pp-ink-secondary)] break-all text-center">
                {linkUrl(shareLink.slug)}
              </p>
            </div>

            <div className="space-y-2">
              <button
                type="button"
                onClick={() => nativeShare(shareLink)}
                className="w-full min-h-[52px] px-4 rounded-2xl bg-[var(--pp-accent-teal)] hover:bg-[var(--pp-accent-teal-hover)] text-white text-[16px] font-semibold flex items-center justify-center gap-2"
              >
                <ShareIcon className="w-5 h-5" />
                <span>Share link</span>
              </button>
              <button
                type="button"
                onClick={() => copyText(linkUrl(shareLink.slug), 'Link copied')}
                className="w-full min-h-[48px] px-4 rounded-2xl bg-white border border-[var(--pp-border-hairline)] text-[var(--pp-ink-primary)] text-[15px] font-semibold flex items-center justify-center gap-2"
              >
                <CopyIcon className="w-4 h-4" />
                <span>Copy link</span>
              </button>
              <RequestMessageButton
                merchant={shareLink.display_name || merchantName}
                piAmount={estimateLinkPi(shareLink.usd_amount)}
                item={shareLink.title}
                url={linkUrl(shareLink.slug)}
                lockWindow="1:30"
              />
              <div className="grid grid-cols-2 gap-2 pt-1">
                <a
                  href={linkUrl(shareLink.slug)}
                  className="min-h-[44px] px-3 rounded-xl text-[14px] font-semibold text-[var(--pp-accent-teal)] flex items-center justify-center"
                >
                  Preview as customer
                </a>
                <button
                  type="button"
                  onClick={() => setShareLink(null)}
                  className="min-h-[44px] px-3 rounded-xl text-[14px] font-medium text-[var(--pp-ink-secondary)]"
                >
                  Done
                </button>
              </div>
            </div>
          </div>
        )}
      </BottomSheet>

      {/* Link Detail Slide-Up Sheet */}
      <BottomSheet
        open={!!detailLink}
        onClose={() => setDetailLink(null)}
        title={detailLink?.title || 'Payment link'}
        subtitle={detailLink ? `${fmtPi(estimateLinkPi(detailLink.usd_amount))} Pi · ${detailLink.mode === 'test' ? 'Test' : 'Live'}` : undefined}
      >
        {detailLink && (
          <div className="space-y-2">
            <button
              type="button"
              onClick={() => {
                const l = detailLink;
                setDetailLink(null);
                setShareLink(l);
              }}
              className="w-full min-h-[52px] px-4 rounded-2xl bg-[var(--pp-accent-teal)] text-white text-[15px] font-semibold flex items-center justify-center gap-2"
            >
              <QrIcon className="w-5 h-5" />
              <span>Share &amp; QR code</span>
            </button>
            <button
              type="button"
              disabled={duplicating}
              onClick={async () => {
                setDuplicating(true);
                try {
                  const created = await createCheckoutLink({
                    title: `${detailLink.title} copy`.slice(0, 80),
                    displayName: detailLink.display_name || merchantName,
                    brandColor: detailLink.brand_color || '#0F6B70',
                    usdAmount: detailLink.usd_amount,
                    mode,
                  });
                  setDetailLink(null);
                  setShareLink(created.checkoutLink);
                  onToast('Link duplicated');
                  await load();
                } catch (err) {
                  onToast(err instanceof Error ? err.message : 'Could not duplicate link');
                } finally {
                  setDuplicating(false);
                }
              }}
              className="w-full min-h-[48px] px-4 rounded-xl bg-white border border-[var(--pp-border-hairline)] text-[var(--pp-ink-primary)] text-[15px] font-semibold disabled:opacity-60"
            >
              {duplicating ? 'Duplicating…' : 'Duplicate link'}
            </button>
            <button
              type="button"
              onClick={() => copyText(linkUrl(detailLink.slug), 'Link copied')}
              className="w-full min-h-[48px] px-4 rounded-xl bg-white border border-[var(--pp-border-hairline)] text-[var(--pp-ink-primary)] text-[15px] font-semibold flex items-center justify-center gap-2"
            >
              <CopyIcon className="w-4 h-4" />
              <span>Copy link</span>
            </button>
            <RequestMessageButton
              merchant={detailLink.display_name || merchantName}
              piAmount={estimateLinkPi(detailLink.usd_amount)}
              item={detailLink.title}
              url={linkUrl(detailLink.slug)}
              lockWindow="1:30"
            />
            <a
              href={linkUrl(detailLink.slug)}
              className="w-full min-h-[48px] px-4 rounded-xl bg-white border border-[var(--pp-border-hairline)] text-[var(--pp-ink-primary)] text-[15px] font-semibold flex items-center justify-center"
            >
              Preview as customer
            </a>
            {onOpenEmbed && (
              <button
                type="button"
                onClick={() => {
                  const slug = detailLink.slug;
                  setDetailLink(null);
                  onOpenEmbed(slug);
                }}
                className="w-full min-h-[44px] px-4 rounded-xl text-[14px] font-semibold text-[var(--pp-accent-teal)]"
              >
                Embed button on website
              </button>
            )}
            <button
              type="button"
              onClick={() => setConfirmDelete(detailLink)}
              className="w-full min-h-[44px] px-4 rounded-xl text-[14px] font-semibold text-[var(--pp-status-failed-ink)]"
            >
              Delete link
            </button>
          </div>
        )}
      </BottomSheet>

      {/* Delete Link Confirmation Sheet */}
      <ConfirmSheet
        open={!!confirmDelete}
        onClose={() => setConfirmDelete(null)}
        title="Delete payment link?"
        description={
          confirmDelete
            ? `Customers who open "${confirmDelete.title}" will no longer be able to pay through this link. Past receipts remain intact.`
            : ''
        }
        confirmLabel="Delete link"
        destructive
        busy={deleting}
        onConfirm={handleConfirmDelete}
      />
    </div>
  );
};
