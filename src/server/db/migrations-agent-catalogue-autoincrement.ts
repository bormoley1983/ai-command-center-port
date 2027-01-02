import type { Migration } from './migrations.js';
/**
 * Migration 107: rebuild the catalogue tables with AUTOINCREMENT so
 * SQLite never reuses the highest deleted id. Without it, deleting the
 * only revision-1 row and creating a replacement could resurrect the
 * same id+revision, letting a stale tab's revision-1 mutation hit the
 * replacement. Migration 106 is left untouched (its checksum is already
 * recorded on existing installs); this rebuild preserves all rows.
 */
export const agentCatalogueAutoincrementMigration: Migration = {
  version: 107,
  name: 'agent-catalogue-autoincrement',
  sql: [
    `CREATE TABLE agent_templates_new (
       id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE COLLATE NOCASE,
       role TEXT NOT NULL, model TEXT NOT NULL DEFAULT '', guidance TEXT NOT NULL DEFAULT '',
       settings_json TEXT NOT NULL DEFAULT '{}', revision INTEGER NOT NULL DEFAULT 1,
       created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE agent_assignments_new (
       id INTEGER PRIMARY KEY AUTOINCREMENT, template_id INTEGER NOT NULL REFERENCES agent_templates_new(id),
       project_id INTEGER NOT NULL, guidance_override TEXT, enabled INTEGER NOT NULL DEFAULT 1,
       revision INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
       UNIQUE (template_id, project_id))`,
    `INSERT INTO agent_templates_new (id,name,role,model,guidance,settings_json,revision,created_at,updated_at)
       SELECT id,name,role,model,guidance,settings_json,revision,created_at,updated_at FROM agent_templates`,
    `INSERT INTO agent_assignments_new (id,template_id,project_id,guidance_override,enabled,revision,created_at,updated_at)
       SELECT id,template_id,project_id,guidance_override,enabled,revision,created_at,updated_at FROM agent_assignments`,
    `DROP TABLE agent_assignments`,
    `DROP TABLE agent_templates`,
    `ALTER TABLE agent_templates_new RENAME TO agent_templates`,
    `ALTER TABLE agent_assignments_new RENAME TO agent_assignments`,
    `UPDATE app_meta SET value = '107' WHERE key = 'schema_version'`,
  ],
};
