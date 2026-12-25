// Consistent 2-decimal Pi display helpers.
// Itemized summaries must reconcile exactly: Item price + Price protection === Total (to 0.01 Pi).
// The Pi Network fee (~0.01 Pi) is paid separately to Pi Network and is never part of the merchant total.

export interface ReconciledPiDisplay {
  base: string;
  protection: string;
  total: string;
  baseCents: number;
  protectionCents: number;
  totalCents: number;
}

/** Round a Pi amount to integer hundredths of a Pi. */
export function piToHundredths(n: number): number {
  if (!isFinite(n)) return 0;
  return Math.round(n * 100);
}

/** Format a single Pi amount with exactly 2 decimals. */
export function formatPi2(n: number): string {
  return (piToHundredths(n) / 100).toFixed(2);
}

/**
 * Reconcile an itemized Pi summary to 2 decimals.
 * totalCents = round(totalPi*100); baseCents = round(basePi*100);
 * protectionCents = max(0, totalCents - baseCents).
 * Guarantees base + protection === total at 0.01 Pi precision.
 */
export function reconcilePiDisplay(basePi: number, totalPi: number): ReconciledPiDisplay {
  const totalCents = piToHundredths(totalPi);
  const baseCents = piToHundredths(basePi);
  const protectionCents = Math.max(0, totalCents - baseCents);
  return {
    base: (baseCents / 100).toFixed(2),
    protection: (protectionCents / 100).toFixed(2),
    total: (totalCents / 100).toFixed(2),
    baseCents,
    protectionCents,
    totalCents,
  };
}

export const NETWORK_FEE_NOTE = 'Network fee (~0.01 Pi) · Paid separately to Pi Network';
