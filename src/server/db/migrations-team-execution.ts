/**
 * Team execution migration (version 38) — M1-4 durable team state.
 *
 * Team attempts, children (persisted readiness), launch claims,
 * project-wide team holds and nested path/resource claims. Child
 * readiness and launch claims are durable BEFORE any process or
 * agent side effect (the scheduler writes the claim, then starts).
 */
import type { Migration } from './migrations.js';

/**
 * The original attempt-2 v47 SQL, preserved verbatim so databases
 * that applied it are recognised as a known predecessor evolution
 * (see `predecessorSql` below) instead of checksum drift.
 */
export const teamExecutionMigrationV47OriginalSql: readonly string[] = [
  `CREATE TABLE team_attempts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER NOT NULL,
      revision INTEGER NOT NULL,
      graph_digest TEXT NOT NULL,
      approval_id TEXT NOT NULL,
      approval_revision INTEGER NOT NULL,
      authority TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      generation INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
  `CREATE UNIQUE INDEX idx_team_attempts_digest
      ON team_attempts (project_id, revision, graph_digest)`,
  `CREATE TABLE team_children (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      team_id INTEGER NOT NULL REFERENCES team_attempts(id),
      task_id TEXT NOT NULL,
      role TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'queued',
      checkpoint_revision TEXT,
      operation_id TEXT,
      launch_claimed_at TEXT,
      candidate_id TEXT,
      updated_at TEXT NOT NULL,
      UNIQUE (team_id, task_id)
    )`,
  `CREATE INDEX idx_team_children_team ON team_children (team_id, state)`,
  `CREATE TABLE team_project_holds (
      project_id INTEGER PRIMARY KEY,
      team_id INTEGER NOT NULL REFERENCES team_attempts(id),
      state TEXT NOT NULL DEFAULT 'held',
      acquired_at TEXT NOT NULL,
      released_at TEXT
    )`,
  `CREATE TABLE team_path_claims (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      team_id INTEGER NOT NULL REFERENCES team_attempts(id),
      child_id INTEGER NOT NULL REFERENCES team_children(id),
      canonical_path TEXT NOT NULL,
      kind TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'held',
      acquired_at TEXT NOT NULL,
      released_at TEXT
    )`,
  `CREATE INDEX idx_team_path_claims_team ON team_path_claims (team_id, state)`,
  `UPDATE app_meta SET value = '47' WHERE key = 'schema_version'`,
];

export const teamExecutionMigration: Migration = {
  version: 47,
  name: 'team_execution',
  sql: [
    `CREATE TABLE IF NOT EXISTS team_attempts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER NOT NULL,
      revision INTEGER NOT NULL,
      graph_digest TEXT NOT NULL,
      approval_id TEXT NOT NULL,
      approval_revision INTEGER NOT NULL,
      authority TEXT NOT NULL,
      granted_operations TEXT NOT NULL DEFAULT '[]',
      granted_paths TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'active',
      generation INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_team_attempts_digest
      ON team_attempts (project_id, revision, graph_digest)`,
    `CREATE TABLE IF NOT EXISTS team_children (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      team_id INTEGER NOT NULL REFERENCES team_attempts(id),
      task_id TEXT NOT NULL,
      role TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'queued',
      checkpoint_revision TEXT,
      operation_id TEXT,
      launch_claimed_at TEXT,
      candidate_id TEXT,
      updated_at TEXT NOT NULL,
      UNIQUE (team_id, task_id)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_team_children_team ON team_children (team_id, state)`,
    `CREATE TABLE IF NOT EXISTS team_project_holds (
      project_id INTEGER PRIMARY KEY,
      team_id INTEGER NOT NULL REFERENCES team_attempts(id),
      state TEXT NOT NULL DEFAULT 'held',
      acquired_at TEXT NOT NULL,
      released_at TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS team_path_claims (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      team_id INTEGER NOT NULL REFERENCES team_attempts(id),
      child_id INTEGER NOT NULL REFERENCES team_children(id),
      canonical_path TEXT NOT NULL,
      kind TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'held',
      acquired_at TEXT NOT NULL,
      released_at TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS idx_team_path_claims_team ON team_path_claims (team_id, state)`,
    `UPDATE app_meta SET value = '47' WHERE key = 'schema_version'`,
  ],
  predecessorSql: [teamExecutionMigrationV47OriginalSql],
};

/**
 * Upgrade path for development databases that applied the superseded
 * attempt-1 team migration (version 38) before this migration was
 * renumbered to 47: v47 is idempotent (IF NOT EXISTS) so the runner
 * completes cleanly, and this marker-only migration advances the
 * schema marker. Fresh databases pass through it as a no-op.
 */
export const teamExecutionRepairMigration: Migration = {
  version: 48,
  name: 'team_execution_repair',
  sql: [
    `UPDATE app_meta SET value = '48' WHERE key = 'schema_version'`,
  ],
};

/**
 * Forward upgrade for development databases whose team_attempts
 * table predates the current binding schema: attempt-1 v38 lacks
 * approval_revision/authority/granted_*, attempt-2 v47 lacks
 * granted_*. Adds every missing column (with inert defaults) and
 * cancels pre-existing attempts — they carry no bound approval
 * scope, so they are never trusted after an upgrade. Current
 * databases are a no-op.
 */
export const teamExecutionUpgradeMigration: Migration = {
  version: 49,
  name: 'team_execution_upgrade',
  sql: [`UPDATE app_meta SET value = '49' WHERE key = 'schema_version'`],
  up: (app) => {
    const columns = app.statement<{ name: string }>('PRAGMA table_info(team_attempts)').all().map((r) => r.name);
    const additions: Array<[string, string]> = [
      ['approval_revision', "ALTER TABLE team_attempts ADD COLUMN approval_revision INTEGER NOT NULL DEFAULT 0"],
      ['authority', "ALTER TABLE team_attempts ADD COLUMN authority TEXT NOT NULL DEFAULT 'unknown'"],
      ['granted_operations', "ALTER TABLE team_attempts ADD COLUMN granted_operations TEXT NOT NULL DEFAULT '[]'"],
      ['granted_paths', "ALTER TABLE team_attempts ADD COLUMN granted_paths TEXT NOT NULL DEFAULT '[]'"],
    ];
    let upgraded = false;
    for (const [name, sql] of additions) {
      if (!columns.includes(name)) { app.db.exec(sql); upgraded = true; }
    }
    if (upgraded) {
      app.db.exec("UPDATE team_attempts SET status = 'cancelled' WHERE status = 'active'");
    }
  },
};
