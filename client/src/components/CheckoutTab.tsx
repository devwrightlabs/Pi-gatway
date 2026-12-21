import React, { useEffect, useState, useCallback } from 'react';
import { listCheckoutLinks, createCheckoutLink, deleteCheckoutLink, getPrice, type CheckoutLink } from '../api';
import { EmptyState, ErrorState, FieldError, LoadingSkeleton } from './States';
import { BagIcon, CopyIcon, LinkIcon } from './Icons';
import { QrCodeSvg } from './QrCode';

export const CheckoutTab: React.FC<{
  mode: 'test' | 'live';
  merchantName: string;
  onToast: (msg: string) => void;
}> = ({ mode, merchantName, onToast }) => {
  const [subTab, setSubTab] = useState<'links' | 'embed'>('links');
  const [links, setLinks] = useState<CheckoutLink[]>([]);
  const [piRate, setPiRate] = useState<number>(0.055);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);

  // Builder form state
  const [title, setTitle] = useState('');
  const [usdAmount, setUsdAmount] = useState('12.50');
  const [displayName, setDisplayName] = useState(merchantName);
  const [brandColor, setBrandColor] = useState('#0F6B70');
  const [saving, setSaving] = useState(false);
  const [formErrors, setFormErrors] = useState<{ title?: string; usd?: string; form?: string }>({});
  const [expandedQrId, setExpandedQrId] = useState<string | null>(null);

  // Embed snippet state (Feature 2)
  const [selectedSlug, setSelectedSlug] = useState('');
  const [buttonLabel, setButtonLabel] = useState('Pay with Pi');

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [res, price] = await Promise.all([listCheckoutLinks(mode), getPrice().catch(() => null)]);
      setLinks(res.checkoutLinks);
      if (price?.piUsdRate) setPiRate(price.piUsdRate);
      if (res.checkoutLinks.length > 0 && !selectedSlug) {
        setSelectedSlug(res.checkoutLinks[0].slug);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Unable to load checkout links.');
    } finally {
      setLoading(false);
    }
  }, [mode, selectedSlug]);

  useEffect(() => {
    load();
  }, [load]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    const usd = parseFloat(usdAmount);
    const errs: { title?: string; usd?: string } = {};
    if (!title.trim()) errs.title = 'Enter an item or service name.';
    if (!usdAmount.trim() || !isFinite(usd) || usd <= 0) errs.usd = 'Enter a USD price greater than $0.';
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
      setShowForm(false);
      setSelectedSlug(created.checkoutLink.slug);
      onToast('Checkout link created');
      await load();
    } catch (err) {
      setFormErrors({ form: err instanceof Error ? err.message : 'Could not create link' });
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (id: string) => {
    try {
      await deleteCheckoutLink(id);
      onToast('Checkout link deleted');
      await load();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not delete link');
    }
  };

  const copyText = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      onToast(label);
    } catch {
      onToast('Copy not supported in this browser');
    }
  };

  const origin = typeof window !== 'undefined' ? window.location.origin : 'https://pi-gateway-app.pages.dev';
  const activeLink = links.find((l) => l.slug === selectedSlug) ?? links[0] ?? null;
  const embedSlug = activeLink?.slug ?? 'your-checkout-slug';
  const embedUrl = `${origin}/pay/${embedSlug}`;
  const embedSnippet = `<!-- PegPay Pay with Pi Button -->
<a href="${embedUrl}" data-pipeg-checkout="${embedSlug}" style="display:inline-flex;align-items:center;justify-content:center;min-height:44px;padding:12px 20px;border-radius:12px;background:${activeLink?.brand_color ?? '#0F6B70'};color:#FFFFFF;font:600 15px/1 -apple-system,BlinkMacSystemFont,sans-serif;text-decoration:none;">
  ${buttonLabel}
</a>
<script async src="${origin}/pipeg-embed.js"></script>`;

  const previewUsd = parseFloat(usdAmount) || 12.5;
  const previewPi = Math.ceil((previewUsd / piRate) * 1.02 * 100) / 100;

  return (
    <div className="space-y-4">
      {/* Sub-navigation: Hosted Links vs Embed Button */}
      <div className="grid grid-cols-2 gap-1 p-1 rounded-xl bg-[#E2E8F0]/70">
        <button
          type="button"
          onClick={() => setSubTab('links')}
          className={`min-h-[40px] rounded-lg text-[14px] font-semibold transition ${
            subTab === 'links' ? 'bg-white text-[#0F172A] shadow-sm' : 'text-[#475569]'
          }`}
        >
          Checkout links
        </button>
        <button
          type="button"
          onClick={() => setSubTab('embed')}
          className={`min-h-[40px] rounded-lg text-[14px] font-semibold transition ${
            subTab === 'embed' ? 'bg-white text-[#0F172A] shadow-sm' : 'text-[#475569]'
          }`}
        >
          Embed button
        </button>
      </div>

      {subTab === 'links' && (
        <>
          <div className="flex items-center justify-between gap-2">
            <div>
              <h2 className="text-[16px] font-semibold text-[#0F172A]">Hosted checkout links</h2>
              <p className="text-[13px] text-[#64748B]">Share a link or QR code—no backend needed.</p>
            </div>
            <button
              type="button"
              onClick={() => setShowForm((v) => !v)}
              className="min-h-[44px] px-3.5 rounded-xl bg-[#0F6B70] hover:bg-[#0D5C63] text-white text-[14px] font-semibold shrink-0"
            >
              {showForm ? 'Close' : 'New link'}
            </button>
          </div>

          {showForm && (
            <form onSubmit={handleCreate} noValidate className="bg-white border border-[#E2E8F0] rounded-2xl p-4 space-y-3">
              <label className="block">
                <span className="text-[12px] font-medium text-[#475569]">Item or service name</span>
                <input
                  type="text"
                  required
                  placeholder="Handwoven straw bag"
                  value={title}
                  aria-invalid={!!formErrors.title}
                  onChange={(e) => { setTitle(e.target.value); if (formErrors.title) setFormErrors((f) => ({ ...f, title: undefined })); }}
                  className={`mt-1 w-full min-h-[44px] px-3 rounded-xl border text-[14px] ${formErrors.title ? 'border-[#DC2626]' : 'border-[#CBD5E1]'}`}
                />
                <FieldError message={formErrors.title} />
              </label>

              <div className="grid grid-cols-2 gap-3">
                <label className="block">
                  <span className="text-[12px] font-medium text-[#475569]">Price (USD)</span>
                  <input
                    type="number"
                    step="0.01"
                    min="0.50"
                    required
                    value={usdAmount}
                    aria-invalid={!!formErrors.usd}
                    onChange={(e) => { setUsdAmount(e.target.value); if (formErrors.usd) setFormErrors((f) => ({ ...f, usd: undefined })); }}
                    className={`mt-1 w-full min-h-[44px] px-3 rounded-xl border text-[14px] ${formErrors.usd ? 'border-[#DC2626]' : 'border-[#CBD5E1]'}`}
                  />
                  <FieldError message={formErrors.usd} />
                </label>
                <label className="block">
                  <span className="text-[12px] font-medium text-[#475569]">Accent color</span>
                  <div className="mt-1 flex items-center gap-2 min-h-[44px] px-2.5 rounded-xl border border-[#CBD5E1]">
                    <input
                      type="color"
                      value={brandColor}
                      onChange={(e) => setBrandColor(e.target.value)}
                      className="w-7 h-7 rounded cursor-pointer border-0 bg-transparent"
                    />
                    <span className="text-[13px] font-mono text-[#475569]">{brandColor}</span>
                  </div>
                </label>
              </div>

              <label className="block">
                <span className="text-[12px] font-medium text-[#475569]">Merchant display name</span>
                <input
                  type="text"
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  className="mt-1 w-full min-h-[44px] px-3 rounded-xl border border-[#CBD5E1] text-[14px]"
                />
              </label>

              {/* Live High-Trust Checkout Card Preview */}
              <div className="rounded-2xl bg-[#F5EFE6] border border-[#E6DAC8] p-3.5 space-y-2">
                <p className="text-[11px] font-semibold text-[#64748B]">Customer checkout preview</p>
                <div className="flex items-center gap-2.5">
                  <div
                    className="w-9 h-9 rounded-lg flex items-center justify-center text-white shrink-0"
                    style={{ backgroundColor: brandColor }}
                  >
                    <BagIcon className="w-5 h-5" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="text-[14px] font-semibold text-[#0F172A] truncate">{title || 'Your item name'}</p>
                    <p className="text-[12px] text-[#475569] truncate">Sold by {displayName || merchantName}</p>
                  </div>
                  <p className="text-[15px] font-bold text-[#0F172A] shrink-0">{previewPi} Pi</p>
                </div>
                <p className="text-[12px] text-[#475569]">
                  Includes 2% quote buffer · Customer confirms in Pi Wallet
                </p>
              </div>

              <FieldError message={formErrors.form} />
              <button
                type="submit"
                disabled={saving}
                className="w-full min-h-[44px] px-4 py-3 rounded-xl bg-[#0F6B70] hover:bg-[#0D5C63] text-white text-[15px] font-semibold transition"
              >
                {saving ? 'Creating link...' : 'Create checkout link'}
              </button>
            </form>
          )}

          {loading && <LoadingSkeleton variant="list" />}
          {!loading && error && <ErrorState message={error} onRetry={load} />}
          {!loading && !error && links.length === 0 && !showForm && (
            <EmptyState
              icon={<LinkIcon className="w-6 h-6" />}
              title="No checkout links yet"
              description="Create a hosted Pi checkout page with custom branding and an instant QR code."
              actionLabel="Create checkout link"
              onAction={() => setShowForm(true)}
            />
          )}

          {!loading && !error && links.length > 0 && (
            <div className="space-y-3">
              {links.map((link) => {
                const fullUrl = `${origin}/pay/${link.slug}`;
                const isQrOpen = expandedQrId === link.id;
                return (
                  <article key={link.id} className="bg-white border border-[#E2E8F0] rounded-2xl p-4 space-y-3">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <p className="text-[15px] font-semibold text-[#0F172A] truncate">{link.title}</p>
                        <p className="text-[13px] text-[#475569] mt-0.5">
                          ${link.usd_amount.toFixed(2)} USD · /pay/{link.slug}
                        </p>
                      </div>
                      <span
                        className="w-3.5 h-3.5 rounded-full shrink-0 mt-1 border border-black/10"
                        style={{ backgroundColor: link.brand_color }}
                      />
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => copyText(fullUrl, 'Checkout link copied')}
                        className="min-h-[40px] px-3 rounded-xl bg-[#F5EFE6] text-[#0F6B70] text-[13px] font-semibold inline-flex items-center gap-1.5"
                      >
                        <CopyIcon className="w-3.5 h-3.5" />
                        Copy link
                      </button>
                      <button
                        type="button"
                        onClick={() => setExpandedQrId(isQrOpen ? null : link.id)}
                        className="min-h-[40px] px-3 rounded-xl bg-[#F1F5F9] text-[#0F172A] text-[13px] font-semibold"
                      >
                        {isQrOpen ? 'Hide QR' : 'Show QR'}
                      </button>
                      <a
                        href={`/pay/${link.slug}`}
                        className="min-h-[40px] px-3 leading-[40px] rounded-xl bg-[#F1F5F9] text-[#0F6B70] text-[13px] font-semibold"
                      >
                        Preview
                      </a>
                      <button
                        type="button"
                        onClick={() => handleDelete(link.id)}
                        className="min-h-[40px] px-2.5 text-[13px] font-medium text-[#B91C1C] ml-auto"
                      >
                        Delete
                      </button>
                    </div>

                    {isQrOpen && (
                      <div className="pt-2 border-t border-[#F1F5F9] flex flex-col items-center gap-2">
                        <QrCodeSvg value={fullUrl} size={168} label={`QR code for ${link.title}`} />
                        <p className="text-[12px] text-[#64748B] break-all text-center">{fullUrl}</p>
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )}
        </>
      )}

      {/* Feature 2: Embeddable "Pay with Pi" Button & Drop-In JS Snippet Generator */}
      {subTab === 'embed' && (
        <section className="bg-white border border-[#E2E8F0] rounded-2xl p-4 space-y-4">
          <div>
            <h2 className="text-[16px] font-semibold text-[#0F172A]">Embeddable Pay with Pi button</h2>
            <p className="text-[13px] text-[#64748B]">Drop this HTML + JS snippet onto any website or storefront.</p>
          </div>

          <div className="space-y-3">
            <label className="block">
              <span className="text-[12px] font-medium text-[#475569]">Checkout link</span>
              <select
                value={embedSlug}
                onChange={(e) => setSelectedSlug(e.target.value)}
                className="mt-1 w-full min-h-[44px] px-3 rounded-xl border border-[#CBD5E1] text-[14px] bg-white"
              >
                {links.length === 0 ? (
                  <option value="your-checkout-slug">Create a checkout link first</option>
                ) : (
                  links.map((l) => (
                    <option key={l.id} value={l.slug}>
                      {l.title} (${l.usd_amount.toFixed(2)})
                    </option>
                  ))
                )}
              </select>
            </label>

            <label className="block">
              <span className="text-[12px] font-medium text-[#475569]">Button label</span>
              <input
                type="text"
                value={buttonLabel}
                onChange={(e) => setButtonLabel(e.target.value)}
                className="mt-1 w-full min-h-[44px] px-3 rounded-xl border border-[#CBD5E1] text-[14px]"
              />
            </label>
          </div>

          {/* Live Button Preview */}
          <div className="rounded-xl bg-[#F5EFE6] border border-[#E6DAC8] p-4 flex flex-col items-center gap-2">
            <p className="text-[12px] text-[#64748B]">Live button preview</p>
            <a
              href={activeLink ? `/pay/${activeLink.slug}` : '#'}
              onClick={(e) => {
                if (!activeLink) e.preventDefault();
              }}
              className="inline-flex items-center justify-center min-h-[44px] px-5 py-2.5 rounded-xl text-white text-[15px] font-semibold"
              style={{ backgroundColor: activeLink?.brand_color ?? '#0F6B70' }}
            >
              {buttonLabel || 'Pay with Pi'}
            </a>
          </div>

          <pre className="p-3 rounded-xl bg-[#0F172A] text-[#E2E8F0] text-[12px] overflow-x-auto whitespace-pre-wrap break-all font-mono">
            {embedSnippet}
          </pre>

          <button
            type="button"
            onClick={() => copyText(embedSnippet, 'Embed snippet copied')}
            className="w-full min-h-[44px] px-4 py-3 rounded-xl bg-[#0F6B70] hover:bg-[#0D5C63] text-white text-[15px] font-semibold inline-flex items-center justify-center gap-2 transition"
          >
            <CopyIcon className="w-4 h-4" />
            Copy HTML &amp; JS snippet
          </button>
        </section>
      )}
    </div>
  );
};
