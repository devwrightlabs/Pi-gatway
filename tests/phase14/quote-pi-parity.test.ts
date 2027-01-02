import path from 'path';
import { execFileSync } from 'child_process';
import request from 'supertest';
import { setupTestDb, teardownTestDb } from '../helpers/setup';
import { createTestMerchant, createMockPriceProvider } from '../helpers/factories';
import { createApp } from '../../src/api/app';
import { getDb } from '../../src/db';
import { getPriceService } from '../../src/price/service';
import { PriceUnavailableError } from '../../src/price/types';

interface QuoteBody {
  piAmount?: number;
  buffer?: number;
  error?: { code: string; message: string };
}
interface Result {
  status: number;
  data: QuoteBody;
}

function comparable(result: Result) {
  return {
    status: result.status,
    piAmount: result.data.piAmount ?? null,
    buffer: result.data.buffer ?? null,
    errorCode: result.data.error?.code ?? null,
    errorMessage: result.data.error?.message ?? null,
  };
}

beforeEach(() => {
  setupTestDb();
  createMockPriceProvider(0.5);
});
afterEach(() => {
  jest.restoreAllMocks();
  teardownTestDb();
});

test('Node and Worker return identical results for the same piAmount quote inputs', async () => {
  const accepted = [0.1, 1.2345678];
  const rejected = [12.34567891, 0, -1, 1000001];
  const inputs = [...accepted, ...rejected];
  const root = path.resolve(__dirname, '../..');
  const raw = execFileSync(process.execPath, [path.join(root, 'tests/helpers/worker-quote-parity-harness.mjs')], {
    cwd: root,
    input: JSON.stringify(inputs.map((piAmount) => ({ piAmount }))),
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const worker = JSON.parse(raw.trim().split(String.fromCharCode(10)).pop() as string) as Result[];
  const app = createApp();
  const { keys } = createTestMerchant();
  const node: Result[] = [];
  for (const piAmount of inputs) {
    const res = await request(app).post('/v1/quotes')
      .set('Authorization', 'Bearer ' + keys.secretKey)
      .send({ piAmount });
    node.push({ status: res.status, data: res.body as QuoteBody });
  }

  expect(worker).toHaveLength(inputs.length);
  for (let i = 0; i < inputs.length; i++) {
    const piAmount = inputs[i] as number;
    const n = node[i] as Result;
    const w = worker[i] as Result;
    expect({ input: piAmount, ...comparable(n) }).toEqual({ input: piAmount, ...comparable(w) });
    if (accepted.includes(piAmount)) {
      expect(n.status).toBe(201);
      expect(n.data).toMatchObject({ piAmount, buffer: 0 });
    } else {
      expect(n.status).toBe(422);
      expect(n.data.error?.code).toBe('VALIDATION_ERROR');
      expect(n.data.error?.message).toBeTruthy();
      expect(n.data.piAmount).toBeUndefined();
    }
  }
  const count = getDb().prepare('SELECT COUNT(*) AS c FROM quotes').get() as { c: number };
  expect(count.c).toBe(accepted.length);
});


interface ReplayStep {
  body: Record<string, unknown>;
  key?: string;
  merchant?: number;
  age?: boolean;
}
interface ReplayResult {
  status: number;
  data: Record<string, unknown>;
  headers: Record<string, string | undefined>;
}
interface ReplayOutcome {
  results: ReplayResult[];
  quotes: number;
  records: number;
}

const same = { piAmount: 2 };
const different = { piAmount: 3 };
const replayScenarios: Record<string, ReplayStep[]> = {
  same: [
    { body: same, key: 'same-key' },
    { body: same, key: 'same-key' },
    { body: same, key: 'same-key', age: true },
  ],
  different: [
    { body: same, key: 'conflict-key' },
    { body: different, key: 'conflict-key' },
    { body: same, key: 'conflict-key' },
  ],
  merchants: [
    { body: same, key: 'shared-key', merchant: 1 },
    { body: same, key: 'shared-key', merchant: 2 },
    { body: same, key: 'shared-key', merchant: 2 },
  ],
  noKey: [
    { body: same },
    { body: same },
    { body: same, key: '' },
  ],
  invalidKey: [
    { body: same, key: 'invalid key' },
    { body: same, key: 'a'.repeat(129) },
    { body: same, key: 'a'.repeat(128) },
  ],
  legacyQuote: [
    { body: { usdAmount: 1 }, key: 'legacy-key' },
    { body: { usdAmount: 1 }, key: 'legacy-key' },
  ],
  validationError: [
    { body: { piAmount: 0 }, key: 'error-key' },
    { body: { piAmount: 0 }, key: 'error-key' },
  ],
};

describe('POST /v1/quotes Idempotency-Key parity', () => {
  let node: Record<string, ReplayOutcome> = {};
  let worker: Record<string, ReplayOutcome> = {};

  beforeEach(async () => {
    const root = path.resolve(__dirname, '../..');
    const workerScenarios = {
      ...replayScenarios,
      concurrentSame: [
        { body: same, key: 'race' },
        { body: same, key: 'race' },
      ],
      concurrentDifferent: [
        { body: same, key: 'race-different' },
        { body: different, key: 'race-different' },
      ],
    };
    const raw = execFileSync(process.execPath, [path.join(root, 'tests/helpers/worker-quote-replay-harness.mjs')], {
      cwd: root,
      input: JSON.stringify(workerScenarios),
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    worker = JSON.parse(raw.trim().split(String.fromCharCode(10)).pop() as string) as Record<string, ReplayOutcome>;

    const app = createApp();
    const merchants = [
      createTestMerchant().keys.secretKey,
      createTestMerchant({ name: 'Second Merchant' }).keys.secretKey,
    ];
    node = {};
    for (const [name, steps] of Object.entries(replayScenarios)) {
      const db = getDb();
      db.prepare('DELETE FROM idempotency_records').run();
      db.prepare('DELETE FROM quotes').run();
      const results: ReplayResult[] = [];
      for (const step of steps) {
        if (step.age) db.prepare('UPDATE idempotency_records SET created_at = 1').run();
        const req = request(app).post('/v1/quotes')
          .set('Authorization', 'Bearer ' + merchants[(step.merchant ?? 1) - 1]);
        if (step.key !== undefined) req.set('Idempotency-Key', step.key);
        const res = await req.send(step.body);
        results.push({
          status: res.status,
          data: res.body as Record<string, unknown>,
          headers: res.headers,
        });
      }
      const count = (table: 'quotes' | 'idempotency_records'): number =>
        (db.prepare('SELECT COUNT(*) AS c FROM ' + table).get() as { c: number }).c;
      node[name] = { results, quotes: count('quotes'), records: count('idempotency_records') };
    }
  });

  function both(name: string): Array<['Node' | 'Worker', ReplayOutcome]> {
    return [['Node', node[name] as ReplayOutcome], ['Worker', worker[name] as ReplayOutcome]];
  }
  function at(outcome: ReplayOutcome, index: number): ReplayResult {
    const result = outcome.results[index];
    if (!result) throw new Error('Missing result ' + String(index));
    return result;
  }
  const stableHeaders = [
    'content-type', 'deprecation', 'link', 'warning',
    'access-control-expose-headers', 'sunset',
  ];
  function headersOf(result: ReplayResult, names = stableHeaders): Record<string, string | null> {
    return Object.fromEntries(names.map((name) => [name, result.headers[name] ?? null]));
  }

  test('same key and same body replay the same quote, status, body and headers without another row', () => {
    for (const [, outcome] of both('same')) {
      const first = at(outcome, 0);
      expect(first.status).toBe(201);
      expect(first.data['quoteId']).toEqual(expect.any(String));
      expect(first.headers['x-idempotent-replay']).toBeUndefined();
      for (const replay of outcome.results.slice(1)) {
        expect(replay.status).toBe(first.status);
        expect(replay.data).toEqual(first.data);
        expect(replay.data['quoteId']).toBe(first.data['quoteId']);
        expect(headersOf(replay)).toEqual(headersOf(first));
        expect(replay.headers['x-idempotent-replay']).toBe('true');
        expect(replay.headers['deprecation']).toBe('@1798848000');
        expect(replay.headers['link']).toBe('<https://pi-gateway-app.pages.dev/docs#quotes>; rel="deprecation"');
        expect(replay.headers['warning']).toBeTruthy();
        expect(replay.headers['content-type']).toMatch(/^application\/json/);
        expect(replay.headers['sunset']).toBeUndefined();
      }
      expect(outcome.quotes).toBe(1);
      expect(outcome.records).toBe(1);
    }
    const n = at(node['same'] as ReplayOutcome, 1);
    const w = at(worker['same'] as ReplayOutcome, 1);
    expect(n.status).toBe(w.status);
    const normalized = (r: ReplayResult): Record<string, unknown> => ({
      ...r.data, quoteId: null, expiresAt: null, createdAt: null, source: null,
    });
    expect(normalized(n)).toEqual(normalized(w));
    for (const header of ['deprecation', 'link', 'warning', 'access-control-expose-headers', 'x-idempotent-replay']) {
      expect(n.headers[header]).toBe(w.headers[header]);
    }

    for (const [, outcome] of both('legacyQuote')) {
      expect(at(outcome, 0).status).toBe(201);
      expect(at(outcome, 1).status).toBe(201);
      expect(at(outcome, 1).data).toEqual(at(outcome, 0).data);
      expect(headersOf(at(outcome, 1))).toEqual(headersOf(at(outcome, 0)));
      expect(outcome.quotes).toBe(1);
    }
    for (const [, outcome] of both('validationError')) {
      expect(at(outcome, 0).status).toBe(422);
      expect(at(outcome, 1).status).toBe(422);
      expect(at(outcome, 1).data).toEqual(at(outcome, 0).data);
      expect(at(outcome, 1).headers['deprecation']).toBeUndefined();
      expect(outcome.quotes).toBe(0);
      expect(outcome.records).toBe(1);
    }
  });

  test('same key and different body return identical 422 errors', () => {
    const errors = both('different').map(([, outcome]) => {
      const conflict = at(outcome, 1);
      expect(conflict.status).toBe(422);
      expect(at(outcome, 2).data).toEqual(at(outcome, 0).data);
      expect(outcome.quotes).toBe(1);
      expect(outcome.records).toBe(1);
      return conflict.data;
    });
    expect(errors[0]).toEqual({
      error: { code: 'IDEMPOTENCY_CONFLICT', message: 'Idempotency key already used with a different request body' },
    });
    expect(errors[1]).toEqual(errors[0]);
  });

  test('different merchants can use the same key independently', () => {
    for (const [, outcome] of both('merchants')) {
      expect(outcome.results.map((r) => r.status)).toEqual([201, 201, 201]);
      expect(at(outcome, 1).data['quoteId']).not.toBe(at(outcome, 0).data['quoteId']);
      expect(at(outcome, 1).headers['x-idempotent-replay']).toBeUndefined();
      expect(at(outcome, 2).data).toEqual(at(outcome, 1).data);
      expect(outcome.quotes).toBe(2);
      expect(outcome.records).toBe(2);
    }
  });

  test('requests without an Idempotency-Key are not replayed', () => {
    for (const [, outcome] of both('noKey')) {
      expect(outcome.results.map((r) => r.status)).toEqual([201, 201, 201]);
      expect(new Set(outcome.results.map((r) => r.data['quoteId'])).size).toBe(3);
      for (const result of outcome.results) expect(result.headers['x-idempotent-replay']).toBeUndefined();
      expect(outcome.quotes).toBe(3);
      expect(outcome.records).toBe(0);
    }
  });

  test('Node and Worker validate Idempotency-Key format identically', () => {
    for (const [, outcome] of both('invalidKey')) {
      expect(outcome.results.map((r) => r.status)).toEqual([422, 422, 201]);
      expect(outcome.quotes).toBe(1);
      expect(outcome.records).toBe(1);
    }
    for (const i of [0, 1]) {
      expect(at(node['invalidKey'] as ReplayOutcome, i).data).toEqual(at(worker['invalidKey'] as ReplayOutcome, i).data);
    }
  });

  test('Worker creates only one quote for concurrent first requests with the same key', () => {
    const concurrent = worker['concurrentSame'] as ReplayOutcome;
    expect(concurrent.quotes).toBe(1);
    expect(concurrent.records).toBe(1);
    expect(concurrent.results.map((r) => r.status)).toEqual([201, 201]);
    expect(at(concurrent, 0).data).toEqual(at(concurrent, 1).data);
    expect(headersOf(at(concurrent, 0))).toEqual(headersOf(at(concurrent, 1)));
    expect(concurrent.results.filter((r) => r.headers['x-idempotent-replay'] === 'true')).toHaveLength(1);

    const conflict = worker['concurrentDifferent'] as ReplayOutcome;
    expect(conflict.quotes).toBe(1);
    expect(conflict.records).toBe(1);
    expect(conflict.results.map((r) => r.status).sort()).toEqual([201, 422]);
  });
});

describe('Node concurrent quote idempotency', () => {
  function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => { resolve = r; });
    return { promise, resolve };
  }
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  const quoteCount = () => (getDb().prepare('SELECT COUNT(*) AS c FROM quotes').get() as { c: number }).c;

  async function waitFor(check: () => boolean): Promise<void> {
    for (let i = 0; i < 200; i++) {
      if (check()) return;
      await sleep(5);
    }
    throw new Error('Timed out waiting for request');
  }

  test('Node creates only one quote for concurrent first requests with the same key', async () => {
    const app = createApp();
    const auth = 'Bearer ' + createTestMerchant().keys.secretKey;
    const service = getPriceService();
    const price = await service.getPrice();
    const gate = deferred();
    const spy = jest.spyOn(service, 'getPrice').mockImplementation(async () => {
      await gate.promise;
      return price;
    });
    const send = () => request(app).post('/v1/quotes').set('Authorization', auth)
      .set('Idempotency-Key', 'node-concurrent').send({ piAmount: 2 }).then((r) => r);

    const pending = Array.from({ length: 5 }, () => send());
    try {
      await waitFor(() => spy.mock.calls.length > 0);
      await sleep(50);
      expect(quoteCount()).toBe(0);
      const records = getDb().prepare('SELECT response_status FROM idempotency_records').all();
      expect(records).toEqual([{ response_status: 0 }]);
    } finally {
      gate.resolve();
    }
    const responses = await Promise.all(pending);
    expect(responses.map((r) => r.status)).toEqual([201, 201, 201, 201, 201]);
    expect(quoteCount()).toBe(1);
    const ids = new Set(responses.map((r) => r.body.quoteId as string));
    expect(ids.size).toBe(1);
    expect([...ids][0]).toEqual(expect.any(String));
    for (const response of responses) {
      expect(response.body).toEqual(responses[0]?.body);
      expect(response.headers['deprecation']).toBe('@1798848000');
    }
    expect(responses.filter((r) => r.headers['x-idempotent-replay'] === 'true')).toHaveLength(4);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  test.each([503, 500])('Node releases its reservation after a %i failure and allows a retry', async (failureStatus) => {
    const app = createApp();
    const auth = 'Bearer ' + createTestMerchant().keys.secretKey;
    const service = getPriceService();
    const gate = deferred();
    const error = failureStatus === 503 ? new PriceUnavailableError('test outage') : new Error('test failure');
    const spy = jest.spyOn(service, 'getPrice').mockImplementationOnce(async () => {
      await gate.promise;
      throw error;
    });
    const send = () => request(app).post('/v1/quotes').set('Authorization', auth)
      .set('Idempotency-Key', 'node-failure').send({ piAmount: 2 }).then((r) => r);

    const first = send();
    await waitFor(() => spy.mock.calls.length > 0);
    const conflict = await request(app).post('/v1/quotes').set('Authorization', auth)
      .set('Idempotency-Key', 'node-failure').send({ piAmount: 3 });
    expect(conflict.status).toBe(422);
    expect(conflict.body.error.code).toBe('IDEMPOTENCY_CONFLICT');
    gate.resolve();

    const failed = await first;
    expect(failed.status).toBe(failureStatus);
    expect(quoteCount()).toBe(0);
    expect(getDb().prepare('SELECT COUNT(*) AS c FROM idempotency_records').get()).toEqual({ c: 0 });

    const retry = await send();
    expect(retry.status).toBe(201);
    expect(quoteCount()).toBe(1);
    const replay = await send();
    expect(replay.body).toEqual(retry.body);
    expect(replay.headers['x-idempotent-replay']).toBe('true');
  });

  test('Node waiting request proceeds when the first request fails', async () => {
    const app = createApp();
    const auth = 'Bearer ' + createTestMerchant().keys.secretKey;
    const service = getPriceService();
    const gate = deferred();
    const spy = jest.spyOn(service, 'getPrice').mockImplementationOnce(async () => {
      await gate.promise;
      throw new PriceUnavailableError('test outage');
    });
    const send = () => request(app).post('/v1/quotes').set('Authorization', auth)
      .set('Idempotency-Key', 'node-waiter').send({ piAmount: 2 }).then((r) => r);

    const first = send();
    await waitFor(() => spy.mock.calls.length > 0);
    const second = send();
    await sleep(50);
    gate.resolve();
    const [a, b] = await Promise.all([first, second]);
    expect(a.status).toBe(503);
    expect(b.status).toBe(201);
    expect(quoteCount()).toBe(1);
  });
});
