export type WebhookEventType = 'charge.completed' | 'charge.failed' | 'charge.refunded';

export interface WebhookPayload {
  event: WebhookEventType;
  chargeId: string;
  merchantId: string;
  status: string;
  usdAmount: number;
  piAmountQuoted: number;
  piAmountPaid: number | null;
  piUsdRate: number;
  productRef: string | null;
  metadata: Record<string, unknown> | null;
  timestamp: number;
}

export type DeliveryStatus = 'pending' | 'delivered' | 'exhausted';

export interface WebhookDelivery {
  id: string;
  merchantId: string;
  chargeId: string;
  eventType: WebhookEventType;
  payload: WebhookPayload;
  signature: string;
  status: DeliveryStatus;
  attemptCount: number;
  nextAttemptAt: number | null;
  lastAttemptAt: number | null;
  lastError: string | null;
  createdAt: number;
  deliveredAt: number | null;
}
