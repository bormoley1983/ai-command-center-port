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
  // Enforce the persisted retry schedule: an immediate repeat while
  // the next attempt is not yet due pauses instead of re-dispatching.
  if (!deps.assistance.isRetryDue(req.destination, Date.now())) {
    return { status: 'paused', reason: 'reviewer retry not yet due for this destination' };
  }
  const leaseId = deps.assistance.claimDispatch(req.id);
  if (leaseId === null) {
    return { status: 'paused', reason: 'dispatch already in progress for this handoff' };
  }
  let sending = false;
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
    // Persist the ambiguous 'sending' stage BEFORE external I/O: a
    // lost reply or a crash mid-call keeps the lease, so no automatic
    // retry can disclose a second time. If this write fails, the
    // provider is never called and the lease is released below.
    deps.assistance.markDispatchSending(req.id, leaseId);
    sending = true;
    // Consuming a due retry (an outage exists for this destination)
    // advances the recorded attempt count exactly once per dispatch.
    if (deps.assistance.nextReviewerActionFor(req.destination, Date.now()).action === 'retry') {
      deps.assistance.recordRetry(req.destination);
    }
    let result: string;
    try {
      result = await deps.provider(manifest);
    } catch (e) {
      // Provider unreachable/failed after the 'sending' stage was
      // persisted: the outcome is ambiguous, so the lease is kept.
      // Anchor the outage at this first failure; do not advance the
      // retry count for a failure that was not a scheduled retry.
      deps.assistance.recordOutage(req.destination, Date.now());
      throw e;
    }
    // Disclosure has happened: persist the stage before anything else
    // so a crash here never allows an automatic second disclosure. A
    // failure of this write leaves the lease in 'sending' (ambiguous).
    deps.assistance.markDispatchDisclosed(req.id, leaseId);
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
    // Success resets the outage cycle: a later failure starts fresh.
    deps.assistance.clearOutage(req.destination);
    return { status: 'dispatched', receiptId };
  } catch (e) {
    return { status: 'paused', reason: (e as Error).message };
  } finally {
    // Release only when the 'sending' stage was never persisted or the
    // dispatch completed. After 'sending', any failure is ambiguous:
    // keep the lease so retries pause instead of disclosing twice.
    if (!sending || completed) {
      deps.assistance.releaseDispatch(req.id, leaseId);
    }
  }
}
