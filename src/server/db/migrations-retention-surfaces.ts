import type { Migration } from './migrations.js';

/** R2 information lifecycle: holds + recoverable-removal tombstones for
 *  conversation surfaces (messages, queued input, private drafts,
 *  attachments). Additive only. Tombstones store the removed row's full
 *  payload so removal is recoverable until permanent purge/cleanup.
 *  Drafts are private, per-user composer state: they are never part of
 *  archive/terminal-history retention and require an explicit opt-in. */
export const retentionSurfacesMigration: Migration = {
  version: 85,
  name: 'retention_surfaces',
  sql: [
    `CREATE TABLE IF NOT EXISTS retention_holds (
       id INTEGER PRIMARY KEY,
       project_id INTEGER NOT NULL REFERENCES projects(id),
       surface TEXT NOT NULL,
       actor TEXT NOT NULL,
       created_at TEXT NOT NULL,
       released_at TEXT
     )`,
    `CREATE INDEX IF NOT EXISTS idx_retention_holds_project ON retention_holds (project_id, surface, released_at)`,
    `CREATE TABLE IF NOT EXISTS retention_tombstones (
       id INTEGER PRIMARY KEY,
       batch_id TEXT NOT NULL,
       project_id INTEGER NOT NULL REFERENCES projects(id),
       surface TEXT NOT NULL,
       row_id INTEGER NOT NULL,
       payload TEXT NOT NULL,
       actor TEXT NOT NULL,
       created_at TEXT NOT NULL
     )`,
    `CREATE INDEX IF NOT EXISTS idx_retention_tombstones_batch ON retention_tombstones (batch_id, surface)`,
    `UPDATE app_meta SET value = '85' WHERE key = 'schema_version'`,
  ],
};
