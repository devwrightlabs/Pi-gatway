/**
 * PegPay flag module: dropin_saved_presets (compliance tier 0). Ships disabled (enabled = 0).
 * Dormant until the flag is enabled server-side; guarded by isFeatureEnabled('dropin_saved_presets').
 */
import { isFeatureEnabled } from '../flags/core';

export const FLAG_KEY = 'dropin_saved_presets';

export function isDropinSavedPresetsEnabled(): boolean {
  return isFeatureEnabled(FLAG_KEY);
}
