/**
 * M1-5 forward migration v53 (attempt 5). Adds the tables/columns the
 * attempt-4 commit folded into v52 in place, which broke checksum
 * verification for databases initialized by the prior reviewed commit
 * (b278091). Preserves the prior v52 exactly; databases at the folded
 * attempt-4 shape are accepted via v52 predecessorSql and upgrade
 * cleanly here (input_digest is added only when absent).
 */
import type { Migration } from './migrations.js';

export const integrationMigration53: Migration = {
  version: 53,
  name: 'integration_intents_context_digest',
  // The attempt-5 SQL (commit 6075c6c) included an unconditional
  // ADD COLUMN; databases that applied it keep that checksum. It is a
  // verified superset of this migration (same tables, plus the column
  // this up() adds conditionally), so it is accepted as a predecessor.
  predecessorSql: [
    [
      `ALTER TABLE integration_processed ADD COLUMN input_digest TEXT NOT NULL DEFAULT ''`,
      `CREATE TABLE IF NOT EXISTS integration_intents (
       namespace TEXT NOT NULL, key TEXT NOT NULL, aggregate_id TEXT NOT NULL,
       expected_revision TEXT NOT NULL, expected_digest TEXT NOT NULL,
       created_at TEXT NOT NULL, PRIMARY KEY (namespace, key))`,
      `CREATE TABLE IF NOT EXISTS integration_team_context (
       team_id INTEGER PRIMARY KEY, session_id TEXT NOT NULL,
       base_json TEXT NOT NULL, current_json TEXT NOT NULL,
       parent_revision TEXT NOT NULL, plan_revision INTEGER,
       updated_at TEXT NOT NULL)`,
      `UPDATE app_meta SET value = '53' WHERE key = 'schema_version'`,
    ],
  ],
  sql: [
    `CREATE TABLE IF NOT EXISTS integration_intents (
       namespace TEXT NOT NULL, key TEXT NOT NULL, aggregate_id TEXT NOT NULL,
       expected_revision TEXT NOT NULL, expected_digest TEXT NOT NULL,
       created_at TEXT NOT NULL, PRIMARY KEY (namespace, key))`,
    `CREATE TABLE IF NOT EXISTS integration_team_context (
       team_id INTEGER PRIMARY KEY, session_id TEXT NOT NULL,
       base_json TEXT NOT NULL, current_json TEXT NOT NULL,
       parent_revision TEXT NOT NULL, plan_revision INTEGER,
       updated_at TEXT NOT NULL)`,
    `UPDATE app_meta SET value = '53' WHERE key = 'schema_version'`,
  ],
  up: (app) => {
    const columns = app
      .statement<{ name: string }>('PRAGMA table_info(integration_processed)')
      .all()
      .map((r) => r.name);
    if (!columns.includes('input_digest')) {
      app.db.exec(
        `ALTER TABLE integration_processed ADD COLUMN input_digest TEXT NOT NULL DEFAULT ''`,
      );
    }
  },
};
