import { computePiDenomination } from '../pegging/compute';

/** PegPay Pro is a $14.99 USD value billed and paid in Pi, not a USD subscription. */
export const PRO_PLAN_USD_VALUE = 14.99;

/** Checkout volatility buffer is separate. The plan itself converts 1:1 at the live median rate. */
export const PRO_PLAN_BUFFER = 0;

export const PRO_PLAN_SUBTITLE = '$14.99 USD value · paid in Pi';
export const PRO_PLAN_FALLBACK_LABEL = '$14.99 value in Pi / mo';

export interface ProPlanQuote {
  usdValue: number;
  currency: 'PI';
  paidIn: 'PI';
  interval: 'month';
  piAmount: number | null;
  stroops: string | null;
  piUsdRate: number | null;
  source: string | null;
  buffer: number;
  display: string;
  subtitle: string;
  fallbackLabel: string;
}

export function formatProPlanPi(piAmount: number): string {
  return `~${piAmount.toFixed(2)} π / mo`;
}

/** Live Pi amount for the Pro plan. Null rate keeps the loading fallback (no invented price). */
export function quoteProPlan(piUsdRate: number | null, source: string | null): ProPlanQuote {
  const base = {
    usdValue: PRO_PLAN_USD_VALUE,
    currency: 'PI' as const,
    paidIn: 'PI' as const,
    interval: 'month' as const,
    buffer: PRO_PLAN_BUFFER,
    subtitle: PRO_PLAN_SUBTITLE,
    fallbackLabel: PRO_PLAN_FALLBACK_LABEL,
  };
  if (piUsdRate == null || !isFinite(piUsdRate) || piUsdRate <= 0) {
    return {
      ...base,
      piAmount: null,
      stroops: null,
      piUsdRate: null,
      source: null,
      display: PRO_PLAN_FALLBACK_LABEL,
    };
  }
  const denom = computePiDenomination(PRO_PLAN_USD_VALUE, piUsdRate, PRO_PLAN_BUFFER);
  return {
    ...base,
    piAmount: denom.piAmount,
    stroops: denom.stroops.toString(),
    piUsdRate,
    source,
    display: formatProPlanPi(denom.piAmount),
  };
}
