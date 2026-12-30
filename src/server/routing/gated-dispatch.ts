import {
  evidenceHash,
  type AssistanceService,
  type HandoffRequest,
  type LocalReceiptVerifier,
  type OutboundManifest,
} from './assistance.js';

/**
 * Production entry point for assistance handoffs: the provider receives
 * only the scoped outbound manifest, and delivery happens only after a
 * live revalidation (consent, grant revision, budget, evidence). A
 * revocation during the provider wait makes zero local deliveries.
 */
export interface GatedDispatchDeps {
  assistance: AssistanceService;
  provider: (manifest: OutboundManifest) => Promise<string>;
  deliverToLocalWorker: (manifest: OutboundManifest, result: string) => Promise<string>;
  verifyReceipt: LocalReceiptVerifier;
  /** Authoritative budget source; re-read at revalidation. */
  budgetReader?: (planSegment: string) => number | undefined;
}
export async function dispatchAssistance(
  deps: GatedDispatchDeps,
  req: HandoffRequest,
  options?: { skipDecide?: boolean },
): Promise<{ status: 'dispatched'; receiptId: string } | { status: 'paused'; reason: string }> {
  if (!options?.skipDecide) {
    const decision = deps.assistance.decide(req);
    if (decision.decision !== 'approved') {
      return { status: 'paused', reason: decision.reason };
    }
  }
  // Exclusive persisted lease: a second concurrent dispatch for the same
  // handoff (even from another process) pauses instead of re-sending.
  const leaseId = deps.assistance.claimDispatch(req.id);
  if (leaseId === null) {
    return { status: 'paused', reason: 'dispatch already in progress for this handoff' };
  }
  let disclosed = false;
  let completed = false;
  try {
    // Fresh revalidation BEFORE any provider disclosure: a budget or
    // consent change between decide and dispatch must pause here.
    deps.assistance.revalidate(
      req.id,
      evidenceHash(req.evidence),
      deps.budgetReader?.(req.planSegment),
      req.planSegment,
    );
    const manifest = deps.assistance.buildManifest(req.id);
    let result: string;
    try {
      result = await deps.provider(manifest);
    } catch (e) {
      // Provider unreachable/failed before disclosure completed:
      // record the outage and one retry so reviewer fallback can
      // advance deterministically from recorded attempts.
      deps.assistance.recordOutage(req.destination, Date.now());
      deps.assistance.recordRetry(req.destination);
      throw e;
    }
    // Disclosure has happened: persist the stage before anything else
    // so a crash here never allows an automatic second disclosure.
    deps.assistance.markDispatchDisclosed(req.id, leaseId);
    disclosed = true;
    // Revalidate live consent/budget/evidence before any delivery.
    // The budget is re-read from the authoritative reader when configured;
    // the caller-supplied figure is never trusted here.
    deps.assistance.revalidate(
      req.id,
      manifest.evidenceHash,
      deps.budgetReader?.(req.planSegment),
      req.planSegment,
    );
    const receiptId = await deps.deliverToLocalWorker(manifest, result);
    deps.assistance.complete(req.id, {
      localReceiptId: receiptId,
      result,
      verifyReceipt: deps.verifyReceipt,
    });
    completed = true;
    return { status: 'dispatched', receiptId };
  } catch (e) {
    return { status: 'paused', reason: (e as Error).message };
  } finally {
    // Release only when disclosure never happened or the dispatch
    // completed. After disclosure, a failure is ambiguous: keep the
    // lease so retries pause instead of disclosing a second time.
    if (!disclosed || completed) {
      deps.assistance.releaseDispatch(req.id, leaseId);
    }
  }
}
