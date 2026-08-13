import { openDb, injectDb, resetDb } from '../../src/db';
import { resetConfig } from '../../src/config';
import { resetPriceService } from '../../src/price/service';
import { resetPiClient } from '../../src/payment/pi-client';
import type { Db } from '../../src/db';

let testDb: Db | null = null;

export function setupTestDb(): Db {
  process.env['NODE_ENV'] = 'test';
  process.env['PI_PRICE_SOURCE'] = 'mock';
  process.env['PI_TESTNET'] = 'true';
  process.env['OPERATOR_ADMIN_KEY'] = 'test-admin-key';
  process.env['DEFAULT_BUFFER'] = '0.04';
  process.env['QUOTE_TTL_SECONDS'] = '90';
  process.env['PAYMENT_AMOUNT_TOLERANCE'] = '0.01';
  process.env['RATE_LIMIT_STANDARD_RPM'] = '1000';  // High limit for tests
  process.env['RATE_LIMIT_PREMIUM_RPM'] = '2000';

  resetConfig();
  resetPriceService();
  resetPiClient();
  resetDb();

  testDb = openDb(':memory:');
  injectDb(testDb);
  return testDb;
}

export function teardownTestDb(): void {
  if (testDb) {
    testDb.close();
    testDb = null;
  }
  resetDb();
  resetConfig();
  resetPriceService();
  resetPiClient();
}
