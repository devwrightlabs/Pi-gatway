import { setupTestDb, teardownTestDb } from '../helpers/setup';
import {
  createMerchant,
  getMerchant,
  updateMerchant,
  suspendMerchant,
  reactivateMerchant,
  rotateKeys,
  resolveApiKey,
  createProduct,
  getProduct,
  listProducts,
} from '../../src/merchants/service';
import { MerchantNotFoundError, MerchantSuspendedError, InvalidApiKeyError, ProductNotFoundError } from '../../src/merchants/types';

beforeEach(() => {
  setupTestDb();
});
afterEach(() => {
  teardownTestDb();
});

describe('createMerchant', () => {
  test('creates merchant with key pair', () => {
    const r = createMerchant({ name: 'Acme', piPayeeUsername: 'acme' });
    expect(r.merchant.id).toBeTruthy();
    expect(r.merchant.name).toBe('Acme');
    expect(r.merchant.status).toBe('active');
    expect(r.keys.publicKey).toMatch(/^pk_test_/);
    expect(r.keys.secretKey).toMatch(/^sk_test_/);
    expect(r.keys.publicKey).not.toBe(r.keys.secretKey);
  });

  test('merchant stored in DB', () => {
    const { merchant } = createMerchant({ name: 'Store', piPayeeUsername: 'store' });
    const fetched = getMerchant(merchant.id);
    expect(fetched.id).toBe(merchant.id);
    expect(fetched.name).toBe('Store');
  });

  test('keys are not stored as plaintext — resolution works', () => {
    const { keys } = createMerchant({ name: 'KeyTest', piPayeeUsername: 'keytest' });
    // Can resolve the secret key
    const { merchant } = resolveApiKey(keys.secretKey, 'secret');
    expect(merchant.name).toBe('KeyTest');
  });
});

describe('resolveApiKey', () => {
  test('resolves valid secret key', () => {
    const { merchant, keys } = createMerchant({ name: 'M', piPayeeUsername: 'pm' });
    const { merchant: resolved } = resolveApiKey(keys.secretKey, 'secret');
    expect(resolved.id).toBe(merchant.id);
  });

  test('throws InvalidApiKeyError for wrong key', () => {
    expect(() => resolveApiKey('sk_test_badkey', 'secret')).toThrow(InvalidApiKeyError);
  });

  test('throws MerchantSuspendedError for suspended merchant', () => {
    const { merchant, keys } = createMerchant({ name: 'S', piPayeeUsername: 'ps' });
    suspendMerchant(merchant.id);
    expect(() => resolveApiKey(keys.secretKey, 'secret')).toThrow(MerchantSuspendedError);
  });

  test('throws after key rotation — old key invalid', () => {
    const { merchant, keys } = createMerchant({ name: 'R', piPayeeUsername: 'pr' });
    const oldSecret = keys.secretKey;
    rotateKeys(merchant.id);
    expect(() => resolveApiKey(oldSecret, 'secret')).toThrow(InvalidApiKeyError);
  });

  test('new keys work after rotation', () => {
    const { merchant } = createMerchant({ name: 'R2', piPayeeUsername: 'pr2' });
    const newKeys = rotateKeys(merchant.id);
    const { merchant: resolved } = resolveApiKey(newKeys.secretKey, 'secret');
    expect(resolved.id).toBe(merchant.id);
  });
});

describe('merchant lifecycle', () => {
  test('suspend and reactivate', () => {
    const { merchant } = createMerchant({ name: 'SM', piPayeeUsername: 'sm' });
    const suspended = suspendMerchant(merchant.id);
    expect(suspended.status).toBe('suspended');
    const active = reactivateMerchant(merchant.id);
    expect(active.status).toBe('active');
  });

  test('throws MerchantNotFoundError for unknown merchant', () => {
    expect(() => getMerchant('00000000-0000-0000-0000-000000000000')).toThrow(MerchantNotFoundError);
  });

  test('updateMerchant changes webhook URL', () => {
    const { merchant } = createMerchant({ name: 'U', piPayeeUsername: 'pu' });
    const updated = updateMerchant(merchant.id, { webhookUrl: 'https://new.example.com/hook' });
    expect(updated.webhookUrl).toBe('https://new.example.com/hook');
  });
});

describe('merchant data isolation', () => {
  test('merchant cannot see other merchant products', () => {
    const { merchant: m1 } = createMerchant({ name: 'M1', piPayeeUsername: 'pm1' });
    const { merchant: m2 } = createMerchant({ name: 'M2', piPayeeUsername: 'pm2' });
    createProduct(m1.id, { ref: 'plan-a', name: 'Plan A', usdAmount: 9.99 });
    // m2 queries for m1's product ref
    expect(() => getProduct(m2.id, 'plan-a')).toThrow(ProductNotFoundError);
  });

  test('listProducts returns only own products', () => {
    const { merchant: m1 } = createMerchant({ name: 'M1', piPayeeUsername: 'pm1' });
    const { merchant: m2 } = createMerchant({ name: 'M2', piPayeeUsername: 'pm2' });
    createProduct(m1.id, { ref: 'p1', name: 'P1', usdAmount: 5 });
    createProduct(m2.id, { ref: 'p2', name: 'P2', usdAmount: 10 });
    const m1Products = listProducts(m1.id);
    expect(m1Products).toHaveLength(1);
    expect(m1Products[0]?.ref).toBe('p1');
  });
});

describe('products', () => {
  test('create and fetch product', () => {
    const { merchant } = createMerchant({ name: 'PS', piPayeeUsername: 'ps' });
    const p = createProduct(merchant.id, { ref: 'starter', name: 'Starter Plan', usdAmount: 9.99 });
    expect(p.ref).toBe('starter');
    expect(p.usdAmount).toBe(9.99);
    const fetched = getProduct(merchant.id, 'starter');
    expect(fetched.id).toBe(p.id);
  });

  test('throws ProductNotFoundError for unknown ref', () => {
    const { merchant } = createMerchant({ name: 'PF', piPayeeUsername: 'pf' });
    expect(() => getProduct(merchant.id, 'nonexistent')).toThrow(ProductNotFoundError);
  });
});
