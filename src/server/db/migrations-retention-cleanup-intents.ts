/**
 * Durable retention cleanup intents (version 29) — F5-5 slice 4 (queue:
 * "Commit scoped deletion and record pending cleanup durably"; contract:
 * ADR 0010 §6/§7c — "durable cleanup intent must survive a partial
 * failure", written in the SAME transaction as the state change).
 *
 * One row per committed scoped deletion: the confirmed token (the exact
 * evidence the user approved), the canonical scope at commit time, the
 * deleted-record counts (the deletion's effects), and the cleanup status
 * for the file-artifact sweeper (slice 5): 'pending' until the shared
 * content objects are reconciled, then 'completed' (or 'failed' with the
 * last error after bounded retries).
 *
 * The row is written INSIDE the deletion transaction — if the process
 * dies after the commit, the intent survives (that is the point); if the
 * transaction fails, nothing is recorded (atomic).
 *
 * Immutable once applied, like every migration.
 */
import type { Migration } from './migrations.js';

export const retentionCleanupIntentsMigration: Migration = {
  version: 29,
  name: 'retention-cleanup-intents',
  sql: [
    `
    CREATE TABLE retention_cleanup_intents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER NOT NULL REFERENCES projects(id),
      token TEXT NOT NULL,
      scope_json TEXT NOT NULL,
      deleted_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'completed', 'failed')),
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
    `,
    `
    CREATE INDEX idx_retention_cleanup_intents_project
      ON retention_cleanup_intents (project_id, status)
    `,
    `
    UPDATE app_meta SET value = '29' WHERE key = 'schema_version'
    `,
  ],
};
