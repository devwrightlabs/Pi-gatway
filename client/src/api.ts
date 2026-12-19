// ── PiPeg (Pi Gateway) API Client v2 ─────────────────────────────────────────

const BASE = '/v1';

function getToken(): string | null {
  return localStorage.getItem('pipeg_token');
}

export function setToken(t: string | null): void {
  if (t) localStorage.setItem('pipeg_token', t);
  else localStorage.removeItem('pipeg_token');
}

export function isLoggedIn(): boolean {
  return !!getToken();
}

async function apiFetch<T>(path: string, options?: RequestInit): Promise<T> {
  const token = getToken();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(options?.headers as Record<string, string>),
  };
  if (token) headers['Authorization'] = `Bearer ${token}`;

  const res = await fetch(`${BASE}${path}`, { ...options, headers, credentials: 'include' });
  const text = await res.text();
  let data: Record<string, unknown> = {};
  try {
    data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    data = {};
  }
  if (!res.ok) {
    const errObj = data['error'] as { message?: string } | undefined;
    throw new Error(errObj?.message ?? `Request failed (HTTP ${res.status})`);
  }
  return data as T;
}

// ── Auth (Pi App Studio Auth ONLY) ───────────────────────────────────────────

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

/** Sends ONLY accessToken — browser uid/username are never sent. */
export async function signIn(accessToken: string): Promise<SignInResult> {
  const result = await apiFetch<SignInResult>('/auth/signin', {
    method: 'POST',
    body: JSON.stringify({ accessToken }),
  });
  setToken(result.sessionToken);
  return result;
}

export async function signOut(): Promise<void> {
  try {
    await apiFetch('/auth/logout', { method: 'POST' });
  } finally {
    setToken(null);
  }
}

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

export const getMe = () => apiFetch<MeResult>('/dashboard/me');

// ── Price ─────────────────────────────────────────────────────────────────────

export interface PriceResult {
  priceUsd?: number | null;
  piUsdRate: number | null;
  isLive?: boolean;
  source: string;
  fetchedAt: number | null;
}

export const getPrice = () => apiFetch<PriceResult>('/dashboard/price');

// ── Keys ──────────────────────────────────────────────────────────────────────

export interface ApiKey {
  id: string;
  key_prefix: string;
  key_type: 'public' | 'secret';
  status: 'active' | 'revoked';
  created_at: number;
  revoked_at: number | null;
}

export const listKeys = () => apiFetch<{ keys: ApiKey[] }>('/dashboard/keys');
export const createKeys = () =>
  apiFetch<{ keys: IssuedKeys; warning: string }>('/dashboard/keys', { method: 'POST' });
export const revokeKey = (keyId: string) =>
  apiFetch<{ revoked: boolean }>(`/dashboard/keys/${encodeURIComponent(keyId)}`, { method: 'DELETE' });

// ── Feature 1 & 2: Checkout Links ─────────────────────────────────────────────

export interface CheckoutLink {
  id: string;
  merchant_id: string;
  slug: string;
  title: string;
  description: string | null;
  display_name: string;
  brand_color: string;
  product_id: string | null;
  usd_amount: number;
  mode: 'test' | 'live';
  active: number;
  created_at: number;
  updated_at: number;
}

export const listCheckoutLinks = (mode?: 'test' | 'live') =>
  apiFetch<{ checkoutLinks: CheckoutLink[] }>(`/dashboard/checkout-links${mode ? `?mode=${mode}` : ''}`);

export const createCheckoutLink = (input: {
  title: string;
  description?: string;
  displayName?: string;
  brandColor?: string;
  slug?: string;
  usdAmount: number;
  mode: 'test' | 'live';
}) =>
  apiFetch<{ checkoutLink: CheckoutLink; sharePath: string }>('/dashboard/checkout-links', {
    method: 'POST',
    body: JSON.stringify(input),
  });

export const deleteCheckoutLink = (id: string) =>
  apiFetch<{ deleted: boolean }>(`/dashboard/checkout-links/${encodeURIComponent(id)}`, { method: 'DELETE' });

export interface PublicCheckoutData {
  checkout: {
    id: string;
    slug: string;
    title: string;
    description: string | null;
    displayName: string;
    payeeUsername: string;
    brandColor: string;
    usdAmount: number;
    mode: string;
  };
  quotePreview: {
    basePi: number;
    bufferPercent: number;
    bufferPi: number;
    networkFeePi: number;
    totalPi: number;
    piUsdRate: number;
    source: string;
    fetchedAt: number;
  };
}

export const getPublicCheckout = (slug: string) =>
  apiFetch<PublicCheckoutData>(`/public/checkout/${encodeURIComponent(slug)}`);

export const lockPublicCheckoutQuote = (slug: string) =>
  apiFetch<{ quote: { id: string; piAmount: number; expiresAt: number } }>(
    `/public/checkout/${encodeURIComponent(slug)}/quote`,
    { method: 'POST' },
  );

// ── Feature 3: Recurring Subscriptions & Invoices ─────────────────────────────

export interface Invoice {
  id: string;
  merchant_id: string;
  customer_handle: string;
  title: string;
  description: string | null;
  usd_amount: number;
  interval: 'one_time' | 'weekly' | 'monthly' | 'yearly';
  due_date: number;
  status: 'open' | 'paid' | 'overdue' | 'cancelled';
  charge_id: string | null;
  reminder_sent_at: number | null;
  reminder_count: number;
  mode: 'test' | 'live';
  created_at: number;
}

export const listInvoices = (mode?: 'test' | 'live') =>
  apiFetch<{ invoices: Invoice[] }>(`/dashboard/invoices${mode ? `?mode=${mode}` : ''}`);

export const createInvoice = (input: {
  customerHandle: string;
  title: string;
  description?: string;
  usdAmount: number;
  interval: 'one_time' | 'weekly' | 'monthly' | 'yearly';
  dueDate: number;
  mode: 'test' | 'live';
}) =>
  apiFetch<{ invoice: Invoice; sharePath: string }>('/dashboard/invoices', {
    method: 'POST',
    body: JSON.stringify(input),
  });

export const remindInvoice = (id: string) =>
  apiFetch<{ invoice: Invoice; reminderRecorded: boolean }>(
    `/dashboard/invoices/${encodeURIComponent(id)}/remind`,
    { method: 'POST' },
  );

export const updateInvoiceStatus = (id: string, status: 'open' | 'paid' | 'overdue' | 'cancelled') =>
  apiFetch<{ invoice: Invoice }>(`/dashboard/invoices/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify({ status }),
  });

export interface PublicInvoiceData {
  invoice: {
    id: string;
    title: string;
    description: string | null;
    customerHandle: string;
    usdAmount: number;
    interval: string;
    dueDate: number;
    status: string;
    chargeId: string | null;
    mode: string;
    merchantName: string;
    payeeUsername: string;
  };
  quotePreview: PublicCheckoutData['quotePreview'];
}

export const getPublicInvoice = (id: string) =>
  apiFetch<PublicInvoiceData>(`/public/invoices/${encodeURIComponent(id)}`);

// ── Feature 4: Webhooks Log, Retry & Signature Verifier ───────────────────────

export interface WebhookDeliveryRow {
  id: string;
  charge_id: string;
  event_type: string;
  payload: string;
  signature: string;
  status: 'pending' | 'delivered' | 'exhausted';
  attempt_count: number;
  last_attempt_at: number | null;
  last_error: string | null;
  created_at: number;
  delivered_at: number | null;
}

export const listWebhooks = () =>
  apiFetch<{ webhookUrl: string | null; deliveries: WebhookDeliveryRow[] }>('/dashboard/webhooks');

export const updateWebhookConfig = (webhookUrl: string | null) =>
  apiFetch<{ webhookUrl: string | null }>('/dashboard/webhooks/config', {
    method: 'PUT',
    body: JSON.stringify({ webhookUrl }),
  });

export const retryWebhook = (id: string) =>
  apiFetch<{ delivered: boolean; delivery: WebhookDeliveryRow }>(
    `/dashboard/webhooks/${encodeURIComponent(id)}/retry`,
    { method: 'POST' },
  );

export const verifyWebhookSignature = (input: {
  mode: 'verify' | 'sign';
  payload: string;
  signature?: string;
  secret: string;
  timestampMs?: number;
  maxSkewSeconds?: number;
}) =>
  apiFetch<{
    valid?: boolean;
    signatureValid?: boolean;
    timestampValid?: boolean;
    skewMs?: number | null;
    reason?: string;
    signature?: string;
    timestampMs?: number;
  }>('/dashboard/webhooks/verify-signature', {
    method: 'POST',
    body: JSON.stringify(input),
  });

// ── Feature 5 & 6: Ledger, CSV Export, Refunds & Receipts ─────────────────────

export interface LedgerEntry {
  id: string;
  quote_id: string;
  pi_payment_id: string | null;
  product_ref: string | null;
  usd_amount: number;
  pi_amount_quoted: number;
  pi_amount_paid: number | null;
  pi_usd_rate: number;
  status: string;
  mode: 'test' | 'live';
  entitlement_granted: number;
  created_at: number;
  completed_at: number | null;
  refunded_usd: number;
  refunded_pi: number;
  refund_count: number;
  customerHandle: string;
  receiptPath: string;
}

export const listLedger = (params: { q?: string; status?: string; mode?: string }) => {
  const qs = new URLSearchParams();
  if (params.q) qs.set('q', params.q);
  if (params.status && params.status !== 'all') qs.set('status', params.status);
  if (params.mode && params.mode !== 'all') qs.set('mode', params.mode);
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  return apiFetch<{ entries: LedgerEntry[]; total: number }>(`/dashboard/ledger${suffix}`);
};

export async function downloadLedgerCsv(params: { q?: string; status?: string; mode?: string }): Promise<void> {
  const qs = new URLSearchParams();
  if (params.q) qs.set('q', params.q);
  if (params.status && params.status !== 'all') qs.set('status', params.status);
  if (params.mode && params.mode !== 'all') qs.set('mode', params.mode);
  const token = getToken();
  const headers: Record<string, string> = {};
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const res = await fetch(`${BASE}/dashboard/ledger/export.csv?${qs.toString()}`, {
    headers,
    credentials: 'include',
  });
  if (!res.ok) throw new Error(`Export failed (HTTP ${res.status})`);
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'pipeg-ledger.csv';
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

export const refundCharge = (
  chargeId: string,
  input: { usdAmount?: number; fullRefund?: boolean; reason?: string },
) =>
  apiFetch<{ refund: { id: string; usdAmount: number; piAmount: number; status: string }; charge: { status: string } }>(
    `/dashboard/charges/${encodeURIComponent(chargeId)}/refund`,
    { method: 'POST', body: JSON.stringify(input) },
  );

export interface PublicReceiptData {
  receipt: {
    id: string;
    merchantName: string;
    payeeUsername: string;
    customerHandle: string;
    productRef: string;
    usdAmount: number;
    piAmountQuoted: number;
    piAmountPaid: number | null;
    piUsdRate: number;
    status: string;
    mode: string;
    entitlementGranted: boolean;
    createdAt: number;
    completedAt: number | null;
    refundedUsd: number;
    refundedPi: number;
    refunds: Array<{
      id: string;
      usdAmount: number;
      piAmount: number;
      reason: string | null;
      status: string;
      payoutNote: string;
      createdAt: number;
    }>;
  };
}

export const getPublicReceipt = (id: string) =>
  apiFetch<PublicReceiptData>(`/public/receipts/${encodeURIComponent(id)}`);

// ── Feature 7: Test-Mode Sandbox Payment Simulator ────────────────────────────

export const simulateSandboxPayment = (input: {
  mode: 'test';
  usdAmount: number;
  productRef?: string;
  customerHandle?: string;
  outcome: 'completed' | 'failed' | 'partial_refund' | 'full_refund';
}) =>
  apiFetch<{
    simulated: boolean;
    mode: 'test';
    charge: { id: string; status: string; pi_amount_quoted: number; usd_amount: number };
    webhookDeliveryId: string;
    receiptPath: string;
  }>('/dashboard/sandbox/simulate', {
    method: 'POST',
    body: JSON.stringify(input),
  });

// ── Feature 8: Merchant Analytics Dashboard ───────────────────────────────────

export interface AnalyticsResult {
  mode: string;
  metrics: {
    grossPiVolume: number;
    grossUsdVolume: number;
    totalCharges: number;
    completedCharges: number;
    failedCharges: number;
    pendingCharges: number;
    conversionRate: number;
    refundCount: number;
    refundedUsd: number;
    refundedPi: number;
    refundRate: number;
  };
  topProducts: Array<{
    productRef: string;
    count: number;
    usdVolume: number;
    piVolume: number;
  }>;
}

export const getAnalytics = (mode: 'test' | 'live' | 'all' = 'all') =>
  apiFetch<AnalyticsResult>(`/dashboard/analytics?mode=${mode}`);
