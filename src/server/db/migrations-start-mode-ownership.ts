/**
 * Start-mode ownership migration (version 71) — P02 launch fencing.
 *
 * Additive only: `planning_intents.generation` fences every claim's
 * completion/release so a slow or crashed owner can never complete or
 * release a successor's claim, and `planning_intents.sent_at` records
 * the send boundary — an intent marked sent is held for reconciliation
 * instead of being reclaimed and sent a second time.
 */
import type { Migration } from './migrations.js';

export const startModeOwnershipMigration: Migration = {
  version: 71,
  name: 'start-mode-ownership',
  sql: [
    `ALTER TABLE planning_intents ADD COLUMN sent_at TEXT`,
    `ALTER TABLE planning_intents ADD COLUMN generation INTEGER NOT NULL DEFAULT 0`,
    `UPDATE app_meta SET value = '71' WHERE key = 'schema_version'`,
  ],
};
