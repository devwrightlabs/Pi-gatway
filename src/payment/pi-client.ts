import {
  PiPaymentClient,
  PiPaymentRecord,
  ChargeNotFoundError,
  PiApiUnconfiguredError,
  PaymentVerificationError,
} from './types';
import { getConfig } from '../config';

/**
 * Real Pi Network server-side API client.
 * Calls https://api.minepi.com/v2/payments/{id}/approve|complete
 * Fails closed whenever PI_API_KEY is not configured or Pi Network API rejects the payment.
 */
export class PiNetworkClient implements PiPaymentClient {
  private get baseUrl(): string {
    return getConfig().PI_API_BASE_URL;
  }

  private get apiKey(): string {
    return getConfig().PI_API_KEY;
  }

  private async request(path: string, method: 'GET' | 'POST', body?: unknown, apiKeyOverride?: string): Promise<PiPaymentRecord> {
    const apiKey = (apiKeyOverride ?? this.apiKey)?.trim();
    if (!apiKey) {
      throw new PiApiUnconfiguredError();
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15_000);

    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers: {
          Authorization: `Key ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
    } catch (err) {
      throw new PaymentVerificationError(
        `Pi API ${method} ${path} network error: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      clearTimeout(timeout);
    }

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new PaymentVerificationError(`Pi API ${method} ${path} → HTTP ${res.status}: ${text}`);
    }

    return res.json() as Promise<PiPaymentRecord>;
  }

  async approvePayment(paymentId: string, apiKeyOverride?: string): Promise<PiPaymentRecord> {
    return this.request(`/v2/payments/${encodeURIComponent(paymentId)}/approve`, 'POST', undefined, apiKeyOverride);
  }

  async completePayment(paymentId: string, txid: string, apiKeyOverride?: string): Promise<PiPaymentRecord> {
    return this.request(`/v2/payments/${encodeURIComponent(paymentId)}/complete`, 'POST', { txid }, apiKeyOverride);
  }

  async getPayment(paymentId: string, apiKeyOverride?: string): Promise<PiPaymentRecord> {
    const record = await this.request(`/v2/payments/${encodeURIComponent(paymentId)}`, 'GET', undefined, apiKeyOverride);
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
  public lastApiKeyUsed: string | undefined = undefined;
  public callCount = 0;

  seedPayment(record: PiPaymentRecord): void {
    this.payments.set(record.identifier, record);
  }

  async approvePayment(paymentId: string, apiKeyOverride?: string): Promise<PiPaymentRecord> {
    this.lastApiKeyUsed = apiKeyOverride;
    this.callCount += 1;
    const p = this.payments.get(paymentId);
    if (!p) throw new PaymentVerificationError(`MockPiClient: payment ${paymentId} not found`);
    const updated = {
      ...p,
      status: { ...p.status, developer_approved: true },
    };
    this.payments.set(paymentId, updated);
    return updated;
  }

  async completePayment(paymentId: string, txid: string, apiKeyOverride?: string): Promise<PiPaymentRecord> {
    this.lastApiKeyUsed = apiKeyOverride;
    this.callCount += 1;
    const p = this.payments.get(paymentId);
    if (!p) throw new PaymentVerificationError(`MockPiClient: payment ${paymentId} not found`);
    const updated = {
      ...p,
      status: { ...p.status, developer_approved: true, developer_completed: true, transaction_verified: true },
      transaction: { txid, verified: true, _link: '' },
    };
    this.payments.set(paymentId, updated);
    return updated;
  }

  async getPayment(paymentId: string, apiKeyOverride?: string): Promise<PiPaymentRecord> {
    this.lastApiKeyUsed = apiKeyOverride;
    this.callCount += 1;
    const p = this.payments.get(paymentId);
    if (!p) throw new PaymentVerificationError(`MockPiClient: payment ${paymentId} not found`);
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
