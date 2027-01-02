import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ASSETS } from '../../cloudflare/assets.js';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const { buildPages } = await import(pathToFileURL(path.join(root, 'cloudflare/pages/build.mjs')).href);
const proxyModule = await import(pathToFileURL(path.join(root, 'cloudflare/pages/proxy.mjs')).href);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pegpay-routing-test-'));

function matches(pattern, pathname) {
  const escaped = pattern.split('*').map(part => part.replace(/[.*+?^()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp('^' + escaped + '$', 'u').test(pathname);
}

try {
  buildPages('restore', tmp, { prebuilt: true });
  const routes = JSON.parse(fs.readFileSync(path.join(tmp, '_routes.json'), 'utf8'));
  const proxy = (await import(pathToFileURL(path.join(tmp, '_worker.js')).href)).default;
  const headersText = fs.readFileSync(path.join(tmp, '_headers'), 'utf8');

  const staticPaths = [
    ...Object.keys(ASSETS).filter(name => name.startsWith('/assets/')),
    '/favicon.ico', '/favicon.svg', '/icons.svg', '/manifest.json',
    '/og-pegpay-v2.png', '/og-pegpay.png', '/pegpay-logo-64.png', '/pegpay-logo.png'
  ];
  const dynamicPaths = [
    '/', '/index.html', '/pay/example', '/pay/pos/example', '/invoice/example', '/receipt/example',
    '/docs', '/pricing', '/v1', '/v1/charges', '/v1/payments/approve', '/api/features',
    '/api/v1/quotes', '/health', '/pay-api', '/webhooks/pi', '/sdk/v1/pegpay.js',
    '/pegpay-sw.js', '/validation-key.txt', '/pi-app-validation.txt', '/assets-page'
  ];

  let invocations = 0;
  const staticChecks = [];
  async function dispatch(route) {
    const match = pattern => matches(pattern, route);
    if (routes.include.some(match) && !routes.exclude.some(match)) {
      invocations++;
      return proxy.fetch(new Request('https://pi-gateway-app.pages.dev' + route), {
        UPSTREAM: { async fetch() { return new Response('worker', { status: 200 }); } }
      });
    }
    const exists = fs.existsSync(path.join(tmp, route));
    return new Response(exists ? fs.readFileSync(path.join(tmp, route)) : null, { status: exists ? 200 : 404 });
  }

  for (const route of staticPaths) {
    const response = await dispatch(route);
    const bytes = Buffer.from(await response.arrayBuffer());
    staticChecks.push({ route, status: response.status, exact: bytes.equals(fs.readFileSync(path.join(tmp, route))) });
  }
  const staticInvocations = invocations;
  const dynamicChecks = [];
  for (const route of dynamicPaths) {
    const before = invocations;
    const response = await dispatch(route);
    dynamicChecks.push({ route, invocations: invocations - before, body: await response.text() });
  }

  async function run(spec, route = '/v1/refunds', method = 'POST') {
    const headers = new Headers(spec.headers || {});
    for (const cookie of spec.cookies || []) headers.append('Set-Cookie', cookie);
    const response = await proxy.fetch(new Request('https://pi-gateway-app.pages.dev' + route, {
      method,
      ...(method === 'POST' ? { body: '{}' } : {}),
    }), {
      UPSTREAM: { async fetch() { return new Response(spec.body, { status: spec.status, statusText: spec.statusText || '', headers }); } }
    });
    return {
      status: response.status,
      statusText: response.statusText,
      headers: Object.fromEntries(response.headers),
      cookies: response.headers.getSetCookie(),
      body: await response.text()
    };
  }

  const application = [];
  for (const [status, code] of [
    [400, 'VALIDATION_ERROR'], [402, 'PAYMENT_REQUIRED'], [409, 'IDEMPOTENCY_CONFLICT'],
    [422, 'REFUND_EXCEEDS_BALANCE'], [500, 'REFUND_FAILED'], [502, 'PI_API_ERROR'], [503, 'PRICE_FEED_UNAVAILABLE']
  ]) {
    const type = status === 502 ? 'application/problem+json; charset=utf-8' : 'application/json; charset=utf-8';
    const spec = {
      status,
      statusText: 'Application error',
      body: JSON.stringify({ error: { code, message: 'Reference 1027 could not be processed.' } }, null, 2),
      headers: { 'Content-Type': type, 'Cache-Control': 'private, no-cache', 'X-Request-Id': 'req-1027', 'Access-Control-Allow-Origin': 'https://example.com' },
      cookies: ['session=one; Path=/; HttpOnly', 'second=two; Expires=Wed, 21 Oct 2037 07:28:00 GMT; Path=/']
    };
    const route = status >= 500 && status !== 502 ? '/pay/example' : '/v1/refunds';
    application.push({ spec, expectedHeaders: Object.fromEntries(new Headers(spec.headers)), actual: await run(spec, route) });
  }

  const platformSpecs = [
    { name: 'json 429', status: 429, body: '{"error":{"code":"RATE_LIMIT_EXCEEDED"}}', headers: { 'Content-Type': 'application/json' } },
    { name: 'plain 1027', status: 403, body: 'error code: 1027\n', headers: { 'Content-Type': 'text/plain' } },
    { name: 'successful-status 1027', status: 200, body: 'error code: 1027', headers: { 'Content-Type': 'text/plain' } },
    { name: 'json cloudflare error', status: 503, body: '{"cloudflare_error":true,"error_code":1027}', headers: { 'Content-Type': 'application/problem+json' } },
    { name: 'json cloudflare 4xx', status: 403, body: '{"error_code":1027}', headers: { 'Content-Type': 'application/json' } },
    { name: 'html cloudflare 4xx', status: 403, body: '<html><title>Error 1027</title><div id="cf-error-details">Error 1027</div></html>', headers: { 'Content-Type': 'text/html' } },
    { name: 'cloudflare error header', status: 403, body: '{}', headers: { 'Content-Type': 'application/json', 'cf-error-type': '1101' } },
    { name: 'plain 500', status: 500, body: 'Internal Server Error', headers: { 'Content-Type': 'text/plain' } },
    { name: 'html 502', status: 502, body: '<html>Bad gateway</html>', headers: { 'Content-Type': 'text/html' } },
    { name: 'empty 504', status: 504, body: '', headers: {} },
    { name: 'mislabeled html 503', status: 503, body: '<html>Unavailable</html>', headers: { 'Content-Type': 'application/json' } },
    { name: 'invalid json 500', status: 500, body: '{broken', headers: { 'Content-Type': 'application/json' } }
  ];
  const platform = [];
  for (const spec of platformSpecs) {
    platform.push({
      name: spec.name,
      api: await run(spec),
      page: await run(spec, '/pay/example', 'GET')
    });
  }
  const thrown = await proxy.fetch(new Request('https://pi-gateway-app.pages.dev/v1/refunds'), {
    UPSTREAM: { async fetch() { throw new TypeError('fetch failed'); } }
  });

  console.log(JSON.stringify({
    routes, headersText, missingAssetPage: fs.readFileSync(path.join(tmp, 'assets/404.html'), 'utf8'), staticChecks, staticInvocations, dynamicChecks,
    application, platform, thrown: thrown.status,
    timeout: proxyModule.UPSTREAM_TIMEOUT_MS
  }));
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.rmSync(tmp + '.pegpay-pages-package', { force: true });
}
