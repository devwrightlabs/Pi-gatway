import { spawn, ChildProcess } from 'child_process';
import fs from 'fs';
import http from 'http';
import { AddressInfo } from 'net';

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter((p): p is string => Boolean(p));

export function findChrome(): string {
  const found = CHROME_CANDIDATES.find((p) => fs.existsSync(p));
  if (!found) throw new Error('Chrome/Chromium not found for browser checks');
  return found;
}

type Pending = { resolve: (v: any) => void; reject: (e: Error) => void };

export class CdpPage {
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private buf = '';
  sessionId = '';
  constructor(private proc: ChildProcess, private write: NodeJS.WritableStream, read: NodeJS.ReadableStream) {
    read.on('data', (chunk: Buffer) => {
      this.buf += chunk.toString('utf8');
      let i: number;
      while ((i = this.buf.indexOf('\0')) >= 0) {
        const raw = this.buf.slice(0, i);
        this.buf = this.buf.slice(i + 1);
        if (!raw) continue;
        const msg = JSON.parse(raw);
        if (msg.id && this.pending.has(msg.id)) {
          const p = this.pending.get(msg.id)!;
          this.pending.delete(msg.id);
          if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          else p.resolve(msg.result);
        }
      }
    });
  }

  send(method: string, params: Record<string, unknown> = {}, session = true): Promise<any> {
    const id = this.nextId++;
    const payload: Record<string, unknown> = { id, method, params };
    if (session && this.sessionId) payload.sessionId = this.sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.write.write(JSON.stringify(payload) + '\0');
    });
  }

  async evaluate<T = any>(fn: string | (() => T) | ((arg: any) => T), arg?: unknown): Promise<T> {
    const expression = typeof fn === 'string'
      ? fn
      : '(' + fn.toString() + ')(' + (arguments.length > 1 ? JSON.stringify(arg) : '') + ')';
    const res = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.text + ' ' + (res.exceptionDetails.exception?.description || ''));
    }
    return res.result?.value as T;
  }

  async goto(url: string): Promise<void> {
    await this.send('Page.navigate', { url });
    const start = Date.now();
    while (Date.now() - start < 15000) {
      const state = await this.evaluate<string>('document.readyState');
      if (state === 'complete' || state === 'interactive') return;
      await sleep(50);
    }
    throw new Error('navigation timeout ' + url);
  }

  async waitForSelector(selector: string, timeout = 8000): Promise<void> {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      const ok = await this.evaluate<boolean>('!!document.querySelector(' + JSON.stringify(selector) + ')');
      if (ok) return;
      await sleep(50);
    }
    throw new Error('timeout waiting for ' + selector);
  }

  async waitForFunction(fn: () => boolean, timeout = 8000): Promise<void> {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      if (await this.evaluate<boolean>(fn)) return;
      await sleep(80);
    }
    throw new Error('timeout waiting for function');
  }

  async click(selector: string): Promise<void> {
    const ok = await this.evaluate<boolean>('(() => { const el = document.querySelector(' + JSON.stringify(selector) + '); if (!el) return false; el.click(); return true; })()');
    if (!ok) throw new Error('click target missing ' + selector);
  }

  async close(): Promise<void> {
    try { this.proc.kill('SIGKILL'); } catch { /* already gone */ }
  }
}

export async function launchChrome(viewport = { width: 390, height: 844 }): Promise<CdpPage> {
  const proc = spawn(findChrome(), [
    '--headless=new',
    '--disable-gpu',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--remote-debugging-pipe',
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const write = proc.stdio[3] as NodeJS.WritableStream;
  const read = proc.stdio[4] as NodeJS.ReadableStream;
  const page = new CdpPage(proc, write, read);
  const targets = await page.send('Target.getTargets', {}, false);
  const target = (targets.targetInfos || []).find((t: any) => t.type === 'page');
  if (!target) throw new Error('no page target');
  const attached = await page.send('Target.attachToTarget', { targetId: target.targetId, flatten: true }, false);
  page.sessionId = attached.sessionId;
  await page.send('Page.enable');
  await page.send('Runtime.enable');
  await page.send('Emulation.setDeviceMetricsOverride', {
    width: viewport.width,
    height: viewport.height,
    deviceScaleFactor: 1,
    mobile: true,
  });
  return page;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export async function serveCheckout(opts: {
  html: string;
  js: string;
  price: 'live' | 'fail';
}): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (u.pathname === '/sandbox-preview.js') {
      res.writeHead(200, { 'content-type': 'application/javascript' });
      res.end(opts.js);
      return;
    }
    if (u.pathname === '/v1/dashboard/price') {
      if (opts.price === 'live') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ piUsdRate: 0.5, source: 'median(gateio,okx)' }));
      } else {
        res.writeHead(503, { 'content-type': 'text/plain' });
        res.end('unavailable');
      }
      return;
    }
    if (u.pathname === '/checkout') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(opts.html);
      return;
    }
    res.writeHead(404);
    res.end('');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: 'http://127.0.0.1:' + port,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
