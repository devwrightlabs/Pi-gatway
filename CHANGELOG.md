# Changelog

## Unreleased

### Breaking
- The x402 402 challenge, in both the response body and the `X-Payment-Required` header, no longer includes `amountUsd` or `piUsdRate`. Clients should read `amountPi` instead.

### Deprecated
- The x402 SDK and middleware now use `pricePi` as the main price input. `priceUsd` is deprecated but still supported; using it logs a warning once per process. If both are given, `pricePi` wins.
- The `usdAmount` and `piUsdRate` fields in the `POST /v1/quotes` response are deprecated. Both fields stay for one minor version and will be removed in the next major version. The Pi fields, including `piAmount`, are the source of truth. Responses include `Deprecation: @1798848000` (RFC 9745), the fixed deprecation date 2027-01-02 00:00 UTC, and a `Link` header pointing to `/docs#quotes`.

### Fixed
- The standalone x402 SDK now reads `quoteId` from the gateway's quote response to create the charge.
- The Cloudflare Worker now replays `POST /v1/quotes` responses for repeated `Idempotency-Key` values using the existing idempotency store. On both Node and the Worker, reusing a quote idempotency key with a different request body returns 422 `IDEMPOTENCY_CONFLICT`.
- Node now reserves the idempotency key before creating a quote, so concurrent first requests with the same key create only one quote.
- Node and the Cloudflare Worker now reclaim pending quote idempotency reservations older than 30 seconds with a compare-and-swap. Waiting requests poll with backoff from 250 ms to 1 second and stop after eight reads.
