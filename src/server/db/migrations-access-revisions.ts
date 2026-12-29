import type { Migration } from './migrations.js';

/** M2 S1/S2: per-record revision counters + review revision binding.
 *  Every upsert of an access_policies row increments its revision, so
 *  an expansion review can be bound to the exact authoritative policy
 *  state that was reviewed. */
export const accessRevisionsMigration: Migration = {
  version: 81,
  name: 'access_policy_revisions',
  sql: [
    `ALTER TABLE access_policies ADD COLUMN revision INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE access_expansion_events ADD COLUMN policy_revision TEXT`,
    `UPDATE app_meta SET value = '81' WHERE key = 'schema_version'`,
  ],
};
