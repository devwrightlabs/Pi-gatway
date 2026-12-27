import path from 'path';
import { execFileSync } from 'child_process';

describe('Cloudflare Worker top-up approval, reconciliation, retry & duplicate guards', () => {
  let out: any;

  beforeAll(() => {
    const harness = path.resolve(__dirname, '../helpers/worker-topup-harness.mjs');
    const raw = execFileSync(process.execPath, [harness], {
      cwd: path.resolve(__dirname, '../..'),
      encoding: 'utf8',
      timeout: 30_000,
    });
    const lines = raw.trim().split('\n');
    out = JSON.parse(lines[lines.length - 1]);
  });

  it('approves and completes a normal checkout without throwing ReferenceError', () => {
    expect(out.normalCheckout.quoteStatus).toBe(201);
    expect(out.normalCheckout.approveStatus).toBe(200);
    expect(out.normalCheckout.approvedState).toBe('approved');
    expect(out.normalCheckout.completeStatus).toBe(200);
    expect(out.normalCheckout.completedState).toBe('completed');
  });

  it('approves and completes a fixed-Pi top-up, settling the original charge, preserving metadata via json_set, and deactivating the link atomically', () => {
    expect(out.publicTopUp.createLinkStatus).toBe(201);
    expect(out.publicTopUp.getExactPi).toBe('0.1234568');
    expect(out.publicTopUp.quotePi).toBeCloseTo(0.1234568, 7);
    expect(out.publicTopUp.approveStatus).toBe(200);
    // Approval must NOT reconcile or deactivate the link yet
    expect(out.publicTopUp.origPaidAfterApprove).toBeCloseTo(9.8765432, 7);
    expect(out.publicTopUp.linkActiveAfterApprove).toBe(1);
    // Completion settles original charge, preserves existing metadata keys, and deactivates link
    expect(out.publicTopUp.completeStatus).toBe(200);
    expect(out.publicTopUp.origStatusAfterComplete).toBe('completed');
    expect(out.publicTopUp.origPaidAfterComplete).toBeCloseTo(10, 7);
    expect(out.publicTopUp.origEntitlementAfterComplete).toBe(1);
    expect(out.publicTopUp.origMetaAfterComplete.topUp.status).toBe('settled');
    expect(out.publicTopUp.origMetaAfterComplete.customNote).toBe('preserve-me');
    expect(out.publicTopUp.linkActiveAfterComplete).toBe(0);
    expect(out.publicTopUp.topUpMetaAfterComplete.topUpReconcileStatus).toBe('settled');
    expect(typeof out.publicTopUp.topUpMetaAfterComplete.topUpReconciledAt).toBe('number');
  });

  it('blocks approval of a second top-up charge once the original charge is settled', () => {
    expect(out.blockSecondApproval.blockedApiStatus).toBe(409);
    expect(out.blockSecondApproval.blockedApiCode).toBe('ALREADY_SETTLED');
    expect(out.blockSecondApproval.blockedPublicStatus).toBe(409);
    expect(out.blockSecondApproval.blockedPublicCode).toBe('ALREADY_SETTLED');
    expect(out.blockSecondApproval.piApproveCallsForBlocked).toBe(0);
  });

  it('flags duplicate completed top-up payments for the merchant without double-crediting the original charge', () => {
    expect(out.duplicateCompleted.ap1Status).toBe(200);
    expect(out.duplicateCompleted.ap2Status).toBe(200);
    expect(out.duplicateCompleted.c1Status).toBe(200);
    expect(out.duplicateCompleted.c2Status).toBe(200);
    expect(out.duplicateCompleted.origPaid).toBeCloseTo(10, 7);
    expect(out.duplicateCompleted.origMeta.hasDuplicateTopUp).toBe(true);
    expect(out.duplicateCompleted.origMeta.duplicateTopUpPayments).toHaveLength(1);
    expect(out.duplicateCompleted.dupStatus).toBe('completed');
    expect(out.duplicateCompleted.dupMeta.duplicateTopUpPayment).toBe(true);
    expect(out.duplicateCompleted.dupMeta.merchantActionRequired).toBe('refund_or_credit_duplicate_topup');
    expect(out.duplicateCompleted.dupMeta.topUpReconcileStatus).toBe('duplicate');
    expect(out.duplicateCompleted.dupAlerts).toHaveLength(1);
  });

  it('retries top-up reconciliation cleanly if the charge completed but reconciliation failed', () => {
    expect(out.retryReconciliation.firstAttemptThrew || out.retryReconciliation.firstAttemptStatus === 500).toBe(true);
    expect(out.retryReconciliation.chargeStatusAfterFail).toBe('completed');
    expect(out.retryReconciliation.reconciledAtAfterFail).toBeNull();
    expect(out.retryReconciliation.origPaidAfterFail).toBeCloseTo(9.75, 7);
    expect(out.retryReconciliation.linkActiveAfterFail).toBe(1);
    expect(out.retryReconciliation.retryStatus).toBe(200);
    expect(out.retryReconciliation.extraPiCompleteCallsOnRetry).toBe(0);
    expect(out.retryReconciliation.origPaidAfterRetry).toBeCloseTo(10, 7);
    expect(out.retryReconciliation.origTopUpStatusAfterRetry).toBe('settled');
    expect(out.retryReconciliation.linkActiveAfterRetry).toBe(0);
    expect(out.retryReconciliation.reconciledAtAfterRetry).toBe(true);
  });

  it('reconciles top-ups across /v1/payments/incomplete, /v1/charges/:id/complete, and simulate-test', () => {
    expect(out.otherCompletionPaths.incompleteStatus).toBe(200);
    expect(out.otherCompletionPaths.incompleteOrigPaid).toBeCloseTo(10, 7);
    expect(out.otherCompletionPaths.incompleteOrigSettled).toBe('settled');
    expect(out.otherCompletionPaths.incompleteLinkActive).toBe(0);

    expect(out.otherCompletionPaths.dashApproveStatus).toBe(200);
    expect(out.otherCompletionPaths.dashCompleteStatus).toBe(200);
    expect(out.otherCompletionPaths.dashOrigPaid).toBeCloseTo(10, 7);
    expect(out.otherCompletionPaths.dashOrigSettled).toBe('settled');
    expect(out.otherCompletionPaths.dashLinkActive).toBe(0);

    expect(out.otherCompletionPaths.simStatus).toBe(201);
    expect(out.otherCompletionPaths.simPiPaid).toBeCloseTo(0.8765433, 7);
    expect(out.otherCompletionPaths.simOrigPaid).toBeCloseTo(10, 7);
    expect(out.otherCompletionPaths.simOrigSettled).toBe('settled');
    expect(out.otherCompletionPaths.simLinkActive).toBe(0);
  });

  it('returns TOPUP_LINK_UNMATCHED instead of falling back to rounded USD pricing for unmatched top-up links', () => {
    expect(out.unmatchedTopUp.getStatus).toBe(404);
    expect(out.unmatchedTopUp.getCode).toBe('TOPUP_LINK_UNMATCHED');
    expect(out.unmatchedTopUp.quoteStatus).toBe(404);
    expect(out.unmatchedTopUp.quoteCode).toBe('TOPUP_LINK_UNMATCHED');
    expect(out.unmatchedTopUp.simStatus).toBe(404);
    expect(out.unmatchedTopUp.simCode).toBe('TOPUP_LINK_UNMATCHED');
    expect(out.unmatchedTopUp.sdkStatus).toBe(404);
    expect(out.unmatchedTopUp.sdkCode).toBe('TOPUP_LINK_UNMATCHED');
    expect(out.unmatchedTopUp.wipedGetStatus).toBe(404);
    expect(out.unmatchedTopUp.wipedGetCode).toBe('TOPUP_LINK_UNMATCHED');
    expect(out.unmatchedTopUp.wipedQuoteStatus).toBe(404);
    expect(out.unmatchedTopUp.wipedQuoteCode).toBe('TOPUP_LINK_UNMATCHED');
  });

  it('allows ordinary merchant links titled "Topup ..." and custom "topup-..." slugs to load and complete normally', () => {
    expect(out.ordinaryTopUpLinks.titledCreateStatus).toBe(201);
    expect(out.ordinaryTopUpLinks.titledSlug).toMatch(/^topup-card-10-/);
    expect(out.ordinaryTopUpLinks.titledGetStatus).toBe(200);
    expect(out.ordinaryTopUpLinks.titledIsFixedTopUp).toBe(false);
    expect(out.ordinaryTopUpLinks.titledQuoteStatus).toBe(201);
    expect(out.ordinaryTopUpLinks.titledApproveStatus).toBe(200);
    expect(out.ordinaryTopUpLinks.titledCompleteStatus).toBe(200);
    expect(out.ordinaryTopUpLinks.customCreateStatus).toBe(201);
    expect(out.ordinaryTopUpLinks.customGetStatus).toBe(200);
    expect(out.ordinaryTopUpLinks.customIsFixedTopUp).toBe(false);
    expect(out.ordinaryTopUpLinks.customQuoteStatus).toBe(201);
  });

  it('prevents top-up link creation from overwriting an ordinary link with a colliding slug', () => {
    expect(out.slugCollision.ordCreateStatus).toBe(201);
    expect(out.slugCollision.topCreateStatus).toBe(201);
    expect(out.slugCollision.topId).toBe('topup_link_chg-collide-1');
    expect(out.slugCollision.disambiguated).toBe(true);
    expect(out.slugCollision.reusedFlag).toBe(true);
    expect(out.slugCollision.reusedSlug).toBe(out.slugCollision.topSlug);
    expect(out.slugCollision.ordIdPreserved).toBe(true);
    expect(out.slugCollision.ordTitlePreserved).toBe(true);
    expect(out.slugCollision.ordUsdPreserved).toBe(true);
    expect(out.slugCollision.ordGetStatus).toBe(200);
    expect(out.slugCollision.ordIsFixedTopUp).toBe(false);
    expect(out.slugCollision.ordQuoteStatus).toBe(201);
    expect(out.slugCollision.topGetStatus).toBe(200);
    expect(out.slugCollision.topExactPi).toBe('0.5');
    expect(out.slugCollision.topQuotePi).toBeCloseTo(0.5, 7);
  });

  it('preserves concurrent duplicate top-up flags via compare-and-set without losing entries', () => {
    expect(out.duplicateCas.c2Status).toBe(200);
    expect(out.duplicateCas.c3Status).toBe(200);
    expect(out.duplicateCas.origPaid).toBeCloseTo(10, 7);
    expect(out.duplicateCas.dupCount).toBe(2);
    expect(out.duplicateCas.dupIds).toEqual(out.duplicateCas.expectedIds);
  });

  it('limits completion on inactive links to approved or unreconciled charges belonging to that link', () => {
    expect(out.inactiveLinkGuard.pendCompleteStatus).toBe(404);
    expect(out.inactiveLinkGuard.otherCompleteStatus).toBe(404);
    expect(out.inactiveLinkGuard.apprCompleteStatus).toBe(200);
    expect(out.inactiveLinkGuard.alreadyDoneCompleteStatus).toBe(404);
  });

  it('logs, audits, and leaves duplicate top-up retryable when CAS exhausts 5 attempts', () => {
    expect(out.duplicateCasExhausted.firstStatus).toBe(200);
    expect(out.duplicateCasExhausted.loggedError).toBe(true);
    expect(out.duplicateCasExhausted.auditRowCount).toBe(1);
    expect(out.duplicateCasExhausted.reconciledAtAfterExhaust).toBeNull();
    expect(out.duplicateCasExhausted.retryStatus).toBe(200);
    expect(out.duplicateCasExhausted.reconciledAtAfterRetry).toBe(true);
    expect(out.duplicateCasExhausted.dupStatusAfterRetry).toBe('duplicate');
    expect(out.duplicateCasExhausted.origDupCountAfterRetry).toBe(1);
    expect(out.duplicateCasExhausted.dupAlertsAfterRetry).toBe(1);
  });

  it('returns 409 SLUG_TAKEN on concurrent slug collisions for regular and top-up checkout links', () => {
    expect(out.concurrentSlugCollision.ordRaceStatus).toBe(409);
    expect(out.concurrentSlugCollision.ordRaceCode).toBe('SLUG_TAKEN');
    expect(out.concurrentSlugCollision.topUpRaceStatus).toBe(409);
    expect(out.concurrentSlugCollision.topUpRaceCode).toBe('SLUG_TAKEN');
  });

  it('rejects an unmarked link that a charge records as its top-up instead of pricing it as an ordinary link', () => {
    expect(out.unmarkedRecordedTopUp.markedId).toBe('topup_link_chg_legacy_unmarked');
    expect(out.unmarkedRecordedTopUp.byIdGetStatus).toBe(404);
    expect(out.unmarkedRecordedTopUp.byIdGetCode).toBe('TOPUP_LINK_UNMATCHED');
    expect(out.unmarkedRecordedTopUp.byIdQuoteStatus).toBe(404);
    expect(out.unmarkedRecordedTopUp.byIdQuoteCode).toBe('TOPUP_LINK_UNMATCHED');
    expect(out.unmarkedRecordedTopUp.bySlugGetStatus).toBe(404);
    expect(out.unmarkedRecordedTopUp.bySlugGetCode).toBe('TOPUP_LINK_UNMATCHED');
    expect(out.unmarkedRecordedTopUp.bySlugQuoteStatus).toBe(404);
    expect(out.unmarkedRecordedTopUp.bySlugQuoteCode).toBe('TOPUP_LINK_UNMATCHED');
    expect(out.unmarkedRecordedTopUp.chargesMade).toBe(0);
    expect(out.unmarkedRecordedTopUp.ordinaryStatus).toBe(200);
    expect(out.unmarkedRecordedTopUp.ordinaryIsFixedTopUp).toBe(false);
  });

  it('logs a failure to write the duplicate-payment audit row instead of swallowing it', () => {
    expect(out.duplicateAuditWriteFailure.status).toBe(200);
    expect(out.duplicateAuditWriteFailure.auditRowCount).toBe(0);
    expect(out.duplicateAuditWriteFailure.loggedAuditFailure).toBe(true);
    expect(out.duplicateAuditWriteFailure.loggedSimulatedError).toBe(true);
    expect(out.duplicateAuditWriteFailure.auditBatchStillArmed).toBe(false);
  });
});
