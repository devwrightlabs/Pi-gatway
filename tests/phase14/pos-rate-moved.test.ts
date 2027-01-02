import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import { AddressInfo } from 'net';
import { execFileSync } from 'child_process';
import { withChrome, CdpPage } from './cdp-chrome';
import { formatExactPi } from '../../client/src/utils/piFormat';

const root = path.resolve(__dirname, '../..');

async function bundleBuyerClient(): Promise<string> {
  const entry = path.join(root, 'tests', '.pos-banner-client-entry-' + process.pid + '.ts');
  const content = [
    "import React from 'react';",
    "import { createRoot } from 'react-dom/client';",
    "import { flushSync } from 'react-dom';",
    'import App from ' + JSON.stringify(path.join(root, 'client/src/App')) + ';',
    'import { FeaturesProvider } from ' + JSON.stringify(path.join(root, 'client/src/features/useFeatures')) + ';',
    '(window as any).renderBuyer = () => {',
    "  const root = createRoot(document.getElementById('root')!);",
    '  flushSync(() => root.render(React.createElement(FeaturesProvider, null, React.createElement(App))));',
    '};',
  ].join('\n');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pegpay-display-bundle-'));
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
    ].join('\n');
    execFileSync(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
    return fs.readFileSync(out, 'utf8');
  } finally {
    fs.rmSync(entry, { force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
}



describe('POS confirmation rate-moved banner', () => {
  let bundle = '';
  let server: http.Server;
  let base = '';
  let rate = 1.02;
  let finalPi = 100;
  let posts: unknown[] = [];

  const charge = () => ({ id: 'pos-banner', chargeId: 'charge-banner', usdAmount: 12.5, piAmount: finalPi, status: 'pending', mode: 'test', note: 'Banner test' });

  beforeAll(async () => {
    bundle = await bundleBuyerClient();
    const dist = path.join(root, 'client/dist');
    server = http.createServer((req, res) => {
      const u = new URL(req.url || '/', 'http://127.0.0.1');
      const json = (status: number, value: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(value));
      };
      if (u.pathname === '/buyer-client.js') {
        res.writeHead(200, { 'content-type': 'application/javascript' });
        res.end(bundle);
      } else if (u.pathname === '/v1/dashboard/price' || u.pathname === '/v1/rate') {
        json(200, { piUsdRate: rate, source: 'mock', fetchedAt: Date.now() });
      } else if (u.pathname === '/v1/dashboard/pos/charges' && req.method === 'POST') {
        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => {
          posts.push(JSON.parse(body || '{}'));
          json(201, { posCharge: charge(), payUrl: '/pay/pos/pos-banner', qrPayload: '/pay/pos/pos-banner' });
        });
      } else if (u.pathname === '/v1/dashboard/pos/charges') {
        json(200, { posCharges: [] });
      } else if (u.pathname === '/v1/dashboard/pos/charges/pos-banner') {
        json(200, { posCharge: charge() });
      } else if (u.pathname.startsWith('/v1/')) {
        json(404, {});
      } else if (u.pathname.startsWith('/assets/')) {
        const file = path.join(dist, 'assets', path.basename(u.pathname));
        if (u.pathname.endsWith('.css') && fs.existsSync(file)) {
          res.writeHead(200, { 'content-type': 'text/css' });
          res.end(fs.readFileSync(file));
        } else {
          res.writeHead(404);
          res.end();
        }
      } else {
        const built = fs.existsSync(path.join(dist, 'index.html')) ? path.join(dist, 'index.html') : path.join(root, 'client/index.html');
        const html = fs.readFileSync(built, 'utf8')
          .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
          .replace(/<link\b[^>]*rel="modulepreload"[^>]*>/gi, '')
          .replace('</body>', '<script src="/buyer-client.js"></script></body>');
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(html);
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  }, 90000);

  afterAll(async () => {
    if (server) {
      (server as http.Server & { closeAllConnections?: () => void }).closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  let sequence = 0;
  async function wait(page: CdpPage, condition: string): Promise<void> {
    const start = Date.now();
    while (Date.now() - start < 10000) {
      if (await page.evaluate<boolean>(condition)) return;
      await new Promise((r) => setTimeout(r, 40));
    }
    throw new Error('Timed out waiting for ' + condition + ': ' + await page.evaluate<string>('document.body.innerText'));
  }

  async function open(page: CdpPage): Promise<void> {
    const blank = base + '/__blank?' + (++sequence);
    await page.send('Page.navigate', { url: blank });
    await wait(page, 'document.readyState === "complete" && location.href === ' + JSON.stringify(blank));
    await page.send('Page.navigate', { url: base + '/pos' });
    await wait(page, 'location.pathname === "/pos" && typeof window.renderBuyer === "function"');
    await page.evaluate('localStorage.clear(); localStorage.setItem("pipeg_token", "banner-test-session"); window.renderBuyer();');
    await wait(page, 'document.body.textContent.includes("Generate Pi QR")');
  }

  async function click(page: CdpPage, label: string): Promise<void> {
    const ok = await page.evaluate<boolean>('(() => { const b=[...document.querySelectorAll("button")].find(e=>e.textContent.trim()===' + JSON.stringify(label) + '); if(!b)return false;b.click();return true;})()');
    expect({ label, clicked: ok }).toEqual({ label, clicked: true });
  }

  async function screenshot(page: CdpPage, name: string): Promise<void> {
    const dir = process.env.PEGPAY_SCREENSHOT_DIR;
    if (!dir) return;
    fs.mkdirSync(dir, { recursive: true });
    await page.evaluate('window.scrollTo(0, 0)');
    const shot = await page.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
    fs.writeFileSync(path.join(dir, name), Buffer.from(shot.data, 'base64'));
  }

  async function run(final: number, moved: boolean, initialPi = 25.5): Promise<void> {
    // Default entry is 12.50. Rate 1.02 gives 12.5 Pi; rate 0.5 gives 25.5 Pi.
    rate = initialPi === 100 ? 0.1275 : 0.5;
    finalPi = final;
    posts = [];
    await withChrome(async (page) => {
      await open(page);
      await click(page, 'Generate Pi QR');
      await wait(page, '!!document.querySelector("[data-pos-confirm]")');
      const preview = await page.evaluate<string>('document.querySelector("[data-pos-confirm-amount]").textContent.replace(/\\s+/g, " ").trim()');
      expect(preview).toBe('Buyer pays about ' + formatExactPi(initialPi) + ' Pi. The final amount locks when you confirm.');
      expect(preview.toLowerCase()).not.toContain('rate locked');
      expect(posts).toEqual([]);
      expect(await page.evaluate<string>('document.body.textContent')).not.toContain('Customer scans to pay');

      await click(page, 'Confirm');
      await wait(page, 'document.body.textContent.includes("Customer scans to pay")');
      expect(posts).toEqual([{ usdAmount: 12.5, mode: 'test' }]);
      const state = await page.evaluate<{ banner: string | null; text: string; qr: number }>('(() => { const b=document.querySelector("[data-pos-rate-moved]"); const s=[...document.querySelectorAll("section")].find(e=>e.textContent.includes("Customer scans to pay")); return {banner:b?b.textContent.replace(/\\s+/g," ").trim():null,text:s?s.textContent:"",qr:s?s.querySelectorAll("svg[role=img], svg").length:0}; })()');
      if (moved) {
        expect(state.banner).toBe('Rate moved: buyer pays ' + formatExactPi(final) + ' Pi.');
      } else {
        expect(state.banner).toBeNull();
        expect(await page.evaluate<string>('document.body.textContent')).not.toContain('Rate moved:');
      }
      expect(state.text.replace(/\s+/g, ' ')).toContain(formatExactPi(final) + ' Pi');
      expect(state.qr).toBeGreaterThan(0);
      if (moved && process.env.PEGPAY_SCREENSHOT_DIR && final === 26.123456) await screenshot(page, 'pos-rate-moved-390.png');
    }, { width: 390, height: 844 });
  }

  it('shows the rate-moved banner when the final amount increases by more than 0.5%', () => run(26.123456, true), 60000);
  it('shows the rate-moved banner when the final amount decreases by more than 0.5%', () => run(25.3, true), 60000);
  it('hides the rate-moved banner when the final amount is unchanged', () => run(25.5, false), 60000);
  it('hides the rate-moved banner when the difference is within 0.5%', () => run(25.6, false), 60000);
  it('hides the rate-moved banner when the difference is exactly 0.5%', () => run(100.5, false, 100), 60000);
});
