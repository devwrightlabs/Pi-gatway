import path from 'path';
import { execFileSync } from 'child_process';
import request from 'supertest';
import { setupTestDb, teardownTestDb } from '../helpers/setup';
import { createTestMerchant, createMockPriceProvider } from '../helpers/factories';
import { createApp } from '../../src/api/app';

const warning = '299 - "usdAmount and piUsdRate are deprecated; piAmount is the source of truth."';
const bodies = [{ piAmount: 2 }, { usdAmount: 1 }, { piAmount: 0 }];
const keys = ['buffer', 'createdAt', 'expiresAt', 'piAmount', 'piUsdRate', 'quoteId', 'source', 'usdAmount'];

interface Result {
  status: number;
  data: Record<string, unknown>;
  headers: Record<string, string | undefined>;
}

function expectDeprecated(res: Result, index: number): void {
  if (index === 2) {
    expect(res.status).toBe(422);
    expect(res.headers['deprecation']).toBeUndefined();
    expect(res.headers['warning']).toBeUndefined();
    return;
  }
  expect(res.status).toBe(201);
  expect(res.headers['deprecation']).toBe('true');
  expect(res.headers['warning']).toBe(warning);
  expect(Object.keys(res.data).sort()).toEqual(keys);
  expect(res.data.piUsdRate).toBe(0.5);
  if (index === 0) {
    expect(res.data).toMatchObject({ piAmount: 2, usdAmount: 1, buffer: 0 });
  } else {
    expect(res.data).toMatchObject({ usdAmount: 1, piAmount: 2 * (1 + Number(res.data['buffer'])) });
  }
}

beforeEach(() => {
  setupTestDb();
  createMockPriceProvider(0.5);
});
afterEach(() => {
  jest.restoreAllMocks();
  teardownTestDb();
});

test('Node marks successful quote responses, including replays, with deprecation headers', async () => {
  const app = createApp();
  const auth = 'Bearer ' + createTestMerchant().keys.secretKey;
  for (let i = 0; i < bodies.length; i++) {
    const res = await request(app).post('/v1/quotes').set('Authorization', auth)
      .set('Idempotency-Key', 'deprecation-' + String(i)).send(bodies[i] as object);
    expectDeprecated({ status: res.status, data: res.body as Record<string, unknown>, headers: res.headers }, i);
    if (i < 2) {
      const replay = await request(app).post('/api/v1/quotes').set('Authorization', auth)
        .set('Idempotency-Key', 'deprecation-' + String(i)).send(bodies[i] as object);
      expect(replay.headers['x-idempotent-replay']).toBe('true');
      expect(replay.body).toEqual(res.body);
      expectDeprecated({ status: replay.status, data: replay.body as Record<string, unknown>, headers: replay.headers }, i);
    }
  }
});

test('Worker marks successful quote responses with deprecation headers', () => {
  const root = path.resolve(__dirname, '../..');
  const raw = execFileSync(process.execPath, [path.join(root, 'tests/helpers/worker-quote-parity-harness.mjs')], {
    cwd: root,
    input: JSON.stringify(bodies),
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const results = JSON.parse(raw.trim().split(String.fromCharCode(10)).pop() as string) as Result[];
  expect(results).toHaveLength(bodies.length);
  results.forEach(expectDeprecated);
});
