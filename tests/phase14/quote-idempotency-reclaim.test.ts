import path from 'path';
import { createHash } from 'crypto';
import { execFileSync } from 'child_process';
import { EventEmitter } from 'events';
import type { Request, Response } from 'express';
import request from 'supertest';
import { setupTestDb, teardownTestDb } from '../helpers/setup';
import { createTestMerchant, createMockPriceProvider } from '../helpers/factories';
import { createApp } from '../../src/api/app';
import { getDb } from '../../src/db';
import { getPriceService } from '../../src/price/service';
import { PriceUnavailableError } from '../../src/price/types';
import { quotesRouter } from '../../src/api/routes/quotes';
import { idempotency } from '../../src/api/middleware/idempotency';

interface Reply {
  status: number;
  data: Record<string, unknown>;
  replay: string | null;
}
interface Row {
  id: string;
  response_status: number;
  response_body: string;
  created_at: number;
}
interface Outcome {
  first: Reply;
  replay: Reply;
  casAfterFirst: number[];
  recordAfterFirst: Row;
  responses: Reply[];
  response: Reply;
  before: Row;
  replacement: Reply;
  original: Reply;
  owned: Row;
  afterFailure: Row;
  replaced: Reply;
  reads: number;
  delays: number[];
  cas: number[];
  quotes: number;
  record: Row;
  clock: number;
}

const body = { piAmount: 2 };
const fingerprint = createHash('sha256').update(JSON.stringify(body)).digest('hex');
const expectedDelays = [250, 500, 1000, 1000, 1000, 1000, 1000];
let clock = 0;
let merchantId = '';
let auth = '';
let reads = 0;
let delays: number[] = [];
let cas: number[] = [];
let onCas: (() => void) | null = null;

const record = () => getDb().prepare('SELECT * FROM idempotency_records').get() as Row;
const quoteCount = () => (getDb().prepare('SELECT COUNT(*) AS c FROM quotes').get() as { c: number }).c;

function seed(age: number): void {
  getDb().prepare(
    "INSERT INTO idempotency_records (id, merchant_id, idempotency_key, endpoint, response_status, response_body, created_at) VALUES (?, ?, 'reclaim', 'POST:/v1/quotes', 0, '', ?)",
  ).run('abandoned:' + fingerprint, merchantId, clock - age);
}

beforeEach(() => {
  setupTestDb();
  createMockPriceProvider(0.5);
  const created = createTestMerchant();
  merchantId = created.merchant.id;
  auth = 'Bearer ' + created.keys.secretKey;
  clock = Date.now();
  reads = 0;
  delays = [];
  cas = [];
  onCas = null;
  jest.spyOn(Date, 'now').mockImplementation(() => clock);

  const db = getDb();
  const originalPrepare = db.prepare.bind(db);
  jest.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
    const statement = originalPrepare(sql);
    if (/^SELECT .* FROM idempotency_records/.test(sql)) {
      const get = statement.get.bind(statement);
      statement.get = ((...args: unknown[]) => {
        reads++;
        return get(...args);
      }) as typeof statement.get;
    }
    if (/^UPDATE idempotency_records SET created_at/.test(sql)) {
      const run = statement.run.bind(statement);
      statement.run = ((...args: unknown[]) => {
        if (onCas) {
          const hook = onCas;
          onCas = null;
          hook();
        }
        const result = run(...args);
        cas.push(result.changes);
        return result;
      }) as typeof statement.run;
    }
    return statement;
  }) as typeof db.prepare);

  const originalTimeout = global.setTimeout;
  jest.spyOn(global, 'setTimeout').mockImplementation(((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    if (ms === 250 || ms === 500 || ms === 1000) {
      delays.push(ms);
      return originalTimeout(fn, 0, ...args);
    }
    return originalTimeout(fn, ms, ...args);
  }) as unknown as typeof setTimeout);
});

afterEach(() => {
  jest.restoreAllMocks();
  teardownTestDb();
});

async function send(): Promise<Reply> {
  const res = await request(createApp()).post('/v1/quotes')
    .set('Authorization', auth).set('Idempotency-Key', 'reclaim').send(body);
  return { status: res.status, data: res.body as Record<string, unknown>, replay: res.headers['x-idempotent-replay'] ?? null };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

async function waitFor(check: () => boolean): Promise<void> {
  for (let i = 0; i < 500; i++) {
    if (check()) return;
    await new Promise<void>((r) => setImmediate(r));
  }
  throw new Error('Timed out waiting for request');
}

// Start the real middleware and quote handler synchronously so two reclaimers
// can both read the same stale row before either compare-and-swap executes.
function direct(): { done: Promise<Reply> } {
  let finish!: (reply: Reply) => void;
  const done = new Promise<Reply>((resolve) => { finish = resolve; });
  const headers: Record<string, string> = {};
  const res = Object.assign(new EventEmitter(), {
    locals: {} as Record<string, unknown>,
    statusCode: 200,
    destroyed: false,
    writableFinished: false,
    status(code: number) { this.statusCode = code; return this; },
    set(name: string, value: string) { headers[name.toLowerCase()] = value; return this; },
    setHeader(name: string, value: string) { headers[name.toLowerCase()] = value; return this; },
    getHeader(name: string) { return headers[name.toLowerCase()]; },
    removeHeader(name: string) { delete headers[name.toLowerCase()]; },
    json(data: Record<string, unknown>) {
      finish({ status: this.statusCode, data, replay: headers['x-idempotent-replay'] ?? null });
      return this;
    },
    send(data: string) { return this.json({ data }); },
  });
  const req = {
    headers: { 'idempotency-key': 'reclaim' },
    merchantId,
    method: 'POST',
    path: '/v1/quotes',
    body,
  } as unknown as Request;
  type Layer = { route?: { path: string; stack: { handle: (req: Request, res: Response, next: (err?: unknown) => void) => void }[] } };
  const stack = (quotesRouter as unknown as { stack: Layer[] }).stack;
  const route = stack.find((layer) => layer.route?.path === '/v1/quotes')?.route;
  const handler = route?.stack[route.stack.length - 1]?.handle;
  if (!handler) throw new Error('Quote handler not found');
  const fail = (err?: unknown) => {
    if (err) throw err;
  };
  idempotency(req, res as unknown as Response, () => {
    handler(req, res as unknown as Response, fail);
  });
  return { done };
}

describe('Node stale quote reservations', () => {
  test('Node reclaims a stale pending row and creates exactly one quote', async () => {
    seed(30001);
    const first = await send();
    expect(first.status).toBe(201);
    expect(first.replay).toBeNull();
    expect(cas).toEqual([1]);
    expect(record()).toMatchObject({ id: 'abandoned:' + fingerprint, response_status: 201, created_at: clock });
    expect(JSON.parse(record().response_body)).toEqual(first.data);
    const replay = await send();
    expect(replay).toEqual({ status: 201, data: first.data, replay: 'true' });
    expect(cas).toEqual([1]);
    expect(quoteCount()).toBe(1);
  });

  test('Node two racing reclaimers produce one winner', async () => {
    seed(30001);
    let competitor: Promise<Reply> | undefined;
    onCas = () => { competitor = direct().done; };
    const first = await send();
    expect(competitor).toBeDefined();
    const second = await competitor!;
    expect(cas.slice().sort()).toEqual([0, 1]);
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect([first, second].filter((r) => r.replay === null)).toHaveLength(1);
    expect(first.data).toEqual(second.data);
    expect(quoteCount()).toBe(1);
  });

  test.each([1000, 30000])('Node never reclaims a fresh pending row aged %i ms', async (age) => {
    seed(age);
    const before = record();
    const response = await send();
    expect(response.status).toBe(503);
    expect(response.data['error']).toMatchObject({ code: 'IDEMPOTENCY_IN_PROGRESS' });
    expect(cas).toEqual([]);
    expect(record()).toEqual(before);
    expect(quoteCount()).toBe(0);
  });

  test('Node waiter backs off from 250 ms to 1 s with at most eight reads', async () => {
    seed(1000);
    const response = await send();
    expect(response.status).toBe(503);
    expect(reads).toBeLessThanOrEqual(8);
    expect(reads).toBe(8);
    expect(delays).toEqual(expectedDelays);
  });

  test.each(['success', 'failure'] as const)('Node old owner cannot change a reclaimed reservation after %s', async (mode) => {
    const service = getPriceService();
    const price = await service.getPrice();
    const oldGate = deferred();
    const newGate = deferred();
    let calls = 0;
    jest.spyOn(service, 'getPrice').mockImplementation(async () => {
      calls++;
      if (calls === 1) {
        await oldGate.promise;
        if (mode === 'failure') throw new PriceUnavailableError('test outage');
      } else if (calls === 2) {
        await newGate.promise;
      }
      return price;
    });
    const old = send();
    await waitFor(() => calls === 1);
    clock += 30001;
    const replacement = send();
    await waitFor(() => calls === 2);
    if (mode === 'failure') {
      const owned = record();
      oldGate.resolve();
      const original = await old;
      expect(original.status).toBe(503);
      expect(record()).toEqual(owned);
    }
    newGate.resolve();
    const replaced = await replacement;
    oldGate.resolve();
    const original = await old;
    expect(replaced.status).toBe(201);
    if (mode === 'success') {
      expect(original).toEqual({ status: 201, data: replaced.data, replay: 'true' });
    }
    expect(quoteCount()).toBe(1);
    expect(JSON.parse(record().response_body)).toEqual(replaced.data);
  });
});

describe('Worker stale quote reservations', () => {
  let worker: Record<string, Outcome>;
  beforeAll(() => {
    const root = path.resolve(__dirname, '../..');
    const raw = execFileSync(process.execPath, [path.join(root, 'tests/helpers/worker-quote-reclaim-harness.mjs')], {
      cwd: root, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 10000,
      env: { ...process.env, NODE_NO_WARNINGS: '1' },
    });
    worker = JSON.parse(raw.trim().split(String.fromCharCode(10)).pop() as string) as Record<string, Outcome>;
  });
  const get = (name: string): Outcome => {
    const outcome = worker[name];
    if (!outcome) throw new Error('Missing Worker scenario ' + name);
    return outcome;
  };

  test('Worker reclaims a stale pending row and creates exactly one quote', () => {
    const s = get('stale');
    expect(s.first.status).toBe(201);
    expect(s.first.replay).toBeNull();
    expect(s.casAfterFirst).toEqual([1]);
    expect(s.recordAfterFirst).toMatchObject({ id: 'abandoned:' + fingerprint, response_status: 201, created_at: s.clock });
    expect(JSON.parse(s.recordAfterFirst.response_body)).toEqual(s.first.data);
    expect(s.replay).toEqual({ status: 201, data: s.first.data, replay: 'true' });
    expect(s.cas).toEqual([1]);
    expect(s.quotes).toBe(1);
  });

  test('Worker two racing reclaimers produce one winner', () => {
    const s = get('race');
    expect(s.cas.slice().sort()).toEqual([0, 1]);
    expect(s.responses.map((r) => r.status)).toEqual([201, 201]);
    expect(s.responses.filter((r) => r.replay === null)).toHaveLength(1);
    expect(s.responses[0]?.data).toEqual(s.responses[1]?.data);
    expect(s.quotes).toBe(1);
  });

  test('Worker never reclaims a fresh pending row', () => {
    const s = get('fresh');
    expect(s.response.status).toBe(503);
    expect(s.response.data['error']).toMatchObject({ code: 'IDEMPOTENCY_IN_PROGRESS' });
    expect(s.cas).toEqual([]);
    expect(s.record).toEqual(s.before);
    expect(s.quotes).toBe(0);
  });

  test('Worker reclaims a pending row only after it becomes older than 30 seconds', () => {
    const s = get('boundary');
    expect(s.delays).toEqual([250]);
    expect(s.reads).toBe(2);
    expect(s.cas).toEqual([1]);
    expect(s.response.status).toBe(201);
    expect(s.quotes).toBe(1);
  });

  test('Worker waiter backs off from 250 ms to 1 s with at most eight reads', () => {
    const s = get('fresh');
    expect(s.reads).toBeLessThanOrEqual(8);
    expect(s.reads).toBe(8);
    expect(s.delays).toEqual(expectedDelays);
  });

  test('Worker old owner cannot change a reclaimed reservation', () => {
    const s = get('late');
    expect(s.replacement.status).toBe(201);
    expect(s.original).toEqual({ status: 201, data: s.replacement.data, replay: 'true' });
    expect(s.quotes).toBe(1);
    const f = get('lateFailure');
    expect(f.afterFailure).toEqual(f.owned);
    expect(f.replaced.status).toBe(201);
    expect(f.quotes).toBe(1);
    expect(JSON.parse(f.record.response_body)).toEqual(f.replaced.data);
  });
});
