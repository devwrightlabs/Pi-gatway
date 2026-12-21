<?php
/**
 * Plugin Name: PegPay for WooCommerce
 * Description: Accept USD-pegged Pi Network payments in WooCommerce via PegPay with HMAC-SHA256 webhook verification.
 * Version: 1.0.0
 * Author: DevWright Labs
 */

if ( ! defined( 'ABSPATH' ) ) {
    exit;
}

add_action( 'plugins_loaded', 'pipeg_wc_init_gateway', 11 );
function pipeg_wc_init_gateway() {
    if ( ! class_exists( 'WC_Payment_Gateway' ) ) {
        return;
    }

    class WC_Gateway_PiPeg extends WC_Payment_Gateway {
        public function __construct() {
            $this->id                 = 'pipeg';
            $this->method_title       = 'PegPay (Pay with Pi)';
            $this->method_description = 'Accept USD-pegged Pi Network payments with live median pricing and HMAC-verified webhooks.';
            $this->has_fields         = false;

            $this->init_form_fields();
            $this->init_settings();

            $this->title          = $this->get_option( 'title', 'Pay with Pi (PegPay)' );
            $this->description    = $this->get_option( 'description', 'Pay securely using your Pi Wallet at the live USD-pegged exchange rate.' );
            $this->api_base       = rtrim( $this->get_option( 'api_base', 'https://pi-gateway-app.pages.dev' ), '/' );
            $this->secret_key     = $this->get_option( 'secret_key', '' );
            $this->webhook_secret = $this->get_option( 'webhook_secret', '' );

            add_action( 'woocommerce_update_options_payment_gateways_' . $this->id, array( $this, 'process_admin_options' ) );
            add_action( 'woocommerce_api_wc_gateway_pipeg', array( $this, 'handle_webhook' ) );
        }

        public function init_form_fields() {
            $this->form_fields = array(
                'enabled' => array(
                    'title'   => 'Enable/Disable',
                    'type'    => 'checkbox',
                    'label'   => 'Enable PegPay Pi Network Payments',
                    'default' => 'yes',
                ),
                'title' => array(
                    'title'   => 'Title',
                    'type'    => 'text',
                    'default' => 'Pay with Pi (PegPay)',
                ),
                'api_base' => array(
                    'title'   => 'PegPay API Base URL',
                    'type'    => 'text',
                    'default' => 'https://pi-gateway-app.pages.dev',
                ),
                'secret_key' => array(
                    'title'       => 'PegPay Secret Key (sk_*)',
                    'type'        => 'password',
                    'description' => 'Generate a secret key in your PegPay Dev dashboard.',
                ),
                'webhook_secret' => array(
                    'title'       => 'PegPay Webhook Secret (whsec_*)',
                    'type'        => 'password',
                    'description' => 'Used to verify X-PiPeg-Signature HMAC-SHA256 headers.',
                ),
            );
        }

        public function process_payment( $order_id ) {
            $order = wc_get_order( $order_id );
            $usd   = floatval( $order->get_total() );

            // 1. Lock a live-priced single-use quote
            $quote_res = wp_remote_post( $this->api_base . '/v1/quotes', array(
                'headers' => array(
                    'Content-Type'  => 'application/json',
                    'Authorization' => 'Bearer ' . $this->secret_key,
                ),
                'body'    => wp_json_encode( array( 'usdAmount' => $usd ) ),
                'timeout' => 15,
            ) );

            if ( is_wp_error( $quote_res ) || wp_remote_retrieve_response_code( $quote_res ) >= 300 ) {
                wc_add_notice( 'Unable to lock a live Pi price quote. Please try again.', 'error' );
                return array( 'result' => 'fail' );
            }

            $quote_body = json_decode( wp_remote_retrieve_body( $quote_res ), true );
            $quote_id   = $quote_body['quote']['id'] ?? $quote_body['id'] ?? '';

            // 2. Create pending PegPay charge bound to WooCommerce order_id
            $charge_res = wp_remote_post( $this->api_base . '/v1/charges', array(
                'headers' => array(
                    'Content-Type'    => 'application/json',
                    'Authorization'   => 'Bearer ' . $this->secret_key,
                    'Idempotency-Key' => 'wc-order-' . $order_id . '-' . $quote_id,
                ),
                'body'    => wp_json_encode( array(
                    'quoteId'  => $quote_id,
                    'metadata' => array( 'wc_order_id' => $order_id ),
                ) ),
                'timeout' => 15,
            ) );

            if ( is_wp_error( $charge_res ) || wp_remote_retrieve_response_code( $charge_res ) >= 300 ) {
                wc_add_notice( 'Could not initialize PegPay charge.', 'error' );
                return array( 'result' => 'fail' );
            }

            $charge_body = json_decode( wp_remote_retrieve_body( $charge_res ), true );
            $charge_id   = $charge_body['charge']['id'] ?? $charge_body['id'] ?? '';
            $order->update_meta_data( '_pipeg_charge_id', $charge_id );
            $order->update_status( 'pending', 'Awaiting Pi Network payment via PegPay.' );
            $order->save();

            return array(
                'result'   => 'success',
                'redirect' => $this->api_base . '/pay/pos/' . rawurlencode( $charge_id ),
            );
        }

        public function handle_webhook() {
            $raw_body  = file_get_contents( 'php://input' );
            $sig_hdr   = isset( $_SERVER['HTTP_X_PIPEG_SIGNATURE'] ) ? sanitize_text_field( wp_unslash( $_SERVER['HTTP_X_PIPEG_SIGNATURE'] ) ) : '';
            $expected  = 'sha256=' . hash_hmac( 'sha256', $raw_body, $this->webhook_secret );

            if ( empty( $this->webhook_secret ) || ! hash_equals( $expected, $sig_hdr ) ) {
                status_header( 401 );
                exit( 'Invalid signature' );
            }

            $event = json_decode( $raw_body, true );
            if ( ( $event['event'] ?? '' ) === 'charge.completed' ) {
                $order_id = intval( $event['metadata']['wc_order_id'] ?? 0 );
                $order    = wc_get_order( $order_id );
                if ( $order && ! $order->is_paid() ) {
                    $order->payment_complete( sanitize_text_field( $event['chargeId'] ?? '' ) );
                    $order->add_order_note( 'PegPay payment verified via HMAC-SHA256 webhook.' );
                }
            }
            status_header( 200 );
            exit( 'OK' );
        }
    }

    add_filter( 'woocommerce_payment_gateways', function ( $methods ) {
        $methods[] = 'WC_Gateway_PiPeg';
        return $methods;
    } );
}
