import { PiPaymentClient, PiPaymentRecord, ChargeNotFoundError } from './types';
import { getConfig } from '../config';

/**
 * Real Pi Network server-side API client.
 * Calls https://api.minepi.com/v2/payments/{id}/approve|complete
 *
 * Pi SDK docs: https://github.com/pi-apps/pi-platform-docs
 */
export class PiNetworkClient implements PiPaymentClient {
  private get baseUrl(): string {
    return getConfig().PI_API_BASE_URL;
  }

  private get apiKey(): string {
    return getConfig().PI_API_KEY;
  }

  private async request(path: string, method: 'GET' | 'POST', body?: unknown): Promise<PiPaymentRecord> {
    const cfg = getConfig();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15_000);

    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Key ${this.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    }).finally(() => clearTimeout(timeout));

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Pi API ${method} ${path} → HTTP ${res.status}: ${text}`);
    }

    // Testnet header validation
    if (cfg.PI_TESTNET) {
      // Pi Testnet returns the same API contract — just a flag awareness note
    }

    return res.json() as Promise<PiPaymentRecord>;
  }

  async approvePayment(paymentId: string): Promise<PiPaymentRecord> {
    return this.request(`/v2/payments/${paymentId}/approve`, 'POST');
  }

  async completePayment(paymentId: string, txid: string): Promise<PiPaymentRecord> {
    return this.request(`/v2/payments/${paymentId}/complete`, 'POST', { txid });
  }

  async getPayment(paymentId: string): Promise<PiPaymentRecord> {
    const record = await this.request(`/v2/payments/${paymentId}`, 'GET');
    if (!record) throw new ChargeNotFoundError(paymentId);
    return record;
  }
}

/**
 * Stub Pi client for testing — injected via setPiClient().
 * Simulates Pi Network API responses without real network calls.
 */
export class MockPiClient implements PiPaymentClient {
  private payments = new Map<string, PiPaymentRecord>();

  seedPayment(record: PiPaymentRecord): void {
    this.payments.set(record.identifier, record);
  }

  async approvePayment(paymentId: string): Promise<PiPaymentRecord> {
    const p = this.payments.get(paymentId);
    if (!p) throw new Error(`MockPiClient: payment ${paymentId} not found`);
    const updated = {
      ...p,
      status: { ...p.status, developer_approved: true },
    };
    this.payments.set(paymentId, updated);
    return updated;
  }

  async completePayment(paymentId: string, txid: string): Promise<PiPaymentRecord> {
    const p = this.payments.get(paymentId);
    if (!p) throw new Error(`MockPiClient: payment ${paymentId} not found`);
    const updated = {
      ...p,
      status: { ...p.status, developer_approved: true, developer_completed: true, transaction_verified: true },
      transaction: { txid, verified: true, _link: '' },
    };
    this.payments.set(paymentId, updated);
    return updated;
  }

  async getPayment(paymentId: string): Promise<PiPaymentRecord> {
    const p = this.payments.get(paymentId);
    if (!p) throw new Error(`MockPiClient: payment ${paymentId} not found`);
    return p;
  }

  clear(): void {
    this.payments.clear();
  }
}

let _client: PiPaymentClient | null = null;

export function getPiClient(): PiPaymentClient {
  if (_client) return _client;
  _client = new PiNetworkClient();
  return _client;
}

export function setPiClient(client: PiPaymentClient): void {
  _client = client;
}

export function resetPiClient(): void {
  _client = null;
}
