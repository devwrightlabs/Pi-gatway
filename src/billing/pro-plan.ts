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
  return `~${piAmount.toFixed(2)} Pi / mo`;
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

export const STUDIO_PLAN_USD_VALUE = 49;

export const SAAS_TIERS = [
  {
    id: 'starter',
    name: 'Starter',
    priceLabel: 'Free',
    usdValue: 0,
    transactionFeePercent: 0,
    highlights: [
      '0% PegPay transaction fee',
      'Unlimited Test Mode (sandbox.minepi.com)',
      'Up to 25 Live checkouts / month',
      'Hosted payment links & 1 webhook endpoint',
    ],
  },
  {
    id: 'pro',
    name: 'Pro',
    priceLabel: '$14.99/mo',
    usdValue: PRO_PLAN_USD_VALUE,
    transactionFeePercent: 0,
    highlights: [
      '0% PegPay transaction fee',
      'Unlimited Live checkouts & custom branding',
      'POS QR terminal, WooCommerce & Shopify plugins',
      'Telegram/Discord alerts & full webhook retry log',
    ],
  },
  {
    id: 'studio',
    name: 'Studio',
    priceLabel: '$49/mo',
    usdValue: STUDIO_PLAN_USD_VALUE,
    transactionFeePercent: 0,
    highlights: [
      '0% PegPay transaction fee',
      'Multi-app workspaces (5+ apps) & team seats',
      'x402 AI-agent micro-payment middleware',
      'Higher rate limits & priority webhook SLA',
    ],
  },
] as const;


export type SubscriptionTier = 'free' | 'pro' | 'studio';

export const PLAN_CYCLE_MS = 30 * 24 * 60 * 60 * 1000;
export const STUDIO_PLAN_SUBTITLE = '$49 USD value · paid in Pi';
export const STUDIO_PLAN_FALLBACK_LABEL = 'Live Pi rate ($49 value / mo)';

export function formatPlanPiClean(piAmount: number): string {
  const fixed = piAmount >= 100 ? piAmount.toFixed(0) : piAmount.toFixed(2);
  return `~${fixed} Pi / mo`;
}

export function quoteStudioPlan(piUsdRate: number | null, source: string | null): ProPlanQuote {
  const base = {
    usdValue: STUDIO_PLAN_USD_VALUE,
    currency: 'PI' as const,
    paidIn: 'PI' as const,
    interval: 'month' as const,
    buffer: PRO_PLAN_BUFFER,
    subtitle: STUDIO_PLAN_SUBTITLE,
    fallbackLabel: STUDIO_PLAN_FALLBACK_LABEL,
  };
  if (piUsdRate == null || !isFinite(piUsdRate) || piUsdRate <= 0) {
    return {
      ...base,
      piAmount: null,
      stroops: null,
      piUsdRate: null,
      source: null,
      display: STUDIO_PLAN_FALLBACK_LABEL,
    };
  }
  const denom = computePiDenomination(STUDIO_PLAN_USD_VALUE, piUsdRate, PRO_PLAN_BUFFER);
  return {
    ...base,
    piAmount: denom.piAmount,
    stroops: denom.stroops.toString(),
    piUsdRate,
    source,
    display: formatPlanPiClean(denom.piAmount),
  };
}

export function quotePlanForTier(
  plan: 'pro' | 'studio',
  piUsdRate: number | null,
  source: string | null,
): ProPlanQuote {
  return plan === 'studio' ? quoteStudioPlan(piUsdRate, source) : quoteProPlan(piUsdRate, source);
}

/**
 * Resolve effective tier taking 30-day tier_expires_at into account.
 * If a paid tier has expired (tierExpiresAt > 0 && tierExpiresAt <= now), gracefully downgrade to 'free' (Starter).
 */
export function getEffectiveTier(
  rawTier: string | null | undefined,
  tierExpiresAt: number | null | undefined,
  now: number = Date.now(),
): { tier: SubscriptionTier; isExpired: boolean; daysRemaining: number | null; tierExpiresAt: number | null } {
  const normalized: SubscriptionTier =
    rawTier === 'studio' ? 'studio' : rawTier === 'pro' ? 'pro' : 'free';
  if (normalized === 'free') {
    return { tier: 'free', isExpired: false, daysRemaining: null, tierExpiresAt: null };
  }
  if (typeof tierExpiresAt === 'number' && tierExpiresAt > 0) {
    if (tierExpiresAt <= now) {
      return { tier: 'free', isExpired: true, daysRemaining: 0, tierExpiresAt };
    }
    const daysRemaining = Math.max(1, Math.ceil((tierExpiresAt - now) / (24 * 60 * 60 * 1000)));
    return { tier: normalized, isExpired: false, daysRemaining, tierExpiresAt };
  }
  return { tier: normalized, isExpired: false, daysRemaining: null, tierExpiresAt: null };
}

export function isPaidTier(tier: SubscriptionTier): boolean {
  return tier === 'pro' || tier === 'studio';
}

export const TIER_LIMITS: Record<
  SubscriptionTier,
  {
    name: string;
    rpm: number;
    liveCheckoutsPerMonth: number | null; // null = unlimited
    maxWebhooks: number;
    branding: boolean;
    accountingExport: boolean;
    invoiceReminders: boolean;
    x402: boolean;
    multiApp: boolean;
    prioritySupport: boolean;
  }
> = {
  free: {
    name: 'Starter',
    rpm: 60,
    liveCheckoutsPerMonth: 25,
    maxWebhooks: 1,
    branding: false,
    accountingExport: false,
    invoiceReminders: false,
    x402: false,
    multiApp: false,
    prioritySupport: false,
  },
  pro: {
    name: 'Pro',
    rpm: 300,
    liveCheckoutsPerMonth: null,
    maxWebhooks: 10,
    branding: true,
    accountingExport: true,
    invoiceReminders: true,
    x402: false,
    multiApp: false,
    prioritySupport: false,
  },
  studio: {
    name: 'Studio',
    rpm: 1000,
    liveCheckoutsPerMonth: null,
    maxWebhooks: 50,
    branding: true,
    accountingExport: true,
    invoiceReminders: true,
    x402: true,
    multiApp: true,
    prioritySupport: true,
  },
};

export function currentUtcMonthStartMs(now: number = Date.now()): number {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
}
