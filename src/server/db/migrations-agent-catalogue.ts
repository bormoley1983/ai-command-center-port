import type { Migration } from './migrations.js';
export const agentCatalogueMigration: Migration = {
  version: 106,
  name: 'agent-catalogue',
  sql: [
    `CREATE TABLE IF NOT EXISTS agent_templates (
       id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE,
       role TEXT NOT NULL, model TEXT NOT NULL DEFAULT '', guidance TEXT NOT NULL DEFAULT '',
       settings_json TEXT NOT NULL DEFAULT '{}', revision INTEGER NOT NULL DEFAULT 1,
       created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS agent_assignments (
       id INTEGER PRIMARY KEY, template_id INTEGER NOT NULL REFERENCES agent_templates(id),
       project_id INTEGER NOT NULL, guidance_override TEXT, enabled INTEGER NOT NULL DEFAULT 1,
       revision INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
       UNIQUE (template_id, project_id))`,
    `CREATE TABLE IF NOT EXISTS catalogue_idempotency (
       actor TEXT NOT NULL, key TEXT NOT NULL, fingerprint TEXT NOT NULL,
       status_code INTEGER NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL,
       PRIMARY KEY (actor, key))`,
    `UPDATE app_meta SET value = '106' WHERE key = 'schema_version'`,
  ],
};
