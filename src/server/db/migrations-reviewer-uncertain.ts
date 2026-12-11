/**
 * Reviewer-uncertainty migration (version 17) — F5-1 review round 3
 * (REVIEW_FAILED request e06c94ae, P1: the cancellation barrier must not
 * equate LOCAL request termination with REMOTE provider termination).
 *
 * Round 2 added the non-terminal 'cancelling' status and extended the
 * single-active index to cover it. Round 3 adds the non-terminal 'uncertain'
 * status: an invocation whose LOCAL call settled (abort/timeout/network
 * failure) WITHOUT observing an HTTP response cannot prove the remote
 * provider stopped processing — the remote outcome remains uncertain, so the
 * single-active barrier must HOLD until independently supported provider
 * completion/cancellation or a documented, explicitly authorized recovery
 * decision (the abandon action). This migration extends the index predicate
 * to cover ALL non-terminal statuses — 'dispatched', 'cancelling',
 * 'uncertain' — fulfilling the v15/v16 CONSTRAINT verbatim: a status added
 * beyond the vocabulary MUST extend/replace the index (applied migrations
 * are immutable — runner checksums — so the extension is a NEW version).
 *
 * Lifecycle (invocations.ts): dispatched --requestCancellation--> cancelling
 * --(local settle WITHOUT an observed response)--> uncertain --(documented,
 * explicitly authorized recovery decision)--> abandoned (TERMINAL).
 * 'cancelling' --(a late HTTP response IS observed: independent support that
 * the remote settled)--> cancelled (TERMINAL, late result recorded but never
 * applied). Pre-transmission cancellations (nothing sent) stay terminal
 * 'cancelled'. The barrier releases exactly when remote uncertainty ends.
 */
import type { Migration } from './migrations.js';

export const reviewerUncertainMigration: Migration = {
  version: 17,
  name: 'reviewer-uncertain',
  sql: [
    `
    DROP INDEX uq_reviewer_invocation_active
    `,
    `
    CREATE UNIQUE INDEX uq_reviewer_invocation_active
      ON reviewer_invocations (run_id) WHERE status IN ('dispatched', 'cancelling', 'uncertain')
    `,
    `
    UPDATE app_meta SET value = '17' WHERE key = 'schema_version'
    `,
  ],
};
