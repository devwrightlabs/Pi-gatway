import React, { useEffect, useMemo, useState } from 'react';
import type { CheckoutLink } from '../api';
import { BottomSheet } from './BottomSheet';
import {
  buildMerchantPageHtml,
  checkTipUsername,
  merchantPageFilename,
  SEED_PHRASE_WARNING,
  TIP_JAR_CUSTODY_NOTE,
} from '../utils/merchantPage';

export interface MerchantPageSheetProps {
  open: boolean;
  onClose: () => void;
  links: CheckoutLink[];
  merchantName: string;
  defaultTipUsername?: string;
  origin: string;
  piForLink: (link: CheckoutLink) => string;
  onToast: (msg: string) => void;
}

const inputCls =
  'mt-1.5 w-full min-h-[48px] px-3.5 rounded-xl border border-[#CBD5E1] text-[15px] bg-white text-[var(--pp-ink-primary)]';

export const MerchantPageSheet: React.FC<MerchantPageSheetProps> = ({
  open,
  onClose,
  links,
  merchantName,
  defaultTipUsername = '',
  origin,
  piForLink,
  onToast,
}) => {
  const [name, setName] = useState(merchantName);
  const [headline, setHeadline] = useState('');
  const [tipUsername, setTipUsername] = useState(defaultTipUsername);
  const [tipTouched, setTipTouched] = useState(false);
  useEffect(() => {
    if (!tipTouched && defaultTipUsername) {
      setTipUsername(defaultTipUsername);
    }
  }, [defaultTipUsername, tipTouched]);
  const [tipNote, setTipNote] = useState('');
  const [excluded, setExcluded] = useState<Record<string, boolean>>({});
  const [posId, setPosId] = useState<string>('');
  const [status, setStatus] = useState<'idle' | 'done' | 'error'>('idle');
  const [message, setMessage] = useState('');

  const active = links.filter((l) => l.active !== 0);
  const chosen = active.filter((l) => !excluded[l.id]);
  const urlFor = (l: CheckoutLink) => origin + '/pay/' + encodeURIComponent(l.slug);
  const posLink = chosen.find((l) => l.id === posId) ?? chosen[0] ?? null;
  const tipCheck = tipUsername.trim() ? checkTipUsername(tipUsername) : null;

  const html = useMemo(
    () =>
      buildMerchantPageHtml({
        merchantName: name.trim() || merchantName,
        headline: headline.trim() || undefined,
        links: chosen.map((l) => ({ title: l.title, url: urlFor(l), piAmount: piForLink(l), description: l.description })),
        posUrl: posLink ? urlFor(posLink) : undefined,
        tipUsername: tipCheck && tipCheck.ok ? tipCheck.username : undefined,
        tipNote,
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [name, headline, excluded, posId, tipUsername, tipNote, links, merchantName, origin],
  );

  const download = () => {
    try {
      const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = merchantPageFilename(name.trim() || merchantName);
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 2000);
      setStatus('done');
      setMessage('Merchant page downloaded. Open the file to preview it, then share or host it anywhere.');
      onToast('Merchant page downloaded');
    } catch {
      setStatus('error');
      setMessage('Could not download the page. Try again.');
    }
  };

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      title="Merchant pay page"
      subtitle="Tired of sending customers a different link every time? Download one page with all your links, a counter QR, and a direct tip jar."
    >
      <div className="space-y-4" data-merchant-page-sheet>
        {active.length === 0 ? (
          <p className="text-[14px] text-[var(--pp-ink-secondary)]" data-merchant-page-empty>
            Create a payment link first. Your page will list it here.
          </p>
        ) : (
          <fieldset className="space-y-1">
            <legend className="text-[13px] font-semibold text-[var(--pp-ink-primary)]">Links on the page</legend>
            {active.map((l) => (
              <label key={l.id} className="flex items-center gap-3 min-h-[44px] text-[14px]">
                <input
                  type="checkbox"
                  className="w-5 h-5"
                  checked={!excluded[l.id]}
                  onChange={() => setExcluded((prev) => ({ ...prev, [l.id]: !prev[l.id] }))}
                />
                <span className="flex-1 min-w-0 truncate">{l.title}</span>
                <span className="tabular-nums text-[13px] text-[var(--pp-ink-secondary)]">{piForLink(l)} Pi</span>
              </label>
            ))}
          </fieldset>
        )}

        <label className="block">
          <span className="text-[13px] font-semibold text-[var(--pp-ink-primary)]">Business name</span>
          <input className={inputCls} value={name} onChange={(e) => setName(e.target.value)} maxLength={60} />
        </label>
        <label className="block">
          <span className="text-[13px] font-semibold text-[var(--pp-ink-primary)]">Headline (optional)</span>
          <input
            className={inputCls}
            value={headline}
            onChange={(e) => setHeadline(e.target.value)}
            placeholder={'Pay ' + (name.trim() || merchantName) + ' in Pi'}
            maxLength={80}
          />
        </label>

        {chosen.length > 1 && (
          <label className="block">
            <span className="text-[13px] font-semibold text-[var(--pp-ink-primary)]">Counter POS QR opens</span>
            <select className={inputCls} value={posLink?.id ?? ''} onChange={(e) => setPosId(e.target.value)}>
              {chosen.map((l) => (
                <option key={l.id} value={l.id}>
                  {l.title}
                </option>
              ))}
            </select>
          </label>
        )}

        <label className="block">
          <span className="text-[13px] font-semibold text-[var(--pp-ink-primary)]">Your Pi username for direct tips (optional)</span>
          <input
            className={inputCls}
            value={tipUsername}
            onChange={(e) => { setTipTouched(true); setTipUsername(e.target.value); }}
            placeholder="@yourpiusername"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
          />
        </label>
        {tipCheck && !tipCheck.ok && (
          <p role="alert" className="text-[13px] font-semibold text-[#B91C1C]" data-tip-username-error>
            {tipCheck.reason}
          </p>
        )}
        <p className="text-[12px] leading-snug text-[var(--pp-ink-secondary)]">{TIP_JAR_CUSTODY_NOTE}</p>
        {tipCheck && tipCheck.ok && (
          <label className="block">
            <span className="text-[13px] font-semibold text-[var(--pp-ink-primary)]">Tip jar note (optional)</span>
            <input className={inputCls} value={tipNote} onChange={(e) => setTipNote(e.target.value)} maxLength={120} />
          </label>
        )}
        <p className="text-[12px] leading-snug text-[var(--pp-ink-secondary)]">{SEED_PHRASE_WARNING}</p>

        <details className="rounded-xl border border-[var(--pp-border-hairline)] bg-white">
          <summary className="min-h-[44px] flex items-center px-3 text-[14px] font-semibold cursor-pointer">Preview page</summary>
          <iframe
            title="Merchant page preview"
            sandbox=""
            srcDoc={html}
            className="w-full h-[420px] border-0 bg-white"
            data-merchant-page-preview
          />
        </details>

        {status !== 'idle' && (
          <p
            role="status"
            data-merchant-page-status={status}
            className={'text-[13px] font-semibold ' + (status === 'error' ? 'text-[#B91C1C]' : 'text-[#047857]')}
          >
            {message}
          </p>
        )}

        <button
          type="button"
          data-download-merchant-page
          onClick={download}
          disabled={chosen.length === 0 || Boolean(tipCheck && !tipCheck.ok)}
          className="w-full min-h-[52px] rounded-2xl bg-[var(--pp-accent-teal)] text-white text-[16px] font-semibold disabled:opacity-50"
        >
          Download merchant page
        </button>
      </div>
    </BottomSheet>
  );
};
