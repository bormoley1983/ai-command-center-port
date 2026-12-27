/**
 * Approval resume-key migration (version 75) — P03 attempt-10.
 * Additive only: binds each command approval to the originating
 * worker-resume ledger key, so a crash-recovery replay can
 * identify the exact approval this step created instead of
 * guessing among pending rows.
 */
import type { Migration } from './migrations.js';

export const approvalResumeKeyMigration: Migration = {
  version: 75,
  name: 'approval-resume-key',
  sql: [
    `ALTER TABLE command_approvals ADD COLUMN resume_step_key TEXT`,
    `DROP INDEX idx_worker_step_reservations_release`,
    `CREATE UNIQUE INDEX idx_worker_step_reservations_live_release ON worker_step_reservations (release_id) WHERE state = 'reserved'`,
    `UPDATE app_meta SET value = '75' WHERE key = 'schema_version'`,
  ],
};
