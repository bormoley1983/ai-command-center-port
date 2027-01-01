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
  // Gate on the persisted retry schedule BEFORE decide, so an early
  // poll never spends a round or re-runs decide on a bound pending.
  const schedule = deps.assistance.outageAction(req.destination, Date.now());
  if (schedule === 'not-due') {
    return { status: 'paused', reason: 'reviewer retry not yet due for this destination' };
  }
  if (schedule === 'fallback-required') {
    return {
      status: 'paused',
      reason: 'retry window exhausted; dispatch to a policy-approved fallback destination',
    };
  }
  if (!options?.skipDecide) {
    const decision = deps.assistance.decide(req);
    if (decision.decision !== 'approved') {
      return { status: 'paused', reason: decision.reason };
    }
  }
  // Atomic persisted attempt reservation: schedule, per-ID lease, and
  // retry consumption in one locked transaction, so concurrent
  // distinct requests cannot consume one due slot twice.
  const claim = deps.assistance.claimDispatchAttempt(req.id, req.destination);
  if (claim.status !== 'leased') {
    const reason =
      claim.status === 'in-flight'
        ? 'dispatch already in progress for this handoff'
        : claim.status === 'ambiguous'
          ? 'ambiguous dispatch requires reconciliation before retry'
          : claim.status === 'fallback-required'
            ? 'retry window exhausted; dispatch to a policy-approved fallback destination'
            : 'reviewer retry not yet due for this destination';
    return { status: 'paused', reason };
  }
  const leaseId = claim.leaseId;
  let sending = false;
  let provenUnsent = false;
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
    // Final gate before external I/O: a drain created after the
    // claim must still stop the provider call.
    if (deps.assistance.isDrainBlocked()) {
      // A drain created after the claim still stops the provider call:
      // release the reservation and report a clean pause.
      deps.assistance.releaseDispatch(req.id, leaseId);
      deps.assistance.clearDispatchCall(req.id);
      return { status: 'paused', reason: 'host drain in progress' };
    }
    deps.assistance.markDispatchSending(req.id, leaseId);
    sending = true;
    let result: string;
    try {
      result = await deps.provider(manifest);
    } catch (e) {
      // A provider error flagged preDisclosure proves the manifest was
      // never sent: the lease may be released and the attempt retried
      // when due. Any other failure is ambiguous — the provider may
      // have accepted it — so the lease is kept and only trusted
      // reconciliation (releaseAmbiguousDispatch) can clear it.
      provenUnsent = !!(e as Error & { preDisclosure?: boolean }).preDisclosure;
      if (!provenUnsent) {
        // The call has settled without a proven outcome: persist the
        // settled-ambiguous stage so retries report 'ambiguous'
        // (not in-flight / not-due) until trusted reconciliation.
        deps.assistance.markDispatchAmbiguous(req.id, leaseId);
      }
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
    // Release when 'sending' was never persisted, the dispatch
    // completed, or the provider failure was proven unsent. After
    // 'sending', any other failure is ambiguous: keep the lease so
    // retries pause instead of disclosing twice.
    if (!sending || completed || provenUnsent) {
      deps.assistance.releaseDispatch(req.id, leaseId);
    }
    // Settle the lifecycle-store accounting last: a completed or
    // released claim is no longer an in-flight external call. An
    // ambiguous claim keeps its lease, so its accounting stays.
    if (!sending || completed || provenUnsent) {
      deps.assistance.clearDispatchCall(req.id);
    }
  }
}
