/**
 * Worker-step reservation migration (version 73) — P03 attempt-3.
 * Additive only: a durable, version-bound reservation recorded at
 * release time (inside doRelease) so worker endpoints can validate
 * the release, approved plan revision and dispatch generation from
 * server state instead of trusting client-selected ledger keys.
 */
import type { Migration } from './migrations.js';

export const workerStepReservationsMigration: Migration = {
  version: 73,
  name: 'worker-step-reservations',
  sql: [
    `CREATE TABLE worker_step_reservations (
      id INTEGER PRIMARY KEY,
      run_id INTEGER NOT NULL REFERENCES runs(id),
      release_id INTEGER NOT NULL REFERENCES execution_releases(id),
      plan_revision INTEGER NOT NULL,
      state TEXT NOT NULL DEFAULT 'reserved',
      created_at TEXT NOT NULL
    )`,
    `CREATE UNIQUE INDEX idx_worker_step_reservations_release ON worker_step_reservations (release_id)`,
    `UPDATE app_meta SET value = '73' WHERE key = 'schema_version'`,
  ],
};
