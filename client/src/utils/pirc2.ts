/**
 * Client-side PiRC2 Smart-Contract Subscription SDK Wrapper
 *
 * Wraps window.Pi?.SmartContract?.Subscription cleanly with graceful fallback
 * when running outside Pi Browser or on older Pi Browser versions without
 * SmartContract.Subscription support.
 *
 * 100% non-custodial — zero passphrase or seed-phrase inputs anywhere.
 */

export type Pirc2BillingPeriod = 'daily' | 'weekly' | 'monthly';

export const PIRC2_TESTNET_BADGE = 'Testnet v1 — Mainnet contract swap ready';
export const PIRC2_MAX_APPROVE_DAYS = 180;

export const BIOMETRICS_TIP =
  'Tip: Turn on Face ID or Fingerprint in Pi Wallet → Settings for one-tap approval without typing your passphrase.';

export const PIRC2_PERIOD_LIMITS: Record<
  Pirc2BillingPeriod,
  { daysPerPeriod: number; maxApprovePeriods: number; label: string; plural: string }
> = {
  monthly: { daysPerPeriod: 30, maxApprovePeriods: 5, label: 'month', plural: 'months' },
  weekly: { daysPerPeriod: 7, maxApprovePeriods: 25, label: 'week', plural: 'weeks' },
  daily: { daysPerPeriod: 1, maxApprovePeriods: 180, label: 'day', plural: 'days' },
};

export interface Pirc2SubscribeParams {
  contractAddress: string;
  networkPassphrase: string;
  merchantRecipient: string;
  planId: string;
  planName: string;
  amount: number;
  billingPeriod: Pirc2BillingPeriod;
  trialDays: number;
  approvePeriods: number;
  metadata?: Record<string, unknown>;
}

export interface Pirc2SubscribeResult {
  subscriptionId: string;
  txId: string;
  subscriberPiUid: string;
  subscriberUsername?: string;
}

export interface Pirc2CancelParams {
  contractAddress: string;
  networkPassphrase: string;
  subscriptionId: string;
}

export interface Pirc2CancelResult {
  subscriptionId: string;
  txId: string;
}

export interface Pirc2ExtendParams {
  contractAddress: string;
  networkPassphrase: string;
  subscriptionId: string;
  additionalPeriods: number;
}

export interface Pirc2ExtendResult {
  subscriptionId: string;
  txId: string;
  approvedPeriods?: number;
}

interface PiSmartContractSubscriptionApi {
  subscribe: (params: Record<string, unknown>) => Promise<Record<string, unknown>>;
  cancel: (params: Record<string, unknown>) => Promise<Record<string, unknown>>;
  extend_subscription: (params: Record<string, unknown>) => Promise<Record<string, unknown>>;
}

function getPiSubscriptionApi(): PiSmartContractSubscriptionApi | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as {
    Pi?: {
      SmartContract?: {
        Subscription?: Partial<PiSmartContractSubscriptionApi>;
      };
    };
  };
  const sub = w.Pi?.SmartContract?.Subscription;
  if (
    sub &&
    typeof sub.subscribe === 'function' &&
    typeof sub.cancel === 'function' &&
    typeof sub.extend_subscription === 'function'
  ) {
    return sub as PiSmartContractSubscriptionApi;
  }
  return null;
}

export function isPirc2SdkAvailable(): boolean {
  return getPiSubscriptionApi() !== null;
}

export function getPirc2UnavailableMessage(): string {
  return 'PiRC2 smart-contract subscriptions require Pi Browser with Pi.SmartContract.Subscription support. Open this link in Pi Browser to authorize recurring Pi cycles directly from your Pi Wallet.';
}

export async function callPirc2Subscribe(params: Pirc2SubscribeParams): Promise<Pirc2SubscribeResult> {
  const api = getPiSubscriptionApi();
  if (!api) {
    throw new Error(getPirc2UnavailableMessage());
  }
  const limit = PIRC2_PERIOD_LIMITS[params.billingPeriod];
  if (!Number.isInteger(params.approvePeriods) || params.approvePeriods < 1 || params.approvePeriods > limit.maxApprovePeriods) {
    throw new Error(
      `Approved periods must be between 1 and ${limit.maxApprovePeriods} ${limit.plural} (within Testnet v1's ${PIRC2_MAX_APPROVE_DAYS}-day window).`,
    );
  }

  const res = await api.subscribe({
    contract_address: params.contractAddress,
    network_passphrase: params.networkPassphrase,
    merchant: params.merchantRecipient,
    service_id: params.planId,
    amount: params.amount,
    billing_period: params.billingPeriod,
    trial_days: params.trialDays,
    approve_periods: params.approvePeriods,
    metadata: {
      planId: params.planId,
      planName: params.planName,
      ...(params.metadata || {}),
    },
  });

  const subscriptionId = String(res?.subscription_id || res?.subscriptionId || res?.sub_id || '').trim();
  const txId = String(res?.txid || res?.txId || res?.tx_hash || '').trim();
  const subscriberPiUid = String(res?.subscriber_uid || res?.subscriberPiUid || res?.uid || 'pi-subscriber').trim();
  const subscriberUsername = res?.username ? String(res.username) : undefined;

  if (!subscriptionId) {
    throw new Error('Pi Wallet did not return a subscription ID. No recurring charge was authorized.');
  }
  return { subscriptionId, txId, subscriberPiUid, subscriberUsername };
}

export async function callPirc2Cancel(params: Pirc2CancelParams): Promise<Pirc2CancelResult> {
  const api = getPiSubscriptionApi();
  if (!api) {
    throw new Error(getPirc2UnavailableMessage());
  }
  const res = await api.cancel({
    contract_address: params.contractAddress,
    network_passphrase: params.networkPassphrase,
    subscription_id: params.subscriptionId,
  });
  return {
    subscriptionId: params.subscriptionId,
    txId: String(res?.txid || res?.txId || res?.tx_hash || '').trim(),
  };
}

export async function callPirc2Extend(params: Pirc2ExtendParams): Promise<Pirc2ExtendResult> {
  const api = getPiSubscriptionApi();
  if (!api) {
    throw new Error(getPirc2UnavailableMessage());
  }
  const res = await api.extend_subscription({
    contract_address: params.contractAddress,
    network_passphrase: params.networkPassphrase,
    subscription_id: params.subscriptionId,
    additional_periods: params.additionalPeriods,
  });
  return {
    subscriptionId: params.subscriptionId,
    txId: String(res?.txid || res?.txId || res?.tx_hash || '').trim(),
    approvedPeriods: typeof res?.approved_periods === 'number' ? res.approved_periods : undefined,
  };
}
