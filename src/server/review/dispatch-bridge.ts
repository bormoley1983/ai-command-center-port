/**
 * Review dispatch bridge (F5-3 slice-3 review round 2 finding G2 + round 3
 * findings H1/H2): the durable key -> invocation association + the
 * ORIGINAL operation intent + the immutable outcome receipt for the review
 * route's dispatch.
 *
 * The idempotency ledger stores a dispatch outcome only AFTER apply
 * returns; the invocation failure commits EARLIER (inside the dispatch).
 * If the ledger's result update fails — or the server stops between the
 * two commits — the key keeps its pending sentinel WITHOUT the outcome,
 * and when the claim ages out the ledger reaps it (G2). Worse: the ledger
 * row can be RELEASED while the bridge SURVIVES, so the bridge may
 * outlive the ledger entirely — it must then carry the original operation's
 * identity (H1: intent hash + run + local-only) so a re-apply recovers the
 * ORIGINAL operation (a changed request CONFLICTS before any old outcome
 * data is returned or work scheduled), and the ORIGINAL response (H2: the
 * immutable receipt — the exact committed result, never a fabricated
 * reduced object).
 *
 * The association + intent are recorded ATOMICALLY with the F5-1 claim
 * (the claim's own write transaction); the receipt is written at dispatch
 * finalization (BEFORE the ledger finalizes). An existing association is
 * NEVER replaced by an UNRELATED claim (a different run or intent — the
 * typed bridge conflict).
 *
 * This module is STORAGE-ONLY (the claim lifecycle belongs to the claim;
 * the recovery's interpretation lives in `retry-dispatch.ts`).
 */
import type { AppDatabase } from '../db/database.js';
import { dispatchBridgeConflictError } from './errors.js';

/**
 * The ORIGINAL operation's bridge context — persisted with the claim so
 * the bridge can outlive the ledger row without losing the operation's
 * identity (H1).
 */
export interface DispatchBridgeContext {
  idempotencyKey: string;
  /** The canonical intent hash of the ORIGINAL operation (the ledger's intent). */
  intentHash: string;
  /** The ORIGINAL operation's local-only constraint (stage 2 binds it). */
  localOnly: boolean;
}

export interface DispatchBridgeClaim extends DispatchBridgeContext {
  runId: number;
  invocationId: string;
  /** The claim's timestamp (epoch ISO) — recorded on the row. */
  createdAt: string;
}

export interface DispatchBridgeRecord extends DispatchBridgeContext {
  runId: number;
  invocationId: string;
  /** The immutable receipt — the ORIGINAL response (null until finalization wrote it). */
  outcomeJson: string | null;
  createdAt: string;
}

/**
 * Record the key -> invocation association + the original intent. Called
 * from the invocation claim's OWN write transaction (atomic with the
 * invocation row): a bridge row can never exist without its invocation,
 * and vice versa.
 *
 * I2 (slice-3 review round 4): an existing bridge key is NEVER rebound —
 * a matching intent identifies the SAME logical operation and must not
 * authorize a new invocation. If the key is already bound (a concurrent
 * same-key completion won the race), the claim REFUSES (typed bridge
 * conflict); the first association + its receipt are preserved, and the
 * route routes the refusal to existing-outcome recovery (or the
 * in-progress result) — never a second invocation / proposal send.
 */
export function recordDispatchBridgeClaim(app: AppDatabase, claim: DispatchBridgeClaim): void {
  const existing = app
    .statement<{ invocationId: string }>(
      'SELECT invocation_id AS invocationId FROM reviewer_dispatch_bridge WHERE idempotency_key = ?',
    )
    .get(claim.idempotencyKey);
  if (existing !== undefined) {
    throw dispatchBridgeConflictError(
      `the dispatch bridge for idempotency key ${claim.idempotencyKey} is already bound to invocation ${existing.invocationId} — a matching intent identifies the same logical operation and never authorizes a new invocation; the first association and receipt are preserved`,
    );
  }
  app
    .statement(
      `INSERT INTO reviewer_dispatch_bridge
         (idempotency_key, run_id, invocation_id, intent_hash, local_only, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(
      claim.idempotencyKey,
      claim.runId,
      claim.invocationId,
      claim.intentHash,
      claim.localOnly ? 1 : 0,
      claim.createdAt,
    );
}

/**
 * Record the immutable receipt — the ORIGINAL response, preserved at
 * dispatch finalization. I2: the write is SCOPED to the bound invocation
 * (the row this request's own claim wrote) and an existing receipt is
 * IMMUTABLE (never overwritten).
 */
export function recordDispatchBridgeOutcome(
  app: AppDatabase,
  idempotencyKey: string,
  invocationId: string,
  outcomeJson: string,
): void {
  app
    .statement(
      `UPDATE reviewer_dispatch_bridge SET outcome_json = ?
        WHERE idempotency_key = ? AND invocation_id = ? AND outcome_json IS NULL`,
    )
    .run(outcomeJson, idempotencyKey, invocationId);
}

/** The bridge association for a key (undefined when never claimed under it). */
export function getDispatchBridgeClaim(
  app: AppDatabase,
  idempotencyKey: string,
): DispatchBridgeRecord | undefined {
  const row = app
    .statement<{
      runId: number;
      invocationId: string;
      intentHash: string;
      localOnly: number;
      outcomeJson: string | null;
      createdAt: string;
    }>(
      `SELECT run_id AS runId, invocation_id AS invocationId, intent_hash AS intentHash,
              local_only AS localOnly, outcome_json AS outcomeJson, created_at AS createdAt
         FROM reviewer_dispatch_bridge WHERE idempotency_key = ?`,
    )
    .get(idempotencyKey);
  if (row === undefined) {
    return undefined;
  }
  return {
    idempotencyKey,
    runId: row.runId,
    invocationId: row.invocationId,
    intentHash: row.intentHash,
    localOnly: row.localOnly === 1,
    outcomeJson: row.outcomeJson,
    createdAt: row.createdAt,
  };
}
