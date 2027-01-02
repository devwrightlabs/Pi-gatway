# Changelog

## Unreleased

### Breaking
- The x402 402 challenge, in both the response body and the `X-Payment-Required` header, no longer includes `amountUsd` or `piUsdRate`. Clients should read `amountPi` instead.
