/**
 * Worker-step root-identity migration (version 76) — P03 attempt-16.
 * Additive only: a reservation now binds the workspace root's
 * device/inode identity at acquisition, so inspection can refuse a
 * directory replaced at the same pathname before the first read
 * instead of observing only the replacement.
 */
import type { Migration } from './migrations.js';

export const workerStepRootIdentityMigration: Migration = {
  version: 76,
  name: 'worker-step-root-identity',
  sql: [
    `ALTER TABLE worker_step_reservations ADD COLUMN workspace_root_identity TEXT`,
    `UPDATE app_meta SET value = '76' WHERE key = 'schema_version'`,
  ],
};
