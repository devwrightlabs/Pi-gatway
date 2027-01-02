import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import { AddressInfo } from 'net';
import { execFileSync } from 'child_process';
import request from 'supertest';
import { createApp } from '../../src/api/app';
import { withSpaRouteTitle } from '../../src/api/routes/public-pages';
import { CdpPage, launchChrome, withChrome } from './cdp-chrome';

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

function expectPiOnly(text: string): void {
  expect(text).not.toContain('$');
  expect(text).not.toMatch(/USD/);
  expect(text).not.toContain('π');
  expect(text).not.toMatch(/\bdollars?\b/i);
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

async function expressPlayground(): Promise<string> {
  const previous = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = 'development';
    const serving = createApp();
    const res = await request(serving).get('/playground');
    expect(res.status).toBe(200);
    if (res.text.includes('<div id="root"></div>') && /<meta name="description"/.test(res.text)) return res.text;
    return withSpaRouteTitle(fs.readFileSync(path.join(root, 'client/index.html'), 'utf8'), '/playground');
  } finally {
    process.env.NODE_ENV = previous;
  }
}

let bundle = '';
async function bundleClient(): Promise<string> {
  const entry = path.join(root, 'tests', '.pi-only-client-entry-' + process.pid + '.ts');
  const content = [
    "import React from 'react';",
    "import { createRoot } from 'react-dom/client';",
    "import { flushSync } from 'react-dom';",
    'import { DocsPage, SandboxCheckoutPreviewPage } from ' + JSON.stringify(path.join(root, 'client/src/components/SitePages')) + ';',
    'import { PlaygroundPage } from ' + JSON.stringify(path.join(root, 'client/src/components/PlaygroundPage')) + ';',
    'import { ExactAmountRow } from ' + JSON.stringify(path.join(root, 'client/src/components/ExactAmountRow')) + ';',
    'import App from ' + JSON.stringify(path.join(root, 'client/src/App')) + ';',
    'import { PublicCheckoutPage } from ' + JSON.stringify(path.join(root, 'client/src/components/PublicPages')) + ';',
    'let root: any;',
    '(window as any).renderTest = (name: string, props: any = {}) => {',
    "  if (!root) root = createRoot(document.getElementById('root')!);",
    '  const components: any = { app: App, docs: DocsPage, playground: PlaygroundPage, copy: ExactAmountRow, checkout: SandboxCheckoutPreviewPage, publicCheckout: PublicCheckoutPage };',
    '  flushSync(() => root.render(React.createElement(components[name], props)));',
    '};',
    '(window as any).unmountTest = () => { if (root) { flushSync(() => root.unmount()); root = null; } };',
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

describe('Pi-only /docs and /playground, copy deadline, Chrome cleanup', () => {
  let worker: ReturnType<typeof workerGet>;
  beforeAll(async () => {
    worker = workerGet(['/docs', '/playground', '/docs-dropin.js', '/sdk/v1/pegpay.js', '/sdk/v1/pipeg.js']);
    bundle = await bundleClient();
  }, 60000);

  it('Express and Worker serve /docs and /playground without $, USD or π', async () => {
    for (const route of ['/docs', '/playground']) {
      const e = route === '/docs' ? (await request(app).get(route)).text : await expressPlayground();
      expect(worker[route].status).toBe(200);
      expect(e.length).toBeGreaterThan(100);
      for (const html of [e, worker[route].body]) {
        expect(html).toMatch(/<meta name="description"/);
        expectPiOnly(htmlText(html));
      }
    }
  });

  it('keeps the public SDK input and legacy aliases', async () => {
    const sdk = await request(app).get('/sdk/v1/pegpay.js');
    const alias = await request(app).get('/sdk/v1/pipeg.js');
    expect(sdk.status).toBe(200);
    expect(alias.status).toBe(200);
    for (const body of [sdk.text, alias.text, worker['/sdk/v1/pegpay.js'].body, worker['/sdk/v1/pipeg.js'].body]) {
      expect(body).toContain('usdAmount');
      expect(body).toContain('PiPeg');
    }
    expect(alias.text).toBe(sdk.text);
  });

  describe('browser', () => {
    let server: http.Server;
    let base = '';
    let current = '';
    let priceFails = false;
    let dropinDelayMs = 0;

    beforeAll(async () => {
      server = http.createServer((req, res) => {
        const u = new URL(req.url || '/', 'http://127.0.0.1');
        if (u.pathname === '/page') {
          res.writeHead(200, { 'content-type': 'text/html' });
          res.end(current);
        } else if (u.pathname === '/client.js') {
          res.writeHead(200, { 'content-type': 'application/javascript' });
          res.end(bundle);
        } else if (u.pathname === '/docs-dropin.js') {
          res.writeHead(200, { 'content-type': 'application/javascript' });
          const script = u.searchParams.get('server') === 'worker' ? worker[u.pathname].body : (dropinExpress || worker[u.pathname].body);
          if (dropinDelayMs > 0) setTimeout(() => res.end(script), dropinDelayMs);
          else res.end(script);
        } else if (u.pathname === '/v1/rate' || u.pathname === '/v1/dashboard/price') {
          res.writeHead(priceFails ? 503 : 200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(priceFails ? {} : { piUsdRate: 0.5, source: 'median(gateio,okx)' }));
        } else {
          res.writeHead(404);
          res.end();
        }
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
      dropinExpress = (await request(app).get('/docs-dropin.js')).text;
    });

    let dropinExpress = '';

    afterAll(async () => {
      if (server) {
        (server as any).closeAllConnections?.();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    async function open(page: CdpPage, source: 'express' | 'worker' | 'spa', route: '/docs' | '/playground'): Promise<void> {
      if (source === 'spa' || route === '/playground') {
        let html = route === '/playground'
          ? (source === 'worker' ? worker['/playground'].body : await expressPlayground())
          : withSpaRouteTitle(fs.readFileSync(path.join(root, 'client/index.html'), 'utf8'), '/docs');
        html = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
        current = html.replace('</body>', '<script src="/client.js"></script></body>');
      } else {
        const html = source === 'worker' ? worker['/docs'].body : (await request(app).get('/docs')).text;
        current = source === 'worker'
          ? html.replace('src="/docs-dropin.js"', 'src="/docs-dropin.js?server=worker"')
          : html;
      }
      await page.goto(base + '/page?' + Date.now() + Math.random());
      if (source === 'spa' || route === '/playground') {
        await page.waitForFunction(() => typeof (globalThis as any).renderTest === 'function');
        await page.evaluate('(() => { history.replaceState(null, "", ' + JSON.stringify(route) + '); window.renderTest("app"); })()');
      }
      if (source !== 'spa' && route === '/docs') {
        // The server-rendered controls exist before the deferred drop-in script attaches its handlers.
        await page.waitForFunction(() => {
          const g = globalThis as any;
          const nav = g.performance.getEntriesByType('navigation')[0];
          return g.document.readyState === 'complete' || (!!nav && nav.domContentLoadedEventEnd > 0);
        });
      }
      await page.waitForSelector(route === '/docs' ? '#dropin-usd' : '[data-playground-link]');
    }

    const audit = async (page: CdpPage) => {
      const text = await page.evaluate<string>(AUDIT);
      expectPiOnly(text);
      return text;
    };

    const fill = async (page: CdpPage, id: string, value: string) => {
      await page.evaluate(
        '(function(){const el=document.getElementById(' + JSON.stringify(id) + ');' +
        'Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(el,' + JSON.stringify(value) + ');' +
        'el.dispatchEvent(new Event("input",{bubbles:true}));})()',
      );
      await new Promise((r) => setTimeout(r, 40));
    };

    afterEach(() => { priceFails = false; dropinDelayMs = 0; });

    for (const source of ['express', 'worker'] as const) {
      it(source + ': /docs waits for the deferred drop-in script before interacting', async () => {
        dropinDelayMs = 700;
        priceFails = true;
        await withChrome(async (page) => {
          await open(page, source, '/docs');
          await page.click('[data-dropin-preview]');
          await page.waitForFunction(() => ((globalThis as any).document.querySelector('[data-dropin-modal]')?.textContent || '').includes('Rate unavailable'), 3000);
        });
      }, 60000);
    }

    for (const source of ['express', 'worker', 'spa'] as const) {
      it(source + ': /docs validation messages and preview modal are Pi-only', async () => {
        await withChrome(async (page) => {
          await open(page, source, '/docs');
          expect(await audit(page)).toContain('usdAmount: 10.00');
          for (const value of ['abc', '', '0', '-1', '0.001', '20000', '8.50']) {
            await fill(page, 'dropin-usd', value);
            await audit(page);
          }
          await page.click('[data-dropin-preview]');
          await page.waitForSelector('[data-dropin-modal]');
          await page.waitForFunction(() => {
            const el = (globalThis as any).document.querySelector('[data-dropin-modal-base]');
            return !!el && /Pi$/.test(el.textContent || '');
          });
          await audit(page);
          expect(await page.evaluate<string>("document.querySelector('[data-dropin-snippet]').textContent"))
            .toContain('usdAmount: 8.50');

          priceFails = true;
          await open(page, source, '/docs');
          await page.click('[data-dropin-preview]');
          await page.waitForFunction(() => ((globalThis as any).document.querySelector('[data-dropin-modal]')?.textContent || '').includes('Rate unavailable'));
          await audit(page);
        });
      }, 120000);
    }

    for (const source of ['express', 'worker'] as const) {
      it(source + ': /playground snippets, validation and webhook views are Pi-only', async () => {
        await withChrome(async (page) => {
          await open(page, source, '/playground');
          await page.evaluate(`(() => {
            window.__canvasText = [];
            const original = CanvasRenderingContext2D.prototype.fillText;
            CanvasRenderingContext2D.prototype.fillText = function(text, ...args) {
              window.__canvasText.push(String(text));
              return original.call(this, text, ...args);
            };
            HTMLAnchorElement.prototype.click = function() {};
          })()`);
          await page.waitForSelector('[data-playground-quote][data-state="live"]');
          expect(await audit(page)).toContain('usdAmount');
          for (const id of ['embed-tab-html', 'embed-tab-react', 'embed-tab-vanilla']) {
            await page.click('#' + id);
            expect(await audit(page)).toContain('usdAmount');
          }
          const download = await page.evaluate<boolean>("(() => { const b=document.querySelector('[data-download-card]'); if(!b)return false; b.click(); return true; })()");
          expect(download).toBe(true);
          const canvas = await page.evaluate<string[]>("window.__canvasText");
          expect(canvas.length).toBeGreaterThan(0);
          expectPiOnly(canvas.join(' '));
          for (const value of ['abc', '', '0', '0.001', '20000', '8.50']) {
            await fill(page, 'pg-usd', value);
            await audit(page);
          }
          const webhook = await page.evaluate<boolean>("(() => { const b=[...document.querySelectorAll('[role=tab]')].find(x=>x.textContent.includes('Webhook')); if(!b)return false; b.click(); return true; })()");
          expect(webhook).toBe(true);
          await page.waitForSelector('#wh-event');
          await audit(page);

          priceFails = true;
          await open(page, source, '/playground');
          await page.waitForSelector('[data-playground-quote][data-state="unavailable"]');
          await audit(page);
        });
      }, 120000);
    }

    it('SPA copy button blocks copying at or after the wall-clock deadline and allows a refreshed quote', async () => {
      await withChrome(async (page) => {
        current = '<!doctype html><html><head><title>Copy</title></head><body><div id="root"></div><script src="/client.js"></script></body></html>';
        await page.goto(base + '/page');
        await page.waitForFunction(() => typeof (globalThis as any).renderTest === 'function');
        await page.evaluate(`(() => {
          window.__copied = [];
          window.__expired = 0;
          window.__now = 1000000;
          Date.now = () => window.__now;
          Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
            writeText: async (text) => { window.__copied.push(text); }
          }});
        })()`);
        await page.evaluate("window.renderTest('copy',{piAmount:'20.40 Pi',deadlineMs:1090000,onExpire:()=>{window.__expired++;}})");
        await page.evaluate("window.__now=1089999");
        await page.click('[data-copy-exact-amount]');
        expect(await page.evaluate<string[]>("window.__copied")).toEqual(['20.40']);

        // Exactly at the deadline, without any countdown timer having fired.
        await page.evaluate("window.__now=1090000");
        await page.click('[data-copy-exact-amount]');
        expect(await page.evaluate<string[]>("window.__copied")).toEqual(['20.40']);
        expect(await page.evaluate<string>("document.querySelector('[data-copy-exact-amount]').textContent")).toBe('Quote expired');
        expect(await page.evaluate<boolean>("document.querySelector('[data-copy-exact-amount]').disabled")).toBe(true);
        expect(await page.evaluate<number>("window.__expired")).toBe(1);

        await page.evaluate("window.renderTest('copy',{piAmount:'21.00 Pi',deadlineMs:1180000})");
        await page.click('[data-copy-exact-amount]');
        expect(await page.evaluate<string[]>("window.__copied")).toEqual(['20.40', '21.00']);

        // The full SPA checkout must pass its deadline to the copy button.
        current = '<!doctype html><html><head><title>Copy</title></head><body><div id="root"></div><script src="/client.js"></script></body></html>';
      });

      await withChrome(async (page) => {
        await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
          const real = Date.now.bind(Date);
          window.__shift = 0;
          Date.now = () => real() + window.__shift;
          window.setInterval = () => 0;
          window.__copied = [];
          Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
            writeText: async (text) => { window.__copied.push(text); }
          }});
        })()` });
        await page.goto(base + '/page');
        await page.waitForFunction(() => typeof (globalThis as any).renderTest === 'function');
        await page.evaluate("window.renderTest('checkout')");
        await page.waitForSelector('[data-sandbox-quote][data-state="live"]');
        await page.click('[data-copy-exact-amount]');
        expect((await page.evaluate<string[]>("window.__copied")).length).toBe(1);
        await page.evaluate('window.__shift=120000');
        await page.click('[data-copy-exact-amount]');
        expect((await page.evaluate<string[]>("window.__copied")).length).toBe(1);
        expect(await page.evaluate<string>("document.querySelector('[data-copy-exact-amount]').textContent")).toBe('Quote expired');
      });
    }, 120000);

    it('hosted public checkout blocks copying at or after the wall-clock deadline and allows a refreshed quote', async () => {
      current = '<!doctype html><html><head><title>Public checkout</title></head><body><div id="root"></div><script src="/client.js"></script></body></html>';
      await withChrome(async (page) => {
        const initialize = "(() => {  window.__now = 1000000;  Date.now = () => window.__now;  window.setInterval = () => 0;  window.__copied = [];  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {    writeText: async (text) => { window.__copied.push(text); }  }});  const originalFetch = window.fetch.bind(window);  window.fetch = async (input, options) => {    const url = typeof input === 'string' ? input : input.url;    if (url.includes('/v1/public/checkout/demo-public')) {      if (options && options.method === 'POST') throw new Error('Unexpected payment or quote write');      return new Response(JSON.stringify({        checkout: { id: 'c1', slug: 'demo-public', title: 'Iced Latte', description: null, displayName: 'Demo Coffee Co.', payeeUsername: 'demo', brandColor: '#084C4E', usdAmount: 10, mode: 'live' },        quotePreview: { basePi: 20, bufferPercent: 2, bufferPi: 0.4, networkFeePi: 0.01, totalPi: 20.4, piUsdRate: 0.5, source: 'median(gateio,okx)', fetchedAt: Date.now() }      }), { status: 200, headers: { 'content-type': 'application/json' } });    }    return originalFetch(input, options);  };})()";
        await page.send('Page.addScriptToEvaluateOnNewDocument', { source: initialize });
        await page.goto(base + '/page');
        await page.waitForFunction(() => typeof (globalThis as any).renderTest === 'function');
        await page.evaluate("window.renderTest('publicCheckout', { slug: 'demo-public' })");
        await page.waitForSelector('[data-copy-exact-amount]');

        // The loaded quote expires at 1,090,000 ms. Advance the clock without firing timers.
        await page.evaluate('window.__now = 1090000');
        await page.click('[data-copy-exact-amount]');
        expect(await page.evaluate<string[]>("window.__copied")).toEqual([]);
        await page.waitForFunction(() => (globalThis as any).document.querySelector('[data-copy-exact-amount]')?.textContent === 'Quote expired');
        expect(await page.evaluate<boolean>("document.querySelector('[data-copy-exact-amount]').disabled")).toBe(true);

        await page.evaluate("(() => { const b = [...document.querySelectorAll('button')].find(x => /refresh/i.test(x.textContent || '')); if (!b) throw new Error('Refresh quote button not found'); b.click(); })()");
        await page.waitForFunction(() => {
          const b = (globalThis as any).document.querySelector('[data-copy-exact-amount]');
          return !!b && !b.disabled;
        });
        await page.click('[data-copy-exact-amount]');
        expect(await page.evaluate<string[]>("window.__copied")).toEqual(['20.4']);

        await page.evaluate('window.__now = 1180001');
        await page.click('[data-copy-exact-amount]');
        expect(await page.evaluate<string[]>("window.__copied")).toEqual(['20.4']);
        await page.waitForFunction(() => (globalThis as any).document.querySelector('[data-copy-exact-amount]')?.textContent === 'Quote expired');
      });
    }, 120000);
  });

  describe('Chrome test helper', () => {
    let dir = '';
    const profiles = () => fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('pegpay-chrome-'));

    beforeAll(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pegpay-fake-chrome-'));
      const respond = [
        '#!' + process.execPath,
        "const fs=require('fs');",
        "const mode=process.env.FAKE_CHROME_MODE;",
        "const profile=process.argv.find(a=>a.startsWith('--user-data-dir=')).slice(16);",
        "fs.writeFileSync(require('path').join(__dirname,'profile'),profile);",
        "fs.writeFileSync(require('path').join(__dirname,'pid'),String(process.pid));",
        "if(mode==='exit-start')process.exit(7);",
        "const net=require('net');",
        "const input=new net.Socket({fd:3,readable:true,writable:false});",
        "const output=new net.Socket({fd:4,readable:false,writable:true});",
        "let buf='';",
        "input.on('data',chunk=>{buf+=chunk.toString();let i;while((i=buf.indexOf('\0'))>=0){",
        "const raw=buf.slice(0,i);buf=buf.slice(i+1);if(!raw)continue;const m=JSON.parse(raw);",
        "if(m.method==='Test.hang')continue;",
        "if(m.method==='Test.exit')process.exit(9);",
        "let result={};",
        "if(m.method==='Target.getTargets')result={targetInfos:[{type:'page',targetId:'p'}]};",
        "if(m.method==='Target.attachToTarget')result={sessionId:'s'};",
        "const reply=()=>output.write(JSON.stringify({id:m.id,result})+'\0');",
        "if(m.method==='Target.getTargets'&&mode==='slow-start'){setTimeout(reply,1200);continue;}",
        "if(m.method==='Target.getTargets'&&mode==='hang-start'){process.stderr.write('fake Chrome startup stalled\\n');continue;}",
        "reply();",
        "}});",
        "setInterval(()=>{},1000);",
      ].join(String.fromCharCode(10));
      fs.writeFileSync(path.join(dir, 'chrome'), respond, { mode: 0o755 });
    });

    afterEach(() => { delete process.env.FAKE_CHROME_MODE; });
    afterAll(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); });

    const launch = (timeout = 3000) => launchChrome({ width: 390, height: 844 }, {
      executablePath: path.join(dir, 'chrome'),
      commandTimeoutMs: timeout,
    });

    it('rejects a command that times out and cleans up when the callback throws', async () => {
      let profile = '';
      await expect(withChrome(async (page) => {
        profile = page.userDataDir;
        expect(fs.existsSync(profile)).toBe(true);
        await expect(page.send('Test.hang')).rejects.toThrow('CDP command Test.hang timed out after 1000ms');
        await expect(page.send('Page.enable')).resolves.toEqual({});
        throw new Error('callback failed');
      }, { width: 390, height: 844 }, { executablePath: path.join(dir, 'chrome'), commandTimeoutMs: 1000 }))
        .rejects.toThrow('callback failed');
      expect(profile).not.toBe('');
      expect(fs.existsSync(profile)).toBe(false);
      const pid = Number(fs.readFileSync(path.join(dir, 'pid'), 'utf8'));
      expect(() => process.kill(pid, 0)).toThrow();
    });

    it('rejects pending commands when Chrome exits early', async () => {
      const page = await launch();
      try {
        const hung = page.send('Test.hang');
        const exiting = page.send('Test.exit');
        await expect(hung).rejects.toThrow(/Chrome exited early/);
        await expect(exiting).rejects.toThrow(/Chrome exited early/);
        await expect(page.send('Page.enable')).rejects.toThrow(/Chrome exited early/);
      } finally {
        await page.close();
      }
      expect(fs.existsSync(page.userDataDir)).toBe(false);
    });

    it('separates slow Chrome startup from the per-command timeout', async () => {
      const executable = path.join(dir, 'chrome-slow');
      const source = fs.readFileSync(path.join(dir, 'chrome'), 'utf8')
        .replace("const mode=process.env.FAKE_CHROME_MODE;", "const mode='slow-start';");
      fs.writeFileSync(executable, source, { mode: 0o755 });
      const page = await launchChrome({ width: 390, height: 844 }, {
        executablePath: executable,
        commandTimeoutMs: 500,
      });
      try {
        await expect(page.send('Page.enable')).resolves.toEqual({});
        await expect(page.send('Test.hang')).rejects.toThrow('CDP command Test.hang timed out after 500ms');
      } finally {
        await page.close();
      }
      expect(fs.existsSync(page.userDataDir)).toBe(false);
    });

    it('fails a bounded startup, reports Chrome stderr and removes the process and profile', async () => {
      const executable = path.join(dir, 'chrome-hung');
      const source = fs.readFileSync(path.join(dir, 'chrome'), 'utf8')
        .replace("const mode=process.env.FAKE_CHROME_MODE;", "const mode='hang-start';");
      fs.writeFileSync(executable, source, { mode: 0o755 });
      await expect(launchChrome({ width: 390, height: 844 }, {
        executablePath: executable,
        startupTimeoutMs: 1000,
        commandTimeoutMs: 3000,
      })).rejects.toThrow(/Chrome startup timed out after 1000ms during CDP command Target.getTargets[\s\S]*fake Chrome startup stalled/);
      const profile = fs.readFileSync(path.join(dir, 'profile'), 'utf8');
      expect(fs.existsSync(profile)).toBe(false);
      const pid = Number(fs.readFileSync(path.join(dir, 'pid'), 'utf8'));
      expect(() => process.kill(pid, 0)).toThrow();
    });

    it('fails startup and removes the profile when Chrome exits during launch', async () => {
      const executable = path.join(dir, 'chrome-exit');
      const source = fs.readFileSync(path.join(dir, 'chrome'), 'utf8')
        .replace("const mode=process.env.FAKE_CHROME_MODE;", "const mode='exit-start';");
      fs.writeFileSync(executable, source, { mode: 0o755 });
      const before = new Set(profiles());
      await expect(launchChrome({ width: 390, height: 844 }, { executablePath: executable, commandTimeoutMs: 3000 }))
        .rejects.toThrow(/Chrome exited early/);
      const profile = fs.readFileSync(path.join(dir, 'profile'), 'utf8');
      expect(fs.existsSync(profile)).toBe(false);
      expect(profiles().filter((p) => !before.has(p))).toEqual([]);
    });
  });
});
