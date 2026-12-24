import { Request, Response, NextFunction } from 'express';
import { ZodError } from 'zod';
import { PriceUnavailableError, PriceStaleError } from '../price/types';
import { QuoteExpiredError, QuoteConsumedError, QuoteNotFoundError } from '../pegging/types';
import {
  ChargeNotFoundError,
  ChargeStateError,
  DuplicateChargeError,
  RefundAmountError,
  UnderpaymentError,
  PiApiUnconfiguredError,
  PaymentVerificationError,
} from '../payment/types';
import { AuthError } from '../auth/types';
import {
  MerchantNotFoundError,
  MerchantSuspendedError,
  ProductNotFoundError,
  InvalidApiKeyError,
} from '../merchants/types';
import { logger } from '../logger';
import { MerchantPiKeyRequiredError, VaultKeyUnconfiguredError } from '../merchants/pi-vault';

export class ApiError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export function errorEnvelope(code: string, message: string, details?: unknown) {
  return { error: { code, message, ...(details !== undefined ? { details } : {}) } };
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
export function errorHandler(err: unknown, req: Request, res: Response, _next: NextFunction): void {
  const requestId = (req as Request & { requestId?: string }).requestId;

  // Known API error
  if (err instanceof ApiError) {
    res.status(err.statusCode).json(errorEnvelope(err.code, err.message, err.details));
    return;
  }

  // Zod validation
  if (err instanceof ZodError) {
    res.status(422).json(
      errorEnvelope('VALIDATION_ERROR', 'Request validation failed', err.flatten()),
    );
    return;
  }

  // Domain errors → HTTP codes
  if (err instanceof PriceUnavailableError || err instanceof PriceStaleError) {
    res.status(503).json(
      errorEnvelope('PRICE_UNAVAILABLE', err.message),
    );
    return;
  }
  if (err instanceof InvalidApiKeyError || err instanceof AuthError) {
    res.status(401).json(errorEnvelope('UNAUTHORIZED', err.message));
    return;
  }
  if (err instanceof UnderpaymentError) {
    res.status(422).json({
      error: {
        code: 'UNDERPAYMENT',
        message: err.message,
        quotedPi: err.quotedPi,
        paidPi: err.paidPi,
      },
    });
    return;
  }
  if (err instanceof MerchantPiKeyRequiredError) {
    res.status(422).json(errorEnvelope('MERCHANT_PI_KEY_REQUIRED', err.message));
    return;
  }
  if (err instanceof VaultKeyUnconfiguredError) {
    res.status(503).json(errorEnvelope('VAULT_KEY_UNCONFIGURED', err.message));
    return;
  }
  if (err instanceof PiApiUnconfiguredError) {
    res.status(503).json(errorEnvelope('PI_API_UNCONFIGURED', err.message));
    return;
  }
  if (err instanceof PaymentVerificationError) {
    res.status(422).json(errorEnvelope('PAYMENT_VERIFICATION_FAILED', err.message));
    return;
  }
  if (err instanceof RefundAmountError) {
    res.status(422).json(errorEnvelope('INVALID_REFUND_AMOUNT', err.message));
    return;
  }
  if (err instanceof MerchantSuspendedError) {
    res.status(403).json(errorEnvelope('MERCHANT_SUSPENDED', err.message));
    return;
  }
  if (err instanceof MerchantNotFoundError || err instanceof ProductNotFoundError) {
    res.status(404).json(errorEnvelope('NOT_FOUND', err.message));
    return;
  }
  if (err instanceof QuoteNotFoundError || err instanceof ChargeNotFoundError) {
    res.status(404).json(errorEnvelope('NOT_FOUND', err.message));
    return;
  }
  if (err instanceof QuoteExpiredError) {
    res.status(409).json(errorEnvelope('QUOTE_EXPIRED', err.message));
    return;
  }
  if (err instanceof QuoteConsumedError) {
    res.status(409).json(errorEnvelope('QUOTE_CONSUMED', err.message));
    return;
  }
  if (err instanceof DuplicateChargeError) {
    res.status(409).json(
      errorEnvelope('IDEMPOTENCY_CONFLICT', err.message, { existingChargeId: err.existingChargeId }),
    );
    return;
  }
  if (err instanceof ChargeStateError) {
    res.status(409).json(errorEnvelope('CHARGE_STATE_CONFLICT', err.message));
    return;
  }

  // Unknown errors — log with request ID, return generic 500
  logger.error({ err, requestId }, 'Unhandled error');
  res.status(500).json(errorEnvelope('INTERNAL_ERROR', 'An unexpected error occurred'));
}

export function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<void>,
) {
  return (req: Request, res: Response, next: NextFunction): void => {
    fn(req, res, next).catch(next);
  };
}
