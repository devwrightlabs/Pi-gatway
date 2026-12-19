/**
 * Strict refund request validation shared by the API and dashboard refund routes.
 *
 * Allowed body keys: usdAmount, reason, fullRefund.
 * A refund must specify EITHER usdAmount (partial refund; type/positivity is
 * validated afterwards by the route's zod schema) OR fullRefund: true (full
 * refund of the remaining balance).
 */
export const REFUND_ALLOWED_KEYS = ['usdAmount', 'reason', 'fullRefund'] as const;

export interface RefundValidationError {
  error: { code: 'UNKNOWN_FIELD' | 'MISSING_REFUND_AMOUNT'; message: string };
}

export function validateRefundRequest(body: unknown): RefundValidationError | null {
  const missing: RefundValidationError = {
    error: {
      code: 'MISSING_REFUND_AMOUNT',
      message: 'Provide usdAmount for a partial refund or fullRefund: true for a full refund.',
    },
  };
  if (body === null || body === undefined) return missing;
  if (typeof body !== 'object' || Array.isArray(body)) return missing;
  const obj = body as Record<string, unknown>;
  const unknown = Object.keys(obj).filter(
    (k) => !(REFUND_ALLOWED_KEYS as readonly string[]).includes(k),
  );
  if (unknown.length > 0) {
    return {
      error: {
        code: 'UNKNOWN_FIELD',
        message: `Unknown field(s): ${unknown.join(', ')}`,
      },
    };
  }

  const hasAmount = obj['usdAmount'] !== undefined && obj['usdAmount'] !== null;
  if (hasAmount) return null;
  if (obj['fullRefund'] === true) return null;
  return missing;
}
