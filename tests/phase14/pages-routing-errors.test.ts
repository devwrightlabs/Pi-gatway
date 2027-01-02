import path from 'path';
import { execFileSync } from 'child_process';

interface Result {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  cookies: string[];
  body: string;
}
interface Data {
  missingAssetPage: string;
  routes: { version: number; include: string[]; exclude: string[] };
  headersText: string;
  staticChecks: { route: string; status: number; exact: boolean }[];
  staticInvocations: number;
  dynamicChecks: { route: string; invocations: number; body: string }[];
  application: {
    spec: { status: number; statusText: string; body: string; cookies: string[] };
    expectedHeaders: Record<string, string>;
    actual: Result;
  }[];
  platform: { name: string; api: Result; page: Result }[];
  thrown: number;
  timeout: number;
}

let data: Data;
beforeAll(() => {
  const root = path.resolve(__dirname, '../..');
  data = JSON.parse(execFileSync(process.execPath, ['--no-warnings', path.join(root, 'tests/helpers/pages-routing-errors-harness.mjs')], {
    cwd: root, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe']
  }).trim()) as Data;
});

test('restore serves assets, icons, manifest and images with zero Function invocations', () => {
  expect(data.staticChecks.length).toBeGreaterThan(8);
  expect(data.staticInvocations).toBe(0);
  for (const check of data.staticChecks) {
    expect(check).toEqual({ route: check.route, status: 200, exact: true });
  }
  expect(data.headersText).toContain('/manifest.json\n  Content-Type: application/manifest+json');
  expect(data.routes.include.length + data.routes.exclude.length).toBeLessThanOrEqual(100);
  expect(data.routes.include).toEqual(['/*']);
});

test('restore includes a dedicated 404 page for missing assets', () => {
  expect(data.missingAssetPage).toContain('<title>Not found</title>');
  expect(data.missingAssetPage).not.toContain('<script');
});

test('restore routes API, app and dynamic Worker paths through the Function', () => {
  for (const check of data.dynamicChecks) {
    expect(check).toEqual({ route: check.route, invocations: 1, body: 'worker' });
  }
});

test('passes through application JSON 4xx and 5xx errors with original status, body and headers', () => {
  expect(data.application.map(item => item.actual.status)).toEqual([400, 402, 409, 422, 500, 502, 503]);
  for (const { spec, expectedHeaders, actual } of data.application) {
    expect(actual.status).toBe(spec.status);
    expect(actual.statusText).toBe(spec.statusText);
    expect(actual.body).toBe(spec.body);
    const { 'set-cookie': _cookie, ...headers } = actual.headers;
    expect(headers).toEqual(expectedHeaders);
    expect(actual.cookies).toEqual(spec.cookies);
  }
});

test('returns maintenance responses for Cloudflare errors, 429s and non-JSON 5xx responses', () => {
  expect(data.thrown).toBe(503);
  expect(data.platform).toHaveLength(12);
  for (const { name, api, page } of data.platform) {
    expect({ name, status: api.status, type: api.headers['content-type'] }).toEqual({
      name, status: 503, type: 'application/json; charset=utf-8'
    });
    expect(JSON.parse(api.body).error.code).toBe('SERVICE_UNAVAILABLE');
    expect({ name, status: page.status, type: page.headers['content-type'] }).toEqual({
      name, status: 503, type: 'text/html; charset=utf-8'
    });
    expect(page.body).toContain('PegPay is briefly unavailable.');
  }
});

test('allows 25 seconds for upstream payment requests', () => {
  expect(data.timeout).toBe(25000);
});
