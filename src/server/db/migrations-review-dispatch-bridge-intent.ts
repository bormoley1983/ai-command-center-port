/**
 * Review dispatch bridge — intent + receipt (version 23) — F5-3 slice-3
 * review round 3 (finding H1 + H2): the bridge may OUTLIVE the idempotency
 * ledger row (a released/reaped claim), so it must carry the original
 * operation's identity, not just the key -> invocation association:
 *
 * - `intent_hash` + `local_only`: the ORIGINAL operation intent (the same
 *   canonical hash the ledger binds the key to, plus the local-only
 *   constraint). A re-apply after a reap recovers the ORIGINAL operation —
 *   a request with a changed intent or a different run CONFLICTS before
 *   any old outcome data is returned or work scheduled (the original
 *   local-only constraint can never be replaced by a changed request's
 *   policy, and one run's key can never retrieve another run's
 *   invocation).
 * - `outcome_json`: the immutable receipt — the ORIGINAL response,
 *   preserved at dispatch finalization (BEFORE the ledger finalizes). A
 *   stale-claim reap + re-apply recovers the exact committed result (the
 *   same fields + review identity), never a fabricated reduced object;
 *   the recovered response is marked as a replay.
 *
 * The columns are added with safe defaults purely so SQLite can extend an
 * existing table; the route ALWAYS writes the full context at claim time
 * (no pre-v23 rows exist on this unmerged branch).
 *
 * Immutable once applied, like every migration: a change here means a
 * NEW version, never an edit (the runner enforces this by checksum).
 */
import type { Migration } from './migrations.js';

export const reviewDispatchBridgeIntentMigration: Migration = {
  version: 23,
  name: 'review-dispatch-bridge-intent',
  sql: [
    `
    ALTER TABLE reviewer_dispatch_bridge ADD COLUMN intent_hash TEXT NOT NULL DEFAULT ''
    `,
    `
    ALTER TABLE reviewer_dispatch_bridge ADD COLUMN local_only INTEGER NOT NULL DEFAULT 0
    `,
    `
    ALTER TABLE reviewer_dispatch_bridge ADD COLUMN outcome_json TEXT
    `,
    `
    UPDATE app_meta SET value = '23' WHERE key = 'schema_version'
    `,
  ],
};
