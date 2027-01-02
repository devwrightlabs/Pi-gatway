import { spawn, ChildProcess } from 'child_process';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { AddressInfo } from 'net';

export function findChrome(): string {
  const candidates = [
    process.env.CHROME_PATH,
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter((p): p is string => Boolean(p));
  const found = candidates.find((p) => fs.existsSync(p));
  if (!found) throw new Error('Chrome/Chromium not found for browser checks');
  return found;
}

type Pending = { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout };

export interface ChromeOptions {
  commandTimeoutMs?: number;
  startupTimeoutMs?: number;
  executablePath?: string;
}

export class CdpPage {
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private buf = '';
  private failure: Error | null = null;
  private closing: Promise<void> | null = null;
  private readonly exited: Promise<void>;
  private hasExited = false;
  private startup: { deadline: number; timeoutMs: number } | null = null;
  sessionId = '';

  beginStartup(timeoutMs: number, startedAt: number): void {
    this.startup = { deadline: startedAt + timeoutMs, timeoutMs };
  }

  finishStartup(): void {
    this.startup = null;
  }

  constructor(
    private proc: ChildProcess,
    private write: NodeJS.WritableStream,
    read: NodeJS.ReadableStream,
    readonly userDataDir = '',
    private commandTimeoutMs = 10000,
  ) {
    this.exited = new Promise<void>((resolve) => {
      const done = () => {
        this.hasExited = true;
        resolve();
      };
      proc.once('exit', done);
      proc.once('close', done);
      proc.once('error', () => { if (proc.pid === undefined) done(); });
    });
    if (proc.exitCode !== null && proc.exitCode !== undefined || proc.signalCode) {
      this.hasExited = true;
      this.failure = new Error('Chrome exited before the command could be sent');
    }
    proc.on('error', (e) => this.fail(new Error('Chrome process error: ' + e.message)));
    proc.on('exit', (code, signal) => {
      this.fail(new Error(this.closing
        ? 'Chrome was closed'
        : 'Chrome exited early (code=' + code + ', signal=' + signal + ')'));
    });
    proc.on('close', (code, signal) => {
      this.fail(new Error(this.closing
        ? 'Chrome was closed'
        : 'Chrome exited early (code=' + code + ', signal=' + signal + ')'));
    });

    (write as NodeJS.WritableStream & NodeJS.EventEmitter).on('error', (e: Error) => {
      this.fail(new Error('Chrome DevTools pipe error: ' + e.message));
    });
    (read as NodeJS.ReadableStream & NodeJS.EventEmitter).on('error', (e: Error) => {
      this.fail(new Error('Chrome DevTools pipe error: ' + e.message));
    });
    read.on('end', () => {
      this.fail(new Error(this.closing ? 'Chrome was closed' : 'Chrome exited early: DevTools pipe closed'));
    });
    read.on('data', (chunk: Buffer) => {
      this.buf += chunk.toString('utf8');
      let i: number;
      while ((i = this.buf.indexOf('\0')) >= 0) {
        const raw = this.buf.slice(0, i);
        this.buf = this.buf.slice(i + 1);
        if (!raw) continue;
        let msg: any;
        try {
          msg = JSON.parse(raw);
        } catch {
          this.fail(new Error('Chrome DevTools returned an invalid message'));
          return;
        }
        if (msg.id && this.pending.has(msg.id)) {
          const p = this.pending.get(msg.id)!;
          this.pending.delete(msg.id);
          clearTimeout(p.timer);
          if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          else p.resolve(msg.result);
        }
      }
    });
  }

  private fail(error: Error, id?: number): void {
    if (id !== undefined) {
      const p = this.pending.get(id);
      if (p) {
        this.pending.delete(id);
        clearTimeout(p.timer);
        p.reject(error);
      }
      return;
    }
    if (!this.failure) this.failure = error;
    for (const [key, p] of this.pending) {
      clearTimeout(p.timer);
      this.pending.delete(key);
      p.reject(this.failure);
    }
  }

  send(method: string, params: Record<string, unknown> = {}, session = true): Promise<any> {
    if (this.failure) return Promise.reject(new Error('CDP command ' + method + ' failed: ' + this.failure.message));
    const id = this.nextId++;
    const payload: Record<string, unknown> = { id, method, params };
    if (session && this.sessionId) payload.sessionId = this.sessionId;
    const startup = this.startup;
    const timeoutMs = startup ? Math.max(0, startup.deadline - Date.now()) : this.commandTimeoutMs;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const message = startup
          ? 'Chrome startup timed out after ' + startup.timeoutMs + 'ms during CDP command ' + method
          : 'CDP command ' + method + ' timed out after ' + this.commandTimeoutMs + 'ms';
        this.fail(new Error(message), id);
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.write.write(JSON.stringify(payload) + '\0', (err?: Error | null) => {
          if (err) this.fail(new Error('CDP command ' + method + ' failed to write: ' + err.message), id);
        });
      } catch (e) {
        this.fail(new Error('CDP command ' + method + ' failed to write: ' + (e instanceof Error ? e.message : String(e))), id);
      }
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

  close(): Promise<void> {
    if (!this.closing) {
      this.closing = (async () => {
        this.fail(new Error('Chrome was closed'));
        try {
          if (!this.hasExited) {
            try { this.proc.kill('SIGKILL'); } catch { /* already gone */ }
            await Promise.race([this.exited, sleep(2000)]);
          }
        } finally {
          for (const stream of this.proc.stdio) {
            try { stream?.destroy(); } catch { /* already closed */ }
          }
          if (this.userDataDir) {
            await fs.promises.rm(this.userDataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
          }
        }
      })();
    }
    return this.closing;
  }
}

export async function launchChrome(viewport = { width: 390, height: 844 }, options: ChromeOptions = {}): Promise<CdpPage> {
  const executable = options.executablePath || findChrome();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pegpay-chrome-'));
  let page: CdpPage | null = null;
  let ready = false;
  let proc: ChildProcess | null = null;
  let stderr = '';
  try {
    const startedAt = Date.now();
    proc = spawn(executable, [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-sync',
      '--password-store=basic',
      '--use-mock-keychain',
      '--user-data-dir=' + userDataDir,
      '--remote-debugging-pipe',
      'about:blank',
    ], { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });
    proc.stderr?.setEncoding('utf8');
    proc.stderr?.on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-4000);
    });
    proc.stderr?.on('error', () => { /* diagnostics must not affect the test result */ });
    const write = proc.stdio[3] as NodeJS.WritableStream;
    const read = proc.stdio[4] as NodeJS.ReadableStream;
    page = new CdpPage(proc, write, read, userDataDir, options.commandTimeoutMs ?? 10000);
    // Chrome queues pipe commands until startup completes. The first response
    // signals readiness, so this deadline includes cold process startup.
    page.beginStartup(options.startupTimeoutMs ?? 30000, startedAt);
    const targets = await page.send('Target.getTargets', {}, false);
    let target = (targets.targetInfos || []).find((t: any) => t.type === 'page');
    // A fresh user-data profile may not have opened its first page yet.
    if (!target) {
      const created = await page.send('Target.createTarget', { url: 'about:blank' }, false);
      if (created && created.targetId) target = { type: 'page', targetId: created.targetId };
    }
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
    page.finishStartup();
    ready = true;
    return page;
  } catch (error) {
    const details = stderr.trim();
    if (details && error instanceof Error) {
      throw new Error(error.message + '\nChrome stderr:\n' + details);
    }
    throw error;
  } finally {
    if (!ready) {
      if (page) await page.close();
      else {
        try { proc?.kill('SIGKILL'); } catch { /* already gone */ }
        await fs.promises.rm(userDataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    }
  }
}

export async function withChrome<T>(
  fn: (page: CdpPage) => Promise<T>,
  viewport = { width: 390, height: 844 },
  options: ChromeOptions = {},
): Promise<T> {
  const page = await launchChrome(viewport, options);
  try {
    return await fn(page);
  } finally {
    await page.close();
  }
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
