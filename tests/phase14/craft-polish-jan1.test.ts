import fs from 'fs';
import path from 'path';
import request from 'supertest';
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
});
