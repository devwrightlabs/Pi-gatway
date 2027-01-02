import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import { AddressInfo } from 'net';
import { execFileSync } from 'child_process';
import request from 'supertest';
import { createApp } from '../../src/api/app';
import { CdpPage, withChrome } from './cdp-chrome';

const root = path.resolve(__dirname, '../..');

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
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 20 * 1024 * 1024,
  });
  return JSON.parse((out.split('\n').find((l) => l.startsWith('RESULT')) as string).slice(6));
}
function decode(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

function htmlText(html: string): string {
  const attrs: string[] = [];
  for (const m of html.matchAll(/<(meta|title)\b[^>]*>/gi)) attrs.push(decode(m[0]));
  for (const m of html.matchAll(/\s(?:aria-[\w-]+|title|placeholder|alt)\s*=\s*"([^"]*)"/gi)) attrs.push(decode(m[1]));
  const body = html
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<[^>]+>/g, '\n');
  return decode(body) + '\n' + attrs.join('\n');
}

async function bundleClient(): Promise<string> {
  const entry = path.join(root, 'tests', '.pi-only-client-entry-' + process.pid + '.ts');
  const content = [
    "import React from 'react';",
    "import { createRoot } from 'react-dom/client';",
    "import { flushSync } from 'react-dom';",
    'import App from ' + JSON.stringify(path.join(root, 'client/src/App')) + ';',
    'import { FeaturesProvider } from ' + JSON.stringify(path.join(root, 'client/src/features/useFeatures')) + ';',
    'import { SandboxCheckoutPreviewPage } from ' + JSON.stringify(path.join(root, 'client/src/components/SitePages')) + ';',
    '(window as any).renderSweepCheckout = () => {',
    "  const root = createRoot(document.getElementById('root')!);",
    '  flushSync(() => root.render(React.createElement(SandboxCheckoutPreviewPage)));',
    '};',
    '(window as any).renderSweep = () => {',
    "  const root = createRoot(document.getElementById('root')!);",
    '  flushSync(() => root.render(React.createElement(FeaturesProvider, null, React.createElement(App))));',
    '};',
  ].join('\n');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pegpay-client-bundle-'));
  try {
    fs.writeFileSync(entry, content);
    const out = path.join(dir, 'bundle.js');
    const rolldownPath = require.resolve(path.join(root, 'client', 'node_modules', 'rolldown'));
    const script = [
      'const fs=require("fs");',
      'const {rolldown}=require(' + JSON.stringify(fs.realpathSync(rolldownPath)) + ');',
      '(async()=>{const b=await rolldown(' + JSON.stringify({
        input: entry,
        platform: 'browser',
        logLevel: 'silent',
        transform: { define: { 'process.env.NODE_ENV': JSON.stringify('production') } },
        resolve: { modules: ['node_modules', fs.realpathSync(path.join(root, 'client', 'node_modules'))] },
      }) + ');',
      'try{const {output}=await b.generate({format:"iife"});fs.writeFileSync(' + JSON.stringify(out) + ',output[0].code);}finally{await b.close();}',
      '})().catch(e=>{console.error(e);process.exit(1);});',
    ].join(String.fromCharCode(10));
    execFileSync(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
    return fs.readFileSync(out, 'utf8');
  } finally {
    fs.rmSync(entry, { force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
const AUDIT = `(() => {
  const out = [];
  const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  let n;
  while ((n = w.nextNode())) {
    const tag = n.parentElement && n.parentElement.tagName;
    if (tag !== 'SCRIPT' && tag !== 'STYLE') out.push(n.textContent || '');
  }
  for (const el of document.querySelectorAll('*')) {
    for (const a of el.attributes) {
      if (a.name.startsWith('aria-') || ['title', 'placeholder', 'alt'].includes(a.name)) out.push(a.value);
      if (el.tagName === 'META' && a.name === 'content') out.push(a.value);
    }
  }
  for (const el of document.querySelectorAll('textarea')) out.push(el.value);
  out.push(document.title);
  return out.join(String.fromCharCode(10));
})()`;

const ROUTE_CHECKS = [
  { route: '/', marker: '[data-quote-base]' },
  { route: '/pricing', marker: 'main' },
  { route: '/docs', marker: '#dropin-usd' },
  { route: '/playground', marker: '[data-playground-link]' },
  { route: '/checkout?merchant=Demo%20Coffee%20Co.&item=Iced%20Latte&usd=8.50', marker: 'main' },
  { route: '/pos', marker: 'main' },
  { route: '/support', marker: 'main' },
];
type Source = 'express' | 'worker';
const PLAIN_CHECKOUT = '/checkout?merchant=Demo%20Coffee&item=Iced%20Latte&usd=8.50';
const CHECKOUTS = [ROUTE_CHECKS[4].route, PLAIN_CHECKOUT];
const SCRIPTS = ['/pro-plan-price.js', '/docs-dropin.js', '/sandbox-preview.js', '/sdk/v1/pegpay.js'];
const LEGAL_ROUTES = ['/terms', '/privacy', '/refund'];
const DOCS_AND_PRICING = ['/docs', '/pricing'].filter((route) => !LEGAL_ROUTES.includes(route));
const EXTRA_PUBLIC_DATA = ['/v1/pricing'];

async function expressGet(route: string): Promise<{ status: number; body: string }> {
  const previous = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = 'development';
    const serving = createApp();
    const res = await request(serving).get(route);
    return { status: res.status, body: res.text };
  } finally {
    process.env.NODE_ENV = previous;
  }
}

// SDK field names, code samples and their element identifiers are part of the public SDK contract.
function withoutSdkIdentifiers(text: string): string {
  return text
    .replace(/usdAmount/g, 'sdkInput')
    .replace(/\b(?:dropin-usd-hint|dropin-usd|landing-quote-usd|pg-usd)\b/g, 'inputIdentifier');
}

function assertPiOnly(where: string, text: string): void {
  const cleaned = withoutSdkIdentifiers(text);
  const hits = cleaned.split('\n').filter((line) => /[$π]|USD/.test(line) || /\bdollars?\b/i.test(line));
  expect({ where, hits }).toEqual({ where, hits: [] });
  expect(cleaned).not.toContain('$');
  expect(cleaned).not.toContain('USD');
  expect(cleaned).not.toContain('π');
}

describe('Pi-only public pages on Express and Worker', () => {
  let worker: ReturnType<typeof workerGet>;
  const express: Record<string, { status: number; body: string }> = {};
  let bundle = '';
  let server: http.Server;
  let base = '';
  let source: Source = 'express';
  let priceFails = false;
  let priceSource = 'median(gateio,okx)';
  let spaCheckout = false;
  let spaPublic = false;
  let enableDocsPricing = false;

  beforeAll(async () => {
    worker = workerGet(ROUTE_CHECKS.map((r) => r.route).concat(SCRIPTS, EXTRA_PUBLIC_DATA, [PLAIN_CHECKOUT]));
    for (const p of ROUTE_CHECKS.map((r) => r.route).concat(SCRIPTS, EXTRA_PUBLIC_DATA, [PLAIN_CHECKOUT])) express[p] = await expressGet(p);
    bundle = await bundleClient();
    server = http.createServer((req, res) => {
      const u = new URL(req.url || '/', 'http://127.0.0.1');
      const key = ROUTE_CHECKS.find((r) => new URL(r.route, 'http://127.0.0.1').pathname === u.pathname);
      const data = source === 'worker' ? worker : express;
      if (key) {
        const checkoutKey = u.pathname === '/checkout' && CHECKOUTS.includes(u.pathname + u.search) ? u.pathname + u.search : key.route;
        const html = (spaCheckout && u.pathname === '/checkout') || (spaPublic && DOCS_AND_PRICING.includes(u.pathname)) ? data['/'].body : data[checkoutKey].body;
        res.writeHead(200, { 'content-type': 'text/html' });
        if (html.includes('<div id="root">')) {
          res.end(html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
            .replace(/<link\b[^>]*rel="stylesheet"[^>]*>/gi, '')
            .replace('</body>', '<script src="/sweep-client.js"><\/script></body>'));
        } else {
          res.end(html);
        }
      } else if (u.pathname === '/__sweep-blank') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<!doctype html><html><body>Loading</body></html>');
      } else if (u.pathname === '/sweep-client.js') {
        res.writeHead(200, { 'content-type': 'application/javascript' });
        res.end(bundle);
      } else if (SCRIPTS.includes(u.pathname)) {
        res.writeHead(data[u.pathname].status, { 'content-type': 'application/javascript' });
        res.end(data[u.pathname].body);
      } else if (enableDocsPricing && u.pathname === '/v1/pricing') {
        const pricing = (priceFails ? express : data)['/v1/pricing'];
        res.writeHead(priceFails ? 503 : pricing.status, { 'content-type': 'application/json' });
        res.end(priceFails ? '{}' : pricing.body);
      } else if (u.pathname === '/v1/rate' || u.pathname === '/v1/dashboard/price') {
        res.writeHead(priceFails ? 503 : 200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(priceFails ? {} : { piUsdRate: 0.5, source: priceSource }));
      } else {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end('{}');
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  }, 90000);

  afterAll(async () => {
    if (server) {
      (server as any).closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  let sequence = 0;
  async function open(page: CdpPage, route: string, marker: string): Promise<void> {
    // Navigate through a unique blank document so the previous page cannot satisfy the wait.
    const blank = base + '/__sweep-blank?' + (++sequence);
    await page.send('Page.navigate', { url: blank });
    const start = Date.now();
    while (!(await page.evaluate<boolean>('document.readyState === "complete" && location.href === ' + JSON.stringify(blank)))) {
      if (Date.now() - start > 8000) throw new Error('timeout waiting for intermediate page');
      await new Promise((r) => setTimeout(r, 40));
    }
    await page.evaluate('(() => { window.__sweepOld = true; })()');
    await page.send('Page.navigate', { url: base + route });
    await page.waitForFunction(() => {
      const w = globalThis as any;
      return !w.__sweepOld && w.document && w.document.readyState === 'complete' && w.location.pathname !== '/__sweep-blank';
    });
    const data = source === 'worker' ? worker : express;
    if (spaPublic || data[route].body.includes('<div id="root">')) {
      await page.waitForFunction(() => typeof (globalThis as any).renderSweep === 'function');
      await page.evaluate('window.renderSweep()');
    }
    await page.waitForSelector(marker);
    if (route === '/') {
      await page.waitForFunction(() => {
        const d = (globalThis as any).document;
        const p = d.querySelector('[data-quote-preview]');
        return !!p && /Pi quotes locked at checkout/.test(p.textContent || '');
      });
    }
    await new Promise((r) => setTimeout(r, 150));
  }

  async function audit(page: CdpPage, where: string): Promise<string> {
    const text = await page.evaluate<string>(AUDIT);
    assertPiOnly(where, text);
    return text;
  }

  for (const serverName of ['express', 'worker'] as const) {
    it(serverName + ': served HTML for every public route has no $, USD or π', async () => {
      for (const { route } of ROUTE_CHECKS) {
        expect(express[route].status).toBe(200);
        expect(worker[route].status).toBe(200);
        const page = (serverName === 'express' ? express : worker)[route];
        expect(page.body.length).toBeGreaterThan(200);
        expect(page.body).toMatch(/<meta name="description"/);
        assertPiOnly(serverName + ' ' + route, htmlText(page.body));
      }
    });

    it(serverName + ': rendered public routes have no $, USD or π', async () => {
      source = serverName;
      priceFails = false;
      await withChrome(async (page) => {
        const failures: string[] = [];
        // Collect every route before failing so a regression report lists all affected pages.
        for (const { route, marker } of ROUTE_CHECKS) {
          if (['/pricing', '/pos', '/support'].includes(route) || route.startsWith('/checkout')) {
            await open(page, route, 'body');
            await page.waitForFunction(() => {
              const d = (globalThis as any).document;
              const rootEl = d.getElementById('root');
              return (!rootEl || rootEl.textContent.trim().length > 20) && d.body.textContent.trim().length > 50;
            });
            await new Promise((r) => setTimeout(r, 150));
          } else {
            await open(page, route, marker);
          }
          if (route === '/') {
            expect(await page.evaluate<string>("document.querySelector('[data-quote-base]').textContent")).toBe('8 Pi');
            expect(await page.evaluate<string>("document.querySelector('[data-quote-total]').textContent")).toBe('8 Pi');
            const signins = await page.evaluate<number>(
              "[...document.querySelectorAll('button,a')].filter(e => e.textContent.trim() === 'Sign in with Pi').length",
            );
            expect(signins).toBe(1);
          }
          const text = await page.evaluate<string>(AUDIT);
          try {
            assertPiOnly(serverName + ' ' + route, text);
          } catch (e) {
            failures.push(String(e));
          }
        }
        expect(failures).toEqual([]);
      });
    }, 90000);

    it(serverName + ': homepage sample products stay Pi-only and stable on mobile', async () => {
      source = serverName;
      priceFails = false;
      try {
        await withChrome(async (page) => {
          await open(page, '/', '[data-quote-preview]');
          const samples = [
            ['coffee', 'Coffee', '8 Pi'],
            ['tshirt', 'Cotton T-shirt', '40 Pi'],
            ['service', 'Design service', '120 Pi'],
          ];
          for (const [width, height] of [[390, 844], [375, 812]]) {
            await page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: true });
            const sizes: number[] = [];
            for (const [id, title, amount] of samples) {
              await page.click('[data-quote-preset="' + id + '"]');
              await new Promise((r) => setTimeout(r, 40));
              await audit(page, serverName + ' sample ' + id);
              const state = await page.evaluate<{
                title: string; base: string; total: string; text: string; pressed: string | null;
                inputs: number; height: number; overflow: boolean;
              }>("(() => { const p = document.querySelector('[data-quote-preview]'); return { title: p.querySelector('[data-quote-item-label]').textContent, base: p.querySelector('[data-quote-base]').textContent, total: p.querySelector('[data-quote-total]').textContent, text: p.textContent, pressed: p.querySelector('[aria-pressed=\"true\"]').getAttribute('data-quote-preset'), inputs: p.querySelectorAll('input').length, height: p.getBoundingClientRect().height, overflow: p.scrollWidth > p.clientWidth + 1 || document.documentElement.scrollWidth > window.innerWidth + 1 }; })()");
              expect({ title: state.title, base: state.base, total: state.total, pressed: state.pressed, inputs: state.inputs, overflow: state.overflow })
                .toEqual({ title, base: amount, total: amount, pressed: id, inputs: 0, overflow: false });
              expect(state.text).toContain('0% PegPay fee');
              expect(state.text).toContain('Pi quotes locked at checkout');
              sizes.push(state.height);
            }
            expect(Math.max(...sizes) - Math.min(...sizes)).toBeLessThanOrEqual(1);
          }
          await page.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
          priceFails = true;
          await open(page, '/', '[data-quote-preview]');
          const text = await audit(page, serverName + ' unavailable rate');
          expect(text).toContain('Pi quotes locked at checkout');
          expect(await page.evaluate<string>("document.querySelector('[data-quote-total]').textContent")).toBe('8 Pi');
        });
      } finally {
        priceFails = false;
      }
    }, 90000);
  }

  for (const serverName of ['express', 'worker'] as const) {
    it(serverName + ': public pages reference the new 1200x630 social image', async () => {
      const data = serverName === 'express' ? express : worker;
      for (const { route } of ROUTE_CHECKS) {
        const html = data[route].body;
        expect(html).toContain('<meta property="og:image" content="https://pi-gateway-app.pages.dev/og-pegpay-v2.png"');
        expect(html).toContain('<meta name="twitter:image" content="https://pi-gateway-app.pages.dev/og-pegpay-v2.png"');
        expect(html).not.toContain('/og-pegpay.png');
      }

      let images: Record<string, { status: number; type: string; base64: string }> = {};
      if (serverName === 'worker') {
        const script = [
          'const worker=(await import(' + JSON.stringify(path.join(root, 'cloudflare/worker.js')) + ')).default;',
          'const out={};',
          "for(const p of ['/og-pegpay-v2.png','/og-pegpay.png']){",
          " const r=await worker.fetch(new Request('https://pi-gateway-app.pages.dev'+p),{DB:{}});",
          " out[p]={status:r.status,type:r.headers.get('content-type'),base64:Buffer.from(await r.arrayBuffer()).toString('base64')};",
          '}',
          "console.log('RESULT'+JSON.stringify(out));",
        ].join('\n');
        const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
          encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 5 * 1024 * 1024,
        });
        images = JSON.parse((out.split('\n').find((l) => l.startsWith('RESULT')) as string).slice(6));
      } else {
        const previous = process.env.NODE_ENV;
        try {
          process.env.NODE_ENV = 'development';
          const serving = createApp();
          for (const p of ['/og-pegpay-v2.png', '/og-pegpay.png']) {
            const r = await request(serving).get(p).buffer(true).parse((res, cb) => {
              const chunks: Buffer[] = [];
              res.on('data', (c: Buffer) => chunks.push(c));
              res.on('end', () => cb(null, Buffer.concat(chunks)));
            });
            images[p] = { status: r.status, type: r.headers['content-type'], base64: Buffer.from(r.body).toString('base64') };
          }
        } finally {
          process.env.NODE_ENV = previous;
        }
      }
      for (const name of ['og-pegpay-v2.png', 'og-pegpay.png']) {
        const image = images['/' + name];
        expect(image.status).toBe(200);
        expect(image.type).toContain('image/png');
        const bytes = Buffer.from(image.base64, 'base64');
        expect(bytes.equals(fs.readFileSync(path.join(root, 'client/public', name)))).toBe(true);
        expect([bytes.readUInt32BE(16), bytes.readUInt32BE(20)]).toEqual([1200, 630]);
      }
    }, 30000);
  }

  it('keeps legal pages outside the Pi-only public sweep', () => {
    for (const route of LEGAL_ROUTES) {
      expect(ROUTE_CHECKS.map((r) => r.route)).not.toContain(route);
      expect(DOCS_AND_PRICING).not.toContain(route);
    }
    expect(DOCS_AND_PRICING).toEqual(['/docs', '/pricing']);
  });

  for (const mode of ['express', 'worker', 'spa'] as const) {
    it(mode + ': /docs, /pricing, drop-ins and SDK stay Pi-only', async () => {
      source = mode === 'worker' ? 'worker' : 'express';
      spaPublic = mode === 'spa';
      enableDocsPricing = true;
      priceFails = false;
      const data = source === 'worker' ? worker : express;
      try {
        for (const route of DOCS_AND_PRICING) {
          expect(data[route].status).toBe(200);
          assertPiOnly(mode + ' served ' + route, htmlText(data[route].body));
        }
        expect(data['/v1/pricing'].status).toBe(200);
        assertPiOnly(mode + ' pricing data', data['/v1/pricing'].body);

        await withChrome(async (page) => {
          const check = async (where: string): Promise<string> => {
            const text = await page.evaluate<string>(AUDIT);
            assertPiOnly(mode + ' ' + where, text);
            const inputs = await page.evaluate<string>("[...document.querySelectorAll('input,select')].map(e => e.value).join('\\n')");
            assertPiOnly(mode + ' ' + where + ' inputs', inputs);
            return text;
          };
          const pricing = await (async () => {
            await open(page, '/pricing', 'main');
            await page.waitForFunction(() => {
              const d = (globalThis as any).document;
              return (d.body.textContent || '').includes('Simple, upfront pricing') && /~\s*\d/.test(d.body.textContent || '');
            });
            return check('/pricing live');
          })();
          expect(pricing).toContain('Paid in Pi');

          await open(page, '/docs', '#dropin-usd');
          expect(await check('/docs')).toContain('usdAmount');
          for (const value of ['abc', '0', '20000', '8.50']) {
            await page.evaluate(
              '(function(){const el=document.getElementById("dropin-usd");' +
              'Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(el,' + JSON.stringify(value) + ');' +
              'el.dispatchEvent(new Event("input",{bubbles:true}));})()'
            );
            await new Promise((r) => setTimeout(r, 40));
            await check('/docs drop-in ' + value);
          }
          await page.click('[data-dropin-preview]');
          await page.waitForSelector('[data-dropin-modal]');
          await page.waitForFunction(() => {
            const el = (globalThis as any).document.querySelector('[data-dropin-modal-base]');
            return !!el && /Pi$/.test(el.textContent || '');
          });
          await check('/docs preview');

          const sdk = data['/sdk/v1/pegpay.js'];
          expect(sdk.status).toBe(200);
          expect(sdk.body).toContain('usdAmount');
          const labels = await page.evaluate<string[]>(
            '(function(){' + '\n' + sdk.body + '\n' +
            "const host=document.createElement('div');host.id='sweep-sdk-host';document.body.appendChild(host);" +
            "const sdk=window.PegPay;const out=[];" +
            "for(const opts of [{usdAmount:10},{productSlug:'demo'},{usdAmount:10,label:'Custom label'}]){" +
            "out.push(sdk.mountButton(host,opts).textContent);}return out;})()"
          );
          expect(labels).toEqual(['Pay with Pi', 'Pay with Pi', 'Custom label']);
          assertPiOnly(mode + ' SDK buttons', labels.join('\n'));

          priceFails = true;
          await open(page, '/pricing', 'main');
          await page.waitForFunction(() => ((globalThis as any).document.body.textContent || '').includes('Live Pi price / mo'));
          await check('/pricing unavailable');
          await open(page, '/docs', '#dropin-usd');
          await page.click('[data-dropin-preview]');
          await page.waitForFunction(() => ((globalThis as any).document.querySelector('[data-dropin-modal]')?.textContent || '').includes('Rate unavailable'));
          await check('/docs unavailable');
        });
      } finally {
        spaPublic = false;
        enableDocsPricing = false;
        priceFails = false;
      }
    }, 90000);
  }

  for (const mode of ['express', 'worker', 'spa'] as const) {
    async function openCheckout(page: CdpPage, route: string): Promise<void> {
      source = mode === 'worker' ? 'worker' : 'express';
      spaCheckout = mode === 'spa';
      const blank = base + '/__sweep-blank?' + (++sequence);
      await page.send('Page.navigate', { url: blank });
      const start = Date.now();
      while (!(await page.evaluate<boolean>('document.readyState === "complete" && location.href === ' + JSON.stringify(blank)))) {
        if (Date.now() - start > 8000) throw new Error('timeout waiting for intermediate page');
        await new Promise((r) => setTimeout(r, 40));
      }
      await page.evaluate('(() => { window.__sweepOld = true; })()');
      await page.send('Page.navigate', { url: base + route });
      await page.waitForFunction(() => {
        const w = globalThis as any;
        return !w.__sweepOld && w.document && w.document.readyState === 'complete' && w.location.pathname === '/checkout';
      });
      if (spaCheckout) {
        await page.waitForFunction(() => typeof (globalThis as any).renderSweepCheckout === 'function');
        await page.evaluate('window.renderSweepCheckout()');
      }
      await page.waitForFunction(() => {
        const d = (globalThis as any).document;
        return Array.from(d.querySelectorAll('[data-sandbox-rate]')).some((el: any) => (el.textContent || '').startsWith('Live Pi rate'));
      });
    }

    it(mode + ': checkout rate line formats exchanges without repeating itself', async () => {
      try {
        await withChrome(async (page) => {
          const cases: Array<[string, string]> = [
            ['median(gateio)', 'Live Pi rate · Gate.io'],
            ['median(gateio,okx,bitget)', 'Live Pi rate · Gate.io · OKX · Bitget'],
            ['gateio', 'Live Pi rate · Gate.io'],
            ['', 'Live Pi rate'],
          ];
          for (const [value, expected] of cases) {
            priceSource = value;
            await openCheckout(page, CHECKOUTS[0]);
            const lines = await page.evaluate<string[]>(
              "[...document.querySelectorAll('[data-sandbox-rate]')].map(e => e.textContent.trim())",
            );
            expect(lines.length).toBeGreaterThan(0);
            for (const line of lines) expect(line).toBe(expected);
          }
        });
      } finally {
        priceSource = 'median(gateio,okx)';
        spaCheckout = false;
      }
    }, 90000);

    it(mode + ': checkout adds one period after merchant names', async () => {
      try {
        await withChrome(async (page) => {
          for (const route of CHECKOUTS) {
            const merchant = new URL(route, base).searchParams.get('merchant') as string;
            const end = merchant.endsWith('.') ? '' : '.';
            if (mode !== 'spa') {
              const data = mode === 'worker' ? worker : express;
              const html = decode(data[route].body.replace(/<[^>]+>/g, ''));
              expect(html).toContain('to ' + merchant + end + " You'll confirm it in your Pi Wallet.");
            }
            await openCheckout(page, route);
            const body = await page.evaluate<string>('document.body.textContent');
            expect(body).toContain('to ' + merchant + end + " You'll confirm it in your Pi Wallet.");
            await page.evaluate("(() => { const button = document.getElementById('sandbox-send') || [...document.querySelectorAll('button')].find(b => /^Pay .* with Pi$/.test(b.textContent.trim())); button.click(); })()");
            await page.waitForFunction(() => ((globalThis as any).document.body.textContent || '').includes('No payment was created'));
            const confirmed = await page.evaluate<string>('document.body.textContent');
            expect(confirmed).toContain('to ' + merchant + end + ' No payment was created and no Pi was sent.');
            expect(confirmed).not.toContain(merchant + '..');
          }
        });
      } finally {
        spaCheckout = false;
      }
    }, 90000);
  }
});
