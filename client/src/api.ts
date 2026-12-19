// ── PiPeg API client ─────────────────────────────────────────────────────────

const BASE = '/v1';

function getToken(): string | null {
  return localStorage.getItem('pipeg_token');
}

function setToken(t: string | null): void {
  if (t) localStorage.setItem('pipeg_token', t);
  else localStorage.removeItem('pipeg_token');
}

async function apiFetch<T>(path: string, options?: RequestInit): Promise<T> {
  const token = getToken();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(options?.headers as Record<string, string>),
  };
  if (token) headers['Authorization'] = `Bearer ${token}`;

  const res = await fetch(`${BASE}${path}`, { ...options, headers, credentials: 'include' });
  const data = await res.json();
  if (!res.ok) {
    const msg = data?.error?.message ?? `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return data as T;
}

// ── Auth ──────────────────────────────────────────────────────────────────────

export interface IssuedKeys {
  publicKey: string;
  secretKey: string;
  publicKeyId: string;
  secretKeyId: string;
}

export interface SignInResult {
  sessionToken: string;
  isNewMerchant?: boolean;
  keys?: IssuedKeys;
  warning?: string;
  session: { id: string; piUsername: string; tier: 'free' | 'pro'; expiresAt: number };
  merchant: { id: string; name: string; piPayeeUsername: string; rateLimitTier: string; status: string };
}

/**
 * Sign in with Pi Auth. Sends ONLY the Pi SDK accessToken — any uid/username
 * returned by the browser SDK is deliberately never sent; the server takes the
 * identity exclusively from the Pi App Studio exchange.
 */
export async function signIn(accessToken: string): Promise<SignInResult> {
  const result = await apiFetch<SignInResult>('/auth/signin', {
    method: 'POST',
    credentials: 'include',
    body: JSON.stringify({ accessToken }),
  });
  setToken(result.sessionToken);
  return result;
}

export async function signOut(): Promise<void> {
  try {
    await apiFetch('/auth/logout', { method: 'POST', credentials: 'include' });
  } finally {
    setToken(null);
  }
}

export function isLoggedIn(): boolean {
  return !!getToken();
}

// ── Dashboard: Me ─────────────────────────────────────────────────────────────

export interface MeResult {
  piUsername: string;
  tier: 'free' | 'pro';
  expiresAt: number;
  merchant: {
    id: string;
    name: string;
    piPayeeUsername: string;
    rateLimitTier: string;
    subscriptionTier: string | null;
    status: string;
  } | null;
}

export async function getMe(): Promise<MeResult> {
  return apiFetch<MeResult>('/dashboard/me');
}

// ── Dashboard: Price ──────────────────────────────────────────────────────────

export interface PriceResult {
  priceUsd?: number | null;
  piUsdRate: number | null;
  isLive?: boolean;
  source: string;
  fetchedAt: number | null;
  examples: { '10 USD in Pi': number; '1 Pi in USD': number } | null;
}

export async function getPrice(): Promise<PriceResult> {
  return apiFetch<PriceResult>('/dashboard/price');
}

// ── Dashboard: Keys ───────────────────────────────────────────────────────────

export interface ApiKey {
  id: string;
  key_prefix: string;
  key_type: 'public' | 'secret';
  status: 'active' | 'revoked';
  created_at: number;
  revoked_at: number | null;
}

export async function listKeys(): Promise<{ keys: ApiKey[] }> {
  return apiFetch<{ keys: ApiKey[] }>('/dashboard/keys');
}

export interface RotateKeysResult {
  keys: {
    publicKey: string;
    secretKey: string;
    publicKeyId: string;
    secretKeyId: string;
  };
  warning: string;
}

export async function rotateKeys(): Promise<RotateKeysResult> {
  return apiFetch<RotateKeysResult>('/dashboard/keys', { method: 'POST' });
}

export async function revokeKey(keyId: string): Promise<{ success: boolean }> {
  return apiFetch<{ success: boolean }>(`/dashboard/keys/${keyId}`, { method: 'DELETE' });
}

// ── Dashboard: Usage ──────────────────────────────────────────────────────────

export interface UsageResult {
  usage: {
    chargeCount: number;
    volumeUsd: number;
    volumePi: number;
    feeUsd: number;
    cycleStart: number;
    cycleEnd: number;
  } | null;
  sessionTier: 'free' | 'pro';
  tierLimits: { rpm: number; webhooks: boolean; priceLockTtl: boolean };
}

export async function getUsage(): Promise<UsageResult> {
  return apiFetch<UsageResult>('/dashboard/usage');
}

// ── Upgrade to Pro ────────────────────────────────────────────────────────────

export interface UpgradeResult {
  success: boolean;
  mock: boolean;
  message: string;
  paymentId?: string;
  newTier?: string;
  piAmount: number;
  usdAmount: number;
}

export async function initiateUpgrade(): Promise<UpgradeResult> {
  return apiFetch<UpgradeResult>('/dashboard/upgrade', { method: 'POST' });
}

// ── Seed demo data ────────────────────────────────────────────────────────────

export interface SeedResult {
  success: boolean;
  sessionToken: string;
  merchant: { id: string; name: string };
}

export async function seedDemo(): Promise<SeedResult> {
  const result = await apiFetch<SeedResult>('/dev/seed', { method: 'POST' });
  if (result.sessionToken) setToken(result.sessionToken);
  return result;
}

// ── Dashboard: Charges & Refunds ──────────────────────────────────────────────

export interface DashboardCharge {
  id: string;
  status: string;
  usdAmount: number;
  piAmountQuoted: number;
  piAmountPaid: number | null;
  refundedUsdAmount: number;
  productRef: string | null;
  createdAt: number;
  completedAt: number | null;
}

export interface DashboardRefund {
  id: string;
  chargeId: string;
  usdAmount: number;
  piAmount: number;
  reason: string | null;
  status: string;
  createdAt: number;
}

export async function listDashboardCharges(): Promise<{ charges: DashboardCharge[] }> {
  return apiFetch<{ charges: DashboardCharge[] }>('/dashboard/charges');
}

export async function listDashboardRefunds(): Promise<{ refunds: DashboardRefund[] }> {
  return apiFetch<{ refunds: DashboardRefund[] }>('/dashboard/refunds');
}

export async function refundDashboardCharge(
  chargeId: string,
  input: { usdAmount?: number; reason?: string; fullRefund?: boolean },
): Promise<{ refund: DashboardRefund; charge: DashboardCharge }> {
  return apiFetch<{ refund: DashboardRefund; charge: DashboardCharge }>(
    `/dashboard/charges/${chargeId}/refund`,
    {
      method: 'POST',
      body: JSON.stringify(input),
    },
  );
}
