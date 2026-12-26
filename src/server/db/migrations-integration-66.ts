import type { Migration } from './migrations.js';

/** F5 dispatch lifecycle: the authoritative record that a dispatch
 *  happened. Evidence receipts can only be minted against a dispatch
 *  that exists here, so receipt provenance is no longer caller-asserted. */
export const integrationMigration66: Migration = {
  version: 66,
  name: 'integration_dispatch_lifecycle',
  sql: [
    `CREATE TABLE IF NOT EXISTS integration_dispatch_lifecycle (
       dispatch_id TEXT NOT NULL,
       actor TEXT NOT NULL,
       event TEXT NOT NULL,
       recorded_at TEXT NOT NULL,
       PRIMARY KEY (dispatch_id, event)
     )`,
    `UPDATE app_meta SET value = '66' WHERE key = 'schema_version'`,
  ],
};
