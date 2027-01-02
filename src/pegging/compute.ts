import { ComputeResult } from './types';
import { refundPiStroops as sharedRefundPiStroops, clampRefundPiStroops } from '../../cloudflare/pi-format.js';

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

export interface PiDenomination {
  /** Pi amount, ceiling to 6 decimal places. */
  piAmount: number;
  /** Exact integer stroops (1 Pi = 1e7 stroops) for the ceiled 6dp amount. */
  stroops: bigint;
}

/**
 * Convert a USD value to Pi using integer cents and stroops only.
 *
 * piAmount = ceil6( (usdAmount / piUsdRate) × (1 + buffer) )
 * stroops  = that ceiled micro-Pi amount × 10 (7 decimal places).
 */
export function computePiDenomination(
  usdAmount: number,
  piUsdRate: number,
  buffer: number,
): PiDenomination {
  if (!isFinite(usdAmount) || usdAmount <= 0) {
    throw new RangeError(`usdAmount must be a positive finite number, got ${usdAmount}`);
  }
  if (!isFinite(piUsdRate) || piUsdRate <= 0) {
    throw new RangeError(`piUsdRate must be a positive finite number, got ${piUsdRate}`);
  }
  if (!isFinite(buffer) || buffer < 0 || buffer > 1) {
    throw new RangeError(`buffer must be in [0, 1], got ${buffer}`);
  }

  const cents = decimalToScaled(usdAmount, 2);
  const rate = decimalToScaled(piUsdRate, 12);
  const buf = decimalToScaled(buffer, 6);
  const numerator = cents * (1_000_000n + buf) * 1_000_000_000_000n;
  const denominator = 100n * rate;
  const microPi = ceilDiv(numerator, denominator);
  return {
    piAmount: scaledToNumber(microPi, 6),
    stroops: microPi * 10n,
  };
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
  const denom = computePiDenomination(usdAmount, piUsdRate, buffer);
  return {
    piAmount: denom.piAmount,
    piUsdRate,
    buffer,
    usdAmount,
    computedAt: Date.now(),
    source,
  };
}

/** Ceiling to 6 decimal places (Pi Network precision). */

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

/**
 * Exact decimal -> scaled BigInt without float multiplication.
 * Rounds half-up at the scale boundary. Accepts numbers or decimal strings.
 */
export function decimalToScaled(value: number | string, scale: number): bigint {
  let s = typeof value === 'string' ? value.trim() : String(value);
  if (/e/i.test(s)) s = Number(value).toFixed(scale + 6);
  let neg = false;
  if (s.startsWith('-')) { neg = true; s = s.slice(1); }
  if (!/^\d*(\.\d*)?$/.test(s) || s === '' || s === '.') throw new RangeError('Invalid decimal: ' + String(value));
  const parts = s.split('.');
  const w = parts[0] ?? '';
  const f = parts[1] ?? '';
  const frac = (f + '0'.repeat(scale)).slice(0, scale);
  let n = BigInt(w || '0') * 10n ** BigInt(scale) + BigInt(frac || '0');
  if (f.length > scale && Number(f[scale]) >= 5) n += 1n;
  return neg ? -n : n;
}

function ceilDiv(a: bigint, b: bigint): bigint {
  return (a + b - 1n) / b;
}

function scaledToNumber(n: bigint, scale: number): number {
  const negative = n < 0n;
  const abs = negative ? -n : n;
  const base = 10n ** BigInt(scale);
  const num = Number(abs / base) + Number(abs % base) / Number(base);
  return negative ? -num : num;
}

/** Refund amount in exact integer stroops, for execution and error messages. */
export function proportionalRefundPiStroops(refundUsd: number, chargeUsd: number, paidPi: number): bigint {
  return sharedRefundPiStroops(decimalToScaled(refundUsd, 2), decimalToScaled(chargeUsd, 2), decimalToScaled(paidPi, 7));
}

/** Clamp a refund to the Pi that previous recorded or completed refunds have not used. */
export function clampedRefundPiStroops(refundUsd: number, chargeUsd: number, paidPi: number, previousPi: number[]): bigint {
  const alreadyRefundedStroops = previousPi.reduce<bigint>((sum, pi) => sum + decimalToScaled(pi, 7), 0n);
  return clampRefundPiStroops(proportionalRefundPiStroops(refundUsd, chargeUsd, paidPi), decimalToScaled(paidPi, 7), alreadyRefundedStroops);
}

export function clampedRefundPi(refundUsd: number, chargeUsd: number, paidPi: number, previousPi: number[]): number {
  const clamped = clampedRefundPiStroops(refundUsd, chargeUsd, paidPi, previousPi);
  if (clamped === proportionalRefundPiStroops(refundUsd, chargeUsd, paidPi)) {
    return proportionalRefundPi(refundUsd, chargeUsd, paidPi);
  }
  return stroopsToPi(clamped);
}

/**
 * Proportional refund in Pi: refundUsd / chargeUsd * paidPi, rounded half-up to 6 dp.
 * Exact integer cents/stroops math (no float division). A full refund returns paidPi exactly.
 */
export function proportionalRefundPi(refundUsd: number, chargeUsd: number, paidPi: number): number {
  const rc = decimalToScaled(refundUsd, 2);
  const cc = decimalToScaled(chargeUsd, 2);
  const paidStroops = decimalToScaled(paidPi, 7);
  if (cc <= 0n) return 0;
  const refundStroops = sharedRefundPiStroops(rc, cc, paidStroops);
  if (rc >= cc) return stroopsToPi(refundStroops);
  return scaledToNumber(refundStroops / 10n, 6);
}

/** Sum USD values exactly in integer cents. */
export function sumUsdCentsExact(values: number[]): number {
  let total = 0n;
  for (const v of values) if (isFinite(v)) total += decimalToScaled(v, 2);
  return scaledToNumber(total, 2);
}
