// PegPay Pi Payments helpers (Pi SDK 2.0).
// Clean Pi App Studio baseline: sign-in requests only ['username'] (payments scope is
// added later, after App Studio connects the app wallet and issues the API key).
// A real onIncompletePaymentFound handler is passed so the Pi SDK never stalls.

type PiAuthResult = { accessToken?: string };

type PiLike = {
  init: (o: { version: string }) => Promise<void>;
  authenticate: (scopes: string[], onIncompletePaymentFound: (payment: unknown) => void) => Promise<PiAuthResult>;
};

export const PI_SIGN_IN_SCOPES = ['username'];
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

/** Pi.init({ version: '2.0' }) with NO sandbox flag, then Pi.authenticate(['username'], onIncompletePaymentFound). */
export async function authenticateWithPi(): Promise<PiAuthResult> {
  const Pi = getPi();
  if (!Pi) throw new Error('Open PegPay inside the Pi Browser to sign in with Pi.');
  await Pi.init({ version: '2.0' });
  return Pi.authenticate(PI_SIGN_IN_SCOPES, handleIncompletePiPayment);
}
