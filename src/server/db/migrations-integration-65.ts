import type { Migration } from './migrations.js';

/** Attempt-18: bind an aggregate to its authorized M0 project so the
 *  F6 bridge can enforce project ownership instead of trusting a
 *  caller-supplied projectId. */
export const integrationMigration65: Migration = {
  version: 65,
  name: 'integration_aggregate_project_binding',
  sql: [
    `ALTER TABLE integration_aggregates ADD COLUMN project_id INTEGER`,
    `UPDATE app_meta SET value = '65' WHERE key = 'schema_version'`,
  ],
};
