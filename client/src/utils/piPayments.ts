// PegPay Pi SDK helpers (Pi SDK 2.0) — Pi Developer Portal / sandbox.minepi.com path.
// Pi.init({ version: '2.0', sandbox: true }) inside sandbox.minepi.com, otherwise
// Pi.init({ version: '2.0' }) with no sandbox key; then
// Pi.authenticate(['username', 'payments'], handleIncompletePiPayment).
// The 'payments' scope is what lets the page open Pi Wallet via Pi.createPayment.
// A real onIncompletePaymentFound handler is passed so the Pi SDK never stalls.

type PiAuthResult = { accessToken?: string };

type PiLike = {
  init: (o: { version: string; sandbox?: boolean }) => Promise<void>;
  authenticate: (scopes: string[], onIncompletePaymentFound: (payment: unknown) => void) => Promise<PiAuthResult>;
};

export const PI_SIGN_IN_SCOPES = ['username', 'payments'];
export const PI_PAYMENT_SCOPES = PI_SIGN_IN_SCOPES;
export const PI_INCOMPLETE_ENDPOINT = '/api/v1/payments/incomplete';
export const PI_PUBLIC_INCOMPLETE_ENDPOINT = '/v1/public/pi/incomplete-payment';

// ── Read-only diagnostics for the /pi-debug screen ──────────────────────────
export type PiDebugState = {
  initStatus: 'not started' | 'pending' | 'ok' | 'failed';
  initOptions: string | null;
  initError: string | null;
  authStatus: 'not started' | 'pending' | 'ok' | 'cancelled/failed';
  authScopes: string[] | null;
  authHasToken: boolean | null;
  authError: string | null;
  lastSignInExchange: string | null;
  incompletePaymentsSeen: number;
  updatedAt: number | null;
};

// Persisted in sessionStorage (guarded) so /pi-debug still shows the last sign-in
// result after navigating from the sign-in screen. Never stores the access token.
const DEBUG_KEY = 'pegpay_pi_debug';

function loadDebugState(): PiDebugState | null {
  try {
    const raw = window.sessionStorage.getItem(DEBUG_KEY);
    return raw ? (JSON.parse(raw) as PiDebugState) : null;
  } catch {
    return null;
  }
}

const debugState: PiDebugState = {
  initStatus: 'not started',
  initOptions: null,
  initError: null,
  authStatus: 'not started',
  authScopes: null,
  authHasToken: null,
  authError: null,
  lastSignInExchange: null,
  incompletePaymentsSeen: 0,
  updatedAt: null,
};

function touch(patch: Partial<PiDebugState>): void {
  Object.assign(debugState, patch, { updatedAt: Date.now() });
  try {
    window.sessionStorage.setItem(DEBUG_KEY, JSON.stringify(debugState));
  } catch {
    /* storage blocked (e.g. iframe) — in-memory state still works */
  }
}

export function getPiDebugState(): PiDebugState {
  const saved = loadDebugState();
  if (saved && (saved.updatedAt ?? 0) > (debugState.updatedAt ?? 0)) {
    Object.assign(debugState, saved);
  }
  return { ...debugState, authScopes: debugState.authScopes ? [...debugState.authScopes] : null };
}

/** Records the result of PegPay's server-side token exchange (shown on /pi-debug). */
export function recordSignInExchange(result: string): void {
  touch({ lastSignInExchange: result });
}

export function isPiSdkLoaded(): boolean {
  return typeof getPi() !== 'undefined';
}

/**
 * True only when this page is running inside sandbox.minepi.com (Pi Developer Portal
 * sandbox). Checks ancestor origins, the referrer, and the hostname.
 */
export function isPiSandbox(): boolean {
  try {
    const origins = Array.from((window.location as unknown as { ancestorOrigins?: ArrayLike<string> }).ancestorOrigins ?? []);
    if (origins.some((o) => String(o).includes('sandbox.minepi.com'))) return true;
    if (document.referrer.includes('sandbox.minepi.com')) return true;
    return window.location.hostname === 'sandbox.minepi.com';
  } catch {
    return false;
  }
}

function getPi(): PiLike | undefined {
  return (window as unknown as { Pi?: PiLike }).Pi;
}

/**
 * Sends an incomplete Pi payment (identifier, transaction?.txid) to PegPay's backend,
 * which completes it with Pi Network when PI_API_KEY is configured. Never throws.
 */
export function handleIncompletePiPayment(payment: unknown): void {
  try {
    touch({ incompletePaymentsSeen: debugState.incompletePaymentsSeen + 1 });
    const p = (payment ?? {}) as { identifier?: unknown; transaction?: { txid?: unknown } | null };
    const identifier = typeof p.identifier === 'string' ? p.identifier : '';
    if (!identifier) return;
    const txid = p.transaction && typeof p.transaction.txid === 'string' ? p.transaction.txid : undefined;
    void fetch(PI_INCOMPLETE_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier, txid }),
      credentials: 'same-origin',
      keepalive: true,
    }).catch(() => {
      /* Network hiccup: Pi SDK will surface the payment again on the next authenticate. */
    });
  } catch {
    /* Never let the incomplete-payment callback break Pi SDK. */
  }
}

let initPromise: Promise<void> | null = null;

/**
 * Initialises the Pi SDK once per page load: { version: '2.0', sandbox: true } inside
 * sandbox.minepi.com, { version: '2.0' } (no sandbox key) everywhere else.
 */
export function initPiSdk(): Promise<void> {
  const Pi = getPi();
  if (!Pi) return Promise.reject(new Error('Open PegPay inside the Pi Browser to sign in with Pi.'));
  if (!initPromise) {
    const opts: { version: string; sandbox?: boolean } = isPiSandbox()
      ? { version: '2.0', sandbox: true }
      : { version: '2.0' };
    touch({ initStatus: 'pending', initOptions: JSON.stringify(opts), initError: null });
    initPromise = Promise.resolve()
      .then(() => Pi.init(opts))
      .then(() => {
        touch({ initStatus: 'ok' });
      })
      .catch((e: unknown) => {
        initPromise = null;
        touch({ initStatus: 'failed', initError: e instanceof Error ? e.message : String(e) });
        throw e;
      });
  }
  return initPromise;
}

/** Sandbox-aware Pi.init (see initPiSdk), then Pi.authenticate(['username', 'payments'], onIncompletePaymentFound). */
export async function authenticateWithPi(): Promise<PiAuthResult> {
  const Pi = getPi();
  if (!Pi) throw new Error('Open PegPay inside the Pi Browser to sign in with Pi.');
  await initPiSdk();
  touch({ authStatus: 'pending', authScopes: [...PI_SIGN_IN_SCOPES], authError: null });
  try {
    const result = await Pi.authenticate(PI_SIGN_IN_SCOPES, handleIncompletePiPayment);
    touch({ authStatus: result?.accessToken ? 'ok' : 'cancelled/failed', authHasToken: Boolean(result?.accessToken) });
    return result;
  } catch (e) {
    touch({ authStatus: 'cancelled/failed', authHasToken: false, authError: e instanceof Error ? e.message : String(e) });
    throw e;
  }
}

// One shared page-load authentication per page, so React StrictMode double effects
// (or several components) never open the Pi consent dialog twice.
let pageLoadAuth: Promise<PiAuthResult> | null = null;
export function authenticateWithPiOnPageLoad(): Promise<PiAuthResult> {
  if (!pageLoadAuth) {
    pageLoadAuth = authenticateWithPi().catch((e: unknown) => {
      pageLoadAuth = null;
      throw e;
    });
  }
  return pageLoadAuth;
}

let _buyerAuthPromise: Promise<PiAuthResult> | null = null;
let _buyerAuthed = false;

/**
 * Ensures Pi.init() and Pi.authenticate(['username', 'payments'], handleIncompletePiPayment)
 * have run before any public buyer Pi.createPayment() call.
 * - Guards against redundant re-auth in the same page session.
 * - When forceSandbox is true (test-mode links), enforces sandbox: true so test links can never trigger live Mainnet Pi.
 * - Wires onIncompletePaymentFound to PegPay's server recovery endpoint.
 */
export async function ensureBuyerPiAuthenticated(forceSandbox = false): Promise<PiAuthResult> {
  const pi = getPi();
  if (!pi) {
    throw new Error('Pi SDK is not loaded. Open this link inside Pi Browser or sandbox.minepi.com.');
  }
  const useSandbox = forceSandbox || isPiSandbox();
  if (_buyerAuthed && _buyerAuthPromise) {
    return _buyerAuthPromise;
  }
  const initOpts: { version: string; sandbox?: boolean } = useSandbox
    ? { version: '2.0', sandbox: true }
    : { version: '2.0' };
  await pi.init(initOpts);
  _buyerAuthPromise = pi.authenticate(PI_PAYMENT_SCOPES, (payment: unknown) => {
    handleIncompletePiPayment(payment);
    try {
      const p = payment as { identifier?: string; transaction?: { txid?: string }; metadata?: { chargeId?: string } } | null;
      if (p?.identifier) {
        void fetch(PI_PUBLIC_INCOMPLETE_ENDPOINT, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            paymentId: p.identifier,
            txid: p.transaction?.txid,
            chargeId: p.metadata?.chargeId,
          }),
        }).catch(() => undefined);
      }
    } catch {
      // never throw inside Pi SDK callback
    }
  });
  const result = await _buyerAuthPromise;
  _buyerAuthed = true;
  return result;
}
