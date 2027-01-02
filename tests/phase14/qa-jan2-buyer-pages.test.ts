import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import { AddressInfo } from 'net';
import { execFileSync } from 'child_process';
import { withChrome, CdpPage } from './cdp-chrome';
import { formatExactPi, exactPiDifference } from '../../client/src/utils/piFormat';
import { PI_NETWORK_FEE_HELPER } from '../../client/src/utils/stroops';

const root = path.resolve(__dirname, '../..');

async function bundleBuyerClient(): Promise<string> {
  const entry = path.join(root, 'tests', '.qa-jan2-client-entry-' + process.pid + '.ts');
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pegpay-qa-jan2-bundle-'));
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

// Controllable clock + timers, installed before any app code runs.
const FAKE_CLOCK = `(() => {
  const realNow = Date.now.bind(Date);
  const realST = window.setTimeout.bind(window);
  const realCT = window.clearTimeout.bind(window);
  let offset = 0;
  let seq = 1;
  const timers = new Map();
  Date.now = () => realNow() + offset;
  window.setTimeout = (fn, delay, ...args) => {
    const id = seq++;
    timers.set(id, { fn: typeof fn === 'function' ? fn : () => {}, at: Date.now() + (Number(delay) || 0), args });
    return id;
  };
  window.clearTimeout = (id) => { if (!timers.delete(id)) realCT(id); };
  window.__pendingTimers = () => timers.size;
  window.__advance = (ms) => {
    offset += ms;
    const now = Date.now();
    for (const [id, t] of [...timers.entries()].sort((a, b) => a[1].at - b[1].at)) {
      if (t.at <= now && timers.has(id)) { timers.delete(id); try { t.fn(...t.args); } catch (e) { realST(() => { throw e; }); } }
    }
  };
  window.__shiftClockOnly = (ms) => { offset += ms; };
  let vis = 'visible';
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => vis });
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => vis === 'hidden' });
  window.__setVisibility = (v) => { vis = v; document.dispatchEvent(new Event('visibilitychange')); };
})();`;

const PI = 172.881356;
const BASE = 169.491526;
const quotePreview = { basePi: BASE, bufferPercent: 2, bufferPi: 3.38983, networkFeePi: 0.01, totalPi: PI };

let bundle = '';
let server: http.Server;
let base = '';
let posExpiresInMs = 3600_000;
let posStatus = 'pending';
let invoiceStatus = 'open';
let receiptOverride: Record<string, unknown> = {};
let receiptMode: 'expired' | 'network' | 'ok' = 'expired';
let receiptCalls = 0;
let priceFails = false;
let listFails = false;
let createFails = false;
let priceCalls = 0;
let listCalls = 0;
let createCalls = 0;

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
    } else if (u.pathname.startsWith('/v1/public/pos/')) {
      json(200, { pos: { id: 'qa-pos', chargeId: 'qa-pos-charge', merchantName: 'Demo Coffee Co.', usdAmount: 10, piAmount: PI, piUsdRate: 0.0578, note: 'Counter order', mode: 'test', status: posStatus, paidAt: null, expiresAt: Date.now() + posExpiresInMs, clientToken: 'ctok_qa', quotePreview } });
    } else if (u.pathname.startsWith('/v1/public/checkout/')) {
      json(200, {
        checkout: { id: 'qa-link', slug: 'qa-pay', title: 'Iced Latte', description: null, displayName: 'Demo Coffee Co.', payeeUsername: 'demo', brandColor: '#0D6E6E', usdAmount: 10, mode: 'test' },
        quotePreview: { ...quotePreview, piUsdRate: 0.0578, source: 'gateio', fetchedAt: Date.now() },
      });
    } else if (u.pathname.startsWith('/v1/public/invoices/')) {
      json(200, {
        invoice: { id: 'qa-inv', title: 'Invoice QA', customerHandle: '@buyer', usdAmount: 10, interval: 'one_time', dueDate: Date.now() + 86400000, status: invoiceStatus, chargeId: invoiceStatus === 'paid' ? 'qa-charge' : null, mode: 'test', merchantName: 'Demo Coffee Co.', payeeUsername: 'demo' },
        quotePreview: { ...quotePreview, piUsdRate: 0.0578, source: 'gateio', fetchedAt: Date.now() },
      });
    } else if (u.pathname.startsWith('/v1/receipts/')) {
      receiptCalls++;
      if (receiptMode === 'expired') json(409, { error: { code: 'RECEIPT_WINDOW_EXPIRED', message: 'window expired' } });
      else if (receiptMode === 'network') req.socket.destroy();
      else json(500, {});
    } else if (u.pathname.startsWith('/v1/public/receipts/')) {
      json(200, { receipt: { id: 'qa-receipt', merchantName: 'Demo Coffee Co.', payeeUsername: 'demo', customerHandle: '@buyer', productRef: 'pos', usdAmount: 10, piAmountQuoted: PI, piAmountPaid: PI, piUsdRate: 0.0578, status: 'completed', mode: 'test', entitlementGranted: true, createdAt: Date.now() - 3600000, completedAt: Date.now() - 3600000, refundedUsd: 0, refundedPi: 0, refunds: [], ...receiptOverride } });
    } else if (u.pathname === '/v1/dashboard/price') {
      priceCalls++;
      if (priceFails) json(503, { error: { code: 'PRICE_FEED_UNAVAILABLE', message: 'Live Pi rate is unavailable. Try again in a moment.' } });
      else json(200, { piUsdRate: 0.5, source: 'mock', fetchedAt: Date.now() });
    } else if (u.pathname === '/v1/dashboard/pos/charges' && req.method === 'POST') {
      createCalls++;
      req.on('data', () => {});
      req.on('end', () => {
        if (createFails) json(503, { error: { code: 'UNAVAILABLE', message: 'Unable to lock live Pi quote.' } });
        else json(201, { posCharge: { id: 'qa-pos', chargeId: 'qa-pos-charge', usdAmount: 12.5, piAmount: 25.5, status: 'pending', mode: 'test' }, payUrl: '/pay/pos/qa-pos', qrPayload: '/pay/pos/qa-pos' });
      });
    } else if (u.pathname === '/v1/dashboard/pos/charges') {
      listCalls++;
      if (listFails) json(503, { error: { code: 'UNAVAILABLE', message: 'Unable to load POS sales.' } });
      else json(200, { posCharges: [] });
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
  throw new Error('Timed out waiting for ' + condition + ': ' + (await page.evaluate<string>('document.body.innerText')));
}

async function open(page: CdpPage, route: string, ready: string, opts: { clock?: boolean; token?: boolean } = {}): Promise<void> {
  const blank = base + '/__blank?' + ++sequence;
  await page.send('Page.navigate', { url: blank });
  await wait(page, 'document.readyState === "complete" && location.href === ' + JSON.stringify(blank));
  let scriptId: string | undefined;
  if (opts.clock) {
    const added = await page.send('Page.addScriptToEvaluateOnNewDocument', { source: FAKE_CLOCK });
    scriptId = added.identifier;
  }
  try {
    await page.send('Page.navigate', { url: base + route });
    await wait(page, 'location.pathname === ' + JSON.stringify(route) + ' && typeof window.renderBuyer === "function"');
    await page.evaluate('localStorage.clear();' + (opts.token ? 'localStorage.setItem("pipeg_token", "qa-session");' : '') + 'window.renderBuyer();');
    await wait(page, ready);
  } finally {
    if (scriptId) await page.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: scriptId });
  }
}

async function clickText(page: CdpPage, label: string): Promise<void> {
  const ok = await page.evaluate<boolean>('(() => { const b=[...document.querySelectorAll("button")].find(e=>e.textContent.trim()===' + JSON.stringify(label) + ' && !e.disabled); if(!b)return false;b.click();return true;})()');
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

const bodyText = (page: CdpPage) => page.evaluate<string>('document.body.innerText');
const settle = () => new Promise((r) => setTimeout(r, 200));
const payDisabled = (page: CdpPage) => page.evaluate<boolean>('(() => { const b = document.querySelector("[data-pos-pay-cta]"); return !!b && b.disabled; })()');

/** The buyer cannot create a new POS quote: the expired screen only asks them to get a new QR from the merchant. */
async function expectExpiredSingleAction(page: CdpPage): Promise<void> {
  expect(await statusText(page)).toBe('Expired');
  const state = await page.evaluate<{ actions: string[]; expired: string; pay: number; refresh: number }>(
    '(() => ({ actions: [...document.querySelectorAll("main button, main a")].map(e => e.textContent.trim()), expired: (document.querySelector("[data-pos-expired]") || { textContent: "" }).textContent.trim(), pay: document.querySelectorAll("[data-pos-pay-cta]").length, refresh: document.querySelectorAll("[data-refresh-quote-cta]").length }))()'
  );
  expect(state).toEqual({
    actions: ['Cancel'],
    expired: 'This quote expired. Ask the merchant for a new payment QR.',
    pay: 0,
    refresh: 0,
  });
  expect(await bodyText(page)).not.toContain('Refresh quote');
}

async function expectNoEmptyRateRows(page: CdpPage): Promise<void> {
  const t = await bodyText(page);
  const lines = t.split(String.fromCharCode(10)).map((line) => line.trim());
  for (const unwanted of ['Quoted rate', 'Pi rate at checkout', 'Rate locked', 'Pi rate recorded at checkout']) {
    // /pay keeps its "Rate locked 1:30" countdown, which carries a value.
    expect(lines).not.toContain(unwanted);
    expect(lines).not.toContain('Quoted ratePi rate at checkout');
    expect(lines).not.toContain('Rate lockedPi rate recorded at checkout');
  }
  expect(t).not.toContain('Pi rate at checkout');
  expect(t).not.toContain('Pi rate recorded at checkout');
  const rateLabels = await page.evaluate<string[]>(
    '[...document.querySelectorAll("main dt, main span")].map(e => e.textContent.trim()).filter(v => v === "Quoted rate" || v === "Rate locked")'
  );
  expect(rateLabels).toEqual([]);
  const emptyRows = await page.evaluate<string[]>(
    '[...document.querySelectorAll("main dt")].filter(dt => { const dd = dt.nextElementSibling; return !dd || !dd.textContent.trim(); }).map(dt => dt.textContent.trim())'
  );
  expect(emptyRows).toEqual([]);
}
const statusText = (page: CdpPage) => page.evaluate<string>('(document.querySelector("[data-pos-status]")||{}).textContent || ""');

async function installWalletStub(page: CdpPage): Promise<void> {
  await page.evaluate('window.__payments = []; window.Pi = { init: async () => {}, authenticate: async () => ({ accessToken: "x", user: { uid: "u", username: "buyer" } }), createPayment: (p) => { window.__payments.push(p); } };');
}
const payments = (page: CdpPage) => page.evaluate<number>('(window.__payments || []).length');

const POS_READY = '!!document.querySelector("[data-pos-pay-cta]")';

describe('QA Jan 2 #1: POS quote expiring while the page is open', () => {
  beforeEach(() => {
    posStatus = 'pending';
    posExpiresInMs = 60_000;
  });

  it('switches to the expired state when the deadline timer fires (fake timers)', async () => {
    await withChrome(async (page) => {
      await open(page, '/pay/pos/qa-pos', POS_READY, { clock: true });
      expect(await payDisabled(page)).toBe(false);
      expect(await statusText(page)).toBe('pending');
      await page.evaluate('window.__advance(30000)');
      await settle();
      expect(await payDisabled(page)).toBe(false);
      await page.evaluate('window.__advance(31000)');
      await wait(page, '!!document.querySelector("[data-pos-expired]")');
      await expectExpiredSingleAction(page);
      await screenshot(page, 'pos-expired-mid-session-390.png');
    }, { width: 390, height: 844 });
  }, 60000);

  it('detects expiry when the tab was hidden past the deadline and becomes visible again', async () => {
    await withChrome(async (page) => {
      await open(page, '/pay/pos/qa-pos', POS_READY, { clock: true });
      await installWalletStub(page);
      await page.evaluate('window.__setVisibility("hidden")');
      // Hidden tabs throttle timers: move the clock past the deadline without running timers.
      await page.evaluate('window.__shiftClockOnly(120000)');
      await settle();
      await page.evaluate('window.__setVisibility("visible")');
      await wait(page, '!!document.querySelector("[data-pos-expired]")');
      await expectExpiredSingleAction(page);
      expect(await payments(page)).toBe(0);
    }, { width: 390, height: 844 });
  }, 60000);

  it('blocks createPayment when the quote expired but no timer or visibility event ran', async () => {
    await withChrome(async (page) => {
      await open(page, '/pay/pos/qa-pos', POS_READY, { clock: true });
      await installWalletStub(page);
      await page.evaluate('window.__shiftClockOnly(120000)');
      await page.evaluate('document.querySelector("[data-pos-pay-cta]").click()');
      await wait(page, '!!document.querySelector("[data-pos-expired]")');
      await settle();
      expect(await payments(page)).toBe(0);
      await expectExpiredSingleAction(page);
    }, { width: 390, height: 844 });
  }, 60000);

  it('shows only Cancel and the merchant message when the quote is already expired on load', async () => {
    posExpiresInMs = -1000;
    await withChrome(async (page) => {
      await open(page, '/pay/pos/qa-pos', '!!document.querySelector("[data-pos-expired]")');
      await expectExpiredSingleAction(page);
      await expectNoEmptyRateRows(page);
    }, { width: 390, height: 844 });
  }, 60000);

  it('still opens the wallet for a quote that has not expired', async () => {
    await withChrome(async (page) => {
      await open(page, '/pay/pos/qa-pos', POS_READY, { clock: true });
      await installWalletStub(page);
      await page.evaluate('document.querySelector("[data-pos-pay-cta]").click()');
      await wait(page, '(window.__payments || []).length === 1');
      expect(await page.evaluate<number>('window.__payments[0].amount')).toBe(PI);
    }, { width: 390, height: 844 });
  }, 60000);
});

describe('QA Jan 2 #3: POS buyer page breakdown and Cancel', () => {
  it('renders the /pay itemized breakdown in exact Pi plus a quiet Cancel', async () => {
    posStatus = 'pending';
    posExpiresInMs = 3600_000;
    await withChrome(async (page) => {
      await open(page, '/pay/pos/qa-pos', POS_READY);
      const rows = await page.evaluate<string[]>('[...document.querySelectorAll("[data-pos-breakdown] > div")].map(r => r.textContent.replace(/\\s+/g, " ").trim())');
      expect(rows).toEqual([
        'Item price' + formatExactPi(BASE) + ' Pi',
        'Price protection (2%)+' + exactPiDifference(PI, BASE) + ' Pi',
      ]);
      const t = await bodyText(page);
      expect(t.split(/\n/).map((line) => line.trim())).not.toContain('Total');
      expect(await page.evaluate<boolean>(' [...document.querySelectorAll("main span")].some(e => e.textContent.trim() === "Total")')).toBe(false);
      await expectNoEmptyRateRows(page);
      expect(t).toContain('Send exactly');
      expect(t).toContain(PI_NETWORK_FEE_HELPER);
      expect(t).not.toMatch(/\$|USD|π/);
      const cancel = await page.evaluate<{ text: string; bg: string; afterPay: boolean } | null>('(() => { const c = document.querySelector("[data-pos-cancel]"); const p = document.querySelector("[data-pos-pay-cta]"); if (!c || !p) return null; return { text: c.textContent.trim(), bg: getComputedStyle(c).backgroundColor, afterPay: !!(p.compareDocumentPosition(c) & Node.DOCUMENT_POSITION_FOLLOWING) }; })()');
      expect(cancel && { text: cancel.text, afterPay: cancel.afterPay }).toEqual({ text: 'Cancel', afterPay: true });
      const invoiceCancelClass = 'block w-full text-center min-h-[44px] leading-[44px] text-[15px] font-medium text-[#475569]';
      void invoiceCancelClass;
      expect(await page.evaluate<string>('document.querySelector("[data-pos-cancel]").className')).toContain('text-[#475569]');
      await screenshot(page, 'pos-buyer-breakdown-cancel-390.png');
      // Same cancel behaviour as /pay: with no history to go back to, show the calm cancelled state.
      await page.evaluate('Object.defineProperty(window.history, "length", { configurable: true, get: () => 1 })');
      await clickText(page, 'Cancel');
      await wait(page, 'document.body.textContent.includes("Payment cancelled")');
      expect(await bodyText(page)).toContain('You were not charged and no Pi was sent.');
    }, { width: 390, height: 844 });
  }, 60000);
});

describe('QA Jan 2 #4 and #5: invoice fees and paid state', () => {
  it('unpaid invoice shows PegPay fee 0%, the /pay network-fee notice, Total due and Cancel', async () => {
    invoiceStatus = 'open';
    await withChrome(async (page) => {
      await open(page, '/invoice/qa-inv', 'document.body.textContent.includes("Total due")');
      const t = await bodyText(page);
      await expectNoEmptyRateRows(page);
      expect(t).toMatch(/PegPay fee\s*0%/);
      expect(t).toContain(PI_NETWORK_FEE_HELPER);
      expect(t).toContain('Total due');
      expect(await page.evaluate<boolean>("[...document.querySelectorAll('button')].some(b => b.textContent.trim() === 'Cancel')")).toBe(true);
      expect(t).not.toMatch(/\$|USD|π/);
      await screenshot(page, 'invoice-unpaid-390.png');
    }, { width: 390, height: 844 });
  }, 60000);

  it('paid invoice shows Total paid and hides Cancel', async () => {
    invoiceStatus = 'paid';
    await withChrome(async (page) => {
      await open(page, '/invoice/qa-inv', 'document.body.textContent.includes("Total paid")');
      const t = await bodyText(page);
      expect(t).toContain('Total paid');
      expect(t).not.toContain('Total due');
      expect(await page.evaluate<boolean>('[...document.querySelectorAll("button")].some(b => b.textContent.trim() === "Cancel")')).toBe(false);
      await expectNoEmptyRateRows(page);
      expect(t).toMatch(/PegPay fee\s*0%/);
      expect(t).toContain(PI_NETWORK_FEE_HELPER);
      await screenshot(page, 'invoice-paid-390.png');
    }, { width: 390, height: 844 });
  }, 60000);
});

describe('CTO follow-up: receipt item and rate rows', () => {
  const receiptRows = (page: CdpPage) =>
    page.evaluate<Record<string, string>>('Object.fromEntries([...document.querySelectorAll("main dt")].map(dt => [dt.textContent.trim(), dt.nextElementSibling ? dt.nextElementSibling.textContent.trim() : ""]))');

  afterEach(() => {
    receiptOverride = {};
  });

  it('POS receipt shows Counter order and no Entitlement when there is no merchant note', async () => {
    for (const itemTitle of ['Counter order', 'pos']) {
      receiptOverride = { productRef: 'pos', itemTitle };
      await withChrome(async (page) => {
        await open(page, '/receipt/qa-receipt', '!!document.querySelector("main dt")');
        const rows = await receiptRows(page);
        expect(rows['Item']).toBe('Counter order');
        expect(rows).not.toHaveProperty('Entitlement');
        expect(await bodyText(page)).not.toContain('Entitlement');
        await expectNoEmptyRateRows(page);
        if (itemTitle === 'Counter order') await screenshot(page, 'pos-receipt-390.png');
      }, { width: 390, height: 844 });
    }
  }, 60000);

  it('POS receipt shows the merchant item note when one exists', async () => {
    receiptOverride = { productRef: 'pos', itemTitle: 'Two iced lattes' };
    await withChrome(async (page) => {
      await open(page, '/receipt/qa-receipt', '!!document.querySelector("main dt")');
      const rows = await receiptRows(page);
      expect(rows['Item']).toBe('Two iced lattes');
      expect(rows).not.toHaveProperty('Entitlement');
      await expectNoEmptyRateRows(page);
    }, { width: 390, height: 844 });
  }, 60000);

  it('non-POS receipt keeps its Entitlement row, and payment links and invoices have no empty rate rows', async () => {
    receiptOverride = { productRef: 'checkout:latte', itemTitle: 'Iced Latte' };
    await withChrome(async (page) => {
      await open(page, '/receipt/qa-receipt', '!!document.querySelector("main dt")');
      const rows = await receiptRows(page);
      expect(rows['Item']).toBe('Iced Latte');
      expect(rows['Entitlement']).toBe('Active');
      await expectNoEmptyRateRows(page);

      await open(page, '/pay/qa-pay', 'document.body.textContent.includes("Iced Latte")');
      await expectNoEmptyRateRows(page);

      invoiceStatus = 'open';
      await open(page, '/invoice/qa-inv', 'document.body.textContent.includes("Total due")');
      await expectNoEmptyRateRows(page);
    }, { width: 390, height: 844 });
  }, 60000);
});

describe('QA Jan 2 #6: receipt pass expired offline window', () => {
  it('explains the expired offline pass without Retry when the server returns 409 RECEIPT_WINDOW_EXPIRED', async () => {
    receiptMode = 'expired';
    await withChrome(async (page) => {
      await open(page, '/receipt/qa-receipt', '!!document.querySelector("[data-receipt-pass-expired]")');
      const msg = await page.evaluate<string>('document.querySelector("[data-receipt-pass-expired]").textContent');
      expect(msg).toContain('offline verification pass');
      expect(msg).toContain('expired');
      expect(msg).toContain('confirmed');
      expect(msg).not.toContain('Reconnect');
      expect(await page.evaluate<boolean>('!!document.querySelector("[data-receipt-pass-retry]")')).toBe(false);
      await screenshot(page, 'receipt-pass-window-expired-390.png');
    }, { width: 390, height: 844 });
  }, 60000);

  it('keeps the reconnect message and offers Retry for a network failure, and Retry reloads the pass', async () => {
    receiptMode = 'network';
    receiptCalls = 0;
    await withChrome(async (page) => {
      await open(page, '/receipt/qa-receipt', '!!document.querySelector("[data-receipt-pass-retry]")');
      const t = await bodyText(page);
      expect(t).toContain('Reconnect once to download it.');
      expect(await page.evaluate<boolean>('!!document.querySelector("[data-receipt-pass-expired]")')).toBe(false);
      const before = receiptCalls;
      receiptMode = 'expired';
      await clickText(page, 'Retry');
      await wait(page, '!!document.querySelector("[data-receipt-pass-expired]")');
      expect(receiptCalls).toBeGreaterThan(before);
    }, { width: 390, height: 844 });
  }, 60000);
});

describe('QA Jan 2 #2: POS terminal Retry reruns the operation that failed', () => {
  beforeEach(() => {
    priceFails = false;
    listFails = false;
    createFails = false;
  });

  it('retries the preview after a failed preview', async () => {
    priceFails = true;
    await withChrome(async (page) => {
      await open(page, '/pos', 'document.body.textContent.includes("Generate Pi QR")', { token: true });
      await clickText(page, 'Generate Pi QR');
      await wait(page, 'document.body.textContent.includes("POS quote unavailable")');
      priceFails = false;
      const before = priceCalls;
      await clickText(page, 'Try again').catch(async () => clickText(page, 'Retry'));
      await wait(page, '!!document.querySelector("[data-pos-confirm]")');
      expect(priceCalls).toBeGreaterThan(before);
      expect(createCalls).toBe(0);
    }, { width: 390, height: 844 });
  }, 60000);

  it('retries the history load after a failed history load', async () => {
    listFails = true;
    await withChrome(async (page) => {
      await open(page, '/pos', 'document.body.textContent.includes("POS quote unavailable")', { token: true });
      listFails = false;
      const before = listCalls;
      await clickText(page, 'Try again').catch(async () => clickText(page, 'Retry'));
      await wait(page, '!document.body.textContent.includes("POS quote unavailable")');
      expect(listCalls).toBeGreaterThan(before);
      expect(createCalls).toBe(0);
    }, { width: 390, height: 844 });
  }, 60000);

  it('retries charge creation after a failed confirmation', async () => {
    await withChrome(async (page) => {
      await open(page, '/pos', 'document.body.textContent.includes("Generate Pi QR")', { token: true });
      await clickText(page, 'Generate Pi QR');
      await wait(page, '!!document.querySelector("[data-pos-confirm]")');
      createFails = true;
      createCalls = 0;
      await clickText(page, 'Confirm');
      await wait(page, 'document.body.textContent.includes("POS quote unavailable")');
      expect(createCalls).toBe(1);
      createFails = false;
      await clickText(page, 'Try again').catch(async () => clickText(page, 'Retry'));
      await wait(page, 'document.body.textContent.includes("Customer scans to pay")');
      expect(createCalls).toBe(2);
    }, { width: 390, height: 844 });
  }, 60000);
});
