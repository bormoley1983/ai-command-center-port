import type { Migration } from './migrations.js';

/** M2 S1/S2: durable authoritative access policies. Project defaults,
 *  per-run task overrides, operator ceilings, and recorded expansion
 *  reviews live in SQLite so the preview and enforcement boundaries
 *  read the same facts after restarts. Additive only. */
export const accessPoliciesMigration: Migration = {
  version: 80,
  name: 'access_policies',
  sql: [
    `CREATE TABLE IF NOT EXISTS access_policies (
       scope TEXT NOT NULL CHECK (scope IN ('project-default','task-override','ceiling')),
       scope_id INTEGER NOT NULL,
       policy_json TEXT NOT NULL,
       updated_at TEXT NOT NULL,
       PRIMARY KEY (scope, scope_id)
     )`,
    `CREATE TABLE IF NOT EXISTS access_expansion_reviews (
       id INTEGER PRIMARY KEY,
       run_id INTEGER NOT NULL,
       policy_json TEXT NOT NULL,
       reviewer TEXT NOT NULL,
       reviewed_at TEXT NOT NULL
     )`,
    `CREATE INDEX IF NOT EXISTS idx_access_expansion_reviews_run ON access_expansion_reviews (run_id, policy_json)`,
    `UPDATE app_meta SET value = '80' WHERE key = 'schema_version'`,
  ],
};
