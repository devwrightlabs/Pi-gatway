import fs from 'fs';
import path from 'path';
import {
  STROOPS_PER_PI,
  PI_NETWORK_FEE_HELPER,
  TIMELINE_NON_CUSTODIAL_NOTE,
  TIMELINE_FORBIDDEN_WORDS,
  toStroops,
  formatStroopsAsPi,
  reconcileStroopsSummary,
  comparePaymentStroops,
  topUpUsdFromStroops,
  formatLockCountdown,
  getRateLockPhase,
  getRateLockBadgeText,
  buildPaymentTimelineSteps,
  buildPaymentRequestMessage,
} from '../../client/src/utils/stroops';
import {
  buildWebhookCurlCommand,
  escapeShellSingleQuotes,
  WEBHOOK_SIGNATURE_HEADER,
} from '../../client/src/utils/playgroundWebhook';
import { checkoutPreviewBody, SANDBOX_PREVIEW_JS } from '../../src/api/routes/public-pages';

describe('PegPay Checkout Reliability Wave (PG-1, PG-2, PG-3, GS-PG-1, CTO curl bonus)', () => {
  describe('PG-1 · Exact-Amount Match (integer stroops)', () => {
    it('converts Pi to integer stroops and formats back to 2 decimals without float drift', () => {
      expect(STROOPS_PER_PI).toBe(10_000_000);
      expect(toStroops(0.1 + 0.2)).toBe(3_000_000);
      expect(formatStroopsAsPi(toStroops(0.1 + 0.2))).toBe('0.30');
      expect(toStroops(19.99)).toBe(199_900_000);
      expect(formatStroopsAsPi(199_900_000)).toBe('19.99');
      expect(formatStroopsAsPi(-0)).toBe('0.00');
    });

    it('detects exact match, short payment, and overpayment on integer stroops', () => {
      const shortRes = comparePaymentStroops(253.48, 253.47);
      expect(shortRes.status).toBe('short');
      expect(shortRes.diffStroops).toBe(-100_000);
      expect(shortRes.absDiffPi).toBe('0.01');
      expect(shortRes.label).toBe('Short by 0.01 Pi');

      const matchedRes = comparePaymentStroops(253.48, 253.48);
      expect(matchedRes.status).toBe('matched');
      expect(matchedRes.diffStroops).toBe(0);
      expect(matchedRes.absDiffPi).toBe('0.00');
      expect(matchedRes.label).toBe('Matched');

      const overRes = comparePaymentStroops(253.48, 253.50);
      expect(overRes.status).toBe('over');
      expect(overRes.diffStroops).toBe(200_000);
      expect(overRes.absDiffPi).toBe('0.02');
      expect(overRes.label).toBe('Over by 0.02 Pi');
    });

    it('reconciles itemized summaries in integer stroops so base + protection === total', () => {
      const cases: Array<[number, number]> = [
        [10.004, 10.20408],
        [253.471, 258.54042],
        [0.1 + 0.2, (0.1 + 0.2) * 1.02],
        [19.99, 19.99 * 1.02],
      ];
      for (const [basePi, totalPi] of cases) {
        const s = reconcileStroopsSummary(basePi, totalPi);
        expect(s.baseStroops + s.protectionStroops).toBe(s.totalStroops);
        expect(toStroops(Number(s.base)) + toStroops(Number(s.protection))).toBe(toStroops(Number(s.total)));
      }
    });

    it('computes a normal USD top-up link prefill from stroops shortfall', () => {
      expect(topUpUsdFromStroops(-100_000, 0.5)).toBe(0.01);
      expect(topUpUsdFromStroops(-50_000_000, 0.5)).toBe(2.5);
    });

    it('keeps network fee helper clear and non-deductible with zero π symbol', () => {
      expect(PI_NETWORK_FEE_HELPER).toBe(
        'Pi network fee 0.01 Pi is paid separately in Pi Wallet. Do not subtract it from the total.',
      );
      expect(PI_NETWORK_FEE_HELPER).not.toContain('π');
    });
  });

  describe('PG-2 · Expired Rate Lock state machine', () => {
    it('transitions cleanly from locked -> amber 0:30 warning -> expired 0:00', () => {
      expect(formatLockCountdown(90)).toBe('1:30');
      expect(formatLockCountdown(30)).toBe('0:30');
      expect(formatLockCountdown(5)).toBe('0:05');
      expect(formatLockCountdown(0)).toBe('0:00');

      expect(getRateLockPhase(90, false)).toBe('locked');
      expect(getRateLockBadgeText(90, false)).toBe('Rate locked 1:30');

      expect(getRateLockPhase(30, false)).toBe('warning');
      expect(getRateLockBadgeText(30, false)).toBe('Lock ends in 0:30');

      expect(getRateLockPhase(0, false)).toBe('expired');
      expect(getRateLockPhase(45, true)).toBe('expired');
      expect(getRateLockBadgeText(0, true)).toBe('Rate lock expired');
    });
  });

  describe('PG-3 · Shared 3-Step Payment Timeline', () => {
    it('maps pending, approved, completed, and failed statuses to the 3 steps', () => {
      const pending = buildPaymentTimelineSteps({ status: 'pending', createdAt: 1000 });
      expect(pending.map((s) => [s.label, s.state])).toEqual([
        ['Quote locked', 'completed'],
        ['Approved in Pi Wallet', 'current'],
        ['Confirmed on Pi Network', 'upcoming'],
      ]);

      const completed = buildPaymentTimelineSteps({
        status: 'completed',
        createdAt: 1000,
        completedAt: 2000,
      });
      expect(completed.map((s) => [s.label, s.state])).toEqual([
        ['Quote locked', 'completed'],
        ['Approved in Pi Wallet', 'completed'],
        ['Confirmed on Pi Network', 'completed'],
      ]);

      const failed = buildPaymentTimelineSteps({ status: 'failed', createdAt: 1000 });
      expect(failed.map((s) => s.state)).toEqual(['completed', 'upcoming', 'upcoming']);
    });

    it('contains non-custodial copy and ZERO forbidden custodial words in timeline component', () => {
      expect(TIMELINE_NON_CUSTODIAL_NOTE).toBe(
        "Settles directly to the merchant's Pi wallet. PegPay never holds funds.",
      );
      const timelineSrc = fs.readFileSync(
        path.resolve(__dirname, '../../client/src/components/PaymentTimeline.tsx'),
        'utf8',
      );
      const lower = (timelineSrc + ' ' + TIMELINE_NON_CUSTODIAL_NOTE).toLowerCase();
      for (const word of TIMELINE_FORBIDDEN_WORDS) {
        expect(lower).not.toContain(word);
      }
    });
  });

  describe('GS-PG-1 · Payment Request chat message composer', () => {
    it('builds a strictly Pi-only message with merchant, Pi amount, item, URL, lock window, and ZERO "$"', () => {
      const msg = buildPaymentRequestMessage({
        merchant: 'Demo Coffee Co.',
        piAmount: 253.48,
        item: 'Iced Latte + Pastry',
        url: 'https://pegpay.app/pay/latte',
        lockWindow: '1:30',
      });
      expect(msg).toBe(
        'Demo Coffee Co. requests 253.48 Pi for Iced Latte + Pastry. Pay in Pi Browser: https://pegpay.app/pay/latte. Rate lock lasts 1:30 after you open it.',
      );
      expect(msg).not.toContain('$');
      expect(msg).not.toContain('π');
    });

    it('strips any stray "$" or "π" symbols from merchant or item inputs', () => {
      const msg = buildPaymentRequestMessage({
        merchant: '$10 Cafe π',
        piAmount: '12.5',
        item: '$12.50 Bundle π',
        url: 'https://pegpay.app/pay/bundle',
      });
      expect(msg).not.toContain('$');
      expect(msg).not.toContain('π');
      expect(msg).toContain('12.50 Pi');
    });
  });

  describe('CTO Bonus · Webhook curl command builder', () => {
    it('escapes single quotes safely and includes X-PegPay-Signature header', () => {
      expect(escapeShellSingleQuotes("O'Brien's Coffee")).toBe(`O'"'"'Brien'"'"'s Coffee`);
      const body = JSON.stringify({ event: 'payment.completed', memo: "O'Brien's Latte" });
      const sig = 't=1766700000,v1=abcdef0123456789';
      const cmd = buildWebhookCurlCommand({ signature: sig, body });
      expect(cmd).toContain('curl -X POST http://localhost:3000/webhooks/pegpay');
      expect(cmd).toContain('-H "Content-Type: application/json"');
      expect(cmd).toContain(`-H "${WEBHOOK_SIGNATURE_HEADER}: ${sig}"`);
      expect(cmd).toContain(`O'"'"'Brien'"'"'s Latte`);
    });
  });

  describe('SSR /checkout parity', () => {
    it('renders PG-1 exact amount row and PG-2 expired lock swap + Check status guard with zero π or #64748B', () => {
      const html = checkoutPreviewBody();
      expect(html).toContain('Send exactly');
      expect(html).toContain('Copy exact amount');
      expect(html).toContain('Pi network fee 0.01 Pi is paid separately in Pi Wallet. Do not subtract it from the total.');
      expect(html).toContain('This rate lock expired. Refresh to see the current Pi amount.');
      expect(html).toContain('Refresh quote');
      expect(html).toContain('If you already approved in Pi Wallet');
      expect(html).toContain('Check status');
      expect(html).not.toContain('π');
      expect(html).not.toMatch(/#64748B/i);
      expect(SANDBOX_PREVIEW_JS).toContain('Lock ends in ');
      expect(SANDBOX_PREVIEW_JS).toContain('STROOPS_PER_PI');
    });
  });
});
