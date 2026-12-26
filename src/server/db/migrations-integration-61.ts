import type { Migration } from './migrations.js';

/** Attempt-14: persistent ownership leases (finding 1), durable
 *  evidence receipts (finding 6), plan-approval generations
 *  (finding 8), and recovery-state coverage for reclaiming
 *  operations (finding 3). */
export const integrationMigration61: Migration = {
  version: 61,
  name: 'integration_ownership_receipts',
  sql: [
    `CREATE TABLE IF NOT EXISTS integration_ownership_leases (
      owner_id TEXT PRIMARY KEY, db_path TEXT NOT NULL,
      pid INTEGER NOT NULL, heartbeat_at TEXT NOT NULL,
      released_at TEXT, created_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS integration_evidence_receipts (
      receipt_id TEXT PRIMARY KEY, aggregate_id TEXT NOT NULL,
      namespace TEXT NOT NULL, key TEXT NOT NULL, digest TEXT NOT NULL,
      epoch INTEGER NOT NULL, actor TEXT NOT NULL,
      dispatch_id TEXT, review_id TEXT, payload_hash TEXT NOT NULL,
      created_at TEXT NOT NULL, UNIQUE (aggregate_id, namespace, key))`,
    `ALTER TABLE integration_plan_approvals ADD COLUMN generation INTEGER NOT NULL DEFAULT 1`,
    `UPDATE app_meta SET value = '61' WHERE key = 'schema_version'`,
  ],
};
