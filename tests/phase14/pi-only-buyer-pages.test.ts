import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import { AddressInfo } from 'net';
import { execFileSync } from 'child_process';
import request from 'supertest';
import { createApp } from '../../src/api/app';
import { withSpaRouteTitle } from '../../src/api/routes/public-pages';
import { CdpPage, withChrome } from './cdp-chrome';


import { openDb, injectDb, resetDb, Db } from '../../src/db';
import { resetConfig } from '../../src/config';
import { createMockPriceProvider } from '../helpers/factories';
import { resetPriceService } from '../../src/price/service';

const root = path.resolve(__dirname, '../..');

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

async function bundleBuyerClient(): Promise<string> {
  const entry = path.join(root, 'tests', '.pi-only-client-entry-' + process.pid + '.ts');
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

type Source = 'express' | 'worker';
type ResponseData = { status: number; body: string };
interface Case {
  name: string;
  route: string;
  api: string;
  marker: string;
}
const CASES: Case[] = [
  { name: 'pay pending', route: '/pay/buyer-pay', api: '/v1/public/checkout/buyer-pay', marker: 'Buyer Test Latte' },
  { name: 'pay expired', route: '/pay/buyer-pay?lock=1', api: '/v1/public/checkout/buyer-pay', marker: 'Buyer Test Latte' },
  { name: 'pay confirmed', route: '/pay/buyer-pay', api: '/v1/public/checkout/buyer-pay', marker: 'Buyer Test Latte' },
  { name: 'invoice open', route: '/invoice/buyer-invoice', api: '/v1/public/invoices/buyer-invoice', marker: 'Buyer Test Invoice' },
  { name: 'invoice paid', route: '/invoice/buyer-invoice-paid', api: '/v1/public/invoices/buyer-invoice-paid', marker: 'Buyer Test Invoice' },
  { name: 'invoice overdue', route: '/invoice/buyer-invoice-overdue', api: '/v1/public/invoices/buyer-invoice-overdue', marker: 'Buyer Test Invoice' },
  { name: 'receipt pending', route: '/receipt/buyer-pending', api: '/v1/public/receipts/buyer-pending', marker: 'Pending' },
  { name: 'receipt confirmed', route: '/receipt/buyer-paid', api: '/v1/public/receipts/buyer-paid', marker: 'Confirmed' },
  { name: 'receipt expired', route: '/receipt/buyer-expired', api: '/v1/public/receipts/buyer-expired', marker: 'Expired' },
  { name: 'POS pending', route: '/pay/pos/buyer-pos', api: '/v1/public/pos/buyer-pos', marker: 'Buyer Test counter order' },
  { name: 'POS paid', route: '/pay/pos/buyer-pos-paid', api: '/v1/public/pos/buyer-pos-paid', marker: 'Paid ✓ — View Receipt' },
  { name: 'POS expired', route: '/pay/pos/buyer-pos-expired', api: '/v1/public/pos/buyer-pos-expired', marker: 'Buyer Test counter order' },
];

function seed(db: Db): void {
  const now = Date.now();
  const later = now + 3600000;
  db.prepare("INSERT INTO merchants (id,name,pi_payee_username,created_at,updated_at) VALUES ('buyer-m','Buyer Test Shop','buyershop',?,?)").run(now, now);
  db.prepare("INSERT INTO checkout_links (id,merchant_id,slug,title,display_name,usd_amount,mode,active,created_at,updated_at) VALUES ('buyer-link','buyer-m','buyer-pay','Buyer Test Latte','Buyer Test Shop',10,'test',1,?,?)").run(now, now);
  for (const [id, state] of [['buyer-paid', 'completed'], ['buyer-pending', 'pending'], ['buyer-expired', 'expired'], ['buyer-pos', 'pending'], ['buyer-pos-paid', 'completed'], ['buyer-pos-expired', 'expired']]) {
    const expired = state === 'expired';
    const paid = state === 'completed';
    const created = expired ? now - 3600000 : now;
    db.prepare("INSERT INTO quotes (id,merchant_id,usd_amount,pi_amount,pi_usd_rate,buffer,source,status,expires_at,created_at) VALUES (?,'buyer-m',10,20.4,0.5,0.02,'mock',?,?,?)")
      .run('q-' + id, paid ? 'consumed' : expired ? 'expired' : 'pending', expired ? now - 1800000 : later, created);
    db.prepare("INSERT INTO charges (id,merchant_id,quote_id,idempotency_key,product_ref,usd_amount,pi_amount_quoted,pi_amount_paid,pi_usd_rate,status,metadata,entitlement_granted,mode,created_at,completed_at) VALUES (?,'buyer-m',?,?,'checkout:buyer-pay',10,20.4,?,0.5,?,'{\"customerHandle\":\"@buyer\"}',?,'test',?,?)")
      .run(id, 'q-' + id, 'idem-' + id, paid ? 20.4 : null, expired ? 'pending' : state, paid ? 1 : 0, created, paid ? now : null);
    if (id.startsWith('buyer-pos')) {
      db.prepare("INSERT INTO pos_charges (id,merchant_id,charge_id,quote_id,usd_amount,pi_amount,pi_usd_rate,note,mode,status,created_at) VALUES (?,'buyer-m',?,?,10,20.4,0.5,'Buyer Test counter order','test',?,?)")
        .run(id, id, 'q-' + id, state, created);
    }
  }
  db.prepare("INSERT INTO refunds (id,charge_id,merchant_id,usd_amount,pi_amount,reason,status,created_at) VALUES ('buyer-refund','buyer-paid','buyer-m',1,2,'Partial refund','completed',?)").run(now);
  for (const [id, state, charge] of [['buyer-invoice', 'open', null], ['buyer-invoice-paid', 'paid', 'buyer-paid'], ['buyer-invoice-overdue', 'overdue', null]]) {
    db.prepare("INSERT INTO invoices (id,merchant_id,customer_handle,title,usd_amount,interval,due_date,status,charge_id,mode,created_at,updated_at) VALUES (?,'buyer-m','@buyer','Buyer Test Invoice',10,'one_time',?,?,?,'test',?,?)")
      .run(id, later, state, charge, now, now);
  }
  db.prepare("INSERT INTO price_snapshots (id,provider,pi_usd_rate,fetched_at) VALUES ('buyer-price','mock',0.5,?)").run(now);
}

function assertPiOnly(where: string, text: string): void {
  const hits = text.split('\n').filter((line) => /[$π]|\bUSD\b|\bdollars?\b/i.test(line));
  expect({ where, hits }).toEqual({ where, hits: [] });
}

function workerGet(dbFile: string): Record<string, ResponseData> {
  const paths = [...new Set(CASES.flatMap((c) => [c.route.split('?')[0], c.api]).concat(['/pos']))];
  const script = [
    'const {createRequire}=await import("node:module");',
    'const require=createRequire(' + JSON.stringify(path.join(root, 'package.json')) + ');',
    'const Database=require("better-sqlite3");',
    'const db=new Database(' + JSON.stringify(dbFile) + ');',
    'const worker=(await import(' + JSON.stringify(path.join(root, 'cloudflare/worker.js')) + ')).default;',
    'const norm=v=>v===undefined?null:typeof v==="boolean"?Number(v):v;',
    'const stmt=(sql,args=[])=>({bind:(...a)=>stmt(sql,a),async first(col){const r=db.prepare(sql).get(...args.map(norm));return r===undefined?null:col?r[col]:r;},async all(){return {results:db.prepare(sql).all(...args.map(norm)),success:true};},async run(){const r=db.prepare(sql).run(...args.map(norm));return {success:true,meta:{changes:r.changes,last_row_id:Number(r.lastInsertRowid)}};}});',
    'const DB={prepare:s=>stmt(s),async batch(list){const out=[];for(const s of list)out.push(await s.run());return out;},async exec(sql){db.exec(sql);return {};}};',
    'globalThis.fetch=async()=>{throw new Error("External network disabled in buyer-page test");};',
    'const out={};',
    'for(const p of ' + JSON.stringify(paths) + '){const r=await worker.fetch(new Request("https://pi-gateway-app.pages.dev"+p),{DB});out[p]={status:r.status,body:await r.text()};}',
    'db.close();',
    'process.stdout.write("\\nRESULT"+JSON.stringify(out)+"\\n");',
  ].join('\n');
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 20 * 1024 * 1024,
  });
  return JSON.parse((out.split('\n').find((l) => l.startsWith('RESULT')) as string).slice(6)) as Record<string, ResponseData>;
}

describe('Pi-only buyer pages on Express and Worker', () => {
  const data: Record<Source, Record<string, ResponseData>> = { express: {}, worker: {} };
  let source: Source = 'express';
  let db: Db;
  let dir = '';
  let bundle = '';
  let server: http.Server;
  let base = '';
  let signedPass = false;
  let posMerchant = false;
  const previousEnv = { ...process.env };

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    process.env.PI_PRICE_SOURCE = 'mock';
    resetConfig();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pegpay-buyer-test-'));
    const dbFile = path.join(dir, 'express.db');
    db = openDb(dbFile);
    injectDb(db);
    seed(db);
    createMockPriceProvider(0.5);
    const workerFile = path.join(dir, 'worker.db');
    await db.backup(workerFile);
    data.worker = workerGet(workerFile);

    process.env.NODE_ENV = 'development';
    try {
      const app = createApp();
      const paths = [...new Set(CASES.flatMap((c) => [c.route.split('?')[0], c.api]).concat(['/pos']))];
      for (const p of paths) {
        const res = await request(app).get(p);
        let body = res.text;
        // CI builds the client first; allow a source-only checkout to use the same SPA shell.
        if (!p.startsWith('/v1/') && res.status === 200 && !body.includes('<meta name="description"')) {
          body = withSpaRouteTitle(fs.readFileSync(path.join(root, 'client/index.html'), 'utf8'), p);
        }
        data.express[p] = { status: res.status, body };
      }
    } finally {
      process.env.NODE_ENV = 'test';
    }

    bundle = await bundleBuyerClient();
    server = http.createServer((req, res) => {
      const u = new URL(req.url || '/', 'http://127.0.0.1');
      const json = (status: number, value: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(value));
      };
      const current = data[source];
      if (u.pathname === '/buyer-client.js') {
        res.writeHead(200, { 'content-type': 'application/javascript' });
        res.end(bundle);
      } else if (current[u.pathname] && u.pathname.startsWith('/v1/')) {
        res.writeHead(current[u.pathname].status, { 'content-type': 'application/json' });
        res.end(current[u.pathname].body);
      } else if (current[u.pathname]) {
        res.writeHead(current[u.pathname].status, { 'content-type': 'text/html' });
        res.end(current[u.pathname].body
          .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
          .replace(/<link\b[^>]*rel="stylesheet"[^>]*>/gi, '')
          .replace('</body>', '<script src="/buyer-client.js"><\/script></body>'));
      } else if (u.pathname === '/v1/receipts/buyer-paid' && signedPass) {
        json(200, {
          receipt: { payment_id: 'buyer-paid', amount_pi: '20.4000000', paid_at: Math.floor(Date.now() / 1000), merchant_id: 'buyer-m', kid: 'test' },
          qr: 'buyer-test-receipt', typedCode: 'TEST', shortCode: 'TEST', expiresAt: Math.floor(Date.now() / 1000) + 60,
          merchantName: 'Buyer Test Shop', usdAmount: 10,
        });
      } else if (u.pathname === '/v1/public/checkout/buyer-pay/simulate-test' && req.method === 'POST') {
        json(200, { simulated: true, mode: 'test', charge: { id: 'buyer-paid', status: 'completed', usdAmount: 10, piAmountQuoted: 20.4, piAmountPaid: 20.4, piPaymentId: 'buyer-payment', completedAt: Date.now() }, receiptUrl: '/receipt/buyer-paid' });
      } else if (u.pathname === '/v1/dashboard/price') {
        json(200, { piUsdRate: 0.5, source: 'mock', fetchedAt: Date.now() });
      } else if (u.pathname === '/v1/dashboard/pos/charges' && posMerchant) {
        const pending = { id: 'buyer-pos', chargeId: 'buyer-pos', usdAmount: 10, piAmount: 20.4, status: 'pending', note: 'Buyer Test counter order' };
        if (req.method === 'POST') json(201, { posCharge: pending, payUrl: '/pay/pos/buyer-pos', qrPayload: 'buyer-test' });
        else json(200, { posCharges: [{ id: 'buyer-pos-paid', chargeId: 'buyer-pos-paid', usdAmount: 10, piAmount: 20.4, status: 'completed', note: 'Previous sale' }] });
      } else if (u.pathname === '/v1/dashboard/pos/charges/buyer-pos/simulate' && posMerchant) {
        json(200, { posCharge: { id: 'buyer-pos', chargeId: 'buyer-pos', usdAmount: 10, piAmount: 20.4, status: 'completed', note: 'Buyer Test counter order' } });
      } else if (u.pathname === '/v1/dashboard/pos/charges/buyer-pos' && posMerchant) {
        json(200, { posCharge: { id: 'buyer-pos', chargeId: 'buyer-pos', usdAmount: 10, piAmount: 20.4, status: 'pending', note: 'Buyer Test counter order' } });
      } else {
        json(404, {});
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
    resetDb();
    resetPriceService();
    for (const k of ['NODE_ENV', 'PI_PRICE_SOURCE']) {
      if (previousEnv[k] === undefined) delete process.env[k];
      else process.env[k] = previousEnv[k];
    }
    resetConfig();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  let sequence = 0;
  async function open(page: CdpPage, route: string, expected: string): Promise<void> {
    const blank = base + '/__buyer-blank?' + (++sequence);
    await page.send('Page.navigate', { url: blank });
    const start = Date.now();
    while (!(await page.evaluate<boolean>('document.readyState === "complete" && location.href === ' + JSON.stringify(blank)))) {
      if (Date.now() - start > 8000) throw new Error('timeout waiting for intermediate page');
      await new Promise((r) => setTimeout(r, 30));
    }
    await page.send('Page.navigate', { url: base + route });
    await waitText(page, expected, true);
  }

  async function waitText(page: CdpPage, expected: string, render = false): Promise<void> {
    const start = Date.now();
    let rendered = false;
    while (Date.now() - start < 10000) {
      if (render && !rendered) {
        rendered = await page.evaluate<boolean>('(() => { if (typeof window.renderBuyer !== "function") return false; localStorage.clear(); ' +
          'localStorage.setItem("pegpay_offline_verification_log_v1", JSON.stringify(' + JSON.stringify([
            { payment_id: 'buyer-paid', amount_pi: '20.4000000', short_code: 'TEST', verified_at: Math.floor(Date.now() / 1000), sync_status: 'synced' },
          ]) + ')); ' +
          (posMerchant ? 'localStorage.setItem("pipeg_token","buyer-test-session");' : '') +
          'window.renderBuyer(); return true; })()');
      }
      const found = await page.evaluate<boolean>('typeof window.renderBuyer === "function" && document.body.textContent.includes(' + JSON.stringify(expected) + ')');
      if (found) {
        await new Promise((r) => setTimeout(r, 100));
        return;
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    const text = await page.evaluate<string>('document.body.innerText');
    throw new Error('Timed out waiting for "' + expected + '" on ' + source + ': ' + text);
  }

  async function clickText(page: CdpPage, text: string): Promise<void> {
    const ok = await page.evaluate<boolean>('(() => {const b=[...document.querySelectorAll("button")].find(e=>e.textContent.trim()===' + JSON.stringify(text) + ') || [...document.querySelectorAll("button")].find(e=>e.textContent.includes(' + JSON.stringify(text) + ')); if(!b)return false;b.click();return true;})()');
    expect({ text, clicked: ok }).toEqual({ text, clicked: true });
  }

  async function audit(page: CdpPage, where: string): Promise<string> {
    const text = await page.evaluate<string>(AUDIT);
    assertPiOnly(source + ' ' + where, text);
    expect(text).toMatch(/\d[\d.,]*\s*Pi/);
    return text;
  }

  for (const s of ['express', 'worker'] as const) {
    it(s + ': served buyer pages and metadata are Pi-only and API amounts remain unchanged', () => {
      for (const p of [...new Set(CASES.map((c) => c.route.split('?')[0]).concat(['/pos']))]) {
        expect({ p, status: data[s][p].status }).toEqual({ p, status: 200 });
        expect(data[s][p].body).toMatch(/<meta name="description"/);
        assertPiOnly(s + ' served ' + p, htmlText(data[s][p].body));
      }
      for (const c of CASES) {
        const api = data[s][c.api];
        expect({ api: c.api, status: api.status }).toEqual({ api: c.api, status: 200 });
        const body = JSON.parse(api.body) as Record<string, { usdAmount?: number }>;
        const resource = body.checkout || body.invoice || body.receipt || body.pos;
        expect(resource.usdAmount).toBe(10);
      }
      expect(JSON.parse(data[s]['/v1/public/receipts/buyer-expired'].body).receipt.status).toBe('expired');
      const receipt = db.prepare('SELECT usd_amount, pi_amount_paid FROM charges WHERE id=?').get('buyer-paid');
      expect(receipt).toEqual({ usd_amount: 10, pi_amount_paid: 20.4 });
    });

    it(s + ': rendered buyer pages are Pi-only in pending, confirmed and expired states', async () => {
      source = s;
      posMerchant = false;
      signedPass = true;
      const failures: string[] = [];
      await withChrome(async (page) => {
        for (const c of CASES) {
          try {
            await open(page, c.route, c.marker);
            if (c.name === 'pay expired') {
              await waitText(page, 'Refresh quote');
            }
            if (c.name === 'pay confirmed') {
              await page.click('[data-pay-cta]');
              await waitText(page, 'Payment confirmed');
            }
            if (c.name === 'receipt confirmed') {
              await page.waitForSelector('[data-signed-amount]');
            }
            const text = await audit(page, c.name);
            if (c.name === 'invoice paid') expect(text).toContain('View receipt');
            if (c.name === 'invoice overdue') expect(text).toContain('overdue');
            if (c.name === 'POS expired') expect(text.toLowerCase()).toContain('expired');
            if (c.name === 'receipt confirmed') expect(text.split(String.fromCharCode(10)).join('')).toContain('-2 Pi');

            if (c.name === 'pay confirmed' || c.name.startsWith('receipt ')) {
              const exported = await page.evaluate<string>('(async () => {' +
                'const blobs=[]; const shares=[];' +
                'URL.createObjectURL=(b)=>{blobs.push(b);return "blob:buyer-test";};' +
                'URL.revokeObjectURL=()=>{};' +
                'HTMLAnchorElement.prototype.click=function(){};' +
                'Object.defineProperty(navigator,"share",{configurable:true,value:async(v)=>{shares.push(JSON.stringify(v));}});' +
                'const buttons=[...document.querySelectorAll("button")];' +
                'for(const b of buttons){if(/Download (proof|receipt)/i.test(b.textContent))b.click();}' +
                'if(location.pathname.startsWith("/pay/")){const share=buttons.find(b=>b.textContent.trim()==="Share receipt");if(share)share.click();}' +
                'return (await Promise.all(blobs.map(b=>b.text()))).concat(shares).join("\\n");' +
                '})()');
              expect(exported).toMatch(/Amount: .* Pi/);
              assertPiOnly(s + ' ' + c.name + ' exported receipt', exported);
            }
          } catch (e) {
            failures.push(c.name + ': ' + String(e));
          }
        }
      });
      signedPass = false;
      expect(failures).toEqual([]);
    }, 120000);

    it(s + ': signed-in /pos and offline verification history are Pi-only', async () => {
      source = s;
      posMerchant = true;
      try {
        await withChrome(async (page) => {
          await open(page, '/pos', 'POS QR Terminal');
          const initial = await audit(page, 'signed-in POS');
          expect(initial).toContain('Price (set in your currency; buyers see and pay Pi)');
          expect(initial.split(String.fromCharCode(10)).join('')).toMatch(/20\.4 Pi/);
          expect(initial).toContain('TEST');
          await clickText(page, 'Generate Pi QR');
          await waitText(page, 'Buyer pays');
          const confirmText = await page.evaluate<string>('document.body.innerText');
          expect(confirmText).toContain('The final amount locks when you confirm.');
          expect(confirmText).toContain('Buyer pays about');
          expect(confirmText.toLowerCase()).not.toContain('rate locked');
          expect(confirmText).not.toContain('Customer scans to pay');
          await clickText(page, 'Confirm');
          await waitText(page, 'Customer scans to pay');
          await audit(page, 'POS QR');
          await clickText(page, 'Simulate Customer Payment');
          await waitText(page, 'Paid ✓');
          await audit(page, 'POS completed');
        });
      } finally {
        posMerchant = false;
      }
    }, 60000);
  }

  it('offline verifier renders Pi for verified receipts and verification history', () => {
    const src = fs.readFileSync(path.join(root, 'client/src/components/OfflineVerifier.tsx'), 'utf8');
    expect(src).not.toContain('π');
    expect(src).toContain("{formatExactPi(result.receipt.amount_pi)} Pi");
    expect(src).toContain("{formatExactPi(e.amount_pi)} Pi");
  });
});
