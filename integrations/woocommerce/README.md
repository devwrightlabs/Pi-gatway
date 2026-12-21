# PegPay for WooCommerce

1. Upload `pipeg-woocommerce-gateway.php` into `wp-content/plugins/pipeg-woocommerce/` and activate it in WordPress Admin.
2. Go to **WooCommerce → Settings → Payments → PegPay (Pay with Pi)**.
3. Paste your PegPay **Secret Key** (`sk_*`) and **Webhook Secret** (`whsec_*`) from the PegPay Dev dashboard.
4. Set your PegPay Webhook URL to: `https://yourstore.com/?wc-api=wc_gateway_pipeg`.
