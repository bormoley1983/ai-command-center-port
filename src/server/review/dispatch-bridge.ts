/**
 * Review dispatch bridge (F5-3 slice-3 review round 2, finding G2): the
 * durable key -> invocation association for the review route's dispatch.
 *
 * The idempotency ledger stores a dispatch outcome only AFTER apply
 * returns; the invocation failure commits EARLIER (inside the dispatch).
 * If the ledger's result update fails — or the server stops between the
 * two commits — the key keeps its pending sentinel WITHOUT the outcome.
 * When the claim ages out and the ledger reaps it, the re-apply would
 * otherwise re-dispatch: after a fully observed provider failure the
 * invocation is terminal, so the F5-1 single-active barrier permits
 * another proposal-bearing send for the same key.
 *
 * The bridge closes that boundary: the review route passes its idempotency
 * key into the dispatch, and the F5-1 claim records the key -> invocation
 * association ATOMICALLY with the invocation row (the claim's own write
 * transaction). A re-apply after a stale-claim reap then recovers the
 * exact association, reads the committed invocation, and finishes the
 * ledger + the outage chain from the recorded outcome — never a second
 * proposal-bearing send.
 *
 * This module is STORAGE-ONLY (the association's lifecycle belongs to the
 * claim; the recovery's interpretation lives in `retry-dispatch.ts`).
 */
import type { AppDatabase } from '../db/database.js';

export interface DispatchBridgeClaim {
  idempotencyKey: string;
  runId: number;
  invocationId: string;
  /** The claim's timestamp (epoch ISO) — recorded on the row. */
  createdAt: string;
}

/**
 * Record the key -> invocation association. Called from the invocation
 * claim's OWN write transaction (atomic with the invocation row): a
 * bridge row can never exist without its invocation, and vice versa.
 * Idempotent per key (INSERT OR REPLACE — a re-claimed key re-associates).
 */
export function recordDispatchBridgeClaim(app: AppDatabase, claim: DispatchBridgeClaim): void {
  app
    .statement(
      `INSERT OR REPLACE INTO reviewer_dispatch_bridge
         (idempotency_key, run_id, invocation_id, created_at)
       VALUES (?, ?, ?, ?)`,
    )
    .run(claim.idempotencyKey, claim.runId, claim.invocationId, claim.createdAt);
}

/** The bridge association for a key (undefined when never claimed under it). */
export function getDispatchBridgeClaim(
  app: AppDatabase,
  idempotencyKey: string,
): { runId: number; invocationId: string; createdAt: string } | undefined {
  const row = app
    .statement<{ runId: number; invocationId: string; createdAt: string }>(
      `SELECT run_id AS runId, invocation_id AS invocationId, created_at AS createdAt
         FROM reviewer_dispatch_bridge WHERE idempotency_key = ?`,
    )
    .get(idempotencyKey);
  return row;
}
