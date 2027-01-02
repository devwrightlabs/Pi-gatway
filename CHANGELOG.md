# Changelog

## Unreleased

### Breaking
- The x402 402 challenge, in both the response body and the `X-Payment-Required` header, no longer includes `amountUsd` or `piUsdRate`. Clients should read `amountPi` instead.

### Changed
- The drop-in SDK now uses "Pay with Pi" as its default button label and "PegPay payment" as its default payment memo. Explicit labels and memos provided by merchants are unchanged.

### Deprecated
- The x402 SDK and middleware now use `pricePi` as the main price input. `priceUsd` is deprecated but still supported; using it logs a warning once per process. If both are given, `pricePi` wins.
- The `usdAmount` and `piUsdRate` fields in the `POST /v1/quotes` response are deprecated. Both fields stay for one minor version and will be removed in the next major version. The Pi fields, including `piAmount`, are the source of truth. Responses include `Deprecation: @1798848000` (RFC 9745), the fixed deprecation date 2027-01-02 00:00 UTC, and a `Link` header pointing to `/docs#quotes`.

### Fixed
- The standalone x402 SDK now reads `quoteId` from the gateway's quote response to create the charge.
