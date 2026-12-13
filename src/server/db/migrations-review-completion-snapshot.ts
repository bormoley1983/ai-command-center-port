/**
 * Review completion run snapshot (version 24) — F5-3 slice-3 review round 5
 * (finding J1): the ORIGINAL run snapshot produced by the review transition,
 * persisted IN the review's completion transaction (atomically with the
 * review + run transition).
 *
 * The completed dispatch response carries the run snapshot produced by the
 * review transition (state + stateVersion at review time). The route's
 * outcome receipt is best-effort (written after dispatch); if THAT write
 * fails, the recovery must still return the review-time snapshot — never
 * the run's current row (which a later operator acceptance would have
 * moved on). This table is the durable, transactional source for the
 * review-time run snapshot: a committed review ALWAYS has its snapshot, and
 * a snapshot persistence failure rolls the review commit back with it.
 *
 * Immutable once applied, like every migration: a change here means a
 * NEW version, never an edit (the runner enforces this by checksum).
 */
import type { Migration } from './migrations.js';

export const reviewCompletionSnapshotMigration: Migration = {
  version: 24,
  name: 'review-completion-snapshot',
  sql: [
    `
    CREATE TABLE review_completion_snapshots (
      invocation_id TEXT PRIMARY KEY,
      run_snapshot_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
    `,
    `
    UPDATE app_meta SET value = '24' WHERE key = 'schema_version'
    `,
  ],
};
