// ── PegPay API Client v2 ─────────────────────────────────────────

const BASE = '/v1';

// Storage can throw SecurityError inside cross-origin / sandboxed iframes (e.g. the
// Pi App Studio preview on iOS WebKit when third-party storage is blocked).
// Fall back to an in-memory copy so the app still renders and sign-in works for the visit.
const TOKEN_KEY = 'pipeg_token';
let memoryToken: string | null = null;

function getToken(): string | null {
  try {
    const t = window.localStorage.getItem(TOKEN_KEY);
    if (t) return t;
  } catch {
    // storage blocked — use in-memory token
  }
  return memoryToken;
}

export function setToken(t: string | null): void {
  memoryToken = t;
  try {
    if (t) window.localStorage.setItem(TOKEN_KEY, t);
    else window.localStorage.removeItem(TOKEN_KEY);
  } catch {
    // storage blocked — memoryToken keeps the session for this page visit
  }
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

export interface MerchantPiAppStatus {
  piAppId: string | null;
  allowedOrigins: string[];
  testKeyConfigured: boolean;
  testKeyMasked: string | null;
  liveKeyConfigured: boolean;
  liveKeyMasked: string | null;
  updatedAt: number | null;
  usingPlatformFallback: boolean;
}

export interface MeResult {
  piApp?: MerchantPiAppStatus | null;
  piUsername: string;
  tier: 'free' | 'pro' | 'studio';
  tierExpiresAt?: number | null;
  daysRemaining?: number | null;
  isExpired?: boolean;
  liveCheckoutsThisMonth?: number;
  branding?: MerchantBranding;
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

export const PRO_PLAN_SUBTITLE = 'Paid in Pi';
export const PRO_PLAN_FALLBACK_LABEL = 'Live Pi price / mo';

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

export interface PriceResult {
  priceUsd?: number | null;
  piUsdRate: number | null;
  isLive?: boolean;
  source: string;
  fetchedAt: number | null;
  proPlan?: ProPlanQuote;
}

export const getPrice = (signal?: AbortSignal) => apiFetch<PriceResult>('/dashboard/price', signal ? { signal } : undefined);

export interface QuotePreviewResult {
  usdAmount: number;
  usdCents: number;
  piUsdRate: number;
  source: string;
  isLive: boolean;
  bufferPercent: number;
  basePi: number;
  baseStroops: string;
  protectionPi: number;
  protectionStroops: string;
  networkFeePi: number;
  networkFeeStroops: string;
  totalPi: number;
  totalStroops: string;
  lockSeconds: number;
}

export const getQuotePreview = (usdAmount: number) =>
  apiFetch<QuotePreviewResult>(`/dashboard/quote-preview?usd=${encodeURIComponent(String(usdAmount))}`);

export const getProPlanPricing = () =>
  apiFetch<{ platformFeePercent: number; quoteBufferPercent: number; proPlan: ProPlanQuote; studioPlan?: ProPlanQuote }>('/pricing');

export interface ProUpgradeResult {
  success: boolean;
  mock: boolean;
  message: string;
  paymentId?: string;
  newTier?: 'pro';
  piAmount: number;
  stroops: string;
  currency: 'PI';
  usdValue: number;
  usdAmount: number;
  quote: {
    id: string;
    piAmount: number;
    stroops: string;
    currency: 'PI';
    usdValue: number;
    buffer: number;
    piUsdRate: number;
    expiresAt: number;
  };
  paymentDescriptor: {
    amount: number;
    memo: string;
    metadata: { type: string; currency: 'PI'; quoteId: string; piUid?: string; sessionId?: string };
  };
}

export const startProUpgrade = () =>
  apiFetch<ProUpgradeResult>('/dashboard/upgrade', { method: 'POST' });

export const confirmProUpgrade = (body: { piPaymentId: string; txid?: string }) =>
  apiFetch<{ success: boolean; newTier: 'pro'; paymentId: string }>('/dashboard/upgrade/confirm', {
    method: 'POST',
    body: JSON.stringify(body),
  });

// ── Keys ──────────────────────────────────────────────────────────────────────

export interface ApiKey {
  id: string;
  key_prefix: string;
  key_type: 'public' | 'secret';
  label?: string | null;
  env?: 'test' | 'live' | null;
  status: 'active' | 'revoked';
  created_at: number;
  last_used_at?: number | null;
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
  /** Latest charge status for this link: completed (Paid) | pending | approved | expired | failed | none */
  paymentStatus?: string;
  paymentCount?: number;
  paidCount?: number;
  fixedPiTopUp?: boolean;
  shortfallStroops?: string;
  shortfallPi?: string;
  originalChargeId?: string;
  topUpSettled?: boolean;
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
    exactPi?: string;
    fixedPiTopUp?: boolean;
    shortfallStroops?: string;
    originalChargeId?: string;
    piUsdRate: number;
    source: string;
    fetchedAt: number;
  };
}

export const getPublicCheckout = (slug: string) =>
  apiFetch<PublicCheckoutData>(`/public/checkout/${encodeURIComponent(slug)}`);

export const lockPublicCheckoutQuote = (slug: string) =>
  apiFetch<{
    quote: { id: string; piAmount: number; usdAmount?: number; expiresAt: number };
    charge: { id: string; quoteId: string; status: string; usdAmount: number; piAmountQuoted: number; clientToken: string };
    clientToken: string;
  }>(`/public/checkout/${encodeURIComponent(slug)}/quote`, { method: 'POST' });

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
  apiFetch<{ webhookUrl: string | null; webhookSecret?: string; deliveries: WebhookDeliveryRow[] }>('/dashboard/webhooks');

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
  itemTitle?: string;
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
  topUp?: ChargeTopUpSummary | null;
}

export interface ChargeTopUpSummary {
  checkoutLinkId: string;
  slug: string;
  sharePath: string;
  shortfallStroops: string;
  shortfallPi: string;
  status: 'open' | 'settled';
  createdAt: number;
  topUpChargeId?: string;
  topUpPiPaymentId?: string;
  topUpPaidStroops?: string;
  completedAt?: number;
}

export const createChargeTopUpLink = (chargeId: string) =>
  apiFetch<{
    checkoutLink: CheckoutLink;
    sharePath: string;
    reused: boolean;
    topUp: ChargeTopUpSummary & { originalChargeId: string };
  }>(`/dashboard/charges/${encodeURIComponent(chargeId)}/top-up-link`, { method: 'POST' });

export const listLedger = (params: { q?: string; status?: string; mode?: string }) => {
  const qs = new URLSearchParams();
  if (params.q) qs.set('q', params.q);
  if (params.status && params.status !== 'all') qs.set('status', params.status);
  if (params.mode && params.mode !== 'all') qs.set('mode', params.mode);
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  return apiFetch<{ entries: LedgerEntry[]; total: number }>(`/dashboard/ledger${suffix}`);
};

export async function downloadLedgerCsv(params: { q?: string; status?: string; mode?: string; from?: string; to?: string }): Promise<void> {
  const qs = new URLSearchParams();
  if (params.q) qs.set('q', params.q);
  if (params.status && params.status !== 'all') qs.set('status', params.status);
  if (params.mode && params.mode !== 'all') qs.set('mode', params.mode);
  if (params.from) qs.set('from', params.from);
  if (params.to) qs.set('to', params.to);
  const token = getToken();
  const headers: Record<string, string> = {};
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const res = await fetch(`${BASE}/dashboard/ledger/export.csv?${qs.toString()}`, {
    headers,
    credentials: 'include',
  });
  if (!res.ok) {
    let msg = `Export failed (HTTP ${res.status})`;
    try {
      const errBody = (await res.json()) as { error?: { message?: string } };
      if (errBody?.error?.message) msg = errBody.error.message;
    } catch { /* ignore */ }
    throw new Error(msg);
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'pegpay-ledger.csv';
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

// ── v3: Scoped API Keys & Rotation ────────────────────────────────────────────

export interface ScopedKeyResult {
  id: string;
  rawKey: string;
  keyPrefix: string;
  keyType: 'public' | 'secret';
  env: 'test' | 'live';
  label: string;
  status: 'active';
  createdAt: number;
  rotatedFromId?: string;
}

export const createScopedKey = (input: {
  label?: string;
  env: 'test' | 'live';
  keyType: 'publishable' | 'secret' | 'pair';
}) =>
  apiFetch<{ key?: ScopedKeyResult; keys?: IssuedKeys; warning: string }>('/dashboard/keys', {
    method: 'POST',
    body: JSON.stringify(input),
  });

export const rotateApiKey = (keyId: string) =>
  apiFetch<{ key: ScopedKeyResult; rotatedFromId: string; warning: string }>(
    `/dashboard/keys/${encodeURIComponent(keyId)}/rotate`,
    { method: 'POST' },
  );

// ── v3 + P0: Public Checkout, Invoice & POS Real Approve / Complete ──────────

export const approvePublicCheckoutCharge = (slug: string, chargeId: string, body: { piPaymentId: string; clientToken: string }) =>
  apiFetch<{ charge: { id: string; status: string } }>(
    `/public/checkout/${encodeURIComponent(slug)}/charges/${encodeURIComponent(chargeId)}/approve`,
    { method: 'POST', body: JSON.stringify(body) },
  );

export const completePublicCheckoutCharge = (slug: string, chargeId: string, body: { piPaymentId: string; txid: string; clientToken: string }) =>
  apiFetch<{ charge: { id: string; status: string }; receiptUrl: string }>(
    `/public/checkout/${encodeURIComponent(slug)}/charges/${encodeURIComponent(chargeId)}/complete`,
    { method: 'POST', body: JSON.stringify(body) },
  );

export const lockPublicInvoiceQuote = (invoiceId: string) =>
  apiFetch<{
    quote: { id: string; piAmount: number; usdAmount: number; piUsdRate: number; expiresAt: number };
    charge: { id: string; quoteId: string; status: string; usdAmount: number; piAmountQuoted: number; clientToken: string };
    clientToken: string;
  }>(`/public/invoices/${encodeURIComponent(invoiceId)}/quote`, { method: 'POST' });

export const approvePublicInvoiceCharge = (invoiceId: string, chargeId: string, body: { piPaymentId: string; clientToken: string }) =>
  apiFetch<{ charge: { id: string; status: string } }>(
    `/public/invoices/${encodeURIComponent(invoiceId)}/charges/${encodeURIComponent(chargeId)}/approve`,
    { method: 'POST', body: JSON.stringify(body) },
  );

export const completePublicInvoiceCharge = (invoiceId: string, chargeId: string, body: { piPaymentId: string; txid: string; clientToken: string }) =>
  apiFetch<{ charge: { id: string; status: string }; invoiceStatus: string; receiptUrl: string }>(
    `/public/invoices/${encodeURIComponent(invoiceId)}/charges/${encodeURIComponent(chargeId)}/complete`,
    { method: 'POST', body: JSON.stringify(body) },
  );

export interface PublicPosData {
  pos: {
    id: string;
    chargeId: string;
    merchantName: string;
    usdAmount: number;
    piAmount: number;
    piUsdRate: number;
    note: string | null;
    mode: 'test' | 'live';
    status: string;
    paidAt: number | null;
    expiresAt: number;
    clientToken: string | null;
    /** Display-only fee breakdown, same fields as /pay's quotePreview. */
    quotePreview?: {
      basePi: number;
      bufferPercent: number;
      bufferPi: number;
      networkFeePi: number;
      totalPi: number;
    };
  };
}

export const getPublicPos = (id: string) =>
  apiFetch<PublicPosData>(`/public/pos/${encodeURIComponent(id)}`);

export const approvePublicSdkCharge = (chargeId: string, body: { piPaymentId: string; clientToken: string }) =>
  apiFetch<{ charge: { id: string; status: string } }>(
    `/public/sdk/charges/${encodeURIComponent(chargeId)}/approve`,
    { method: 'POST', body: JSON.stringify(body) },
  );

export const completePublicSdkCharge = (chargeId: string, body: { piPaymentId: string; txid: string; clientToken: string }) =>
  apiFetch<{ charge: { id: string; status: string }; receiptUrl: string }>(
    `/public/sdk/charges/${encodeURIComponent(chargeId)}/complete`,
    { method: 'POST', body: JSON.stringify(body) },
  );

// ── v3: POS Counter / Tablet QR Terminal ──────────────────────────────────────

export interface PosCharge {
  id: string;
  chargeId?: string;
  charge_id?: string;
  usdAmount?: number;
  usd_amount?: number;
  piAmount?: number;
  pi_amount?: number;
  piUsdRate?: number;
  pi_usd_rate?: number;
  note: string | null;
  mode: 'test' | 'live';
  status: 'pending' | 'completed' | 'expired' | 'cancelled';
  expiresAt?: number;
  createdAt?: number;
  created_at?: number;
  paidAt?: number | null;
  paid_at?: number | null;
}

export const createPosCharge = (input: { usdAmount: number; note?: string; mode: 'test' | 'live' }) =>
  apiFetch<{ posCharge: PosCharge; payUrl: string; qrPayload: string }>('/dashboard/pos/charges', {
    method: 'POST',
    body: JSON.stringify(input),
  });

export const getPosCharge = (id: string) =>
  apiFetch<{ posCharge: PosCharge }>(`/dashboard/pos/charges/${encodeURIComponent(id)}`);

export const listPosCharges = (mode?: 'test' | 'live') =>
  apiFetch<{ posCharges: PosCharge[] }>(mode ? `/dashboard/pos/charges?mode=${mode}` : '/dashboard/pos/charges');

export const simulatePosCharge = (id: string) =>
  apiFetch<{ posCharge: PosCharge; receiptUrl: string }>(
    `/dashboard/pos/charges/${encodeURIComponent(id)}/simulate`,
    { method: 'POST' },
  );

// ── v3: x402 Tester ───────────────────────────────────────────────────────────

export const runX402Test = async (input: {
  priceUsd?: number;
  description?: string;
  mode: 'test' | 'live';
  action: 'challenge' | 'simulate_and_verify';
  chargeId?: string;
}): Promise<{ status: number; data: Record<string, unknown> }> => {
  const token = getToken();
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const res = await fetch(`${BASE}/dashboard/x402/test`, {
    method: 'POST',
    headers,
    credentials: 'include',
    body: JSON.stringify(input),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, data };
};

// ── v3: Instant Merchant Payment Alerts ───────────────────────────────────────

export interface AlertChannel {
  id: string;
  type: 'telegram' | 'discord' | 'push';
  label: string;
  target: string;
  enabled: number;
  created_at: number;
}

export interface AlertEventRow {
  id: string;
  channel_type: string;
  event_type: string;
  title: string;
  message: string;
  delivery_status: string;
  last_error: string | null;
  created_at: number;
}

export const listAlertChannels = () => apiFetch<{ channels: AlertChannel[] }>('/dashboard/alerts/channels');

export const createAlertChannel = (input: { type: 'telegram' | 'discord' | 'push'; label: string; target: string }) =>
  apiFetch<{ channel: AlertChannel }>('/dashboard/alerts/channels', {
    method: 'POST',
    body: JSON.stringify(input),
  });

export const deleteAlertChannel = (id: string) =>
  apiFetch<{ deleted: boolean }>(`/dashboard/alerts/channels/${encodeURIComponent(id)}`, { method: 'DELETE' });

export const sendTestAlert = () =>
  apiFetch<{ sent: boolean; inAppEventId: string }>('/dashboard/alerts/test', { method: 'POST' });

export const listAlertFeed = () => apiFetch<{ events: AlertEventRow[] }>('/dashboard/alerts/feed');

// ── v3: End-to-End Recurring Subscriptions & Renewals ─────────────────────────

export interface SubscriptionRenewalRow {
  id: string;
  subscription_id: string;
  charge_id: string | null;
  invoice_id: string | null;
  usd_amount: number;
  pi_amount: number;
  adapter: string;
  status: string;
  tx_ref: string | null;
  created_at: number;
}

export interface SubscriptionItem {
  id: string;
  customer_handle: string;
  plan_name: string;
  usd_amount: number;
  interval: 'weekly' | 'monthly' | 'yearly';
  status: 'active' | 'paused' | 'cancelled';
  adapter: 'simulated_pirc2' | 'live_pirc2';
  mode: 'test' | 'live';
  next_billing_at: number;
  last_billed_at: number | null;
  renewal_count: number;
  renewals?: SubscriptionRenewalRow[];
}

export const listSubscriptions = () =>
  apiFetch<{
    subscriptions: SubscriptionItem[];
    mainnetHook: { adapter: string; featureFlag: string; enabled: boolean };
  }>('/dashboard/subscriptions');

export const createSubscription = (input: {
  customerHandle: string;
  planName: string;
  usdAmount: number;
  interval: 'weekly' | 'monthly' | 'yearly';
  mode: 'test' | 'live';
}) =>
  apiFetch<{ subscription: SubscriptionItem }>('/dashboard/subscriptions', {
    method: 'POST',
    body: JSON.stringify(input),
  });

export const renewSubscriptionNow = (id: string) =>
  apiFetch<{ renewal: { renewalId: string; chargeId: string; piAmount: number; receiptUrl: string }; subscription: SubscriptionItem }>(
    `/dashboard/subscriptions/${encodeURIComponent(id)}/renew`,
    { method: 'POST' },
  );

export const runDueSubscriptions = () =>
  apiFetch<{ processed: number; results: Array<{ subscriptionId: string; status: string }> }>(
    '/dashboard/subscriptions/run-due',
    { method: 'POST' },
  );

export const pauseSubscription = (id: string) =>
  apiFetch<{ subscription: SubscriptionItem }>(`/dashboard/subscriptions/${encodeURIComponent(id)}/pause`, { method: 'POST' });

export const resumeSubscription = (id: string) =>
  apiFetch<{ subscription: SubscriptionItem }>(`/dashboard/subscriptions/${encodeURIComponent(id)}/resume`, { method: 'POST' });

export const cancelSubscription = (id: string) =>
  apiFetch<{ subscription: SubscriptionItem }>(`/dashboard/subscriptions/${encodeURIComponent(id)}/cancel`, { method: 'POST' });

// ── Per-Merchant Pi API Key Vault & Allowed Origins ──────────────────────────

export async function getPiAppConfig(): Promise<{ piApp: MerchantPiAppStatus }> {
  return apiFetch<{ piApp: MerchantPiAppStatus }>('/dashboard/pi-app');
}

export async function savePiAppConfig(body: {
  piAppId?: string | null;
  allowedOrigins?: string[] | string | null;
  mode?: 'test' | 'live';
  piApiKey?: string;
}): Promise<{ piApp: MerchantPiAppStatus }> {
  return apiFetch<{ piApp: MerchantPiAppStatus }>('/dashboard/pi-app', {
    method: 'PUT',
    body: JSON.stringify(body),
  });
}

export async function clearPiAppKey(mode: 'test' | 'live'): Promise<{ piApp: MerchantPiAppStatus }> {
  return apiFetch<{ piApp: MerchantPiAppStatus }>(`/dashboard/pi-app?mode=${mode}`, {
    method: 'DELETE',
  });
}

export async function verifyPiAppKey(mode: 'test' | 'live'): Promise<{
  verified: boolean;
  mode: 'test' | 'live';
  source: 'merchant_vault' | 'platform_env' | 'none';
  message: string;
  piApp: MerchantPiAppStatus;
}> {
  return apiFetch('/dashboard/pi-app/verify', {
    method: 'POST',
    body: JSON.stringify({ mode }),
  });
}

export async function simulatePublicTestCheckout(slug: string): Promise<{
  simulated: boolean;
  mode: 'test';
  charge: { id: string; status: string; usdAmount: number; piAmountQuoted: number; piAmountPaid: number; piPaymentId: string; completedAt: number };
  receiptUrl: string;
}> {
  const res = await fetch(`${BASE}/public/checkout/${encodeURIComponent(slug)}/simulate-test`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
  });
  const data = await res.json().catch(() => ({})) as Record<string, unknown>;
  if (!res.ok) {
    const errObj = data['error'] as { message?: string } | undefined;
    throw new Error(errObj?.message ?? `Request failed (HTTP ${res.status})`);
  }
  return data as {
    simulated: boolean;
    mode: 'test';
    charge: { id: string; status: string; usdAmount: number; piAmountQuoted: number; piAmountPaid: number; piPaymentId: string; completedAt: number };
    receiptUrl: string;
  };
}


// ── Cycle 3: Branding, Studio Tier & Portable Support/Feedback Hub ───────────

export interface MerchantBranding {
  logoUrl: string | null;
  accentColor: string | null;
  thankYou: string | null;
}

export const getMerchantBranding = () =>
  apiFetch<{ branding: MerchantBranding; allowed: boolean; tier: 'free' | 'pro' | 'studio' }>('/dashboard/branding');

export const updateMerchantBranding = (input: {
  logoUrl?: string | null;
  accentColor?: string | null;
  thankYou?: string | null;
}) =>
  apiFetch<{ branding: MerchantBranding; saved: boolean }>('/dashboard/branding', {
    method: 'PUT',
    body: JSON.stringify(input),
  });

export const initiatePlanUpgrade = (plan: 'pro' | 'studio', renew = false) =>
  apiFetch<{
    success: boolean;
    mock?: boolean;
    message?: string;
    newTier?: 'pro' | 'studio';
    tierExpiresAt?: number;
    piAmount?: number;
    usdValue?: number;
    paymentDescriptor?: { amount: number; memo: string; metadata: Record<string, unknown> };
  }>('/dashboard/upgrade', {
    method: 'POST',
    body: JSON.stringify({ plan, renew }),
  });

export const confirmPlanUpgrade = (piPaymentId: string, plan: 'pro' | 'studio', txid?: string) =>
  apiFetch<{ success: boolean; newTier: 'pro' | 'studio'; tierExpiresAt?: number; paymentId: string }>(
    '/dashboard/upgrade/confirm',
    {
      method: 'POST',
      body: JSON.stringify({ piPaymentId, plan, ...(txid ? { txid } : {}) }),
    },
  );

export type SupportCategory = 'payment_issue' | 'bug_report' | 'feature_request' | 'account_api_help';

export interface SupportTicketItem {
  id: string;
  app: string;
  category: SupportCategory;
  subject: string;
  body: string;
  linked_charge_id: string | null;
  status: 'open' | 'in_review' | 'resolved';
  priority: 'low' | 'normal' | 'high' | 'urgent';
  created_at: number;
  updated_at: number;
}

export interface SupportTicketMessage {
  id: string;
  ticket_id: string;
  author_role: 'user' | 'team';
  body: string;
  attachment_data: string | null;
  created_at: number;
}

export interface FeedbackPostItem {
  id: string;
  app: string;
  title: string;
  description: string;
  status: 'planned' | 'building' | 'live';
  created_by: string | null;
  created_at: number;
  vote_count: number;
  voted?: boolean;
}

export const createSupportTicketApi = (input: {
  app?: string;
  category: SupportCategory;
  subject: string;
  body: string;
  linkedChargeId?: string | null;
  context?: Record<string, unknown>;
  attachmentData?: string | null;
}) =>
  apiFetch<{ ticket: SupportTicketItem; initialMessage: SupportTicketMessage }>('/support/tickets', {
    method: 'POST',
    body: JSON.stringify(input),
  });

export const listSupportTicketsApi = (ids?: string[]) => {
  const qs = ids && ids.length > 0 ? `?ids=${encodeURIComponent(ids.join(','))}` : '';
  return apiFetch<{ tickets: SupportTicketItem[] }>(`/support/tickets${qs}`);
};

export const getSupportTicketApi = (id: string) =>
  apiFetch<{ ticket: SupportTicketItem; messages: SupportTicketMessage[] }>(`/support/tickets/${encodeURIComponent(id)}`);

export const replySupportTicketApi = (id: string, body: string) =>
  apiFetch<{ message: SupportTicketMessage }>(`/support/tickets/${encodeURIComponent(id)}/messages`, {
    method: 'POST',
    body: JSON.stringify({ body }),
  });

export const listFeedbackPostsApi = (voterKey?: string) => {
  const qs = voterKey ? `?voterKey=${encodeURIComponent(voterKey)}` : '';
  return apiFetch<{ posts: FeedbackPostItem[] }>(`/support/feedback${qs}`);
};

export const createFeedbackPostApi = (input: { title: string; description: string; voterKey?: string }) =>
  apiFetch<{ post: FeedbackPostItem }>('/support/feedback', {
    method: 'POST',
    body: JSON.stringify(input),
  });

export const voteFeedbackPostApi = (id: string, voterKey?: string) =>
  apiFetch<{ post: FeedbackPostItem; voted: boolean }>(`/support/feedback/${encodeURIComponent(id)}/vote`, {
    method: 'POST',
    body: JSON.stringify({ voterKey }),
  });


// ── PiRC2 Smart-Contract Subscriptions (100% non-custodial, Testnet v1 safe) ─

export type Pirc2BillingPeriod = 'daily' | 'weekly' | 'monthly';

export interface Pirc2Config {
  contractAddress: string;
  networkPassphrase: string;
  allowMainnet: boolean;
  isTestnet: boolean;
  badge: string;
  maxApproveDays: number;
  periodLimits: Record<Pirc2BillingPeriod, { daysPerPeriod: number; maxApprovePeriods: number }>;
  nonCustodial: true;
}

export interface Pirc2Plan {
  id: string;
  merchantId: string;
  slug: string;
  name: string;
  description: string;
  piAmount: number;
  billingPeriod: Pirc2BillingPeriod;
  trialDays: number;
  approvePeriods: number;
  contractAddress: string;
  networkPassphrase: string;
  active: boolean;
  sharePath: string;
  createdAt: number;
  updatedAt: number;
  subscriberCount?: number;
}

export interface Pirc2PublicPlan extends Pirc2Plan {
  merchantName: string;
  merchantPiUsername: string;
}

export interface Pirc2SubscriptionRecord {
  id: string;
  planId: string;
  merchantId: string;
  subscriberPiUid: string;
  subscriberUsername: string;
  onchainSubscriptionId: string;
  txId: string;
  status: 'active' | 'cancelled' | 'expired';
  approvedPeriods: number;
  contractAddress: string;
  networkPassphrase: string;
  createdAt: number;
  updatedAt: number;
  cancelledAt: number | null;
}

export const getPirc2Config = () => apiFetch<{ config: Pirc2Config }>('/pirc2/config');

export const listPirc2Plans = () =>
  apiFetch<{ plans: Pirc2Plan[]; config: Pirc2Config }>('/pirc2/plans');

export const createPirc2Plan = (input: {
  name: string;
  description?: string;
  piAmount: number;
  billingPeriod: Pirc2BillingPeriod;
  trialDays?: number;
  approvePeriods: number;
}) =>
  apiFetch<{ plan: Pirc2Plan; config: Pirc2Config }>('/pirc2/plans', {
    method: 'POST',
    body: JSON.stringify(input),
  });

export const updatePirc2Plan = (id: string, patch: { active?: boolean; name?: string; description?: string }) =>
  apiFetch<{ plan: Pirc2Plan }>(`/pirc2/plans/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });

export const getPublicPirc2Plan = (slug: string) =>
  apiFetch<{ plan: Pirc2PublicPlan; config: Pirc2Config }>(`/public/pirc2/plans/${encodeURIComponent(slug)}`);

export const recordPublicPirc2Subscription = (input: {
  planSlug: string;
  piAccessToken?: string;
  onchainSubscriptionId: string;
  txId?: string;
  approvedPeriods?: number;
}) =>
  apiFetch<{ subscription: Pirc2SubscriptionRecord }>('/public/pirc2/subscriptions', {
    method: 'POST',
    headers: input.piAccessToken ? { 'X-Pi-Access-Token': input.piAccessToken } : undefined,
    body: JSON.stringify(input),
  });

export const cancelPublicPirc2Subscription = (id: string, input: { piAccessToken?: string; txId?: string }) =>
  apiFetch<{ subscription: Pirc2SubscriptionRecord }>(`/public/pirc2/subscriptions/${encodeURIComponent(id)}/cancel`, {
    method: 'POST',
    headers: input.piAccessToken ? { 'X-Pi-Access-Token': input.piAccessToken } : undefined,
    body: JSON.stringify(input),
  });

export const extendPublicPirc2Subscription = (
  id: string,
  input: { piAccessToken?: string; additionalPeriods: number; txId?: string },
) =>
  apiFetch<{ subscription: Pirc2SubscriptionRecord }>(`/public/pirc2/subscriptions/${encodeURIComponent(id)}/extend`, {
    method: 'POST',
    headers: input.piAccessToken ? { 'X-Pi-Access-Token': input.piAccessToken } : undefined,
    body: JSON.stringify(input),
  });
