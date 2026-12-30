import type { Migration } from './migrations.js';
export const preferencesMigration: Migration = {
  version: 84,
  name: 'preferences',
  sql: [
    `CREATE TABLE IF NOT EXISTS saved_replies (
       id INTEGER PRIMARY KEY, user TEXT NOT NULL, name TEXT NOT NULL,
       button_label TEXT, text TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
       UNIQUE (user, name COLLATE NOCASE))`,
    `CREATE TABLE IF NOT EXISTS profile_preferences (
       user TEXT PRIMARY KEY, display_name TEXT NOT NULL DEFAULT '', portrait TEXT,
       language TEXT NOT NULL DEFAULT 'en', color_choice TEXT NOT NULL DEFAULT 'default',
       reduced_motion INTEGER NOT NULL DEFAULT 0, portrait_version INTEGER NOT NULL DEFAULT 0,
       updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS project_appearance (
       project_id INTEGER PRIMARY KEY REFERENCES projects(id), theme TEXT NOT NULL DEFAULT 'default',
       updated_at TEXT NOT NULL)`,
    `UPDATE app_meta SET value = '84' WHERE key = 'schema_version'`,
  ],
};
