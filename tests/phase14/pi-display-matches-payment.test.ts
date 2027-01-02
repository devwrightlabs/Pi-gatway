
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { createApp } from '../../src/api/app';
import { openDb, injectDb, resetDb, Db } from '../../src/db';
import { resetConfig } from '../../src/config';
import { createMockPriceProvider } from '../helpers/factories';
import { resetPriceService } from '../../src/price/service';
import { withChrome, CdpPage } from './cdp-chrome';
import { formatExactPi } from '../../client/src/utils/piFormat';
import http from 'http';
import { AddressInfo } from 'net';

const root = path.resolve(__dirname, '../..');

async function bundleBuyerClient(): Promise<string> {
  const entry = path.join(root, 'tests', '.pi-display-client-entry-' + process.pid + '.ts');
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

function seed(db: Db): void {
  const now = Date.now();
  const later = now + 3600000;
  db.prepare("INSERT INTO merchants (id,name,pi_payee_username,created_at,updated_at) VALUES ('disp-m','Display Shop','displayshop',?,?)").run(now, now);
  db.prepare("INSERT INTO checkout_links (id,merchant_id,slug,title,display_name,usd_amount,mode,active,created_at,updated_at) VALUES ('disp-link','disp-m','disp-pay','Display Latte','Display Shop',10,'live',1,?,?)").run(now, now);
  const rows: Array<[string, number, string]> = [
    ['disp-receipt', 123.456789, 'completed'],
    ['disp-receipt-int', 100, 'completed'],
    ['disp-pos', 17.0748, 'pending'],
    ['disp-pos-int', 100, 'pending'],
  ];
  for (const [id, pi, state] of rows) {
    const paid = state === 'completed';
    db.prepare("INSERT INTO quotes (id,merchant_id,usd_amount,pi_amount,pi_usd_rate,buffer,source,status,expires_at,created_at) VALUES (?,'disp-m',10,?,0.5,0.02,'mock',?,?,?)")
      .run('q-' + id, pi, paid ? 'consumed' : 'pending', later, now);
    db.prepare("INSERT INTO charges (id,merchant_id,quote_id,idempotency_key,product_ref,usd_amount,pi_amount_quoted,pi_amount_paid,pi_usd_rate,status,metadata,entitlement_granted,mode,created_at,completed_at) VALUES (?,'disp-m',?,?,'checkout:disp-pay',10,?,?,0.5,?,'{}',?,'live',?,?)")
      .run(id, 'q-' + id, 'idem-' + id, pi, paid ? pi : null, state, paid ? 1 : 0, now, paid ? now : null);
  }
  db.prepare("INSERT INTO refunds (id,charge_id,merchant_id,usd_amount,pi_amount,reason,status,created_at) VALUES ('disp-refund','disp-receipt','disp-m',1,1.234567,'Partial refund','completed',?)").run(now);
  db.prepare("INSERT INTO pos_charges (id,merchant_id,charge_id,quote_id,usd_amount,pi_amount,pi_usd_rate,note,mode,status,created_at) VALUES ('disp-pos','disp-m','disp-pos','q-disp-pos',10,17.0748,0.5,'Fractional counter','live','pending',?)").run(now);
  db.prepare("INSERT INTO pos_charges (id,merchant_id,charge_id,quote_id,usd_amount,pi_amount,pi_usd_rate,note,mode,status,created_at) VALUES ('disp-pos-int','disp-m','disp-pos-int','q-disp-pos-int',10,100,0.5,'Integer counter','live','pending',?)").run(now);
  db.prepare("INSERT INTO invoices (id,merchant_id,customer_handle,title,usd_amount,interval,due_date,status,charge_id,mode,created_at,updated_at) VALUES ('disp-invoice','disp-m','@buyer','Display Invoice',10,'one_time',?,'open',NULL,'live',?,?)").run(later, now, now);
  db.prepare("INSERT INTO price_snapshots (id,provider,pi_usd_rate,fetched_at) VALUES ('disp-price','mock',0.5,?)").run(now);
}

const PI_STUB = "(() => { window.__payments = []; window.Pi = { init: async () => {}, authenticate: async () => ({ accessToken: 'display-token', user: { username: 'buyer' } }), createPayment: (payment) => { window.__payments.push(payment && payment.amount); } }; })()";

function compact(text: string): string {
  return text.split(String.fromCharCode(10)).join('');
}

describe('buyer Pi display matches Pi.createPayment', () => {
  let db: Db;
  let dir = '';
  let bundle = '';
  let server: http.Server;
  let base = '';
  const previousEnv = { ...process.env };

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    process.env.PI_PRICE_SOURCE = 'mock';
    resetConfig();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pegpay-display-test-'));
    db = openDb(path.join(dir, 'display.db'));
    injectDb(db);
    seed(db);
    createMockPriceProvider(0.5);
    bundle = await bundleBuyerClient();
    const app = createApp();
    server = http.createServer((req, res) => {
      const u = new URL(req.url || '/', 'http://127.0.0.1');
      if (u.pathname === '/buyer-client.js') {
        res.writeHead(200, { 'content-type': 'application/javascript' });
        res.end(bundle);
        return;
      }
      if (u.pathname.startsWith('/v1/')) {
        (app as unknown as http.RequestListener)(req, res);
        return;
      }
      const index = fs.readFileSync(path.join(root, 'client/index.html'), 'utf8')
        .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
        .replace('</body>', '<script>' + PI_STUB + '<\/script><script src="/buyer-client.js"><\/script></body>');
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(index);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  }, 90000);

  afterAll(async () => {
    if (server) {
      (server as http.Server & { closeAllConnections?: () => void }).closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    resetDb();
    resetPriceService();
    for (const k of ['NODE_ENV', 'PI_PRICE_SOURCE']) {
      if (previousEnv[k] === undefined) delete process.env[k];
      else process.env[k] = previousEnv[k];
    }
    resetConfig();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  async function open(page: CdpPage, route: string, expected: string): Promise<void> {
    await page.send('Page.navigate', { url: base + route });
    const start = Date.now();
    let rendered = false;
    while (Date.now() - start < 12000) {
      if (!rendered) {
        rendered = await page.evaluate<boolean>('(() => { if (typeof window.renderBuyer !== "function") return false; window.renderBuyer(); return true; })()');
      }
      const found = await page.evaluate<boolean>('typeof window.renderBuyer === "function" && document.body && document.body.textContent.includes(' + JSON.stringify(expected) + ')');
      if (found) return;
      await new Promise((r) => setTimeout(r, 40));
    }
    throw new Error('Timed out waiting for ' + expected + ' on ' + route + ': ' + await page.evaluate<string>('document.body.innerText'));
  }

  async function clickSelector(page: CdpPage, selector: string): Promise<void> {
    const ok = await page.evaluate<boolean>('(() => { const b = document.querySelector(' + JSON.stringify(selector) + '); if (!b) return false; b.click(); return true; })()');
    expect(ok).toBe(true);
  }

  async function waitPayment(page: CdpPage): Promise<number | string> {
    const start = Date.now();
    while (Date.now() - start < 10000) {
      const amount = await page.evaluate<number | string | null>('(window.__payments && window.__payments.length) ? window.__payments[window.__payments.length - 1] : null');
      if (amount !== null && amount !== undefined) return amount;
      await new Promise((r) => setTimeout(r, 40));
    }
    throw new Error('createPayment was not called: ' + await page.evaluate<string>('document.body.innerText'));
  }

  it('displayed Pi equals the Pi.createPayment amount for fractional and integer fixtures', async () => {
    expect(formatExactPi('100')).toBe('100');
    expect(formatExactPi(100)).toBe('100');
    expect(formatExactPi('172.881356')).toBe('172.881356');
    expect(formatExactPi(5.6916)).toBe('5.6916');
    expect(formatExactPi(17.0748)).toBe('17.0748');
    expect(formatExactPi('123.456789')).toBe('123.456789');
    expect(formatExactPi(-1.234567)).toBe('-1.234567');
    expect(formatExactPi('20.4000000')).toBe('20.4');

    await withChrome(async (page) => {
      await open(page, '/pay/disp-pay', 'Display Latte');
      await clickSelector(page, '[data-pay-cta]');
      const payAmount = await waitPayment(page);
      const payText = compact(await page.evaluate<string>('document.body.innerText'));
      expect(payText).toContain(formatExactPi(payAmount) + ' Pi');

      await open(page, '/invoice/disp-invoice', 'Display Invoice');
      await page.evaluate("(() => { const b=[...document.querySelectorAll('button')].find(e=>/Send .* Pi/.test(e.textContent||'')); if (b) b.click(); })()");
      const invAmount = await waitPayment(page);
      const invText = compact(await page.evaluate<string>('document.body.innerText'));
      expect(invText).toContain(formatExactPi(invAmount) + ' Pi');

      await open(page, '/pay/pos/disp-pos', 'Fractional counter');
      const posText = compact(await page.evaluate<string>('document.body.innerText'));
      expect(posText).toContain('17.0748 Pi');
      await clickSelector(page, '[data-pos-pay-cta]');
      const posAmount = await waitPayment(page);
      expect(formatExactPi(posAmount)).toBe('17.0748');
      expect(posText).toContain(formatExactPi(posAmount) + ' Pi');

      await open(page, '/pay/pos/disp-pos-int', 'Integer counter');
      const intPos = compact(await page.evaluate<string>('document.body.innerText'));
      expect(intPos).toContain('100 Pi');
      await clickSelector(page, '[data-pos-pay-cta]');
      const intAmount = await waitPayment(page);
      expect(formatExactPi(intAmount)).toBe('100');

      await open(page, '/receipt/disp-receipt', '123.456789');
      const receipt = compact(await page.evaluate<string>('document.body.innerText'));
      expect(receipt).toContain('123.456789 Pi');
      expect(receipt).toContain('-1.234567 Pi');
      expect(receipt).not.toContain('123.46 Pi');

      await open(page, '/receipt/disp-receipt-int', '100');
      const intReceipt = compact(await page.evaluate<string>('document.body.innerText'));
      expect(intReceipt).toContain('100 Pi');
    });
  }, 120000);
});
