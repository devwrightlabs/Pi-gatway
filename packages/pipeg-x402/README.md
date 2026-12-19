# @devwrightlabs/pipeg-x402

HTTP `402 Payment Required` middleware for AI agents and programmatic APIs powered by **PiPeg (Pi Gateway)**.

```ts
import express from 'express';
import { pipegX402 } from '@devwrightlabs/pipeg-x402';

const app = express();
app.get('/api/premium-insight', pipegX402({
  secretKey: process.env.PIPEG_SECRET_KEY!,
  priceUsd: 0.25,
  description: 'Premium AI market insight',
}), (req, res) => {
  res.json({ ok: true, insight: 'Unlocked via settled Pi micro-payment' });
});
```
