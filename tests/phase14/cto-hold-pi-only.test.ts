import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import request from 'supertest';
import { chromium, Browser } from 'playwright-core';
import { createApp } from '../../src/api/app';
import { parseSandboxPreviewQuery, SANDBOX_PREVIEW_JS, SANDBOX_INVALID_AMOUNT_NOTICE } from '../../src/api/routes/public-pages';

const root = path.resolve(__dirname, '../..');
const app = createApp();

function workerGet(paths: string[]): Record<string, { status: number; body: string }> {
  const workerPath = path.resolve(root, 'cloudflare/worker.js');
  const script = [
    'const worker = (await import(' + JSON.stringify(workerPath) + ')).default;',
    'const out = {};',
    'for (const p of ' + JSON.stringify(paths) + ') {',
    "  const r = await worker.fetch(new Request('https://pi-gateway-app.pages.dev' + p), { DB: {} });",
    '  out[p] = { status: r.status, body: await r.text() };',
    '}',
    "console.log('RESULT' + JSON.stringify(out));",
  ].join('\n');
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const line = out.split('\n').find((l) => l.startsWith('RESULT')) as string;
  return JSON.parse(line.slice('RESULT'.length));
}

const PG = '/checkout?merchant=Demo+Coffee+Co.&item=Iced+Latte&usd=8.50&preview=playground';
const INVALID = '/checkout?merchant=Demo+Coffee+Co.&item=Iced+Latte&usd=abc&preview=playground';

/** Visible text + accessible names/titles, so aria-labels and title attributes are covered too. */
async function auditText(page: import('playwright-core').Page): Promise<string> {
  return page.evaluate(() => {
    const document = (globalThis as any).document;
    const attrs: string[] = [];
    document.querySelectorAll('[aria-label],[title],[aria-description],[placeholder],[alt]').forEach((el: any) => {
      for (const a of ['aria-label', 'title', 'aria-description', 'placeholder', 'alt']) {
        const v = el.getAttribute(a);
        if (v) attrs.push(v);
      }
    });
    return document.body.innerText + '\n' + attrs.join('\n') + '\n' + document.title;
  });
}

describe('CTO HOLD · /checkout is Pi-only, wall-clock deadline, invalid Playground amount notice', () => {
  describe('Pi-only pricing', () => {
    it('server HTML for /checkout has no $ or USD (Express + Worker, default, Playground and invalid links)', async () => {
      const paths = ['/checkout', PG, INVALID, '/checkout?usd=-4', '/checkout?usd=99999'];
      const w = workerGet([...paths, '/sandbox-preview.js']);
      for (const p of paths) {
        const e = await request(app).get(p);
        expect(e.status).toBe(200);
        for (const body of [e.text, w[p].body]) {
          const main = body.slice(body.indexOf('<main'), body.indexOf('</main>'));
          expect(main).not.toContain('$');
          expect(main).not.toMatch(/USD/);
          expect(main).not.toContain('π');
        }
      }
      const js = (await request(app).get('/sandbox-preview.js')).text;
      // Source may keep the internal USD variable and regex end-anchors; those are not rendered.
      for (const src of [js, w['/sandbox-preview.js'].body, SANDBOX_PREVIEW_JS]) {
        expect(src).not.toMatch(/\$\d/);
        expect(src).not.toMatch(/\$['"]/);
        expect(src).not.toMatch(/USD['"]/);
        expect(src).not.toMatch(/\$\{/);
        expect(src).not.toContain('USD)');
        expect(src).not.toContain('π');
      }
    });

    describe('rendered states in a browser', () => {
      let browser: Browser;
      beforeAll(async () => {
        browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true, args: ['--no-sandbox'] });
      }, 60000);
      afterAll(async () => { await browser.close(); });

      async function render(server: 'express' | 'worker', route: string, price: 'live' | 'fail') {
        const html = server === 'express' ? (await request(app).get(route)).text : workerGet([route])[route].body;
        const js = server === 'express' ? (await request(app).get('/sandbox-preview.js')).text : workerGet(['/sandbox-preview.js'])['/sandbox-preview.js'].body;
        const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
        await page.route('**/*', (r) => {
          const u = new URL(r.request().url());
          if (u.pathname === '/sandbox-preview.js') return r.fulfill({ status: 200, contentType: 'application/javascript', body: js });
          if (u.pathname === '/v1/dashboard/price') {
            return price === 'live'
              ? r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ piUsdRate: 0.5, source: 'median(gateio,okx)' }) })
              : r.fulfill({ status: 503, contentType: 'text/plain', body: 'unavailable' });
          }
          if (u.pathname === '/checkout') return r.fulfill({ status: 200, contentType: 'text/html', body: html });
          return r.fulfill({ status: 404, body: '' });
        });
        await page.goto('https://pegpay.test' + route, { waitUntil: 'load' });
        return page;
      }

      for (const server of ['express', 'worker'] as const) {
        it(server + ': live, refreshed, expired, unavailable and invalid-amount states show no $, USD or π', async () => {
          // live
          let page = await render(server, PG, 'live');
          await page.waitForSelector('[data-sandbox-quote][data-state="live"]');
          let text = await auditText(page);
          expect(text).toContain('Demo Coffee Co. · Iced Latte');
          expect(text).toContain('Live Pi rate');
          expect(text).not.toContain('$');
          expect(text).not.toMatch(/USD/);
          expect(text).not.toContain('π');
          await page.close();

          // expired then refreshed
          page = await render(server, PG + '&lock=2', 'live');
          await page.waitForSelector('[data-sandbox-quote][data-state="live"]');
          await page.waitForSelector('[data-checkout-price-hero][data-lock-phase="expired"]', { timeout: 6000 });
          text = await auditText(page);
          expect(text).not.toContain('$');
          expect(text).not.toMatch(/USD/);
          await page.click('#sandbox-refresh-cta');
          await page.waitForSelector('[data-sandbox-quote][data-state="live"]');
          await page.waitForFunction(() => (globalThis as any).document.querySelector('[data-checkout-price-hero]')?.getAttribute('data-lock-phase') !== 'expired');
          text = await auditText(page);
          expect(text).not.toContain('$');
          expect(text).not.toMatch(/USD/);
          expect(text).not.toContain('π');
          // pay confirmation feedback
          await page.click('#sandbox-send');
          text = await auditText(page);
          expect(text).toContain('Sandbox Preview: this is where Pi Wallet would open');
          expect(text).not.toContain('$');
          await page.close();

          // unavailable
          page = await render(server, PG, 'fail');
          await page.waitForSelector('[data-sandbox-quote][data-state="unavailable"]');
          text = await auditText(page);
          expect(text).toContain('Quote unavailable');
          expect(text).not.toContain('$');
          expect(text).not.toMatch(/USD/);
          await page.close();

          // invalid amount notice
          page = await render(server, INVALID, 'live');
          await page.waitForSelector('[data-sandbox-quote][data-state="live"]');
          text = await auditText(page);
          expect(text).toContain(SANDBOX_INVALID_AMOUNT_NOTICE);
          expect(text).not.toContain('$');
          expect(text).not.toMatch(/USD/);
          await page.close();
        }, 90000);
      }

      it('blocks Pay when the wall-clock deadline passed even if the interval timer never fired', async () => {
        const html = (await request(app).get(PG)).text;
        const js = (await request(app).get('/sandbox-preview.js')).text;
        const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
        await page.addInitScript(() => {
          const w = globalThis as any;
          const realNow = Date.now.bind(Date);
          w.__shift = 0;
          Date.now = () => realNow() + w.__shift;
          // Throttled background tab: the countdown interval never fires.
          w.setInterval = () => 0;
        });
        await page.route('**/*', (r) => {
          const u = new URL(r.request().url());
          if (u.pathname === '/sandbox-preview.js') return r.fulfill({ status: 200, contentType: 'application/javascript', body: js });
          if (u.pathname === '/v1/dashboard/price') return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ piUsdRate: 0.5, source: 'median(gateio,okx)' }) });
          if (u.pathname === '/checkout') return r.fulfill({ status: 200, contentType: 'text/html', body: html });
          return r.fulfill({ status: 404, body: '' });
        });
        await page.goto('https://pegpay.test' + PG, { waitUntil: 'load' });
        await page.waitForSelector('[data-sandbox-quote][data-state="live"]');
        await page.evaluate(() => { (globalThis as any).__shift = 120000; });
        await page.click('#sandbox-send');
        const phase = await page.getAttribute('[data-checkout-price-hero]', 'data-lock-phase');
        expect(phase).toBe('expired');
        expect(await page.locator('#sandbox-feedback').isVisible()).toBe(false);
        await page.close();
      }, 60000);
    });
  });

  describe('invalid Playground amount notice', () => {
    it('flags invalid usd values and not absent or valid ones', () => {
      expect(parseSandboxPreviewQuery({ usd: 'abc' }).usdInvalid).toBe(true);
      expect(parseSandboxPreviewQuery({ usd: '-3' }).usdInvalid).toBe(true);
      expect(parseSandboxPreviewQuery({ usd: '0' }).usdInvalid).toBe(true);
      expect(parseSandboxPreviewQuery({ usd: '20000' }).usdInvalid).toBe(true);
      expect(parseSandboxPreviewQuery({ usd: '8.50' }).usdInvalid).toBe(false);
      expect(parseSandboxPreviewQuery({}).usdInvalid).toBe(false);
      expect(parseSandboxPreviewQuery({ usd: 'abc' }).usd).toBe(10);
    });

    it('renders an accessible role=status notice only for invalid amounts (Express + Worker)', async () => {
      const w = workerGet([INVALID, PG, '/checkout']);
      for (const body of [(await request(app).get(INVALID)).text, w[INVALID].body]) {
        expect(body).toContain('data-amount-invalid-notice role="status"');
        expect(body).toContain(SANDBOX_INVALID_AMOUNT_NOTICE);
      }
      for (const body of [(await request(app).get(PG)).text, w[PG].body, (await request(app).get('/checkout')).text, w['/checkout'].body]) {
        expect(body).not.toContain('data-amount-invalid-notice');
      }
      expect(SANDBOX_INVALID_AMOUNT_NOTICE).not.toContain('$');
      expect(SANDBOX_INVALID_AMOUNT_NOTICE).not.toMatch(/USD/);
    });

    it('Playground amount input exposes validation accessibly', () => {
      const pg = fs.readFileSync(path.join(root, 'client/src/components/PlaygroundPage.tsx'), 'utf8');
      expect(pg).toContain('aria-invalid={!parsed.ok}');
      expect(pg).toContain('aria-describedby="pg-usd-hint"');
      expect(pg).toContain('id="pg-usd-hint" role="status"');
    });
  });

  describe('wall-clock deadline', () => {
    it('uses Date.now() against deadlineMs instead of decrementing a counter', () => {
      for (const js of [SANDBOX_PREVIEW_JS, fs.readFileSync(path.join(root, 'cloudflare/worker.js'), 'utf8')]) {
        expect(js).toContain('deadlineMs = Date.now() + secs * 1000;');
        expect(js).toContain('Date.now() >= deadlineMs');
        expect(js).not.toContain('lockSec -= 1;');
      }
      const spa = fs.readFileSync(path.join(root, 'client/src/components/SitePages.tsx'), 'utf8');
      expect(spa).toContain('deadlineRef.current = Date.now() + initialLockSec() * 1000;');
      expect(spa).toContain('if (checkDeadline()) return;');
    });
  });
});
