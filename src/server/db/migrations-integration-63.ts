import type { Migration } from './migrations.js';

/** Bind the plan-approval generation captured at freeze to the
 *  aggregate, and persist F5 dispatch receipt records that evidence
 *  receipts are validated against. */
export const integrationMigration63: Migration = {
  version: 63,
  name: 'integration_approval_generation_and_dispatch_receipts',
  sql: [
    `ALTER TABLE integration_aggregates ADD COLUMN approval_generation INTEGER`,
    `CREATE TABLE IF NOT EXISTS integration_dispatch_receipts (
       dispatch_id TEXT PRIMARY KEY, aggregate_id TEXT NOT NULL,
       namespace TEXT NOT NULL, key TEXT NOT NULL, digest TEXT NOT NULL,
       epoch INTEGER NOT NULL, actor TEXT, payload_hash TEXT NOT NULL,
       created_at TEXT NOT NULL)`,
    `UPDATE app_meta SET value = '63' WHERE key = 'schema_version'`,
  ],
};
