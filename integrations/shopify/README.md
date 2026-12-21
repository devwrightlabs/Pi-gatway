# PegPay for Shopify

1. Configure `shopify.app.toml` with your Shopify Partner `client_id`.
2. Deploy the `extensions/pipeg-checkout` Checkout UI Extension via `shopify app deploy`.
3. Paste your PegPay **Publishable Key** (`pk_*`) in the extension settings and register your Shopify order webhook URL in the PegPay Dev dashboard using your `whsec_*` secret.
