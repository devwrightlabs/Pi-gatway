import path from 'path';
import { execFileSync } from 'child_process';
import request from 'supertest';
import { setupTestDb, teardownTestDb } from '../helpers/setup';
import { createTestMerchant, createMockPriceProvider } from '../helpers/factories';
import { createApp } from '../../src/api/app';
import { getDb } from '../../src/db';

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
