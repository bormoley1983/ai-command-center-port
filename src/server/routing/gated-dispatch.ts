import type { AssistanceService, HandoffRequest } from './assistance.js';

/**
 * Production entry point for assistance handoffs: the provider is called
 * only when AssistanceService approves, and the result is returned only
 * after the local worker issues a verified receipt. Disabled or paused
 * requests make zero external calls.
 */
export interface GatedDispatchDeps {
  assistance: AssistanceService;
  provider: (req: HandoffRequest) => Promise<string>;
  deliverToLocalWorker: (req: HandoffRequest, result: string) => Promise<string>;
  verifyReceipt: (receiptId: string) => boolean;
}
export async function dispatchAssistance(
  deps: GatedDispatchDeps,
  req: HandoffRequest,
): Promise<{ status: 'dispatched'; receiptId: string } | { status: 'paused'; reason: string }> {
  const decision = deps.assistance.decide(req);
  if (decision.decision !== 'approved') {
    return { status: 'paused', reason: decision.reason };
  }
  const result = await deps.provider(req);
  const receiptId = await deps.deliverToLocalWorker(req, result);
  deps.assistance.complete(req.id, {
    localReceiptId: receiptId,
    verifyReceipt: deps.verifyReceipt,
  });
  return { status: 'dispatched', receiptId };
}
