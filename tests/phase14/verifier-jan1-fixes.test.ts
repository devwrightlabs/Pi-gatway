import fs from 'fs';
import path from 'path';
import request from 'supertest';
import { createApp } from '../../src/api/app';
import {
  checkoutPreviewBody,
  parseSandboxPreviewQuery,
  cleanSandboxPreviewText,
  SANDBOX_PREVIEW_JS,
} from '../../src/api/routes/public-pages';

const root = path.resolve(__dirname, '../..');
const worker = fs.readFileSync(path.join(root, 'cloudflare/worker.js'), 'utf8');
const spa = fs.readFileSync(path.join(root, 'client/src/components/SitePages.tsx'), 'utf8');

describe('PegPay Jan 1 verifier fixes (PG-1 params, PG-2 unavailable, PG-3 expired)', () => {
  describe('PG-1 · Playground checkout link params', () => {
    it('reads and validates merchant, item and usd from the query', () => {
      expect(parseSandboxPreviewQuery({ merchant: 'Demo Coffee Co.', item: 'Iced Latte + Pastry', usd: '8.50' }))
        .toEqual({ merchant: 'Demo Coffee Co.', item: 'Iced Latte + Pastry', usd: 8.5, usdText: '8.50', usdInvalid: false });
      const sp = new URLSearchParams('merchant=Demo+Coffee+Co.&item=Iced+Latte+%2B+Pastry&usd=8.50&preview=playground');
      expect(parseSandboxPreviewQuery(sp).usd).toBe(8.5);
    });

    it('falls back to the demo defaults when params are absent or invalid', () => {
      const defaults = { merchant: 'Demo Merchant', item: 'Handwoven straw bag', usd: 10, usdText: '10.00', usdInvalid: false };
      expect(parseSandboxPreviewQuery({})).toEqual(defaults);
      expect(parseSandboxPreviewQuery(null)).toEqual(defaults);
      for (const usd of ['abc', '-3', '0', '0.001', '1e3', 'Infinity', 'NaN', '10000.01', '', '0x10']) {
        expect(parseSandboxPreviewQuery({ usd }).usd).toBe(10);
      }
      expect(parseSandboxPreviewQuery({ usd: '0.01' }).usdText).toBe('0.01');
      expect(parseSandboxPreviewQuery({ usd: '10000' }).usdText).toBe('10000.00');
      expect(parseSandboxPreviewQuery({ usd: '8.555' }).usdText).toBe('8.56');
      expect(parseSandboxPreviewQuery({ merchant: '   ', item: [{ a: 1 }] })).toEqual(defaults);
    });

    it('sanitizes text: strips control/bidi chars, collapses whitespace, clamps length', () => {
      expect(cleanSandboxPreviewText('  Demo\u0000   Coffee\u202E Co. ', 60, 'Demo Merchant')).toBe('Demo Coffee Co.');
      expect(cleanSandboxPreviewText('a'.repeat(100), 60, 'x')).toHaveLength(60);
      expect(cleanSandboxPreviewText('b'.repeat(100), 80, 'x')).toHaveLength(80);
    });

    it('renders the requested merchant/item escaped in the HTML (no injection) with no USD text', () => {
      const html = checkoutPreviewBody(parseSandboxPreviewQuery({ merchant: '<img src=x onerror=alert(1)>', item: '"><script>', usd: '8.5' }));
      expect(html).toContain('&lt;img src=x onerror=alert(1)&gt; · &quot;&gt;&lt;script&gt;</p>');
      expect(html).not.toContain('<img src=x');
      expect(html).not.toContain('<script>');
      expect(html).toContain('>Item price</span>');
      expect(html).toContain('to &lt;img src=x onerror=alert(1)&gt;. You');
      const def = checkoutPreviewBody();
      expect(def).toContain('Demo Merchant · Handwoven straw bag</p>');
    });

    it('Express /checkout serves the Playground values and escapes the header', async () => {
      const app = createApp();
      const res = await request(app).get('/checkout?merchant=Demo+Coffee+Co.&item=Iced+Latte+%2B+Pastry&usd=8.50&preview=playground');
      expect(res.status).toBe(200);
      expect(res.text).toContain('Demo Coffee Co. · Iced Latte + Pastry</p>');
      expect(res.text).toContain('‹ Pay Demo Coffee Co.');
      const xss = await request(app).get('/checkout?merchant=%3Cscript%3Ealert(1)%3C%2Fscript%3E&usd=-5');
      expect(xss.text).not.toContain('<script>alert(1)<\/script>');
      expect(xss.text).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
      expect(xss.text).toContain('data-amount-invalid-notice');
      const plain = await request(app).get('/checkout');
      expect(plain.text).toContain('Demo Merchant · Handwoven straw bag</p>');
    });

    it('Worker and SPA read the same params (parity)', () => {
      expect(worker).toContain('function parseSandboxPreviewQuery(query)');
      expect(worker).toContain('const d = parseSandboxPreviewQuery(url.searchParams);');
      expect(worker).toContain('checkoutPreviewBody(d)');
      expect(worker).toContain('"\\u2039 Pay " + escapeHtml(d.merchant)');
      expect(spa).toContain('readSandboxPreviewParams');
      expect(spa).toContain('{preview.merchant} · {preview.item}</p>');
      expect(SANDBOX_PREVIEW_JS).toContain('function applyPreviewParams()');
    });
  });

  describe('PG-2 · price feed unavailable', () => {
    it('does not render a rate-lock badge before a valid quote exists', () => {
      const html = checkoutPreviewBody();
      expect(html).toMatch(/data-sandbox-lock[^>]* hidden style="display:none;/);
      expect(worker).toMatch(/data-sandbox-lock[^>]* hidden style="display:none;/);
    });

    it('hides the badge, shows a >=44px Try again, and uses a high-contrast unavailable label', () => {
      for (const js of [SANDBOX_PREVIEW_JS, worker]) {
        expect(js).toContain('setLockBadgeVisible(false);');
        expect(js).toContain("badge.style.display = visible ? 'inline-block' : 'none';");
        expect(js).toContain('setInitialRetryVisible(true);');
        expect(js).toContain("btn.style.background = '#FEF2F2'; btn.style.color = '#991B1B';");
      }
      const html = checkoutPreviewBody();
      expect(html).toContain('id="sandbox-retry-initial"');
      expect(html).toMatch(/id="sandbox-retry-initial"[^>]*min-height:44px/);
      expect(spa).toContain('data-retry-quote');
      expect(spa).toContain('bg-[#FEF2F2] text-[#991B1B]');
    });
  });

  describe('PG-3 · expired quote stale amounts', () => {
    it('strikes the summary, Send exactly and sentence amounts on expiry and restores them on refresh', () => {
      for (const js of [SANDBOX_PREVIEW_JS, worker]) {
        expect(js).toContain('function setStaleAmounts(stale)');
        expect(js).toContain('[data-sandbox-quote] [data-sandbox-total], [data-sandbox-quote] [data-sandbox-base], [data-sandbox-quote] [data-sandbox-protection]');
        expect(js).toContain("document.querySelectorAll('p > [data-sandbox-total]')");
        expect(js).toContain('exactVal.parentElement');
        expect(js).toContain('setStaleAmounts(true);');
        expect(js).toContain('setStaleAmounts(false);');
      }
      expect(spa).toContain("lockPhase === 'expired' ? 'line-through' : undefined");
    });

    it('keeps the Pay CTA disabled/hidden until refresh (PG-2 expired card)', () => {
      expect(SANDBOX_PREVIEW_JS).toContain("if (btn) { btn.disabled = true; btn.hidden = true; btn.style.display = 'none'; }");
    });
  });
});
