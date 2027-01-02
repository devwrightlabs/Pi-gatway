import path from 'path';
import { execFileSync } from 'child_process';

interface Entry {
  route: string;
  status: number;
  headers: Record<string, string>;
  body: string;
}
interface Data {
  results: Record<string, { entries: Entry[]; aborted: boolean }>;
  stalled: Entry;
  deadlines: number[];
  seen: { url: string; method: string; auth: string | null; redirect: string; body: string }[];
  get: Entry;
  post: Entry;
  other: Record<string, Entry>;
  packages: {
    maintenance: string[];
    restore: string[];
    maintenanceHtml: string;
    maintenanceError: string;
    maintenanceRedirects: string;
    maintenanceHeaders: string;
    restoreHeaders: string;
    frameOptionsFiles: string[];
    restoreRedirects: string;
    restoreRoutes: unknown;
    currentAssets: string[];
    currentAssetsExact: boolean;
    refused: boolean;
  };
}

const unavailable = {
  error: {
    code: 'SERVICE_UNAVAILABLE',
    message: 'PegPay is temporarily unavailable. Please try again later.'
  }
};

let data: Data;
beforeAll(() => {
  const root = path.resolve(__dirname, '../..');
  const raw = execFileSync(process.execPath, ['--no-warnings', path.join(root, 'tests/helpers/pages-outage-harness.mjs')], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe']
  });
  data = JSON.parse(raw.trim().split('\n').pop() as string) as Data;
});

const pages = new Set(['/', '/pay/example', '/pay/pos/example', '/invoice/example', '/receipt/example', '/docs']);

describe.each(['429', '500', '502', '503', '504', 'network', 'timeout'])('Pages proxy when upstream fails: %s', (failure) => {
  test('returns JSON 503 for API paths', () => {
    const entries = data.results[failure]!.entries.filter((entry) => !pages.has(entry.route));
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) {
      expect(entry.status).toBe(503);
      expect(entry.headers['content-type']).toContain('application/json');
      expect(entry.headers['cache-control']).toBe('no-store');
      expect(entry.headers['retry-after']).toBe('60');
      expect(JSON.parse(entry.body)).toEqual(unavailable);
      expect(entry.headers['x-upstream-status']).toBe(/^\d+$/.test(failure) ? failure : undefined);
    }
  });

  test('returns a Pi-only maintenance page for app routes', () => {
    const entries = data.results[failure]!.entries.filter((entry) => pages.has(entry.route));
    expect(entries).toHaveLength(pages.size);
    for (const entry of entries) {
      expect(entry.status).toBe(503);
      expect(entry.headers['content-type']).toContain('text/html');
      expect(entry.headers['cache-control']).toBe('no-store');
      expect(entry.headers['retry-after']).toBe('60');
      expect(entry.body).toContain('PegPay is briefly unavailable. No payment has been taken. Please try again shortly.');
      expect(entry.body).not.toMatch(/\$|USD|π/i);
      expect(entry.body).not.toMatch(/<script|<form|<iframe|createPayment|LyTei6wB/i);
    }
  });
});

test('uses a 25-second deadline and aborts timed-out upstream requests', () => {
  expect(data.deadlines).toContain(25000);
  expect(data.deadlines).not.toContain(8000);
  expect(data.results['timeout']!.aborted).toBe(true);
  expect(data.stalled.status).toBe(503);
  expect(JSON.parse(data.stalled.body)).toEqual(unavailable);
});

test('passes through normal responses and forwards requests unchanged', () => {
  for (const response of [data.get, data.post]) {
    expect(response.status).toBe(200);
    expect(JSON.parse(response.body)).toEqual({ ok: true });
    expect(response.headers['x-test']).toBe('upstream');
  }
  expect(data.seen).toEqual([
    { url: 'https://pi-gateway-app.pages.dev/?x=1', method: 'GET', auth: null, redirect: 'manual', body: '' },
    { url: 'https://pi-gateway-app.pages.dev/v1/quotes?a=b', method: 'POST', auth: 'Bearer test', redirect: 'manual', body: '{"piAmount":1}' }
  ]);
  for (const status of [201, 301, 401, 402, 404, 409, 422]) {
    const response = data.other[String(status)]!;
    expect(response.status).toBe(status);
    if (status === 301) expect(response.headers['location']).toBe('/docs');
    else expect(response.body).toBe('original');
  }
});

test('handles HEAD, other JSON requests, missing binding, and HTML returned to an API call', () => {
  expect(data.other['jsonResponse']!.status).toBe(503);
  expect(data.other['jsonResponse']!.headers['content-type']).toContain('text/html');
  expect(data.other['head']).toMatchObject({ status: 503, body: '' });
  expect(data.other['head']!.headers['retry-after']).toBe('120');
  for (const key of ['post', 'accept', 'missingBinding', 'htmlApi']) {
    expect(data.other[key]!.status).toBe(503);
    expect(JSON.parse(data.other[key]!.body)).toEqual(unavailable);
  }
});

test('maintenance package is completely static and routes API paths to JSON', () => {
  const p = data.packages;
  expect(p.maintenance).toEqual([
    '_headers', '_redirects', 'assets/404.html', 'index.html',
    'maintenance-error.json', 'pegpay-sw.js', 'pi-app-validation.txt'
  ]);
  expect(p.maintenanceHtml).not.toMatch(/\$|USD|π/i);
  expect(p.maintenanceHtml).toContain('#475569');
  expect(p.maintenanceHtml).toContain('min-height:44px');
  expect(JSON.parse(p.maintenanceError)).toEqual(unavailable);
  expect(p.maintenanceHeaders).toContain('Cache-Control: no-store');
  for (const prefix of ['/v1', '/api', '/health', '/pay-api', '/webhooks']) {
    expect(p.maintenanceRedirects.split('\n')).toContain(prefix + ' /maintenance-error.json 200');
    expect(p.maintenanceRedirects.split('\n')).toContain(prefix + '/* /maintenance-error.json 200');
    expect(p.restoreRedirects.split('\n')).toContain(prefix + '/* /maintenance-error.json 200');
  }
});

test('restore package contains the proxy and the exact current client build', () => {
  const p = data.packages;
  expect(p.currentAssetsExact).toBe(true);
  expect(p.restore).toEqual(expect.arrayContaining([...p.currentAssets, '_worker.js', '_routes.json']));
  expect(p.restore.join('\n')).not.toContain('LyTei6wB');
  expect(p.restoreRoutes).toEqual({
    version: 1,
    include: ['/*'],
    exclude: [
      '/assets/*', '/favicon.ico', '/favicon.svg', '/icons.svg', '/manifest.json',
      '/og-pegpay-v2.png', '/og-pegpay.png', '/pegpay-logo-64.png', '/pegpay-logo.png'
    ]
  });
  expect(p.refused).toBe(true);
});

test.each(['maintenance', 'restore'] as const)('%s package restricts framing to PegPay and Pi hosts', (mode) => {
  const headers = data.packages[mode === 'maintenance' ? 'maintenanceHeaders' : 'restoreHeaders'];
  const globalBlock = headers.split('\n\n')[0].split('\n');
  expect(globalBlock[0]).toBe('/*');
  expect(globalBlock).toContain("  Content-Security-Policy: frame-ancestors 'self' https://*.pinet.com https://*.minepi.com https://*.piappengine.com https://*.staging.piappengine.com");
  expect(globalBlock).toContain('  Cache-Control: no-store');
  expect(globalBlock).toContain('  X-Content-Type-Options: nosniff');
  expect(headers.toLowerCase()).not.toContain('x-frame-options');
  expect(data.packages.frameOptionsFiles).toEqual([]);
  if (mode === 'restore') {
    expect(headers).toContain('/assets/*\n  ! Cache-Control\n  Cache-Control: public, max-age=31536000, immutable');
  }
});

test('proxy maintenance pages use the same framing restrictions', () => {
  const entry = data.results['500']!.entries.find((item) => item.route === '/')!;
  expect(entry.headers['content-security-policy']).toContain("frame-ancestors 'self' https://*.pinet.com https://*.minepi.com https://*.piappengine.com https://*.staging.piappengine.com");
  expect(entry.headers['x-frame-options']).toBeUndefined();
});
