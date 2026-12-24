export type ChargeStatus =
  | 'pending'    // created, waiting for Pi SDK payment
  | 'approved'   // server approved the Pi payment
  | 'completed'  // Pi payment confirmed + entitlement granted
  | 'failed'              // terminal failure
  | 'rejected'            // paid amount out of tolerance
  | 'partially_refunded'  // partially refunded
  | 'refunded';           // fully refunded

export interface Charge {
  id: string;
  merchantId: string;
  quoteId: string;
  idempotencyKey: string;
  piPaymentId: string | null;
  productId: string | null;
  productRef: string | null;
  usdAmount: number;
  piAmountQuoted: number;
  piAmountPaid: number | null;
  piUsdRate: number;
  status: ChargeStatus;
  failureReason: string | null;
  metadata: Record<string, unknown> | null;
  entitlementGranted: boolean;
  createdAt: number;
  approvedAt: number | null;
  completedAt: number | null;
  failedAt: number | null;
}

// Pi Network payment SDK interface — wraps the Pi Network server-side API.
export interface PiPaymentClient {
  approvePayment(paymentId: string, apiKeyOverride?: string): Promise<PiPaymentRecord>;
  completePayment(paymentId: string, txid: string, apiKeyOverride?: string): Promise<PiPaymentRecord>;
  getPayment(paymentId: string, apiKeyOverride?: string): Promise<PiPaymentRecord>;
}

export interface PiPaymentRecord {
  identifier: string;
  user_uid: string;
  amount: number;
  memo: string;
  metadata: Record<string, unknown>;
  status: {
    developer_approved: boolean;
    transaction_verified: boolean;
    developer_completed: boolean;
    cancelled: boolean;
    user_cancelled: boolean;
  };
  transaction: {
    txid: string;
    verified: boolean;
    _link: string;
  } | null;
}

export class ChargeNotFoundError extends Error {
  constructor(id: string) {
    super(`Charge ${id} not found`);
    this.name = 'ChargeNotFoundError';
  }
}

export class ChargeStateError extends Error {
  constructor(id: string, currentStatus: string, expectedStatus: string) {
    super(`Charge ${id} is in status '${currentStatus}', expected '${expectedStatus}'`);
    this.name = 'ChargeStateError';
  }
}

export class DuplicateChargeError extends Error {
  constructor(public readonly existingChargeId: string) {
    super(`Charge already exists: ${existingChargeId}`);
    this.name = 'DuplicateChargeError';
  }
}

export class UnderpaymentError extends Error {
  constructor(
    public readonly quotedPi: number,
    public readonly paidPi: number,
  ) {
    super(`Underpayment rejected: paid ${paidPi} Pi is less than quoted ${quotedPi} Pi`);
    this.name = 'UnderpaymentError';
  }
}

export class PiApiUnconfiguredError extends Error {
  constructor(message = 'Pi Network API key (PI_API_KEY) is not configured; cannot verify Pi payment') {
    super(message);
    this.name = 'PiApiUnconfiguredError';
  }
}

export class PaymentVerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PaymentVerificationError';
  }
}

export type RefundStatus = 'recorded' | 'pending' | 'completed' | 'failed';

export interface Refund {
  id: string;
  chargeId: string;
  merchantId: string;
  usdAmount: number;
  piAmount: number;
  reason: string | null;
  status: RefundStatus;
  createdAt: number;
}

export class RefundAmountError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RefundAmountError';
  }
}
