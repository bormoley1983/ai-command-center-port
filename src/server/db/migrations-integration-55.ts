/**
 * M1-5 forward migration v55 (attempt 7). Binds evidence to execution
 * identities, records candidate identity on conflicts, and adds an
 * explicit-override ledger for acceptance with adverse evidence.
 */
import type { Migration } from './migrations.js';

export const integrationMigration55: Migration = {
  version: 55,
  name: 'integration_evidence_binding_overrides',
  sql: [
    `ALTER TABLE integration_checks ADD COLUMN execution_id TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE integration_reviews ADD COLUMN review_id TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE integration_conflicts ADD COLUMN candidate_id TEXT NOT NULL DEFAULT ''`,
    `CREATE TABLE IF NOT EXISTS integration_overrides (
       id TEXT PRIMARY KEY, aggregate_id TEXT NOT NULL, digest TEXT NOT NULL,
       by TEXT NOT NULL, reason TEXT NOT NULL, created_at TEXT NOT NULL)`,
    `UPDATE app_meta SET value = '55' WHERE key = 'schema_version'`,
  ],
};
