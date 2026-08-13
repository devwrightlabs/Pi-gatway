import { ComputeResult } from './types';

/**
 * Compute how many Pi coins cover usdAmount at the given rate plus buffer.
 *
 * Rounding rule: CEILING to 6 decimal places.
 * This ensures the merchant always receives at least the target USD value
 * when the paid Pi is converted at the quoted rate. Documented deliberately.
 *
 * piAmount = ceil6( (usdAmount / piUsdRate) × (1 + buffer) )
 */
export function computePiAmount(
  usdAmount: number,
  piUsdRate: number,
  buffer: number,
  source: string,
): ComputeResult {
  if (!isFinite(usdAmount) || usdAmount <= 0) {
    throw new RangeError(`usdAmount must be a positive finite number, got ${usdAmount}`);
  }
  if (!isFinite(piUsdRate) || piUsdRate <= 0) {
    throw new RangeError(`piUsdRate must be a positive finite number, got ${piUsdRate}`);
  }
  if (!isFinite(buffer) || buffer < 0 || buffer > 1) {
    throw new RangeError(`buffer must be in [0, 1], got ${buffer}`);
  }

  const raw = (usdAmount / piUsdRate) * (1 + buffer);
  const piAmount = ceilTo6(raw);

  return {
    piAmount,
    piUsdRate,
    buffer,
    usdAmount,
    computedAt: Date.now(),
    source,
  };
}

/** Ceiling to 6 decimal places (Pi Network precision). */
function ceilTo6(n: number): number {
  return Math.ceil(n * 1_000_000) / 1_000_000;
}

/**
 * Check whether a paid amount is within the allowed tolerance of the quoted amount.
 * tolerance = 0.01 means ±1% drift is acceptable.
 */
export function isWithinTolerance(
  quotedPi: number,
  paidPi: number,
  tolerance: number,
): boolean {
  if (quotedPi <= 0) return false;
  // Accept if paid >= quoted × (1 - tolerance) — we always require at least
  // the tolerance-discounted amount, but permit slightly over.
  const minAcceptable = quotedPi * (1 - tolerance);
  return paidPi >= minAcceptable;
}
