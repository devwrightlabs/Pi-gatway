# Changelog

## Unreleased

### Breaking
- The x402 402 challenge, in both the response body and the `X-Payment-Required` header, no longer includes `amountUsd` or `piUsdRate`. Clients should read `amountPi` instead.

### Deprecated
- The x402 SDK and middleware now use `pricePi` as the main price input. `priceUsd` is deprecated but still supported; using it logs a warning once per process. If both are given, `pricePi` wins.
- The `usdAmount` and `piUsdRate` fields in the `POST /v1/quotes` response are deprecated. Both fields stay for one minor version and will be removed in the next major version. The Pi fields, including `piAmount`, are the source of truth. Responses include `Deprecation: @1798848000` (RFC 9745), the fixed deprecation date 2027-01-02 00:00 UTC, and a `Link` header pointing to `/docs#quotes`.

### Fixed
- The restored Pages deployment serves built assets, icons, the manifest and images directly. The Pages proxy preserves JSON application errors from the Worker and waits up to 25 seconds for upstream payment requests.
- Added a static Pages maintenance deployment for when the account-wide Workers daily request limit is exhausted, and a restoration deployment containing the current client build. When the Pages proxy receives an upstream 429, 5xx, network error, or timeout, it returns 503 JSON for APIs and a Pi-only 503 maintenance page for app routes instead of serving an older application.
- The standalone x402 SDK now reads `quoteId` from the gateway's quote response to create the charge.
