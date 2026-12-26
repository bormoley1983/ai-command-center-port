import type { Migration } from './migrations.js';

/** Attempt-12: generation-keyed recovery claims, approved plan
 *  generations, and intent-backed evidence provenance. */
export const integrationMigration59: Migration = {
  version: 59,
  name: 'integration_plan_generation_evidence',
  sql: [
    `CREATE TABLE IF NOT EXISTS integration_plan_approvals (
      team_id INTEGER NOT NULL, plan_revision INTEGER NOT NULL,
      approved_by TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN ('active', 'revoked')),
      created_at TEXT NOT NULL, UNIQUE (team_id, plan_revision))`,
    `ALTER TABLE integration_apply_operations ADD COLUMN generation INTEGER NOT NULL DEFAULT 1`,
    `ALTER TABLE integration_apply_journal ADD COLUMN generation INTEGER NOT NULL DEFAULT 1`,
    `ALTER TABLE integration_intents ADD COLUMN override_hash TEXT`,
    `CREATE TABLE IF NOT EXISTS integration_evidence_intents (
      aggregate_id TEXT NOT NULL, namespace TEXT NOT NULL, key TEXT NOT NULL,
      digest TEXT NOT NULL, epoch INTEGER NOT NULL, actor TEXT NOT NULL, created_at TEXT NOT NULL,
      UNIQUE (aggregate_id, namespace, key))`,
    `UPDATE app_meta SET value = '59' WHERE key = 'schema_version'`,
  ],
};
