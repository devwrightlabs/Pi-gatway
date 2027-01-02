# @devwrightlabs/pipeg-x402

HTTP `402 Payment Required` middleware for AI agents and programmatic APIs powered by **PegPay**.

```ts
import express from 'express';
import { pipegX402 } from '@devwrightlabs/pipeg-x402';

const app = express();
app.get('/api/premium-insight', pipegX402({
  secretKey: process.env.PIPEG_SECRET_KEY!,
  pricePi: 1,
  description: 'Premium AI market insight',
}), (req, res) => {
  res.json({ ok: true, insight: 'Unlocked via settled Pi micro-payment' });
});
```

`pricePi` is the Pi price per paid API call. The buyer pays exactly that amount. `priceUsd` remains available as a deprecated alias and logs a warning once per process. If both are given, `pricePi` wins.

## 402 challenge

An unpaid request returns HTTP 402. The `paymentRequired` object in the response body and the `X-Payment-Required` header contain the same challenge. Read `amountPi` for the amount to pay, then retry with `X-Payment-Proof` set to the charge ID after payment.

```json
{
  "error": {
    "code": "PAYMENT_REQUIRED",
    "message": "Settle the PegPay charge and retry with X-Payment-Proof: <chargeId>."
  },
  "paymentRequired": {
    "protocol": "PiPeg-x402",
    "amountPi": 0.51,
    "quoteId": "QUOTE_ID",
    "chargeId": "CHARGE_ID",
    "payUrl": "/pay/pos/CHARGE_ID",
    "expiresAt": 1800000000000
  }
}
```
