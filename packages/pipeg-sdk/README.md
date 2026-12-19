# @devwrightlabs/pipeg-sdk

Official embeddable JavaScript & TypeScript SDK for **PiPeg (Pi Gateway)** — USD-pegged Pi Network payments.

## Quick Start (Drop-in `<script>`)

```html
<script src="https://pi-gateway-app.pages.dev/sdk/v1/pipeg.js"></script>
<div id="pi-pay-btn"></div>
<script>
  PiPeg.init({ publishableKey: 'pk_test_YOUR_KEY' });
  PiPeg.mountButton('#pi-pay-btn', {
    usdAmount: 19.99,
    label: 'Pay $19.99 with Pi',
    onSuccess: (res) => console.log('Paid!', res),
  });
</script>
```

## Quick Start (ESM / TypeScript)

```ts
import PiPeg from '@devwrightlabs/pipeg-sdk';

PiPeg.init({ publishableKey: 'pk_test_YOUR_KEY' });
await PiPeg.pay({ usdAmount: 9.99, customerHandle: '@pioneer' });
```
