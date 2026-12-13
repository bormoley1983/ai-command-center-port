/**
 * Retry-schedule window start (version 21) — F5-3 slice-3 review F4:
 * the ADR 0008 retry window ("retries at 5, 15 and 30 seconds AFTER THE
 * FIRST FAILURE, then fallback at 60 seconds") is an ABSOLUTE window —
 * the integrated chain previously interpreted the delays as successive
 * gaps from each failure (instant failures scheduled +5/+20/+50s instead
 * of +5/+15/+30s).
 *
 * The schedule now persists the episode's retry-window anchor — the
 * FIRST failure time of the outage chain (`window_start_at`, epoch ms) —
 * and every attempt's deadline is `window_start_at + the ADR offset`,
 * inherited across attempts. A LATE attempt keeps its absolute deadline
 * (the scheduler processes an already-due row on its next tick).
 *
 * The column is NOT NULL with a 0 default purely so SQLite can add it to
 * an existing table; the store ALWAYS writes an explicit anchor (every
 * schedule on this unmerged branch is created through the anchored path —
 * no pre-v21 rows exist). A 0 anchor would make a row due immediately
 * (harmless: the scheduler rechecks everything at dispatch).
 *
 * Immutable once applied, like every migration: a change here means a
 * NEW version, never an edit (the runner enforces this by checksum).
 */
import type { Migration } from './migrations.js';

export const retryScheduleWindowStartMigration: Migration = {
  version: 21,
  name: 'retry-schedule-window-start',
  sql: [
    `
    ALTER TABLE reviewer_retry_schedule ADD COLUMN window_start_at INTEGER NOT NULL DEFAULT 0
    `,
    `
    UPDATE app_meta SET value = '21' WHERE key = 'schema_version'
    `,
  ],
};
