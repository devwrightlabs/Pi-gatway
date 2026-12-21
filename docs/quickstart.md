# PegPay Quickstart

PegPay is a USD-pegged Pi Network payment service. You get a REST API to create
price quotes, run the Pi SDK payment flow, and receive webhook callbacks when
payments complete.

## 1. Get your API keys (Pi Auth Onboarding)

Merchant sign-in is **Pi Auth only**. Open the web portal (`/`) in the Pi Browser and
click **Sign in with Pi**. The portal loads the Pi SDK, calls `Pi.init({ version: "2.0" })`
(no `sandbox` flag) and `Pi.authenticate(["username"], ...)`, then sends **only** the
resulting `accessToken` to the server:

```http
POST /v1/auth/signin
Content-Type: application/json

{
  "accessToken": "<Pi SDK accessToken>"
}
```

The server exchanges the `accessToken` with Pi App Studio
(`POST https://backend.appstudio-u7cm9zhmha0ruwv8.piappengine.com/pi/auth/v1/login`)
and uses only the `uid` / `username` returned by App Studio. Any `uid`, `username`, or
`user` fields sent by the browser are ignored.

The response returns your dashboard session token, sets a
`pipeg_session` cookie (`HttpOnly; Secure; SameSite=None; Path=/`), and — for a
first-time Pi user — auto-creates the merchant account and returns the initial test API key pair:

```
publicKey:  pk_test_<48-char-hex>
secretKey:  sk_test_<48-char-hex>
```

Store the **secret key** securely — it's only shown once. The public key is safe
to embed in client-side code (it can only read catalog data). Returning merchants
sign in again with Pi via `POST /v1/auth/signin` and reach their existing keys and
dashboard using either `Authorization: Bearer <sessionToken>` or the `pipeg_session` cookie.
Sign out with `POST /v1/auth/logout` (alias `POST /v1/auth/signout`).

## 2. Create a quote

Before starting a Pi payment, lock in a USD→Pi rate:

```http
POST /v1/quotes
Authorization: Bearer sk_test_your_secret_key
Content-Type: application/json
Idempotency-Key: order-7f3a91

{
  "usdAmount": 9.99
}
```

Response (201):

```json
{
  "quoteId": "a1b2c3d4-...",
  "usdAmount": 9.99,
  "piAmount": 6.659340,
  "piUsdRate": 1.502,
  "buffer": 0.04,
  "source": "coingecko",
  "status": "pending",
  "expiresAt": 1700000090000,
  "createdAt": 1700000000000
}
```

Quotes expire in **90 seconds**. A quote can only be used once.

> **503?** The price source is unavailable. Retry after a few seconds. Never
> ask users to pay a guessed price.

## 3. Create a charge

Present the Pi payment to the user via the Pi SDK. On your server, first create
a charge from the quote:

```http
POST /v1/charges
Authorization: Bearer sk_test_your_secret_key
Content-Type: application/json
Idempotency-Key: charge-order-7f3a91

{
  "quoteId": "a1b2c3d4-...",
  "metadata": { "orderId": "ord_123" }
}
```

Response (201):

```json
{
  "id": "e5f6g7h8-...",
  "status": "pending",
  "piAmountQuoted": 6.659340,
  ...
}
```

Tell the Pi SDK to request `charge.piAmountQuoted` Pi from the user.

## 4. Approve (Pi SDK → your server)

When `onReadyForServerApproval` fires in the Pi SDK, call:

```http
POST /v1/charges/e5f6g7h8-.../approve
Authorization: Bearer sk_test_your_secret_key
Content-Type: application/json

{
  "piPaymentId": "pi_pay_abc..."
}
```

This calls the Pi Network API to approve the payment.

## 5. Complete (Pi SDK → your server)

When `onReadyForServerCompletion` fires:

```http
POST /v1/charges/e5f6g7h8-.../complete
Authorization: Bearer sk_test_your_secret_key
Content-Type: application/json

{
  "piPaymentId": "pi_pay_abc...",
  "txid": "blockchain_tx_id",
  "paidPiAmount": 6.659340
}
```

On success, `status` becomes `completed` and `entitlementGranted` becomes `true`.
Grant the user their purchase.

If `paidPiAmount` is more than 1% below `piAmountQuoted`, the charge moves to
`rejected` instead and no entitlement is granted.

## 6. Receive webhooks

Register an HTTPS endpoint to get notified automatically:

```http
PUT /v1/webhooks
Authorization: Bearer sk_test_your_secret_key
Content-Type: application/json

{
  "url": "https://yourapp.example.com/webhooks/pipeg"
}
```

Each delivery includes a timestamped `X-PiPeg-Signature` header:

```
X-PiPeg-Signature: t=<unix seconds>,v1=<64-char-hex>
```

Verify it using HMAC-SHA256 with your signing secret (the SHA-256 of your secret
key). In Node.js:

```typescript
import crypto from 'crypto';

function verifyWebhook(rawBody: string, signatureHeader: string, secretKey: string): boolean {
  const signingSecret = crypto.createHash('sha256').update(secretKey).digest('hex');
  const parts = Object.fromEntries(signatureHeader.split(',').map((p) => p.trim().split('=', 2)));
  const t = Number(parts.t);
  if (!Number.isFinite(t) || Math.abs(Date.now() / 1000 - t) > 300) return false; // replay protection
  const expected = crypto
    .createHmac('sha256', signingSecret)
    .update(parts.t + '.' + rawBody)
    .digest('hex');
  return !!parts.v1 && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(parts.v1));
}
```

Event types: `charge.completed`, `charge.failed`.

Webhook deliveries are retried with exponential backoff for up to ~24 hours if
your endpoint returns a non-2xx response.

## 7. Cancel a charge

If the user cancels or the payment times out, fail the charge:

```http
POST /v1/charges/e5f6g7h8-.../fail
Authorization: Bearer sk_test_your_secret_key
Content-Type: application/json

{
  "reason": "User cancelled"
}
```

## Idempotency

All `POST` requests should include a unique `Idempotency-Key` header. If your
request times out, resend with the **same** key and body — you'll get the
original response with no side effects. Using the same key with a different body
returns 409.

Keys must be 1–128 printable ASCII characters with no spaces or control
characters. A UUID or `<resource>-<user-id>-<timestamp>` pattern works well.

## Rate limits

Default tier: 100 requests/minute per merchant key. Exceeded requests get 429
with `Retry-After` and `X-RateLimit-*` headers.

## Error codes

| Code | HTTP | Meaning |
|---|---|---|
| `VALIDATION_ERROR` | 422 | Invalid request body |
| `MISSING_IDEMPOTENCY_KEY` | 422 | Idempotency-Key header absent on charge create |
| `INVALID_IDEMPOTENCY_KEY` | 422 | Idempotency-Key contains illegal characters |
| `IDEMPOTENCY_CONFLICT` | 409 | Same key, different body |
| `QUOTE_EXPIRED` | 409 | Quote TTL elapsed |
| `QUOTE_CONSUMED` | 409 | Quote already used by another charge |
| `CHARGE_NOT_FOUND` | 404 | Charge doesn't exist or belongs to another merchant |
| `CHARGE_STATE_ERROR` | 409 | State transition not allowed (e.g. complete before approve) |
| `PRICE_UNAVAILABLE` | 503 | No fresh Pi/USD price — retry shortly |
| `UNAUTHORIZED` | 401 | Invalid or missing API key |
| `FORBIDDEN` | 403 | Key type not permitted for this endpoint |

## Full flow diagram

```
Client App               Your Server              PegPay API            Pi Network
─────────                ───────────              ─────────            ──────────
  │                           │                       │                     │
  │  user wants to buy        │                       │                     │
  │──────────────────────────►│  POST /v1/quotes      │                     │
  │                           │──────────────────────►│  fetch Pi/USD rate  │
  │                           │◄──────────────────────│                     │
  │  Pi.createPayment(amount) │                       │                     │
  │◄──────────────────────────│  POST /v1/charges     │                     │
  │                           │──────────────────────►│                     │
  │  [Pi SDK payment modal]   │                       │                     │
  │                           │                       │                     │
  │  onReadyForServerApproval │                       │                     │
  │──────────────────────────►│  POST /charges/approve│                     │
  │                           │──────────────────────►│  approvePayment()   │──────►
  │                           │                       │◄──────────────────────────── 
  │  onReadyForServerComplete │                       │                     │
  │──────────────────────────►│  POST /charges/complete                     │
  │                           │──────────────────────►│  completePayment()  │──────►
  │                           │                       │◄──────────────────────────── 
  │                           │◄──────────────────────│  entitlementGranted=true
  │  grant access ◄───────────│                       │                     │
  │                           │◄────────────────────────────── webhook: charge.completed
```

## 7. Issue a Refund (Full or Partial)

For any `completed` (or `partially_refunded`) charge, issue a full or partial refund:

```http
POST /v1/charges/<chargeId>/refund
Authorization: Bearer sk_test_your_secret_key
Content-Type: application/json

{
  "usdAmount": 4.99,
  "reason": "Customer requested partial refund"
}
```

Omit `usdAmount` to refund the full remaining balance. PegPay updates the charge
status to `partially_refunded` or `refunded`, records the refund in the audit log,
and enqueues a signed `charge.refunded` webhook if configured.

List refunds via `GET /v1/refunds` or `GET /v1/charges/<chargeId>/refunds`.
