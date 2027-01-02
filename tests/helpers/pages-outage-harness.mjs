import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ASSETS } from '../../cloudflare/assets.js';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const { buildPages } = await import(pathToFileURL(path.join(root, 'cloudflare/pages/build.mjs')).href);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pegpay-pages-test-'));
const maintenance = path.join(tmp, 'maintenance');
const restore = path.join(tmp, 'restore');

async function snapshot(res) {
  return {
    status: res.status,
    headers: Object.fromEntries(res.headers),
    body: await res.text()
  };
}

try {
  const maintenanceBuild = buildPages('maintenance', maintenance);
  const restoreBuild = buildPages('restore', restore, { prebuilt: true });
  const proxy = (await import(pathToFileURL(path.join(restore, '_worker.js')).href)).default;

  const apiPaths = [
    '/v1/dashboard/price', '/v1', '/api/features', '/api/v1/quotes',
    '/health', '/health/ready', '/pay-api', '/pay-api/check',
    '/webhooks/pi', '/webhook', '/v1/x402/demo', '/some-data.json'
  ];
  const pagePaths = ['/', '/pay/example', '/pay/pos/example', '/invoice/example', '/receipt/example', '/docs'];
  const failures = ['429', '500', '502', '503', '504', 'network', 'timeout'];

  // Compress only the requested 25-second deadline to keep the integration test short.
  const realSetTimeout = globalThis.setTimeout;
  const deadlines = [];
  let shorten = false;
  globalThis.setTimeout = (fn, ms, ...args) => {
    deadlines.push(ms);
    return realSetTimeout(fn, shorten && ms === 25000 ? 5 : ms, ...args);
  };

  const results = {};
  for (const failure of failures) {
    shorten = failure === 'timeout';
    let aborted = false;
    const env = {
      UPSTREAM: {
        async fetch(req) {
          if (failure === 'network') throw new TypeError('fetch failed');
          if (failure === 'timeout') {
            return new Promise((_, reject) => {
              req.signal.addEventListener('abort', () => {
                aborted = true;
                reject(new Error('aborted'));
              });
            });
          }
          if (failure === '429') return new Response('error code: 1027', { status: 429 });
          return new Response('<html>old $10.00 USD π</html>', { status: Number(failure), headers: { 'Content-Type': 'text/html' } });
        }
      },
      ASSETS: { fetch() { throw new Error('Static fallback must not be used'); } }
    };
    const entries = [];
    for (const route of [...apiPaths, ...pagePaths]) {
      entries.push({ route, ...await snapshot(await proxy.fetch(new Request('https://pi-gateway-app.pages.dev' + route), env)) });
    }
    results[failure] = { entries, aborted };
  }
  shorten = false;

  // Upstream headers arrive, but the response body never finishes.
  shorten = true;
  const stalled = await snapshot(await proxy.fetch(new Request('https://pi-gateway-app.pages.dev/v1/quotes'), {
    UPSTREAM: { async fetch() { return new Response(new ReadableStream({ start() {} }), { status: 200, headers: { 'Content-Type': 'application/json' } }); } }
  }));
  shorten = false;

  const seen = [];
  const okEnv = {
    UPSTREAM: {
      async fetch(req) {
        seen.push({ url: req.url, method: req.method, auth: req.headers.get('Authorization'), redirect: req.redirect, body: await req.text() });
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json', 'X-Test': 'upstream' } });
      }
    }
  };
  const get = await snapshot(await proxy.fetch(new Request('https://pi-gateway-app.pages.dev/?x=1'), okEnv));
  const post = await snapshot(await proxy.fetch(new Request('https://pi-gateway-app.pages.dev/v1/quotes?a=b', {
    method: 'POST', headers: { Authorization: 'Bearer test', 'Content-Type': 'application/json' }, body: '{"piAmount":1}'
  }), okEnv));

  const other = {};
  for (const status of [201, 301, 401, 402, 404, 409, 422]) {
    const headers = status === 301 ? { Location: '/docs' } : { 'Content-Type': 'application/json' };
    other[status] = await snapshot(await proxy.fetch(new Request('https://pi-gateway-app.pages.dev/v1/quotes'), {
      UPSTREAM: { async fetch() { return new Response(status === 301 ? null : 'original', { status, headers }); } }
    }));
  }
  const failEnv = { UPSTREAM: { async fetch() { return new Response('unavailable', { status: 429, headers: { 'Retry-After': '120' } }); } } };
  other.head = await snapshot(await proxy.fetch(new Request('https://pi-gateway-app.pages.dev/pay/example', { method: 'HEAD' }), failEnv));
  other.post = await snapshot(await proxy.fetch(new Request('https://pi-gateway-app.pages.dev/custom', { method: 'POST', body: '{}' }), failEnv));
  other.accept = await snapshot(await proxy.fetch(new Request('https://pi-gateway-app.pages.dev/custom', { headers: { Accept: 'application/json' } }), failEnv));
  other.jsonResponse = await snapshot(await proxy.fetch(new Request('https://pi-gateway-app.pages.dev/custom'), {
    UPSTREAM: { async fetch() { return new Response('unavailable', { status: 503, headers: { 'Content-Type': 'text/plain' } }); } }
  }));
  other.missingBinding = await snapshot(await proxy.fetch(new Request('https://pi-gateway-app.pages.dev/health'), {}));
  other.htmlApi = await snapshot(await proxy.fetch(new Request('https://pi-gateway-app.pages.dev/v1/quotes'), {
    UPSTREAM: { async fetch() { return new Response('<html>app</html>', { status: 200, headers: { 'Content-Type': 'text/html' } }); } }
  }));
  globalThis.setTimeout = realSetTimeout;

  const currentAssetsExact = Object.entries(ASSETS).every(([name, asset]) => {
    const binary = /^(image\/(png|x-icon|vnd\.microsoft\.icon)|font\/woff2?|application\/octet-stream)/.test(asset.contentType);
    const expected = binary ? Buffer.from(asset.body, 'base64') : Buffer.from(asset.body);
    return fs.readFileSync(path.join(restore, name)).equals(expected);
  });
  const read = (dir, name) => fs.readFileSync(path.join(dir, name), 'utf8');
  const unsafe = path.join(tmp, 'unrelated');
  fs.mkdirSync(unsafe);
  fs.writeFileSync(path.join(unsafe, 'keep.txt'), 'keep');
  let refused = false;
  try { buildPages('maintenance', unsafe); } catch { refused = fs.existsSync(path.join(unsafe, 'keep.txt')); }

  console.log(JSON.stringify({
    results, stalled, deadlines: [...new Set(deadlines)], seen, get, post, other,
    packages: {
      maintenance: maintenanceBuild.files,
      restore: restoreBuild.files,
      maintenanceHtml: read(maintenance, 'index.html'),
      maintenanceError: read(maintenance, 'maintenance-error.json'),
      maintenanceRedirects: read(maintenance, '_redirects'),
      maintenanceHeaders: read(maintenance, '_headers'),
      restoreHeaders: read(restore, '_headers'),
      frameOptionsFiles: [
        ...maintenanceBuild.files.filter(f => read(maintenance, f).toLowerCase().includes('x-frame-options')).map(f => 'maintenance/' + f),
        ...restoreBuild.files.filter(f => f === '_headers' && read(restore, f).toLowerCase().includes('x-frame-options')).map(f => 'restore/' + f)
      ],
      restoreRedirects: read(restore, '_redirects'),
      restoreRoutes: JSON.parse(read(restore, '_routes.json')),
      currentAssets: Object.keys(ASSETS).map(x => x.slice(1)),
      currentAssetsExact,
      refused
    }
  }));
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
