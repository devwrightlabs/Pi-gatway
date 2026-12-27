// Standout feature: "Waiting on payment?" follow-up nudges for unpaid payment links.
// Problem: merchants create links, share them, and then forget who never paid.
// Pure helpers (no storage, no network) so they are unit-testable.

export interface NudgeLink {
  id: string;
  title: string;
  slug: string;
  active: number;
  created_at: number;
  paymentStatus?: string;
  paidCount?: number;
}

export const DAY_MS = 24 * 60 * 60 * 1000;

export function isLinkPaid(link: NudgeLink): boolean {
  return (link.paidCount ?? 0) > 0 || link.paymentStatus === 'completed';
}

/** Active links with no completed payment, oldest first, with whole days waiting. */
export function unpaidLinks<T extends NudgeLink>(links: T[], now = Date.now()): Array<T & { daysWaiting: number }> {
  return links
    .filter((l) => l.active !== 0 && !isLinkPaid(l))
    .map((l) => ({ ...l, daysWaiting: Math.max(0, Math.floor((now - l.created_at) / DAY_MS)) }))
    .sort((a, b) => a.created_at - b.created_at);
}

/** Pi-only, friendly follow-up message a merchant can paste to the customer. */
export function buildFollowUpMessage(input: { title: string; piAmount: string; url: string; merchantName: string }): string {
  const title = String(input.title || 'your order').replace(/[$\u03c0]/g, '').trim() || 'your order';
  const merchant = String(input.merchantName || 'us').replace(/[$\u03c0]/g, '').trim() || 'us';
  const pi = String(input.piAmount || '').replace(/[^0-9.]/g, '') || '0';
  return [
    'Hi! A friendly reminder from ' + merchant + ': payment for ' + title + ' (' + pi + ' Pi) is still open.',
    'You can pay in Pi here: ' + input.url,
    'We will never ask for your wallet seed phrase.',
  ].join('\n');
}
