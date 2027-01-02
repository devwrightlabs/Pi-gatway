import path from 'path';
import { execFileSync } from 'child_process';

interface Result {
  status: number;
  data: {
    ok?: boolean;
    protocol?: string;
    chargeId?: string;
    error?: { code: string };
    paymentRequired?: { chargeId: string };
  };
  settled: string | null;
  lookups: string[];
}

interface WorkerResults {
  none: Result;
  chargeId: string;
  pending: Result;
  unknown: Result;
  beforeSettledCount: number;
  valid: Result;
  afterSettledCount: number;
  otherMerchant: Result;
  noEntitlement: Result;
}

let w: WorkerResults;

beforeAll(() => {
  const root = path.resolve(__dirname, '../..');
  const raw = execFileSync(process.execPath, [path.join(root, 'tests/helpers/worker-x402-harness.mjs')], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  w = JSON.parse(raw.trim().split('\n').pop() as string) as WorkerResults;
});

describe('Worker GET /v1/x402/demo', () => {
  test('returns 402 and a payment challenge when no proof is sent', () => {
    expect(w.none.status).toBe(402);
    expect(w.none.data.error?.code).toBe('PAYMENT_REQUIRED');
    expect(w.chargeId).toBeTruthy();
    expect(w.none.settled).toBeNull();
    expect(w.none.lookups).toEqual([]);
  });

  test('unlocks the resource when X-Payment-Proof identifies a settled charge', () => {
    expect(w.valid.status).toBe(200);
    expect(w.valid.settled).toBe('true');
    expect(w.valid.data).toMatchObject({ ok: true, protocol: 'PiPeg-x402', chargeId: w.chargeId });
    expect(w.valid.lookups).toEqual([w.chargeId]);
    expect(w.afterSettledCount).toBe(w.beforeSettledCount);
  });

  test('checks and rejects pending, unknown, unentitled, and other merchants\' proofs', () => {
    const cases: Array<[Result, string]> = [
      [w.pending, w.chargeId],
      [w.unknown, 'unknown-proof'],
      [w.noEntitlement, w.chargeId],
      [w.otherMerchant, w.chargeId],
    ];
    for (const [result, proof] of cases) {
      expect(result.status).toBe(402);
      expect(result.data.error?.code).toBe('PAYMENT_REQUIRED');
      expect(result.settled).toBeNull();
      expect(result.lookups).toEqual([proof]);
    }
  });
});
