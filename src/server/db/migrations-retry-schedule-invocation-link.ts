/**
 * Retry-schedule invocation link (version 25) — F5-3 round-1 review
 * remediation (finding K2, request 83fdd5e4).
 *
 * K2: the recovery checkpoint did not reconcile the EXACT retry invocation.
 * The schedule stored only `failed_invocation_id` — the PRECEDING failed
 * attempt — so the checkpoint labelled the run's CURRENT non-terminal
 * invocation as the retry. A different manual invocation on the same run
 * could be misattributed to a stranded schedule, and a retry that had
 * already committed a terminal provider failure before the settlement
 * failure was missed entirely ("no invocation was claimed").
 *
 * This migration adds `retry_invocation_id`: the link from a retry schedule
 * row to the NEW reviewer invocation the scheduler claimed for THAT retry
 * attempt. It is persisted atomically with the invocation claim, so recovery
 * can identify the exact retry invocation for both terminal evidence and
 * unresolved barrier ownership — never a different invocation on the run.
 *
 * Nullable, with NO FK constraint (the same convention as
 * `failed_invocation_id` / v15 / v10 / v11 / v14): the application layer
 * owns the link. Legacy rows (scheduled before this version) keep NULL —
 * recovery treats a missing link as ambiguous evidence and records it
 * conservatively rather than guessing.
 *
 * Immutable once applied, like every migration: a change here means a
 * NEW version, never an edit (the runner enforces this by checksum).
 */
import type { Migration } from './migrations.js';

export const retryScheduleInvocationLinkMigration: Migration = {
  version: 25,
  name: 'retry-schedule-invocation-link',
  sql: [
    `
    ALTER TABLE reviewer_retry_schedule ADD COLUMN retry_invocation_id TEXT
    `,
    `
    UPDATE app_meta SET value = '25' WHERE key = 'schema_version'
    `,
  ],
};
