export function formatExactPi(value: number | string | null | undefined): string;
export function formatRateSource(source: string | null | undefined): string;
export function merchantSentenceEnd(name: string | null | undefined): string;
export const BROWSER_FORMAT_SOURCE: string;
export function refundPiStroops(refundCents: bigint, chargeCents: bigint, paidStroops: bigint): bigint;
export function clampRefundPiStroops(computed: bigint, paidStroops: bigint, alreadyRefundedStroops: bigint): bigint;
export function remainingRefundablePiMessage(remainingStroops: bigint): string;
