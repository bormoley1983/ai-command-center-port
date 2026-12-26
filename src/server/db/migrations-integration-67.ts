import type { Migration } from './migrations.js';

/** Link an accepted aggregate to the authenticated run_decisions row
 *  created inside acceptAggregate, so the F6 bridge binds to a real
 *  user-authorized decision instead of minting its own. */
export const integrationMigration67: Migration = {
  version: 67,
  name: 'integration_aggregate_decision_link',
  sql: [
    `ALTER TABLE integration_aggregates ADD COLUMN decision_id TEXT`,
    `UPDATE app_meta SET value = '67' WHERE key = 'schema_version'`,
  ],
};
