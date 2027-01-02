import type { Migration } from './migrations.js';
export const agentsTeamsMigration: Migration = {
  version: 108,
  name: 'agents-teams',
  sql: [
    `CREATE TABLE IF NOT EXISTS agents_teams_handoffs (id INTEGER PRIMARY KEY, source_card TEXT NOT NULL, recipient_id TEXT NOT NULL, project_id TEXT NOT NULL, brief TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'draft', failure_reason TEXT, revision INTEGER NOT NULL DEFAULT 1, actor TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS agents_teams_idempotency (actor TEXT NOT NULL, key TEXT NOT NULL, fingerprint TEXT NOT NULL, status_code INTEGER NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (actor, key))`,
    `UPDATE app_meta SET value = '108' WHERE key = 'schema_version'`,
  ],
};
