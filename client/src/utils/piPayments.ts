// PegPay Pi Payments helpers (Pi SDK 2.0).
// Every Pi.authenticate call requests ['username', 'payments'] and passes a real
// onIncompletePaymentFound handler so the Pi SDK never stalls on a stuck payment.

type PiAuthResult = { accessToken?: string };

type PiLike = {
  init: (o: { version: string }) => Promise<void>;
  authenticate: (scopes: string[], onIncompletePaymentFound: (payment: unknown) => void) => Promise<PiAuthResult>;
};

export const PI_PAYMENT_SCOPES = ['username', 'payments'];
export const PI_INCOMPLETE_ENDPOINT = '/api/v1/payments/incomplete';

function getPi(): PiLike | undefined {
  return (window as unknown as { Pi?: PiLike }).Pi;
}

/**
 * Sends an incomplete Pi payment (identifier, transaction?.txid) to PegPay's backend,
 * which completes it with Pi Network when PI_API_KEY is configured. Never throws.
 */
export function handleIncompletePiPayment(payment: unknown): void {
  try {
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

/** Pi.init({ version: '2.0' }) with NO sandbox flag, then authenticate with payments scope. */
export async function authenticateWithPiPayments(): Promise<PiAuthResult> {
  const Pi = getPi();
  if (!Pi) throw new Error('Open PegPay inside the Pi Browser to sign in with Pi.');
  await Pi.init({ version: '2.0' });
  return Pi.authenticate(PI_PAYMENT_SCOPES, handleIncompletePiPayment);
}

/**
 * Before Pi.createPayment on buyer pages: make sure the Pi SDK session includes the
 * 'payments' scope and any stuck incomplete payment is cleared. Best effort — a failure
 * here never blocks the payment attempt itself.
 */
export async function ensurePiPaymentsScope(): Promise<void> {
  try {
    if (!getPi()) return;
    await authenticateWithPiPayments();
  } catch {
    /* createPayment will report its own error if payments are unavailable. */
  }
}
