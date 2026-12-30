import type { Migration } from './migrations.js';

/** D6a archive (v86): archived card rows + per-project archive settings.
 * Additive only. Archiving never deletes or copies the card, its
 * conversation, attempts or events — it records archive metadata only,
 * so restore preserves ID, stage history and usage. Permanent deletion
 * remains the separate R2 retention path. */
export const archiveMigration: Migration = {
  version: 102,
  name: 'archive',
  sql: [
    `CREATE TABLE IF NOT EXISTS archived_cards (
       card_id INTEGER PRIMARY KEY REFERENCES cards(id),
       project_id INTEGER NOT NULL REFERENCES projects(id),
       archived_at TEXT NOT NULL,
       archive_revision INTEGER NOT NULL,
       restored_at TEXT,
       rearchive_suppressed_until TEXT NOT NULL
     )`,
    `CREATE INDEX IF NOT EXISTS idx_archived_cards_project ON archived_cards (project_id, archived_at, card_id)`,
    `CREATE TABLE IF NOT EXISTS archive_settings (
       project_id INTEGER PRIMARY KEY REFERENCES projects(id),
       auto_archive_enabled INTEGER NOT NULL DEFAULT 0,
       auto_after_days INTEGER,
       revision INTEGER NOT NULL DEFAULT 1
     )`,
    `UPDATE app_meta SET value = '102' WHERE key = 'schema_version'`,
  ],
};
