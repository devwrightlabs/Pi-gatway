-- PegPay Cycle 2 PaaS Merchant Vault & Allowed Origins Migration
-- Additive columns on merchants for per-merchant encrypted Pi API keys (AES-256-GCM) and SDK CORS allowlists.

ALTER TABLE merchants ADD COLUMN pi_app_id TEXT;
ALTER TABLE merchants ADD COLUMN pi_api_key_test_enc TEXT;
ALTER TABLE merchants ADD COLUMN pi_api_key_live_enc TEXT;
ALTER TABLE merchants ADD COLUMN pi_api_key_test_last4 TEXT;
ALTER TABLE merchants ADD COLUMN pi_api_key_live_last4 TEXT;
ALTER TABLE merchants ADD COLUMN pi_api_key_updated_at INTEGER;
ALTER TABLE merchants ADD COLUMN allowed_origins TEXT;
