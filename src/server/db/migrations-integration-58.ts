import type { Migration } from './migrations.js';

/** Bind the approved plan revision and exact required candidate set to
 *  the frozen aggregate so acceptance and apply can revalidate against
 *  live registrations; persist the exact adverse-evidence
 *  acknowledgements an override relied on. */
export const integrationMigration58: Migration = {
  version: 58,
  name: 'integration_aggregate_plan_binding',
  sql: [
    `ALTER TABLE integration_aggregates ADD COLUMN plan_revision INTEGER`,
    `ALTER TABLE integration_aggregates ADD COLUMN required_set_json TEXT`,
    `ALTER TABLE integration_overrides ADD COLUMN acknowledged_json TEXT`,
    `UPDATE app_meta SET value = '58' WHERE key = 'schema_version'`,
  ],
};
