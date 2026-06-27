export type UsageStatus = 'open' | 'invoiced' | 'paid' | 'waived';

export interface UsageRecord {
  id: string;
  merchantId: string;
  cycleStart: number;
  cycleEnd: number;
  chargeCount: number;
  volumeUsd: number;
  volumePi: number;
  feeUsd: number;
  feePi: number | null;
  feeChargeId: string | null;
  status: UsageStatus;
  createdAt: number;
  updatedAt: number;
}
