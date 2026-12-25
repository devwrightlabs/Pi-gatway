/**
 * @devwrightlabs/pipeg-sdk
 * Official ESM/TypeScript client for PiPeg (PegPay).
 */

export interface PiPegInitOptions {
  publishableKey: string;
  apiBase?: string;
}

export interface PiPegPayOptions {
  productSlug?: string;
  usdAmount?: number;
  customerHandle?: string;
  memo?: string;
  redirect?: boolean;
  onSuccess?: (result: PiPegCheckoutResult) => void;
  onCancel?: (info: { chargeId: string; paymentId?: string }) => void;
  onError?: (err: Error) => void;
}

export interface PiPegCheckoutResult {
  quote: {
    id: string;
    usdAmount: number;
    piAmount: number;
    piUsdRate: number;
    expiresAt: number;
  };
  charge: {
    id: string;
    quoteId: string;
    status: string;
    usdAmount: number;
    piAmountQuoted: number;
  };
  clientToken: string;
  payUrl: string;
}

export class PiPegClient {
  private readonly publishableKey: string;
  private readonly apiBase: string;

  constructor(opts: PiPegInitOptions) {
    if (!opts.publishableKey || !opts.publishableKey.startsWith('pk_')) {
      throw new Error('PiPegClient requires a publishableKey starting with pk_test_ or pk_live_.');
    }
    this.publishableKey = opts.publishableKey.trim();
    this.apiBase = (opts.apiBase ?? 'https://pi-gateway-app.pages.dev').replace(/\/+$/, '');
  }

  private async post<T>(path: string, body: Record<string, unknown>): Promise<T> {
    const res = await fetch(`${this.apiBase}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.publishableKey}`,
      },
      body: JSON.stringify(body),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      const errObj = data['error'] as { message?: string } | undefined;
      throw new Error(errObj?.message ?? `PiPeg request failed (HTTP ${res.status})`);
    }
    return data as T;
  }

  async createCheckout(opts: Pick<PiPegPayOptions, 'productSlug' | 'usdAmount' | 'customerHandle' | 'memo'>): Promise<PiPegCheckoutResult> {
    return this.post<PiPegCheckoutResult>('/v1/public/sdk/checkout', {
      productSlug: opts.productSlug,
      usdAmount: opts.usdAmount,
      customerHandle: opts.customerHandle,
      memo: opts.memo,
    });
  }

  async pay(opts: PiPegPayOptions): Promise<PiPegCheckoutResult> {
    try {
      const checkout = await this.createCheckout(opts);
      const win = typeof window !== 'undefined' ? (window as unknown as {
        Pi?: {
          createPayment?: (
            data: { amount: number; memo: string; metadata: Record<string, unknown> },
            callbacks: {
              onReadyForServerApproval: (paymentId: string) => void;
              onReadyForServerCompletion: (paymentId: string, txid: string) => void;
              onCancel: (paymentId: string) => void;
              onError: (err: Error) => void;
            },
          ) => void;
        };
      }) : undefined;

      if (win?.Pi?.createPayment) {
        await new Promise<void>((resolve, reject) => {
          win.Pi!.createPayment!(
            {
              amount: checkout.quote.piAmount,
              memo: opts.memo ?? `PegPay payment $${checkout.quote.usdAmount.toFixed(2)}`,
              metadata: { chargeId: checkout.charge.id, quoteId: checkout.quote.id },
            },
            {
              onReadyForServerApproval: (paymentId) => {
                this.post(`/v1/public/sdk/charges/${encodeURIComponent(checkout.charge.id)}/approve`, {
                  piPaymentId: paymentId,
                  clientToken: checkout.clientToken,
                }).catch(reject);
              },
              onReadyForServerCompletion: (paymentId, txid) => {
                this.post(`/v1/public/sdk/charges/${encodeURIComponent(checkout.charge.id)}/complete`, {
                  piPaymentId: paymentId,
                  txid,
                  clientToken: checkout.clientToken,
                })
                  .then(() => {
                    opts.onSuccess?.(checkout);
                    resolve();
                  })
                  .catch(reject);
              },
              onCancel: (paymentId) => {
                opts.onCancel?.({ chargeId: checkout.charge.id, paymentId });
                resolve();
              },
              onError: (err) => {
                opts.onError?.(err);
                reject(err);
              },
            },
          );
        });
      }
      return checkout;
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      opts.onError?.(error);
      throw error;
    }
  }
}

let defaultClient: PiPegClient | null = null;

export function init(opts: PiPegInitOptions): PiPegClient {
  defaultClient = new PiPegClient(opts);
  return defaultClient;
}

export function pay(opts: PiPegPayOptions): Promise<PiPegCheckoutResult> {
  if (!defaultClient) {
    throw new Error('Call init({ publishableKey }) before pay().');
  }
  return defaultClient.pay(opts);
}

export const PegPayClient = PiPegClient;
export const PegPay = { init, pay, PegPayClient, PiPegClient };
export default { init, pay, PegPayClient, PiPegClient, PegPay };
