import { createMerchant } from '../../src/merchants/service';
import { MockPriceProvider } from '../../src/price/mock';
import { PriceService, setPriceService } from '../../src/price/service';
import { MockPiClient, setPiClient } from '../../src/payment/pi-client';
import type { PiPaymentRecord } from '../../src/payment/types';

export function createTestMerchant(overrides?: Partial<Parameters<typeof createMerchant>[0]>) {
  return createMerchant({
    name: 'Test Merchant',
    piPayeeUsername: 'testmerchant',
    webhookUrl: 'https://example.com/webhook',
    ...overrides,
  });
}

export function createMockPriceProvider(rate = 1.5): MockPriceProvider {
  const provider = new MockPriceProvider();
  provider.setRate(rate);
  const svc = new PriceService(provider);
  setPriceService(svc);
  return provider;
}

export function createMockPiClient(): MockPiClient {
  const client = new MockPiClient();
  setPiClient(client);
  return client;
}

export function makePiPayment(
  paymentId: string,
  piAmount: number,
  overrides: Partial<PiPaymentRecord> = {},
): PiPaymentRecord {
  return {
    identifier: paymentId,
    user_uid: 'user-123',
    amount: piAmount,
    memo: 'PiPeg payment',
    metadata: {},
    status: {
      developer_approved: false,
      transaction_verified: false,
      developer_completed: false,
      cancelled: false,
      user_cancelled: false,
    },
    transaction: null,
    ...overrides,
  };
}
