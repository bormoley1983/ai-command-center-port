import type { Migration } from './migrations.js';

/** M2 S5: durable runtime/capacity accounting. Additive only. */
export const capacityMigration: Migration = {
  version: 86,
  name: 'capacity_s5',
  sql: [
    `CREATE TABLE IF NOT EXISTS capacity_policies (
       id INTEGER PRIMARY KEY, scope_type TEXT NOT NULL CHECK (scope_type IN ('project','task','plan','parent')),
       scope_key TEXT NOT NULL, concurrency_limit INTEGER, runtime_limit_ms INTEGER,
       version INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL, UNIQUE(scope_type, scope_key))`,
    `CREATE TABLE IF NOT EXISTS capacity_intervals (
       id INTEGER PRIMARY KEY, invocation_id TEXT NOT NULL UNIQUE, scheduler_id TEXT NOT NULL,
       kind TEXT NOT NULL CHECK (kind IN ('admit','retry')), idempotency_key TEXT NOT NULL UNIQUE,
       project_key TEXT, task_key TEXT, plan_key TEXT, parent_key TEXT,
       state TEXT NOT NULL CHECK (state IN ('active','paused','closed','uncertain')),
       started_at_ms INTEGER NOT NULL, ended_at_ms INTEGER, checkpoint_at_ms INTEGER NOT NULL,
       owner_pid INTEGER, created_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS capacity_waits (
       id INTEGER PRIMARY KEY, idempotency_key TEXT NOT NULL UNIQUE, scope_type TEXT NOT NULL, scope_key TEXT NOT NULL,
       scheduler_id TEXT NOT NULL, invocation_id TEXT NOT NULL, created_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS capacity_extensions (
       id INTEGER PRIMARY KEY, scope_type TEXT NOT NULL, scope_key TEXT NOT NULL, kind TEXT NOT NULL,
       previous_value INTEGER NOT NULL, new_value INTEGER NOT NULL, version INTEGER NOT NULL, actor TEXT NOT NULL, decided_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS capacity_pauses (
       id INTEGER PRIMARY KEY, scope_type TEXT NOT NULL, scope_key TEXT NOT NULL, reason TEXT NOT NULL,
       state TEXT NOT NULL CHECK (state IN ('active','cleared')), created_at TEXT NOT NULL, cleared_at TEXT)`,
    `CREATE TABLE IF NOT EXISTS capacity_platform_evidence (
       id INTEGER PRIMARY KEY, scope_key TEXT NOT NULL, capability TEXT NOT NULL,
       status TEXT NOT NULL CHECK (status IN ('supported','unsupported','unproven')),
       evidence_ref TEXT NOT NULL, probed_at TEXT NOT NULL, UNIQUE(scope_key, capability))`,
    `UPDATE app_meta SET value = '85' WHERE key = 'schema_version'`,
  ],
};
