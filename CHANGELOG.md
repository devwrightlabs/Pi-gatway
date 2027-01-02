# Changelog

## Unreleased

### Breaking
- The x402 402 challenge, in both the response body and the `X-Payment-Required` header, no longer includes `amountUsd` or `piUsdRate`. Clients should read `amountPi` instead.

### Changed
- The drop-in SDK now uses "Pay with Pi" as its default button label and "PegPay payment" as its default payment memo. Explicit labels and memos provided by merchants are unchanged.
