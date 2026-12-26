/**
 * M1-5 combined review and apply (migration v52). Integration records
 * live in dedicated tables, separate from the original project's
 * operations/proposals, so composition state survives restart without
 * touching project files. Candidate inputs are immutable; processed
 * candidate IDs make re-delivery idempotent.
 */
import type { Migration } from './migrations.js';

export const integrationMigration: Migration = {
  version: 52,
  name: 'integration_composition',
  sql: [
    `CREATE TABLE IF NOT EXISTS integration_candidates (
       id TEXT PRIMARY KEY, team_id INTEGER NOT NULL, child_id TEXT NOT NULL,
       plan_revision INTEGER NOT NULL, base_checkpoint TEXT NOT NULL,
       digest TEXT NOT NULL, files_json TEXT NOT NULL, checks_json TEXT NOT NULL,
       depends_on_json TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS integration_processed (
       session_id TEXT NOT NULL, candidate_id TEXT NOT NULL,
       checkpoint_revision TEXT NOT NULL, created_at TEXT NOT NULL,
       PRIMARY KEY (session_id, candidate_id))`,
    `CREATE TABLE IF NOT EXISTS integration_checkpoints (
       revision TEXT PRIMARY KEY, session_id TEXT NOT NULL,
       parent_revision TEXT NOT NULL, contributions_json TEXT NOT NULL,
       tree_json TEXT NOT NULL, created_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS integration_conflicts (
       id TEXT PRIMARY KEY, session_id TEXT NOT NULL, rel_path TEXT NOT NULL,
       base_json TEXT, current_json TEXT, candidate_json TEXT,
       affected_json TEXT NOT NULL, blocked_descendants_json TEXT NOT NULL,
       state TEXT NOT NULL DEFAULT 'open', created_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS integration_resolutions (
       id TEXT PRIMARY KEY, conflict_id TEXT NOT NULL, session_id TEXT NOT NULL,
       version INTEGER NOT NULL, files_json TEXT NOT NULL, digest TEXT NOT NULL,
       created_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS integration_aggregates (
       id TEXT PRIMARY KEY, session_id TEXT NOT NULL,
       checkpoint_revision TEXT NOT NULL, candidate_ids_json TEXT NOT NULL,
       resolution_ids_json TEXT NOT NULL, preimages_json TEXT NOT NULL,
       postimages_json TEXT NOT NULL, base_digest TEXT NOT NULL, digest TEXT NOT NULL,
       status TEXT NOT NULL DEFAULT 'frozen', revision TEXT NOT NULL,
       idempotency_key TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS integration_aggregates_idem
       ON integration_aggregates (idempotency_key) WHERE idempotency_key IS NOT NULL`,
    `CREATE TABLE IF NOT EXISTS integration_checks (
       id INTEGER PRIMARY KEY AUTOINCREMENT, aggregate_id TEXT NOT NULL,
       digest TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL,
       detail TEXT, created_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS integration_reviews (
       id INTEGER PRIMARY KEY AUTOINCREMENT, aggregate_id TEXT NOT NULL,
       digest TEXT NOT NULL, reviewer TEXT NOT NULL, outcome TEXT NOT NULL,
       findings_json TEXT NOT NULL, created_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS integration_apply_journal (
       id INTEGER PRIMARY KEY AUTOINCREMENT, aggregate_id TEXT NOT NULL,
       rel_path TEXT NOT NULL, phase TEXT NOT NULL, preimage_json TEXT,
       postimage_json TEXT, state TEXT NOT NULL, created_at TEXT NOT NULL)`,
    `UPDATE app_meta SET value = '52' WHERE key = 'schema_version'`,
  ],
  predecessorSql: [
    [
      `CREATE TABLE IF NOT EXISTS integration_candidates (
       id TEXT PRIMARY KEY, team_id INTEGER NOT NULL, child_id TEXT NOT NULL,
       plan_revision INTEGER NOT NULL, base_checkpoint TEXT NOT NULL,
       digest TEXT NOT NULL, files_json TEXT NOT NULL, checks_json TEXT NOT NULL,
       depends_on_json TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS integration_processed (
       session_id TEXT NOT NULL, candidate_id TEXT NOT NULL,
       checkpoint_revision TEXT NOT NULL, input_digest TEXT NOT NULL DEFAULT '',
       created_at TEXT NOT NULL,
       PRIMARY KEY (session_id, candidate_id))`,
      `CREATE TABLE IF NOT EXISTS integration_checkpoints (
       revision TEXT PRIMARY KEY, session_id TEXT NOT NULL,
       parent_revision TEXT NOT NULL, contributions_json TEXT NOT NULL,
       tree_json TEXT NOT NULL, created_at TEXT NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS integration_conflicts (
       id TEXT PRIMARY KEY, session_id TEXT NOT NULL, rel_path TEXT NOT NULL,
       base_json TEXT, current_json TEXT, candidate_json TEXT,
       affected_json TEXT NOT NULL, blocked_descendants_json TEXT NOT NULL,
       state TEXT NOT NULL DEFAULT 'open', created_at TEXT NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS integration_resolutions (
       id TEXT PRIMARY KEY, conflict_id TEXT NOT NULL, session_id TEXT NOT NULL,
       version INTEGER NOT NULL, files_json TEXT NOT NULL, digest TEXT NOT NULL,
       created_at TEXT NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS integration_aggregates (
       id TEXT PRIMARY KEY, session_id TEXT NOT NULL,
       checkpoint_revision TEXT NOT NULL, candidate_ids_json TEXT NOT NULL,
       resolution_ids_json TEXT NOT NULL, preimages_json TEXT NOT NULL,
       postimages_json TEXT NOT NULL, base_digest TEXT NOT NULL, digest TEXT NOT NULL,
       status TEXT NOT NULL DEFAULT 'frozen', revision TEXT NOT NULL,
       idempotency_key TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS integration_aggregates_idem
       ON integration_aggregates (idempotency_key) WHERE idempotency_key IS NOT NULL`,
      `CREATE TABLE IF NOT EXISTS integration_checks (
       id INTEGER PRIMARY KEY AUTOINCREMENT, aggregate_id TEXT NOT NULL,
       digest TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL,
       detail TEXT, created_at TEXT NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS integration_reviews (
       id INTEGER PRIMARY KEY AUTOINCREMENT, aggregate_id TEXT NOT NULL,
       digest TEXT NOT NULL, reviewer TEXT NOT NULL, outcome TEXT NOT NULL,
       findings_json TEXT NOT NULL, created_at TEXT NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS integration_apply_journal (
       id INTEGER PRIMARY KEY AUTOINCREMENT, aggregate_id TEXT NOT NULL,
       rel_path TEXT NOT NULL, phase TEXT NOT NULL, preimage_json TEXT,
       postimage_json TEXT, state TEXT NOT NULL, created_at TEXT NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS integration_intents (
       namespace TEXT NOT NULL, key TEXT NOT NULL, aggregate_id TEXT NOT NULL,
       expected_revision TEXT NOT NULL, expected_digest TEXT NOT NULL,
       created_at TEXT NOT NULL, PRIMARY KEY (namespace, key))`,
      `CREATE TABLE IF NOT EXISTS integration_team_context (
       team_id INTEGER PRIMARY KEY, session_id TEXT NOT NULL,
       base_json TEXT NOT NULL, current_json TEXT NOT NULL,
       parent_revision TEXT NOT NULL, plan_revision INTEGER,
       updated_at TEXT NOT NULL)`,
      `UPDATE app_meta SET value = '52' WHERE key = 'schema_version'`,
    ],
  ],
};
