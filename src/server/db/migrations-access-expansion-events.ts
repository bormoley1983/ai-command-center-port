import type { Migration } from './migrations.js';

/** M2 S1/S2: expansion-review event log. Reviews are bound to the
 *  exact policy JSON and can be revoked; the LATEST event for a
 *  (run, policy) pair decides whether the expansion is currently
 *  reviewed — a stale review never survives withdrawal. */
export const accessExpansionEventsMigration: Migration = {
  version: 80,
  name: 'access_expansion_events',
  sql: [
    `CREATE TABLE IF NOT EXISTS access_expansion_events (
       id INTEGER PRIMARY KEY,
       run_id INTEGER NOT NULL,
       policy_json TEXT NOT NULL,
       kind TEXT NOT NULL CHECK (kind IN ('review','revoke')),
       actor TEXT NOT NULL,
       recorded_at TEXT NOT NULL
     )`,
    `CREATE INDEX IF NOT EXISTS idx_access_expansion_events_run_policy ON access_expansion_events (run_id, policy_json, id)`,
    `UPDATE app_meta SET value = '80' WHERE key = 'schema_version'`,
  ],
};
