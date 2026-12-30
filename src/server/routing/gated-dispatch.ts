import type {
  AssistanceService,
  HandoffRequest,
  LocalReceiptVerifier,
  OutboundManifest,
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
  let manifest: OutboundManifest;
  let result: string;
  try {
    manifest = deps.assistance.buildManifest(req.id);
    result = await deps.provider(manifest);
  } catch (e) {
    return { status: 'paused', reason: (e as Error).message };
  }
  try {
    // Revalidate live consent/budget/evidence before any delivery.
    deps.assistance.revalidate(req.id, manifest.evidenceHash, req.budgetRemaining);
  } catch (e) {
    return { status: 'paused', reason: (e as Error).message };
  }
  const receiptId = await deps.deliverToLocalWorker(manifest, result);
  deps.assistance.complete(req.id, {
    localReceiptId: receiptId,
    result,
    verifyReceipt: deps.verifyReceipt,
  });
  return { status: 'dispatched', receiptId };
}
