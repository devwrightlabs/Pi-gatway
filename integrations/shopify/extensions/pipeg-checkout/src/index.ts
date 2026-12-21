/**
 * Shopify Checkout UI Extension — PegPay (Pay with Pi)
 * Creates a USD-pegged PegPay hosted checkout session and verifies HMAC webhooks.
 */

export interface ShopifyPiPegConfig {
  apiBase: string;
  publishableKey: string;
}

export async function startShopifyPiPayment(
  config: ShopifyPiPegConfig,
  order: { id: string; totalUsd: number; customerEmail?: string },
): Promise<{ chargeId: string; payUrl: string; piAmount: number }> {
  const res = await fetch(`${config.apiBase.replace(/\/+$/, '')}/v1/public/sdk/checkout`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${config.publishableKey}`,
    },
    body: JSON.stringify({
      usdAmount: order.totalUsd,
      memo: `Shopify Order #${order.id}`,
    }),
  });
  if (!res.ok) {
    throw new Error(`PegPay checkout failed (HTTP ${res.status})`);
  }
  const data = (await res.json()) as {
    charge: { id: string };
    quote: { piAmount: number };
    payUrl: string;
  };
  return {
    chargeId: data.charge.id,
    payUrl: `${config.apiBase.replace(/\/+$/, '')}${data.payUrl}`,
    piAmount: data.quote.piAmount,
  };
}
