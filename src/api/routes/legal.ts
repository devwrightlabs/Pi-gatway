import { Router } from 'express';
import type { Request, Response } from 'express';
import { renderPublicShell } from './public-pages';
import { renderLegalDraftPage, TERMS_DRAFT_BODY, PRIVACY_DRAFT_BODY } from './legal-drafts';

/**
 * DRAFT PegPay legal pages rendered verbatim from docs/legal/terms-of-service.md and
 * docs/legal/privacy-policy.md (DevWright Legal, Dec 21, 2026) via the generated
 * ./legal-drafts module (regenerate with scripts/sync-legal-drafts.mjs).
 * NOT APPROVED — do not merge/publish until Brenden confirms every
 * [BRENDEN TO CONFIRM] field and gives explicit sign-off.
 *
 * router.get() also answers HEAD (Express auto-HEAD), so GET and HEAD both return 200.
 */
const router = Router();

export function renderTermsPage(): string {
  return renderLegalDraftPage(renderPublicShell('Terms of Service', TERMS_DRAFT_BODY));
}

export function renderPrivacyPage(): string {
  return renderLegalDraftPage(renderPublicShell('Privacy Policy', PRIVACY_DRAFT_BODY));
}

function sendLegal(res: Response, page: string): void {
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('X-Robots-Tag', 'noindex');
  res.status(200).type('html').send(page);
}

router.get(['/terms', '/terms/'], (_req: Request, res: Response) => sendLegal(res, renderTermsPage()));
router.get(['/privacy', '/privacy/'], (_req: Request, res: Response) => sendLegal(res, renderPrivacyPage()));

export { router as legalRouter };
