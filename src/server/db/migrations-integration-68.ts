import type { Migration } from './migrations.js';

/** Server-side F5 dispatch issuance: the only writer that creates a
 *  dispatch record. Minting receipts requires an issuance row, so a
 *  caller cannot fabricate dispatch provenance by hand. */
export const integrationMigration68: Migration = {
  version: 68,
  name: 'integration_dispatch_issue',
  sql: [
    `CREATE TABLE IF NOT EXISTS integration_dispatch_issue (
       dispatch_id TEXT PRIMARY KEY,
       actor TEXT NOT NULL,
       issued_at TEXT NOT NULL
     )`,
    `UPDATE app_meta SET value = '68' WHERE key = 'schema_version'`,
  ],
};
