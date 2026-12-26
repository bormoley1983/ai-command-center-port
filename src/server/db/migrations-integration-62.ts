import type { Migration } from './migrations.js';

/** Attempt-15: per-claim fencing token for recovery claims, so two
 *  reconcilers cannot settle the same generation. */
export const integrationMigration62: Migration = {
  version: 62,
  name: 'integration_recovery_claim_token',
  sql: [
    `ALTER TABLE integration_recovery_state ADD COLUMN claim_token TEXT`,
    `UPDATE app_meta SET value = '62' WHERE key = 'schema_version'`,
  ],
};
