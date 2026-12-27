// PegPay merchant link-in-bio page (downloadable, self-contained HTML).
// Bundles the merchant's existing payment links, a POS QR for the counter, and a
// zero-custody direct Tip Jar card that shows ONLY the merchant's own Pi username.
// Tips never route through PegPay or any DevWright wallet. No scripts are emitted,
// and every piece of user content is HTML-escaped.

import { generateQrMatrix } from './qr';

export interface MerchantPageLink {
  title: string;
  url: string;
  piAmount: string;
  description?: string | null;
}

export interface MerchantPageInput {
  merchantName: string;
  headline?: string;
  links: MerchantPageLink[];
  /** Payment link URL encoded in the counter POS QR. Defaults to the first link. */
  posUrl?: string;
  /** Merchant's own Pi username for direct tips. */
  tipUsername?: string;
  tipNote?: string;
  generatedAt?: Date;
}

export const TIP_JAR_CUSTODY_NOTE =
  'Tips go straight to this Pi username in your own Pi Wallet. PegPay never receives, holds, or forwards tips.';

export const SEED_PHRASE_WARNING =
  'Never share your wallet seed phrase or passphrase. PegPay and this page will never ask for it.';

export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Only allow http(s) payment URLs; anything else (javascript:, data:) is dropped. */
export function safePaymentUrl(url: string): string | null {
  const raw = String(url ?? '').trim();
  if (!/^https?:\/\/[^\s"'<>]+$/i.test(raw)) return null;
  return raw;
}

/** Normalize a Pi username: strip a leading @, trim. Returns '' when empty. */
export function normalizePiUsername(input: string): string {
  return String(input ?? '').trim().replace(/^@+/, '').trim();
}

export type TipUsernameCheck =
  | { ok: true; username: string }
  | { ok: false; reason: string };

/**
 * Validate the tip recipient. Rejects anything that looks like a seed phrase
 * (many space-separated words) or a secret key, so a merchant can't paste a
 * wallet secret into a page they will share publicly.
 */
export function checkTipUsername(input: string): TipUsernameCheck {
  const username = normalizePiUsername(input);
  if (!username) return { ok: false, reason: 'Enter your Pi username to add a direct tip jar.' };
  const words = username.split(/\s+/).filter(Boolean);
  if (words.length >= 6) {
    return { ok: false, reason: 'That looks like a seed phrase. Never share it. Enter only your Pi username.' };
  }
  if (/^S[A-Z2-7]{55}$/.test(username)) {
    return { ok: false, reason: 'That looks like a secret key. Never share it. Enter only your Pi username.' };
  }
  if (words.length > 1) return { ok: false, reason: 'A Pi username has no spaces.' };
  if (!/^[A-Za-z0-9_.-]{2,40}$/.test(username)) {
    return { ok: false, reason: 'Use only letters, numbers, dots, dashes, or underscores.' };
  }
  return { ok: true, username };
}

/** Inline SVG QR (no external image, so the downloaded file works offline). */
export function qrSvgMarkup(text: string, label: string, size = 168): string {
  const matrix = generateQrMatrix(text);
  const n = matrix.length;
  const quiet = 3;
  const view = n + quiet * 2;
  let path = '';
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (matrix[r][c]) path += 'M' + (c + quiet) + ' ' + (r + quiet) + 'h1v1h-1z';
    }
  }
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" role="img" aria-label="' + escapeHtml(label) + '" width="' + size + '" height="' + size + '" viewBox="0 0 ' + view + ' ' + view + '" shape-rendering="crispEdges">' +
    '<rect width="' + view + '" height="' + view + '" fill="#FFFFFF"/>' +
    '<path d="' + path + '" fill="#0F172A"/>' +
    '</svg>'
  );
}

function cleanPi(amount: string): string {
  const s = String(amount ?? '').replace(/[^0-9.]/g, '');
  return s || '0';
}

export function merchantPageFilename(merchantName: string): string {
  const slug = String(merchantName ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return 'pegpay-' + (slug || 'merchant') + '-pay-page.html';
}

export function buildMerchantPageHtml(input: MerchantPageInput): string {
  const merchant = String(input.merchantName ?? '').trim() || 'Pi merchant';
  const headline = String(input.headline ?? '').trim() || 'Pay ' + merchant + ' in Pi';
  const links = (input.links ?? [])
    .map((l) => ({ ...l, safe: safePaymentUrl(l.url) }))
    .filter((l): l is MerchantPageLink & { safe: string } => Boolean(l.safe));

  const posCandidate = input.posUrl ? safePaymentUrl(input.posUrl) : null;
  const posUrl = posCandidate ?? (links[0] ? links[0].safe : null);

  const tip = checkTipUsername(input.tipUsername ?? '');
  const tipNote = String(input.tipNote ?? '').trim();
  const generated = (input.generatedAt ?? new Date()).toISOString().slice(0, 10);

  const linkCards = links.length
    ? links
        .map(
          (l) =>
            '<li class="card link">' +
            '<div class="link-text"><p class="link-title">' + escapeHtml(l.title || 'Payment link') + '</p>' +
            (l.description ? '<p class="muted">' + escapeHtml(l.description) + '</p>' : '') +
            '<p class="amount">' + escapeHtml(cleanPi(l.piAmount)) + ' Pi</p></div>' +
            '<a class="btn" href="' + escapeHtml(l.safe) + '" rel="noopener noreferrer">Pay in Pi</a>' +
            '</li>',
        )
        .join('\n')
    : '<li class="card muted">No payment links yet.</li>';

  const posBlock = posUrl
    ? '<section class="card pos" aria-labelledby="pos-title">' +
      '<h2 id="pos-title">Scan at the counter</h2>' +
      '<p class="muted">Point your phone camera at this QR to open the Pi checkout.</p>' +
      '<div class="qr">' + qrSvgMarkup(posUrl, 'POS QR code for ' + merchant) + '</div>' +
      '<p class="url">' + escapeHtml(posUrl) + '</p>' +
      '</section>'
    : '';

  const tipBlock = tip.ok
    ? '<section class="card tip" aria-labelledby="tip-title">' +
      '<h2 id="tip-title">Tip jar</h2>' +
      '<p class="muted">Send a tip directly to</p>' +
      '<p class="username">@' + escapeHtml(tip.username) + '</p>' +
      '<div class="qr">' + qrSvgMarkup('Pi username: @' + tip.username, 'QR code with the Pi username @' + tip.username) + '</div>' +
      (tipNote ? '<p class="muted">' + escapeHtml(tipNote) + '</p>' : '') +
      '<p class="note">' + escapeHtml(TIP_JAR_CUSTODY_NOTE) + '</p>' +
      '</section>'
    : '';

  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="robots" content="noindex">',
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'none\'; style-src \'unsafe-inline\'; object-src \'none\'; base-uri \'none\'; form-action \'none\';">',
    '<title>' + escapeHtml(headline) + '</title>',
    '<style>',
    'body{margin:0;background:#FBF7F0;color:#0F172A;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}',
    'main{max-width:430px;margin:0 auto;padding:24px 16px 40px;box-sizing:border-box}',
    'header{text-align:center;margin-bottom:20px}',
    '.mark{display:inline-flex;align-items:center;justify-content:center;width:56px;height:56px;border-radius:18px;background:#0F6B70;color:#fff;font-weight:800;font-size:22px}',
    'h1{font-size:24px;margin:12px 0 4px}h2{font-size:17px;margin:0 0 6px}',
    '.card{background:#fff;border:1px solid #E6DAC8;border-radius:18px;padding:16px;margin:0 0 14px}',
    'ul{list-style:none;padding:0;margin:0}',
    '.link{display:flex;align-items:center;justify-content:space-between;gap:12px}',
    '.link-text{min-width:0}.link-title{font-weight:700;margin:0;overflow-wrap:anywhere}',
    '.amount{margin:4px 0 0;font-weight:700;color:#0F6B70;font-variant-numeric:tabular-nums}',
    '.muted{color:#475569;font-size:14px;margin:4px 0}',
    '.btn{flex:none;display:inline-flex;align-items:center;justify-content:center;min-height:44px;min-width:96px;padding:0 16px;border-radius:14px;background:#0F6B70;color:#fff;font-weight:700;text-decoration:none}',
    '.pos,.tip{text-align:center}.qr{display:flex;justify-content:center;margin:12px 0}.qr svg{border-radius:12px;border:1px solid #E6DAC8}',
    '.url{font-size:12px;color:#475569;overflow-wrap:anywhere;margin:0}',
    '.username{font-size:22px;font-weight:800;margin:4px 0}',
    '.note{font-size:13px;color:#334155;background:#F5EFE6;border-radius:12px;padding:10px;margin:10px 0 0}',
    'footer{text-align:center;font-size:12px;color:#475569;margin-top:18px}',
    '</style>',
    '</head>',
    '<body>',
    '<main>',
    '<header><span class="mark" aria-hidden="true">' + escapeHtml(merchant.slice(0, 1).toUpperCase()) + '</span>' +
      '<h1>' + escapeHtml(headline) + '</h1><p class="muted">Choose what you want to pay for. Payments settle in Pi.</p></header>',
    '<ul aria-label="Payment links">',
    linkCards,
    '</ul>',
    posBlock,
    tipBlock,
    '<footer><p>' + escapeHtml(SEED_PHRASE_WARNING) + '</p><p>Powered by PegPay · Page made ' + escapeHtml(generated) + '</p></footer>',
    '</main>',
    '</body>',
    '</html>',
    '',
  ].join('\n');
}
