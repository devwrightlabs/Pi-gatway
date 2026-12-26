import fs from 'fs';
import path from 'path';
import { checkoutPreviewBody, SANDBOX_PREVIEW_JS } from '../../src/api/routes/public-pages';

const read = (rel: string) => fs.readFileSync(path.join(__dirname, '..', '..', rel), 'utf8');

/**
 * Update (Dec 26): when a Pi quote expires, lock "Copy exact amount" and show a clear
 * "Refresh quote" button. Covers the SSR sandbox checkout (/checkout, Worker + Express)
 * and the React buyer checkout (/pay/:slug) + React sandbox preview.
 */
describe('Update · Expired Pi quote locks Copy exact amount and shows Refresh quote', () => {
  describe('Sandbox checkout (/checkout) served by the Worker and Express',
    () => {
      const html = checkoutPreviewBody();
      const worker = read('cloudflare/worker.js');

      it('places a >=44px Refresh quote button inside the amber expired card', () => {
        const card = html.slice(html.indexOf('data-expired-lock-card'), html.indexOf('sandbox-hero-error'));
        expect(card).toContain('data-refresh-quote-cta');
        expect(card).toContain('>Refresh quote</button>');
        expect(card).toMatch(/min-height:48px/);
      });

      it('starts the copy button disabled with aria-disabled and locks it when the quote expires', () => {
        expect(html).toMatch(/id="sandbox-copy-exact"[^>]*disabled aria-disabled="true"/);
        expect(SANDBOX_PREVIEW_JS).toContain('function setCopyLocked(locked, expiredNow)');
        expect(SANDBOX_PREVIEW_JS).toContain('setCopyLocked(true, true);');
        expect(SANDBOX_PREVIEW_JS).toContain("copyExactBtn.setAttribute('aria-disabled', locked ? 'true' : 'false');");
        expect(SANDBOX_PREVIEW_JS).toContain("copyExactBtn.textContent = 'Quote expired';");
      });

      it('guards the copy click so an expired quote amount can never be copied', () => {
        expect(SANDBOX_PREVIEW_JS).toContain('if (copyExactBtn.disabled || expired || !currentTotal) return;');
      });

      it('unlocks copy and resets the Refresh quote buttons when a fresh quote loads', () => {
        expect(SANDBOX_PREVIEW_JS).toContain('setCopyLocked(false, false);');
        expect(SANDBOX_PREVIEW_JS).toContain("quoteRefreshBtns.forEach(function (b) { b.addEventListener('click', function () { if (b.disabled) return; fetchLive(true); }); });");
        expect(SANDBOX_PREVIEW_JS).toContain("b.disabled = false; b.textContent = 'Refresh quote';");
      });

      it('keeps the Worker copy of the sandbox checkout identical to Express', () => {
        for (const needle of [
          'data-refresh-quote-cta',
          'function setCopyLocked(locked, expiredNow)',
          'setCopyLocked(true, true);',
          'if (copyExactBtn.disabled || expired || !currentTotal) return;',
          'aria-disabled="true"',
        ]) {
          expect(worker).toContain(needle);
        }
      });
    },
  );

  describe('React buyer checkout (/pay/:slug) and React sandbox preview', () => {
    const row = read('client/src/components/ExactAmountRow.tsx');
    const pay = read('client/src/components/PublicPages.tsx');
    const preview = read('client/src/components/SitePages.tsx');

    it('locks the copy button with disabled + aria-disabled and a click guard when expired', () => {
      expect(row).toContain('expired?: boolean;');
      expect(row).toContain('disabled={isDisabled}');
      expect(row).toContain("aria-disabled={isDisabled ? 'true' : 'false'}");
      expect(row).toContain('if (isDisabled || expired) return;');
      expect(row).toContain("'Quote expired'");
    });

    it('passes the expired state into the exact-amount row on both checkout screens', () => {
      expect(pay).toContain("expired={lockPhase === 'expired'}");
      expect(preview).toContain("expired={lockPhase === 'expired'}");
    });

    it('shows a >=44px Refresh quote button in the expired card that re-requests a fresh quote', () => {
      for (const src of [pay, preview]) {
        const idx = src.indexOf('data-refresh-quote-cta');
        expect(idx).toBeGreaterThan(-1);
        const block = src.slice(Math.max(0, idx - 400), idx + 400);
        expect(block).toContain('min-h-[48px]');
        expect(block).toMatch(/Refresh quote/);
        expect(block).toMatch(/handleRefreshQuote\(\)|fetchRate\(true\)/);
      }
    });
  });
});
