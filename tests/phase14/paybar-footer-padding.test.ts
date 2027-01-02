import path from 'path';
import { execFileSync } from 'child_process';
import request from 'supertest';
import { createApp } from '../../src/api/app';
import { launchChrome, serveCheckout } from './cdp-chrome';

const root = path.resolve(__dirname, '../..');
const app = createApp();
const ROUTE = '/checkout?merchant=Demo%20Coffee%20Co.&item=Iced%20Latte&usd=8.50';

function workerGet(): { html: string; js: string } {
  const workerPath = path.resolve(root, 'cloudflare/worker.js');
  const script = [
    'const worker = (await import(' + JSON.stringify(workerPath) + ')).default;',
    'const html = await (await worker.fetch(new Request(' + JSON.stringify('https://pi-gateway-app.pages.dev' + ROUTE) + '), { DB: {} })).text();',
    "const js = await (await worker.fetch(new Request('https://pi-gateway-app.pages.dev/sandbox-preview.js'), { DB: {} })).text();",
    "console.log('RESULT' + JSON.stringify({ html, js }));",
  ].join('\n');
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 10 * 1024 * 1024,
  });
  return JSON.parse((out.split('\n').find((l) => l.startsWith('RESULT')) as string).slice(6));
}

const frames = 'new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))';

describe('Checkout footer stays above the expanded pay bar', () => {
  let worker: { html: string; js: string };
  beforeAll(() => { worker = workerGet(); });
  for (const server of ['express', 'worker'] as const) {
    for (const viewport of [{ width: 390, height: 844 }, { width: 375, height: 812 }]) {
      for (const observer of [true, false]) {
        const mode = observer ? 'ResizeObserver' : 'CSS fallback';
        it(server + ' ' + viewport.width + 'x' + viewport.height + ': Terms and Privacy are visible after Pay (' + mode + ')', async () => {
          const body = server === 'worker' ? worker : {
            html: (await request(app).get(ROUTE)).text,
            js: (await request(app).get('/sandbox-preview.js')).text,
          };
          const srv = await serveCheckout({ ...body, price: 'live' });
          const page = await launchChrome(viewport);
          try {
            if (!observer) await page.send('Page.addScriptToEvaluateOnNewDocument', { source: 'delete window.ResizeObserver; window.ResizeObserver = undefined;' });
            await page.goto(srv.url + ROUTE);
            await page.waitForSelector('[data-sandbox-quote][data-state="live"]');
            await page.evaluate(frames);
            const initial = await page.evaluate<{ bar: number; padding: number }>("(() => ({\n  bar: document.querySelector('[data-checkout-paybar]').getBoundingClientRect().height,\n  padding: parseFloat(getComputedStyle(document.querySelector('.wrap')).paddingBottom)\n}))()");

            await page.click('#sandbox-send');
            await page.waitForFunction(() => {
              const el = (globalThis as any).document.getElementById('sandbox-feedback');
              return !!el && !el.hidden;
            });
            await page.evaluate(frames);
            await page.evaluate('window.scrollTo(0, document.documentElement.scrollHeight)');
            await page.evaluate(frames);
            await page.evaluate('window.scrollTo(0, document.documentElement.scrollHeight)');

            const result = await page.evaluate<{
              bar: number; barTop: number; padding: number; scrollPadding: number; height: number; width: number;
              links: Array<{ name: string; top: number; bottom: number; left: number; right: number; hit: boolean }>;
            }>("(() => {\n  const bar = document.querySelector('[data-checkout-paybar]');\n  const b = bar.getBoundingClientRect();\n  return {\n    bar: b.height,\n    barTop: b.top,\n    padding: parseFloat(getComputedStyle(document.querySelector('.wrap')).paddingBottom),\n    scrollPadding: parseFloat(getComputedStyle(document.documentElement).scrollPaddingBottom),\n    height: window.innerHeight,\n    width: window.innerWidth,\n    links: ['/terms', '/privacy'].map((href) => {\n      const a = document.querySelector('footer a[href=\"' + href + '\"]');\n      const r = a.getBoundingClientRect();\n      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);\n      return { name: href, top: r.top, bottom: r.bottom, left: r.left, right: r.right, hit: !!hit && (hit === a || a.contains(hit)) };\n    }),\n  };\n})()");

            expect(result.bar).toBeGreaterThan(initial.bar);
            expect(result.padding).toBeGreaterThanOrEqual(result.bar);
            expect(result.scrollPadding).toBeGreaterThanOrEqual(result.bar);
            if (observer) {
              expect(result.padding).toBeGreaterThan(initial.padding);
              expect(result.padding).toBeCloseTo(Math.ceil(result.bar) + 16, 0);
              expect(result.scrollPadding).toBeCloseTo(result.padding, 0);
            } else {
              expect(result.padding).toBeCloseTo(336, 0);
            }
            expect(result.links).toHaveLength(2);
            for (const link of result.links) {
              expect(link.top).toBeGreaterThanOrEqual(0);
              expect(link.bottom).toBeLessThanOrEqual(result.height);
              expect(link.left).toBeGreaterThanOrEqual(0);
              expect(link.right).toBeLessThanOrEqual(result.width);
              expect(link.bottom).toBeLessThanOrEqual(result.barTop + 0.5);
              expect(link.hit).toBe(true);
            }
          } finally {
            await page.close();
            await srv.close();
          }
        }, 60000);
      }
    }
  }
});
