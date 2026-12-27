/**
 * Worker-step claim binding (version 74) — P03 attempt-7, finding 4.
 * Additive only: a reservation now binds the dispatch generation
 * (release mode revision) and the workspace root that were current
 * when the claim was acquired, so validateWorkerStepReservation can
 * recheck authority at dispatch instead of trusting the release row.
 */
import type { Migration } from './migrations.js';

export const workerStepClaimMigration: Migration = {
  version: 74,
  name: 'worker-step-claim-binding',
  sql: [
    `ALTER TABLE worker_step_reservations ADD COLUMN mode_revision INTEGER`,
    `ALTER TABLE worker_step_reservations ADD COLUMN workspace_root TEXT`,
    `UPDATE worker_step_reservations
       SET mode_revision = (SELECT mode_revision FROM execution_releases WHERE id = worker_step_reservations.release_id),
           workspace_root = (SELECT p.root_path FROM runs r JOIN projects p ON p.id = r.project_id WHERE r.id = worker_step_reservations.run_id)`,
    `UPDATE app_meta SET value = '74' WHERE key = 'schema_version'`,
  ],
};
