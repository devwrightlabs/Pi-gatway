import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import request from 'supertest';
import { setupTestDb, teardownTestDb } from '../helpers/setup';
import { createTestMerchant, createMockPriceProvider } from '../helpers/factories';
import { createApp } from '../../src/api/app';
import { QUOTE_DEPRECATION_UNIX_SECONDS } from '../../src/api/quote-deprecation';

const root = path.resolve(__dirname, '../..');
const warning = '299 - "usdAmount and piUsdRate are deprecated; piAmount is the source of truth."';
const bodies = [{ piAmount: 2 }, { usdAmount: 1 }, { piAmount: 0 }];
const keys = ['buffer', 'createdAt', 'expiresAt', 'piAmount', 'piUsdRate', 'quoteId', 'source', 'usdAmount'];
const exposed = ['X-Payment-Required', 'X-Payment-Settled', 'WWW-Authenticate', 'Deprecation', 'Link'];

interface Result {
  status: number;
  data: Record<string, unknown>;
  headers: Record<string, string | undefined>;
}

function expectExposed(headers: Record<string, string | undefined>): void {
  const actual = (headers['access-control-expose-headers'] ?? '').split(',').map((h) => h.trim().toLowerCase());
  for (const name of exposed) expect(actual).toContain(name.toLowerCase());
  expect(new Set(actual).size).toBe(actual.length);
}

function expectDeprecated(res: Result, index: number): void {
  expect(res.headers['sunset']).toBeUndefined();
  if (index === 2) {
    expect(res.status).toBe(422);
    expect(res.headers['deprecation']).toBeUndefined();
    expect(res.headers['link']).toBeUndefined();
    expect(res.headers['warning']).toBeUndefined();
    return;
  }
  expect(res.status).toBe(201);
  expect(res.headers['deprecation']).toMatch(/^@[0-9]+$/);
  expect(res.headers['deprecation']).toBe('@1798848000');
  expect(res.headers['link']).toBe('<https://pi-gateway-app.pages.dev/docs#quotes>; rel="deprecation"');
  expect(res.headers['link']).toMatch(/;\s*rel="deprecation"$/);
  expectExposed(res.headers);
  expect(res.headers['warning']).toBe(warning);
  expect(Object.keys(res.data).sort()).toEqual(keys);
  expect(res.data.piUsdRate).toBe(0.5);
  if (index === 0) {
    expect(res.data).toMatchObject({ piAmount: 2, usdAmount: 1, buffer: 0 });
  } else {
    expect(res.data).toMatchObject({ usdAmount: 1, piAmount: 2 * (1 + Number(res.data['buffer'])) });
  }
}

function workerResults(): {
  initial: Result[];
  repeated: Result[];
  preflight: Record<string, string | undefined>;
  docs: string;
} {
  const raw = execFileSync(process.execPath, [path.join(root, 'tests/helpers/worker-quote-deprecation-harness.mjs')], {
    cwd: root,
    input: JSON.stringify(bodies),
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return JSON.parse(raw.trim().split(String.fromCharCode(10)).pop() as string) as ReturnType<typeof workerResults>;
}

beforeEach(() => {
  setupTestDb();
  createMockPriceProvider(0.5);
});
afterEach(() => {
  jest.restoreAllMocks();
  teardownTestDb();
});

test('Node and Worker use the same fixed deprecation date', () => {
  const expected = Date.UTC(2027, 0, 2, 0, 0, 0) / 1000;
  expect(QUOTE_DEPRECATION_UNIX_SECONDS).toBe(expected);
  const source = fs.readFileSync(path.join(root, 'cloudflare/worker.js'), 'utf8');
  const matches = [...source.matchAll(/const QUOTE_DEPRECATION_UNIX_SECONDS = ([0-9]+);/g)];
  expect(matches).toHaveLength(1);
  expect(Number(matches[0]?.[1])).toBe(QUOTE_DEPRECATION_UNIX_SECONDS);
});

test('Node marks successful quote responses, including replays, with deprecation headers', async () => {
  const app = createApp();
  const auth = 'Bearer ' + createTestMerchant().keys.secretKey;
  for (let i = 0; i < bodies.length; i++) {
    const res = await request(app).post('/v1/quotes').set('Authorization', auth)
      .set('Origin', 'https://merchant.example.com')
      .set('Idempotency-Key', 'deprecation-' + String(i)).send(bodies[i] as object);
    expectDeprecated({ status: res.status, data: res.body as Record<string, unknown>, headers: res.headers }, i);
    const replay = await request(app).post('/api/v1/quotes').set('Authorization', auth)
      .set('Origin', 'https://merchant.example.com')
      .set('Idempotency-Key', 'deprecation-' + String(i)).send(bodies[i] as object);
    expect(replay.headers['x-idempotent-replay']).toBe('true');
    expect(replay.body).toEqual(res.body);
    expectDeprecated({ status: replay.status, data: replay.body as Record<string, unknown>, headers: replay.headers }, i);
  }
});

test('Worker marks successful and repeated quote responses with deprecation headers', () => {
  // The Worker does not deduplicate POST /v1/quotes by Idempotency-Key.
  const w = workerResults();
  expect(w.initial).toHaveLength(bodies.length);
  expect(w.repeated).toHaveLength(bodies.length);
  w.initial.forEach(expectDeprecated);
  w.repeated.forEach(expectDeprecated);
});

test('Node and Worker CORS preflight responses expose deprecation and existing headers', async () => {
  const node = await request(createApp()).options('/v1/quotes')
    .set('Origin', 'https://merchant.example.com')
    .set('Access-Control-Request-Method', 'POST');
  expect(node.status).toBe(204);
  expectExposed(node.headers);
  expectExposed(workerResults().preflight);
});

test('Node and Worker docs contain the deprecation Link target', async () => {
  const node = await request(createApp()).get('/docs');
  expect(node.status).toBe(200);
  for (const html of [node.text, workerResults().docs]) {
    expect(html).toMatch(/<h2 id="quotes">3\. Lock a quote/);
    expect(html.match(/id="quotes"/g)).toHaveLength(1);
  }
});
