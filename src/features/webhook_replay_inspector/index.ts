/**
 * PegPay flag module: webhook_replay_inspector (compliance tier 0). Ships disabled (enabled = 0).
 * Dormant until the flag is enabled server-side; guarded by isFeatureEnabled('webhook_replay_inspector').
 */
import { isFeatureEnabled } from '../flags/core';

export const FLAG_KEY = 'webhook_replay_inspector';

export function isWebhookReplayInspectorEnabled(): boolean {
  return isFeatureEnabled(FLAG_KEY);
}
