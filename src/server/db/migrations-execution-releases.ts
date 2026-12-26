/**
 * Execution-release migration (version 72) — P03.
 * Additive only: durable approved-work releases bound to the frozen
 * plan revision and the launch mode revision at approval time.
 * Manual approvals are `held` until Proceed; YOLO approvals are
 * `pending` until a mode-revision-checked claim releases them.
 */
import type { Migration } from './migrations.js';

export const executionReleasesMigration: Migration = {
  version: 72,
  name: 'execution-releases',
  sql: [
    `CREATE TABLE execution_releases (
      id INTEGER PRIMARY KEY,
      run_id INTEGER NOT NULL REFERENCES runs(id),
      plan_revision INTEGER NOT NULL,
      decision_id TEXT,
      mode TEXT NOT NULL,
      mode_revision INTEGER NOT NULL,
      state TEXT NOT NULL DEFAULT 'held',
      generation INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      released_at TEXT
    )`,
    `CREATE INDEX idx_execution_releases_run ON execution_releases (run_id)`,
    `UPDATE app_meta SET value = '72' WHERE key = 'schema_version'`,
  ],
};
