# PegPay

USD-pegged Pi Network payment rails by **DevWright Labs**.

## Features
- **Pi Auth Merchant Onboarding**: Sign in with Pi (Pi SDK + Pi App Studio exchange) at `/` or via `POST /v1/auth/signin`. First-time Pi users get a merchant account automatically and immediately receive `pk_test_...` and `sk_test_...` API keys. Pi Auth is the only sign-in method; sessions are issued as a Bearer token plus an `HttpOnly; Secure; SameSite=None` `pipeg_session` cookie.
- **USD-Pegged Quotes**: Lock short-lived USD→Pi rates with volatility buffers (`POST /v1/quotes`).
- **Idempotent Charges & Pi Verification**: Create, approve, and complete Pi Network payments (`/v1/charges`).
- **End-to-End Refunds**: Full and partial refunds (`POST /v1/charges/:id/refund`, `GET /v1/refunds`, `GET /v1/charges/:id/refunds`) with `charge.refunded` webhooks and audit logging.
- **Legal Pages**: Terms of Service (`/terms`) and Privacy Policy (`/privacy`).

## Quickstart
See [docs/quickstart.md](./docs/quickstart.md) for full API examples.

## Local Development
```bash
npm install
npm --prefix client install
npm run build
npm test
npm start
```

## Production Runtime
Production PegPay runs on the Cloudflare Worker (`cloudflare/worker.js`) backed by Cloudflare D1. The Express/SQLite server under `src/` is maintained for local development and automated test suites.
