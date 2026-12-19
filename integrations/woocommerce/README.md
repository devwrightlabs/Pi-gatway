# PiPeg for WooCommerce

1. Upload `pipeg-woocommerce-gateway.php` into `wp-content/plugins/pipeg-woocommerce/` and activate it in WordPress Admin.
2. Go to **WooCommerce → Settings → Payments → PiPeg (Pay with Pi)**.
3. Paste your PiPeg **Secret Key** (`sk_*`) and **Webhook Secret** (`whsec_*`) from the PiPeg Dev dashboard.
4. Set your PiPeg Webhook URL to: `https://yourstore.com/?wc-api=wc_gateway_pipeg`.
