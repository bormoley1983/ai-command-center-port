/**
 * Start-mode migration (version 70) — P02 Manual/YOLO launch.
 *
 * Additive only: launch-mode columns on `projects` (default `manual`,
 * revision 1 — existing projects migrate to Manual), queue placement on
 * `cards`, and the durable launch/planning-intent tables. The launch
 * transaction (see src/server/launch/store.ts) writes the card, draft run,
 * frozen request, event and planning intent together; `task_launches` is
 * the stable receipt, `planning_intents` the durable claimable request.
 */
import type { Migration } from './migrations.js';

export const startModeMigration: Migration = {
  version: 70,
  name: 'start-mode',
  sql: [
    `ALTER TABLE projects ADD COLUMN launch_mode TEXT NOT NULL DEFAULT 'manual'`,
    `ALTER TABLE projects ADD COLUMN launch_mode_revision INTEGER NOT NULL DEFAULT 1`,
    `ALTER TABLE cards ADD COLUMN in_queue INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE cards ADD COLUMN queue_order INTEGER`,
    `
    CREATE TABLE task_launches (
      id INTEGER PRIMARY KEY,
      receipt_id TEXT NOT NULL UNIQUE,
      idempotency_key TEXT NOT NULL,
      project_id INTEGER NOT NULL REFERENCES projects(id),
      card_id INTEGER NOT NULL REFERENCES cards(id),
      run_id INTEGER NOT NULL REFERENCES runs(id),
      goal TEXT NOT NULL,
      mode TEXT NOT NULL,
      mode_revision INTEGER NOT NULL,
      settings_summary_json TEXT NOT NULL,
      frozen_request_json TEXT NOT NULL,
      placement_only INTEGER NOT NULL,
      created_at TEXT NOT NULL
    )
    `,
    `CREATE INDEX idx_task_launches_card ON task_launches (card_id)`,
    `
    CREATE TABLE planning_intents (
      id INTEGER PRIMARY KEY,
      task_launch_id INTEGER NOT NULL REFERENCES task_launches(id),
      run_id INTEGER NOT NULL REFERENCES runs(id),
      mode TEXT NOT NULL,
      mode_revision INTEGER NOT NULL,
      state TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL,
      claimed_at TEXT,
      dispatched_at TEXT
    )
    `,
    `CREATE INDEX idx_planning_intents_run ON planning_intents (run_id)`,
    `CREATE INDEX idx_planning_intents_state ON planning_intents (state)`,
    `UPDATE app_meta SET value = '70' WHERE key = 'schema_version'`,
  ],
};
