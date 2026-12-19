import { ComputeResult } from './types';

/** Pi Network (Stellar-based) base unit: 1 Pi = 10,000,000 stroops (1e7). */
export const STROOPS_PER_PI = 10_000_000;

/** Convert Pi amount to exact integer stroops (BigInt). */
export function piToStroops(pi: number): bigint {
  if (!isFinite(pi)) throw new RangeError(`Invalid Pi amount: ${pi}`);
  return BigInt(Math.round(pi * STROOPS_PER_PI));
}

/** Convert integer stroops (BigInt) back to Pi number with up to 7dp precision. */
export function stroopsToPi(stroops: bigint): number {
  const negative = stroops < 0n;
  const abs = negative ? -stroops : stroops;
  const whole = abs / BigInt(STROOPS_PER_PI);
  const frac = abs % BigInt(STROOPS_PER_PI);
  const num = Number(whole) + Number(frac) / STROOPS_PER_PI;
  return negative ? -num : num;
}

/** Convert USD amount to exact integer cents. */
export function usdToCents(usd: number): number {
  if (!isFinite(usd)) throw new RangeError(`Invalid USD amount: ${usd}`);
  return Math.round(usd * 100);
}

/** Convert integer cents back to USD number. */
export function centsToUsd(cents: number): number {
  return Math.round(cents) / 100;
}

/** Sum an array of Pi numbers using exact integer stroops. */
export function sumPiExact(values: number[]): number {
  let total = 0n;
  for (const v of values) {
    if (isFinite(v)) total += piToStroops(v);
  }
  return stroopsToPi(total);
}

/** Sum an array of USD numbers using exact integer cents. */
export function sumUsdExact(values: number[]): number {
  let total = 0;
  for (const v of values) {
    if (isFinite(v)) total += usdToCents(v);
  }
  return centsToUsd(total);
}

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
 * Uses integer stroops comparison to avoid floating-point drift.
 */
export function isWithinTolerance(
  quotedPi: number,
  paidPi: number,
  tolerance: number,
): boolean {
  if (quotedPi <= 0 || paidPi < 0) return false;
  const minAcceptable = quotedPi * (1 - tolerance);
  return piToStroops(paidPi) >= piToStroops(minAcceptable);
}
