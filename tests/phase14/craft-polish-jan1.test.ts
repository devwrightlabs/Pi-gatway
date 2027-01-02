import fs from 'fs';
import path from 'path';
import request from 'supertest';
import { chromium } from 'playwright-core';
import { createApp } from '../../src/api/app';
import { checkoutPreviewBody, SANDBOX_PREVIEW_JS } from '../../src/api/routes/public-pages';

const root = path.resolve(__dirname, '../..');
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8');

describe('PegPay craft polish (pinned checkout pay bar, docs copy)', () => {
  it('checkout uses a fixed bottom pay bar with the Pi total and safe-area padding', () => {
    const html = checkoutPreviewBody();
    expect(html).toContain('class="checkout-paybar" data-checkout-paybar');
    expect(html).toContain('data-paybar-total');
    expect(html).not.toContain('position:sticky;bottom:0');
    for (const src of [read('src/api/routes/public-pages.ts'), read('cloudflare/worker.js')]) {
      expect(src).toContain('.checkout-paybar{position:fixed;left:0;right:0;bottom:0;');
      expect(src).toContain('padding:8px 16px max(8px,env(safe-area-inset-bottom))');
      expect(src).toContain('body.checkout-page header.top{position:sticky;top:0;');
      expect(src).toContain('html:has(body.checkout-page),body.checkout-page{overflow-x:clip}');
      expect(src).toContain('class=\"checkout-page\"');
    }
  });

  it('keeps the double-payment guard outside the pinned bar so the bar stays compact when expired', () => {
    const html = checkoutPreviewBody();
    expect(html.indexOf('data-already-approved-guard')).toBeLessThan(html.indexOf('data-checkout-paybar'));
  });

  it('strikes the pinned-bar Pi total when the rate lock expires and restores it on refresh', () => {
    for (const js of [SANDBOX_PREVIEW_JS, read('cloudflare/worker.js')]) {
      expect(js).toContain('function setPaybarExpired(on)');
      expect(js).toContain('setPaybarExpired(true);');
      expect(js).toContain('setPaybarExpired(false);');
    }
  });

  it('serves checkout with the checkout-page body class on Express', async () => {
    const res = await request(createApp()).get('/checkout');
    expect(res.status).toBe(200);
    expect(res.text).toContain('<body class="checkout-page">');
    const docs = await request(createApp()).get('/docs');
    expect(docs.text).toContain('<body>');
  });

  it('removes the public alias sentence from /docs but keeps the alias routes working', async () => {
    const app = createApp();
    const docs = await request(app).get('/docs');
    expect(docs.text).not.toContain('backward-compatible aliases');
    expect(docs.text).not.toContain('/sdk/v1/pipeg.js</code>');
    const alias = await request(app).get('/sdk/v1/pipeg.js');
    expect(alias.status).toBe(200);
    expect(alias.text).toContain('PiPeg');
    expect(read('cloudflare/worker.js')).not.toContain('backward-compatible aliases');
  });

  it('uses the neutral "Your Shop" placeholder instead of "Acme Pi Goods" everywhere in docs', () => {
    for (const p of ['src/api/routes/docs-dropin.ts', 'cloudflare/docs-dropin.js', 'client/src/components/DocsDropInBuilder.tsx', 'src/api/routes/public-pages.ts', 'cloudflare/worker.js']) {
      expect(read(p)).not.toContain('Acme Pi Goods');
    }
    expect(read('client/src/components/DocsDropInBuilder.tsx')).toContain("DROPIN_DEFAULT_SHOP = 'Your Shop'");
  });

  it('shows the Pay confirmation inside the pinned bar, fully in the 390x844 viewport and not covered', async () => {
    const app = createApp();
    const html = (await request(app).get('/checkout?merchant=Demo+Coffee+Co.&item=Iced+Latte&usd=8.50')).text;
    const js = (await request(app).get('/sandbox-preview.js')).text;
    expect(html).toContain('id="sandbox-feedback"');
    expect(html.indexOf('data-checkout-paybar')).toBeLessThan(html.indexOf('id="sandbox-feedback"'));
    expect(html).toContain('aria-live="polite"');
    const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true, args: ['--no-sandbox'] });
    try {
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      await page.route('**/*', (r) => {
        const u = new URL(r.request().url());
        if (u.pathname === '/sandbox-preview.js') return r.fulfill({ status: 200, contentType: 'application/javascript', body: js });
        if (u.pathname === '/v1/dashboard/price') return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ piUsdRate: 0.5, source: 'median(gateio,okx)' }) });
        if (u.pathname === '/checkout') return r.fulfill({ status: 200, contentType: 'text/html', body: html });
        return r.fulfill({ status: 404, body: '' });
      });
      await page.goto('https://pegpay.test/checkout?merchant=Demo+Coffee+Co.&item=Iced+Latte&usd=8.50', { waitUntil: 'load' });
      await page.waitForSelector('[data-sandbox-quote][data-state="live"]');
      await page.click('#sandbox-send');
      const feedback = page.locator('#sandbox-feedback');
      await feedback.waitFor({ state: 'visible' });
      expect(await feedback.getAttribute('aria-live')).toBe('polite');
      const box = await feedback.boundingBox();
      const bar = await page.locator('[data-checkout-paybar]').boundingBox();
      expect(box).not.toBeNull();
      expect(bar).not.toBeNull();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.y).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(390);
      expect(box!.y + box!.height).toBeLessThanOrEqual(844);
      const insideBar = box!.y >= bar!.y - 0.5 && box!.y + box!.height <= bar!.y + bar!.height + 0.5;
      const aboveBar = box!.y + box!.height <= bar!.y + 0.5;
      expect(insideBar || aboveBar).toBe(true);
      const covered = await page.evaluate(() => {
        const el = (globalThis as any).document.getElementById('sandbox-feedback');
        const r = el.getBoundingClientRect();
        // Inset past the rounded corners; a corner sample can hit the bar behind the radius.
        const pts = [
          [r.left + 16, r.top + 12],
          [r.right - 16, r.top + 12],
          [r.left + 16, r.bottom - 12],
          [r.right - 16, r.bottom - 12],
          [r.left + r.width / 2, r.top + r.height / 2],
        ];
        return pts.some(([x, y]) => {
          const hit = (globalThis as any).document.elementFromPoint(x, y);
          return !hit || !(hit === el || el.contains(hit));
        });
      });
      expect(covered).toBe(false);
    } finally {
      await browser.close();
    }
  }, 60000);
});
