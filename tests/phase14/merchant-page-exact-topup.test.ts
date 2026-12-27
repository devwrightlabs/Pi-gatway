import fs from 'fs';
import path from 'path';
import {
  buildMerchantPageHtml,
  checkTipUsername,
  escapeHtml,
  merchantPageFilename,
  safePaymentUrl,
  qrSvgMarkup,
} from '../../client/src/utils/merchantPage';
import {
  formatStroopsExactPi,
  shortPaymentTopUp,
  storedAmountForExactPi,
  toStroops,
} from '../../client/src/utils/stroops';
import { unpaidLinks, buildFollowUpMessage, DAY_MS } from '../../client/src/utils/unpaidNudge';

const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, '../../', rel), 'utf8');

describe('PegPay merchant link-in-bio page', () => {
  const base = {
    merchantName: 'Demo Coffee Co.',
    links: [
      { title: 'Latte', url: 'https://pi-gateway-app.pages.dev/pay/latte', piAmount: '3.5' },
      { title: 'Beans', url: 'https://pi-gateway-app.pages.dev/pay/beans', piAmount: '12' },
    ],
    tipUsername: '@demo_coffee',
    generatedAt: new Date('2026-12-27T00:00:00Z'),
  };

  it('bundles payment links, a POS QR, and a direct tip jar to the merchant username', () => {
    const html = buildMerchantPageHtml(base);
    expect(html.startsWith('<!doctype html>')).toBe(true);
    expect(html).toContain('Latte');
    expect(html).toContain('https://pi-gateway-app.pages.dev/pay/latte');
    expect(html).toContain('3.5 Pi');
    expect(html).toContain('Scan at the counter');
    expect(html).toContain('aria-label="POS QR code for Demo Coffee Co."');
    expect(html).toContain('@demo_coffee');
    expect(html).toContain('PegPay never receives, holds, or forwards tips.');
    expect((html.match(/<svg /g) || []).length).toBe(2);
    expect(html).toContain('<meta name="viewport"');
  });

  it('is self-contained and script-free', () => {
    const html = buildMerchantPageHtml(base);
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/src=/i);
  });

  it('escapes hostile merchant, link, and note content', () => {
    const html = buildMerchantPageHtml({
      merchantName: '<img src=x onerror=alert(1)>',
      headline: '"><script>alert(1)</script>',
      links: [{ title: '<b>Evil</b>', url: 'https://pi-gateway-app.pages.dev/pay/x', piAmount: '1', description: "it's <i>" }],
      tipUsername: 'safe_user',
      tipNote: '<svg onload=alert(2)>',
    });
    expect(html).not.toContain('<script>alert(1)');
    expect(html).not.toContain('<img src=x');
    expect(html).not.toContain('<b>Evil</b>');
    expect(html).not.toContain('<svg onload');
    expect(html).toContain('&lt;b&gt;Evil&lt;/b&gt;');
    expect(escapeHtml('&<>"\'')).toBe('&amp;&lt;&gt;&quot;&#39;');
  });

  it('drops non-http(s) payment URLs', () => {
    expect(safePaymentUrl('javascript:alert(1)')).toBeNull();
    expect(safePaymentUrl('data:text/html,hi')).toBeNull();
    expect(safePaymentUrl('https://pi-gateway-app.pages.dev/pay/ok')).toBe('https://pi-gateway-app.pages.dev/pay/ok');
    const html = buildMerchantPageHtml({ merchantName: 'M', links: [{ title: 'Bad', url: 'javascript:alert(1)', piAmount: '1' }] });
    expect(html).not.toContain('javascript:');
    expect(html).toContain('No payment links yet.');
  });

  it('never renders a tip jar for seed phrases, secret keys, or invalid usernames', () => {
    const seed = 'abandon ability able about above absent absorb abstract';
    expect(checkTipUsername(seed).ok).toBe(false);
    expect(checkTipUsername('S' + 'A'.repeat(55)).ok).toBe(false);
    expect(checkTipUsername('two words').ok).toBe(false);
    expect(checkTipUsername('@Good_User').ok).toBe(true);
    const html = buildMerchantPageHtml({ ...base, tipUsername: seed });
    expect(html).not.toContain('abandon ability');
    expect(html).not.toContain('id="tip-title"');
    expect(html).toContain('Never share your wallet seed phrase');
  });

  it('shows Pi only and builds a safe filename', () => {
    const html = buildMerchantPageHtml(base);
    const text = html.replace(/<style>[\s\S]*?<\/style>/, '').replace(/<[^>]+>/g, ' ');
    expect(text).not.toContain('$');
    expect(text).not.toContain('\u03c0');
    expect(merchantPageFilename('Demo Coffee Co.')).toBe('pegpay-demo-coffee-co-pay-page.html');
    expect(qrSvgMarkup('hello', 'x')).toContain('<svg');
  });

  it('wires the download entry into the Links tab', () => {
    const src = read('client/src/components/CheckoutTab.tsx');
    expect(src).toContain('data-open-merchant-page');
    expect(src).toContain('<MerchantPageSheet');
    const sheet = read('client/src/components/MerchantPageSheet.tsx');
    expect(sheet).toContain('sandbox=""');
    expect(sheet).not.toContain('dangerouslySetInnerHTML');
  });
});

describe('PegPay exact-amount shortfall and 1-tap top-up', () => {
  it('computes the exact shortfall in integer stroops without 2-decimal rounding loss', () => {
    const t = shortPaymentTopUp(10, 9.9999999);
    expect(t.status).toBe('short');
    expect(t.shortfallStroops).toBe(1);
    expect(t.shortfallPi).toBe('0.0000001');
    const t2 = shortPaymentTopUp(253.48, 253.47);
    expect(t2.shortfallPi).toBe('0.01');
    expect(shortPaymentTopUp(5, 5).shortfallPi).toBe('');
    expect(shortPaymentTopUp(5, 6).status).toBe('over');
    expect(formatStroopsExactPi(toStroops(0.1 + 0.2))).toBe('0.30');
  });

  it('stores a top-up so the link displays the exact Pi shortfall', () => {
    const rate = 0.0564;
    const stored = storedAmountForExactPi('0.25', rate);
    const displayed = (stored * 1.02) / rate;
    expect(displayed).toBeCloseTo(0.25, 9);
    expect(storedAmountForExactPi('0.25', 0)).toBe(0);
  });

  it('prefills the Pi field with the Pi shortfall, not a converted peg amount', () => {
    const ledger = read('client/src/components/LedgerTab.tsx');
    expect(ledger).toContain('data-copy-exact-shortfall');
    expect(ledger).toContain('createExactTopUpLink');
    expect(ledger).not.toContain('topUpUsdFromStroops');
    const checkout = read('client/src/components/CheckoutTab.tsx');
    expect(checkout).toContain('setUsdAmount(topUpPrefill.piAmount)');
    expect(checkout).not.toContain('topUpPrefill.usdAmount');
  });
});

describe('PegPay unpaid-link follow-up nudges', () => {
  const now = Date.UTC(2026, 11, 27);
  const links = [
    { id: 'a', title: 'New', slug: 'new', active: 1, created_at: now - DAY_MS, paidCount: 0 },
    { id: 'b', title: 'Old', slug: 'old', active: 1, created_at: now - 5 * DAY_MS, paymentStatus: 'pending' },
    { id: 'c', title: 'Paid', slug: 'paid', active: 1, created_at: now - 9 * DAY_MS, paidCount: 2 },
    { id: 'd', title: 'Done', slug: 'done', active: 1, created_at: now - 9 * DAY_MS, paymentStatus: 'completed' },
    { id: 'e', title: 'Off', slug: 'off', active: 0, created_at: now - 9 * DAY_MS },
  ];

  it('lists unpaid active links oldest first with days waiting', () => {
    const out = unpaidLinks(links, now);
    expect(out.map((l) => l.id)).toEqual(['b', 'a']);
    expect(out[0].daysWaiting).toBe(5);
  });

  it('builds a Pi-only reminder that warns about seed phrases', () => {
    const msg = buildFollowUpMessage({ title: 'Logo $ design', piAmount: '4.5', url: 'https://x/pay/logo', merchantName: 'Studio' });
    expect(msg).toContain('4.5 Pi');
    expect(msg).toContain('https://x/pay/logo');
    expect(msg).toContain('seed phrase');
    expect(msg).not.toContain('$');
  });
});
