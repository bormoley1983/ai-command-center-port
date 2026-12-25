import type { Migration } from './migrations.js';

/** Durable apply holds: a row here fences the window between the
 *  final M1-5 authority/identity revalidation and F6 mutation, so a
 *  concurrent apply for the same project cannot interleave. */
export const integrationMigration69: Migration = {
  version: 69,
  name: 'integration_apply_holds',
  sql: [
    `CREATE TABLE IF NOT EXISTS integration_apply_holds (
       operation_id TEXT PRIMARY KEY,
       project_id INTEGER NOT NULL,
       acquired_at TEXT NOT NULL
     )`,
    `UPDATE app_meta SET value = '69' WHERE key = 'schema_version'`,
  ],
};
