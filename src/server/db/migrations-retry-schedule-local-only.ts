/**
 * Retry-schedule local-only binding (version 20) — F5-3 slice 2 part 2,
 * review round 1 (P1: automatic chaining lost the reviewed dispatch's
 * local-only constraint and could silently change destination).
 *
 * The schedule now carries the dispatch's local-only constraint so a
 * retry/fallback re-dispatch carries it through planning, dispatch and
 * completion (the F5-1 local-only gate re-applied at every retry dispatch).
 * Existing rows default to 0 (the constraint was not recorded before —
 * the pre-existing same-route retry path re-dispatched without it; the
 * P1 remediation binds the constraint from now on).
 *
 * Immutable once applied, like every migration: a change here means a
 * NEW version, never an edit (the runner enforces this by checksum).
 */
import type { Migration } from './migrations.js';

export const retryScheduleLocalOnlyMigration: Migration = {
  version: 20,
  name: 'retry-schedule-local-only',
  sql: [
    `
    ALTER TABLE reviewer_retry_schedule ADD COLUMN local_only INTEGER NOT NULL DEFAULT 0
    `,
    `
    UPDATE app_meta SET value = '20' WHERE key = 'schema_version'
    `,
  ],
};
