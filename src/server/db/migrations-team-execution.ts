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
  sql: [`UPDATE app_meta SET value = '48' WHERE key = 'schema_version'`],
};

/**
 * Forward upgrade for development databases whose team_attempts
 * table predates the bound approved scopes (attempt-1 v38 and
 * attempt-2 v47). Adds `granted_operations`/`granted_paths` only
 * when absent. Attempts recorded before the columns existed have
 * no bound approval scope, so they are safely cancelled rather
 * than trusted. Current databases are a no-op.
 */
export const teamExecutionUpgradeMigration: Migration = {
  version: 49,
  name: 'team_execution_upgrade',
  sql: [`UPDATE app_meta SET value = '49' WHERE key = 'schema_version'`],
  up: (app) => {
    const columns = app
      .statement<{ name: string }>('PRAGMA table_info(team_attempts)')
      .all()
      .map((r) => r.name);
    if (columns.includes('granted_operations') && columns.includes('granted_paths')) {
      return;
    }
    if (!columns.includes('granted_operations')) {
      app.db.exec(
        "ALTER TABLE team_attempts ADD COLUMN granted_operations TEXT NOT NULL DEFAULT '[]'",
      );
    }
    if (!columns.includes('granted_paths')) {
      app.db.exec("ALTER TABLE team_attempts ADD COLUMN granted_paths TEXT NOT NULL DEFAULT '[]'");
    }
    app.db.exec("UPDATE team_attempts SET status = 'cancelled' WHERE status = 'active'");
  },
};

/**
 * Second forward upgrade (ADR 0003: procedural changes get a new
 * recorded version). Repairs databases already upgraded by v49
 * whose team_attempts still lacks approval_revision/authority,
 * and completes cancellation cleanup for every cancelled attempt
 * (including legacy rows cancelled by earlier versions): idle
 * children are cancelled, in-flight/uncertain children move to
 * reconciliation_required, and project holds are released only
 * when no unresolved child or held claim remains.
 */
export const teamExecutionUpgrade2Migration: Migration = {
  version: 50,
  name: 'team_execution_upgrade_2',
  sql: [`UPDATE app_meta SET value = '50' WHERE key = 'schema_version'`],
  up: (app) => {
    const columns = app
      .statement<{ name: string }>('PRAGMA table_info(team_attempts)')
      .all()
      .map((r) => r.name);
    let upgraded = false;
    for (const [name, sql] of [
      [
        'approval_revision',
        'ALTER TABLE team_attempts ADD COLUMN approval_revision INTEGER NOT NULL DEFAULT 0',
      ] as const,
      [
        'authority',
        "ALTER TABLE team_attempts ADD COLUMN authority TEXT NOT NULL DEFAULT 'unknown'",
      ] as const,
      [
        'granted_operations',
        "ALTER TABLE team_attempts ADD COLUMN granted_operations TEXT NOT NULL DEFAULT '[]'",
      ] as const,
      [
        'granted_paths',
        "ALTER TABLE team_attempts ADD COLUMN granted_paths TEXT NOT NULL DEFAULT '[]'",
      ] as const,
    ]) {
      if (!columns.includes(name)) {
        app.db.exec(sql);
        upgraded = true;
      }
    }
    if (upgraded) {
      app.db.exec("UPDATE team_attempts SET status = 'cancelled' WHERE status = 'active'");
    }
    // Cancellation cleanup for all cancelled attempts, legacy or new.
    app.db.exec(
      "UPDATE team_children SET state = 'cancelled' WHERE state IN ('queued', 'waiting_for_dependency', 'waiting_for_resource', 'ready') AND team_id IN (SELECT id FROM team_attempts WHERE status = 'cancelled')",
    );
    app.db.exec(
      "UPDATE team_children SET state = 'reconciliation_required' WHERE state IN ('starting', 'running', 'awaiting_decision') AND team_id IN (SELECT id FROM team_attempts WHERE status = 'cancelled')",
    );
    app.db.exec(`DELETE FROM team_project_holds WHERE team_id IN (
        SELECT id FROM team_attempts WHERE status = 'cancelled'
          AND NOT EXISTS (SELECT 1 FROM team_children c WHERE c.team_id = team_attempts.id AND c.state IN ('starting', 'running', 'awaiting_decision', 'reconciliation_required'))
          AND NOT EXISTS (SELECT 1 FROM team_path_claims cl WHERE cl.team_id = team_attempts.id AND cl.state = 'held'))`);
  },
};

/**
 * Third forward upgrade (ADR 0003: procedural changes get a new
 * recorded version — v50's hook was edited in place in attempt 7
 * to treat `ready` as idle, but its checksum is SQL-only, so
 * databases already upgraded by attempt 6 skipped the change).
 * Cancels `ready` children of cancelled attempts only; active
 * teams and uncertain (starting/running/awaiting_decision/
 * reconciliation_required) children and their holds are untouched.
 */
export const teamExecutionUpgrade3Migration: Migration = {
  version: 51,
  name: 'team_execution_upgrade_3',
  sql: [`UPDATE app_meta SET value = '51' WHERE key = 'schema_version'`],
  up: (app) => {
    app.db.exec(
      "UPDATE team_children SET state = 'cancelled' WHERE state = 'ready' AND team_id IN (SELECT id FROM team_attempts WHERE status = 'cancelled')",
    );
  },
};
