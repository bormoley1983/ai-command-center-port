/**
 * M1-5 forward migration v54 (attempt 6). Completion markers on
 * checkpoints (required set, base identity, consumed resolution IDs),
 * evidence epochs on aggregates/checks/reviews so a preimage mismatch
 * retires prior verification/review authority, and a durable apply
 * operations ledger so only the phase-1 owner of an apply key may
 * perform filesystem effects.
 */
import type { Migration } from './migrations.js';

export const integrationMigration54: Migration = {
  version: 54,
  name: 'integration_apply_ops_completion_epochs',
  sql: [
    `ALTER TABLE integration_checkpoints ADD COLUMN complete INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE integration_checkpoints ADD COLUMN required_json TEXT NOT NULL DEFAULT '[]'`,
    `ALTER TABLE integration_checkpoints ADD COLUMN base_digest TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE integration_checkpoints ADD COLUMN consumed_json TEXT NOT NULL DEFAULT '[]'`,
    `ALTER TABLE integration_aggregates ADD COLUMN evidence_epoch INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE integration_checks ADD COLUMN epoch INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE integration_reviews ADD COLUMN epoch INTEGER NOT NULL DEFAULT 0`,
    `CREATE TABLE IF NOT EXISTS integration_apply_operations (
       key TEXT PRIMARY KEY, aggregate_id TEXT NOT NULL, session_id TEXT NOT NULL,
       expected_revision TEXT NOT NULL, expected_digest TEXT NOT NULL,
       state TEXT NOT NULL, created_at TEXT NOT NULL, finished_at TEXT)`,
    `UPDATE app_meta SET value = '54' WHERE key = 'schema_version'`,
  ],
};
