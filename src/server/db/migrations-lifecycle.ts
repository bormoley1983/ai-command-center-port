import type { Migration } from './migrations.js';

/** D6c host lifecycle (version 103): durable drain requests, viewer
 *  detach records and last-safe-screen state. Additive only. */
export const lifecycleMigration: Migration = {
  version: 103,
  name: 'host_lifecycle',
  sql: [
    `CREATE TABLE IF NOT EXISTS host_drain_requests (
       id INTEGER PRIMARY KEY,
       requested_by TEXT NOT NULL,
       reason TEXT NOT NULL,
       status TEXT NOT NULL CHECK (status IN ('draining','uncertain','reconciled','confirmed')),
       proof_deadline TEXT NOT NULL,
       active_work_json TEXT NOT NULL,
       recovery_instructions TEXT NOT NULL,
       created_at TEXT NOT NULL,
       resolved_at TEXT
     )`,
    `CREATE TABLE IF NOT EXISTS host_viewer_detaches (
       id INTEGER PRIMARY KEY,
       username TEXT NOT NULL,
       created_at TEXT NOT NULL
     )`,
    `CREATE TABLE IF NOT EXISTS host_last_safe_screen (
       username TEXT PRIMARY KEY,
       screen TEXT NOT NULL,
       updated_at TEXT NOT NULL
     )`,
    `UPDATE app_meta SET value = '103' WHERE key = 'schema_version'`,
  ],
};

/** D6c drain gate release (version 104): allow the 'released' status
 *  recorded by releaseDrainGate after a confirmed shutdown. Rebuilds
 *  the table so the CHECK constraint accepts the new status. */
export const drainReleaseMigration: Migration = {
  version: 104,
  name: 'host_drain_released_status',
  sql: [
    `CREATE TABLE host_drain_requests_new (
       id INTEGER PRIMARY KEY,
       requested_by TEXT NOT NULL,
       reason TEXT NOT NULL,
       status TEXT NOT NULL CHECK (status IN ('draining','uncertain','reconciled','confirmed','released')),
       proof_deadline TEXT NOT NULL,
       active_work_json TEXT NOT NULL,
       recovery_instructions TEXT NOT NULL,
       created_at TEXT NOT NULL,
       resolved_at TEXT
     )`,
    `INSERT INTO host_drain_requests_new SELECT id, requested_by, reason, status, proof_deadline, active_work_json, recovery_instructions, created_at, resolved_at FROM host_drain_requests`,
    `DROP TABLE host_drain_requests`,
    `ALTER TABLE host_drain_requests_new RENAME TO host_drain_requests`,
    `UPDATE app_meta SET value = '104' WHERE key = 'schema_version'`,
  ],
};

/** D6c drain restart proof (version 105): record the host boot id that
 *  confirmed a shutdown, so the claim gate can only be released by a
 *  restarted instance; and account for in-flight assistance dispatch
 *  calls so confirmation cannot race an external provider call.
 *  Additive only. */
export const drainRestartProofMigration: Migration = {
  version: 105,
  name: 'host_drain_restart_proof',
  sql: [
    `ALTER TABLE host_drain_requests ADD COLUMN confirmed_boot_id TEXT`,
    `CREATE TABLE IF NOT EXISTS host_assistance_calls (
       call_key TEXT PRIMARY KEY,
       destination TEXT NOT NULL,
       created_at TEXT NOT NULL
     )`,
    `UPDATE app_meta SET value = '105' WHERE key = 'schema_version'`,
  ],
};
