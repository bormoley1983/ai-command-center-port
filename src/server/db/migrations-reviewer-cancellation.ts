/**
 * Reviewer-cancellation migration (version 16) — F5-1 review round 2
 * (REVIEW_FAILED request 0075b427, P1-B: the durable single-flight
 * cancellation barrier).
 *
 * The single-active enforcement index (v15) covered only `status =
 * 'dispatched'`. Cancelling an invocation whose external provider call is
 * still outstanding must NOT release the single-active slot until the call
 * settles: a replacement dispatch could otherwise transmit a second
 * reviewer call while the first external call may still be active. This
 * migration replaces the index so it covers EVERY non-terminal status —
 * `dispatched` (the flow owns the claim) and `cancelling` (the operator
 * requested cancellation; the in-flight call must settle before the slot
 * frees). This fulfils the v15 CONSTRAINT verbatim: a status added beyond
 * the original vocabulary MUST extend/replace the index — applied
 * migrations are immutable (runner checksums), so the extension is a NEW
 * version, never an edit.
 *
 * Lifecycle (invocations.ts): dispatched --requestReviewerCancellation-->
 * cancelling --(the in-flight call settles, or a restart-orphan cancel
 * confirms it)--> cancelled (terminal). A terminal invocation is final;
 * the barrier releases exactly when the external call can no longer be
 * active.
 */
import type { Migration } from './migrations.js';

export const reviewerCancellationMigration: Migration = {
  version: 16,
  name: 'reviewer-cancellation',
  sql: [
    `
    DROP INDEX uq_reviewer_invocation_active
    `,
    `
    CREATE UNIQUE INDEX uq_reviewer_invocation_active
      ON reviewer_invocations (run_id) WHERE status IN ('dispatched', 'cancelling')
    `,
    `
    UPDATE app_meta SET value = '16' WHERE key = 'schema_version'
    `,
  ],
};
