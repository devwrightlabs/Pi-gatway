// Integer-stroops Pi math & Checkout Reliability helpers (PG-1, PG-2, PG-3, GS-PG-1).
// All Pi arithmetic runs on integer stroops (1 Pi = 10_000_000 stroops) so floating-point
// drift never causes "paid, but short" or mismatched itemized sums.

export const STROOPS_PER_PI = 10_000_000;
const DISPLAY_QUANTUM_STROOPS = 100_000; // 0.01 Pi

export const PI_NETWORK_FEE_HELPER =
  'Pi network fee 0.01 Pi is paid separately in Pi Wallet. Do not subtract it from the total.';

export const TIMELINE_NON_CUSTODIAL_NOTE =
  "Settles directly to the merchant's Pi wallet. PegPay never holds funds.";

export const TIMELINE_FORBIDDEN_WORDS = [
  'balance',
  'held',
  'escrow account',
  'payout hold',
] as const;

/** Convert a Pi float to exact integer stroops (1 Pi = 10,000,000 stroops). */
export function toStroops(pi: number): number {
  if (!Number.isFinite(pi)) return 0;
  return Math.round(pi * STROOPS_PER_PI);
}

/** Format integer stroops to a 2-decimal Pi display string (e.g. "253.48"). */
export function formatStroopsAsPi(stroops: number): string {
  if (!Number.isFinite(stroops)) return '0.00';
  const rounded = Math.round(stroops);
  const normalized = rounded === 0 ? 0 : rounded;
  return (normalized / STROOPS_PER_PI).toFixed(2);
}

export interface StroopsReconciledSummary {
  baseStroops: number;
  protectionStroops: number;
  totalStroops: number;
  base: string;
  protection: string;
  total: string;
}

/**
 * Reconcile an itemized Pi summary in integer stroops quantized to 0.01 Pi (100,000 stroops)
 * so base + protection === total holds identically on integers and formatted 2-decimal strings.
 */
export function reconcileStroopsSummary(basePi: number, totalPi: number): StroopsReconciledSummary {
  const quantize = (pi: number) =>
    Math.round(toStroops(pi) / DISPLAY_QUANTUM_STROOPS) * DISPLAY_QUANTUM_STROOPS;
  const totalStroops = quantize(totalPi);
  const baseStroops = quantize(basePi);
  const protectionStroops = Math.max(0, totalStroops - baseStroops);
  return {
    baseStroops,
    protectionStroops,
    totalStroops,
    base: formatStroopsAsPi(baseStroops),
    protection: formatStroopsAsPi(protectionStroops),
    total: formatStroopsAsPi(totalStroops),
  };
}

export type PaymentMatchStatus = 'matched' | 'short' | 'over';

export interface PaymentStroopsComparison {
  status: PaymentMatchStatus;
  expectedStroops: number;
  receivedStroops: number;
  diffStroops: number;
  absDiffPi: string;
  label: string;
}

/**
 * Compare expected vs received Pi amounts strictly in integer stroops.
 * diffStroops = receivedStroops - expectedStroops.
 */
export function comparePaymentStroops(expectedPi: number, receivedPi: number): PaymentStroopsComparison {
  const expectedStroops = toStroops(expectedPi);
  const receivedStroops = toStroops(receivedPi);
  const diffStroops = receivedStroops - expectedStroops;
  const absDiffPi = formatStroopsAsPi(Math.abs(diffStroops));

  if (diffStroops === 0) {
    return {
      status: 'matched',
      expectedStroops,
      receivedStroops,
      diffStroops: 0,
      absDiffPi: '0.00',
      label: 'Matched',
    };
  }
  if (diffStroops < 0) {
    return {
      status: 'short',
      expectedStroops,
      receivedStroops,
      diffStroops,
      absDiffPi,
      label: `Short by ${absDiffPi} Pi`,
    };
  }
  return {
    status: 'over',
    expectedStroops,
    receivedStroops,
    diffStroops,
    absDiffPi,
    label: `Over by ${absDiffPi} Pi`,
  };
}

/** Convert a shortfall in integer stroops to a normal USD payment-link prefill (>= $0.01). */
export function topUpUsdFromStroops(diffStroops: number, piUsdRate: number): number {
  const absPi = Math.abs(Math.round(diffStroops)) / STROOPS_PER_PI;
  if (!Number.isFinite(piUsdRate) || piUsdRate <= 0 || absPi <= 0) return 0.01;
  return Math.max(0.01, Math.round(absPi * piUsdRate * 100) / 100);
}

// ── PG-2: Rate-lock state machine ────────────────────────────────────────────

export type RateLockPhase = 'idle' | 'locked' | 'warning' | 'expired';

export function formatLockCountdown(secs: number): string {
  const clamped = Math.max(0, Math.floor(Number.isFinite(secs) ? secs : 0));
  const m = Math.floor(clamped / 60);
  const s = clamped % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function getRateLockPhase(lockSeconds: number | null, expired: boolean): RateLockPhase {
  if (expired || (lockSeconds !== null && lockSeconds <= 0)) return 'expired';
  if (lockSeconds === null) return 'idle';
  if (lockSeconds <= 30) return 'warning';
  return 'locked';
}

export function getRateLockBadgeText(lockSeconds: number | null, expired: boolean): string | null {
  const phase = getRateLockPhase(lockSeconds, expired);
  if (phase === 'expired') return 'Rate lock expired';
  if (phase === 'idle' || lockSeconds === null) return null;
  if (phase === 'warning') return `Lock ends in ${formatLockCountdown(lockSeconds)}`;
  return `Rate locked ${formatLockCountdown(lockSeconds)}`;
}

// ── PG-3: Shared 3-Step Payment Timeline ─────────────────────────────────────

export type TimelineStepState = 'completed' | 'current' | 'upcoming';

export interface PaymentTimelineStep {
  key: 'quoted' | 'approved' | 'confirmed';
  label: string;
  state: TimelineStepState;
  timestamp?: number | null;
}

export function buildPaymentTimelineSteps(input: {
  status?: string | null;
  createdAt?: number | null;
  approvedAt?: number | null;
  completedAt?: number | null;
}): PaymentTimelineStep[] {
  const norm = String(input.status || 'pending').toLowerCase();
  const isConfirmed = norm === 'completed' || norm === 'refunded' || norm === 'partially_refunded';
  const isApproved = norm === 'approved';
  const isTerminalFail = norm === 'failed' || norm === 'expired' || norm === 'cancelled' || norm === 'rejected';

  if (isConfirmed) {
    return [
      { key: 'quoted', label: 'Quote locked', state: 'completed', timestamp: input.createdAt ?? null },
      {
        key: 'approved',
        label: 'Approved in Pi Wallet',
        state: 'completed',
        timestamp: input.approvedAt ?? input.completedAt ?? null,
      },
      { key: 'confirmed', label: 'Confirmed on Pi Network', state: 'completed', timestamp: input.completedAt ?? null },
    ];
  }

  if (isApproved) {
    return [
      { key: 'quoted', label: 'Quote locked', state: 'completed', timestamp: input.createdAt ?? null },
      { key: 'approved', label: 'Approved in Pi Wallet', state: 'current', timestamp: input.approvedAt ?? null },
      { key: 'confirmed', label: 'Confirmed on Pi Network', state: 'upcoming', timestamp: null },
    ];
  }

  if (isTerminalFail) {
    return [
      { key: 'quoted', label: 'Quote locked', state: 'completed', timestamp: input.createdAt ?? null },
      { key: 'approved', label: 'Approved in Pi Wallet', state: 'upcoming', timestamp: null },
      { key: 'confirmed', label: 'Confirmed on Pi Network', state: 'upcoming', timestamp: null },
    ];
  }

  // pending / created / awaiting approval
  return [
    { key: 'quoted', label: 'Quote locked', state: 'completed', timestamp: input.createdAt ?? null },
    { key: 'approved', label: 'Approved in Pi Wallet', state: 'current', timestamp: input.approvedAt ?? null },
    { key: 'confirmed', label: 'Confirmed on Pi Network', state: 'upcoming', timestamp: null },
  ];
}

// ── GS-PG-1: Pi-only Payment Request Message Composer ────────────────────────

export interface PaymentRequestMessageInput {
  merchant: string;
  piAmount: number | string;
  item: string;
  url: string;
  lockWindow?: string;
}

function stripDollarAndPiSymbol(s: string): string {
  return String(s || '')
    .replace(/\$/g, '')
    .replace(/π/g, 'Pi')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Compose a ready-to-paste Pi chat payment request message.
 * Strictly Pi-only amounts — guarantees ZERO "$" characters anywhere in the output.
 */
export function buildPaymentRequestMessage(input: PaymentRequestMessageInput): string {
  const merchant = stripDollarAndPiSymbol(input.merchant) || 'Merchant';
  const item = stripDollarAndPiSymbol(input.item) || 'your order';
  const url = String(input.url || '').replace(/\$/g, '').trim();
  const lockWindow = stripDollarAndPiSymbol(input.lockWindow || '1:30') || '1:30';

  const piStr =
    typeof input.piAmount === 'number'
      ? formatStroopsAsPi(toStroops(input.piAmount))
      : formatStroopsAsPi(toStroops(Number.parseFloat(String(input.piAmount).replace(/[^0-9.-]/g, '')) || 0));

  return `${merchant} requests ${piStr} Pi for ${item}. Pay in Pi Browser: ${url}. Rate lock lasts ${lockWindow} after you open it.`;
}


// ── Exact-amount shortfall helpers (integer stroops, full 7-decimal precision) ──

/**
 * Format integer stroops as an exact Pi string with no rounding loss:
 * at least 2 decimals, up to 7 (1 stroop = 0.0000001 Pi).
 */
export function formatStroopsExactPi(stroops: number): string {
  const n = Math.abs(Math.round(Number.isFinite(stroops) ? stroops : 0));
  const whole = Math.floor(n / STROOPS_PER_PI);
  const frac = String(n % STROOPS_PER_PI).padStart(7, '0').replace(/0+$/, '');
  return whole + '.' + frac.padEnd(2, '0');
}

export interface ShortPaymentTopUp {
  status: PaymentMatchStatus;
  /** Exact shortfall in Pi (integer-stroops derived), '' when not short. */
  shortfallPi: string;
  shortfallStroops: number;
  quotedPi: string;
  paidPi: string;
}

/** Build the exact shortfall a buyer still owes, using integer stroops only. */
export function shortPaymentTopUp(expectedPi: number, receivedPi: number): ShortPaymentTopUp {
  const cmp = comparePaymentStroops(expectedPi, receivedPi);
  const short = cmp.status === 'short';
  return {
    status: cmp.status,
    shortfallPi: short ? formatStroopsExactPi(cmp.diffStroops) : '',
    shortfallStroops: short ? Math.abs(cmp.diffStroops) : 0,
    quotedPi: formatStroopsExactPi(cmp.expectedStroops),
    paidPi: formatStroopsExactPi(cmp.receivedStroops),
  };
}

/**
 * Stored link value (internal peg unit) for an exact Pi amount, using the
 * payment's own locked rate. Mirrors the Create Link form: stored = Pi * rate / 1.02.
 */
export function storedAmountForExactPi(piAmount: string, lockedRate: number): number {
  const pi = Number(piAmount);
  if (!Number.isFinite(pi) || pi <= 0 || !Number.isFinite(lockedRate) || lockedRate <= 0) return 0;
  return (pi * lockedRate) / 1.02;
}
