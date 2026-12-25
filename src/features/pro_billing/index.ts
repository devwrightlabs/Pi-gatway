/**
 * PegPay flag module: pro_billing (compliance tier 1). Ships disabled (enabled = 0).
 * Dormant until the flag is enabled server-side; guarded by isFeatureEnabled('pro_billing').
 */
import { isFeatureEnabled } from '../flags/core';

export const FLAG_KEY = 'pro_billing';

export function isProBillingEnabled(): boolean {
  return isFeatureEnabled(FLAG_KEY);
}
