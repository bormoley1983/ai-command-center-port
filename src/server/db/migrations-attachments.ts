import type { Migration } from './migrations.js';

/** P08 D3c: attachments. Additive only. Bytes live in the private database
 *  (never served files); ownership is user+project+card, state is
 *  staged -> attached (exactly once via link table UNIQUE). Unattached
 *  staged uploads expire via cleanupStagedAttachments. */
export const attachmentsMigration: Migration = {
  version: 83,
  name: 'attachments',
  sql: [
    `CREATE TABLE IF NOT EXISTS attachments (
       id INTEGER PRIMARY KEY,
       user TEXT NOT NULL,
       project_id INTEGER NOT NULL REFERENCES projects(id),
       card_id INTEGER NOT NULL REFERENCES cards(id),
       display_name TEXT NOT NULL,
       media_type TEXT NOT NULL,
       kind TEXT NOT NULL CHECK (kind IN ('text','image','unknown')),
       size INTEGER NOT NULL CHECK (size >= 0),
       width INTEGER,
       height INTEGER,
       sha256 TEXT NOT NULL,
       bytes BLOB NOT NULL,
       state TEXT NOT NULL CHECK (state IN ('staged','attached','removed')),
       created_at TEXT NOT NULL,
       UNIQUE (card_id, user, sha256)
     )`,
    `CREATE TABLE IF NOT EXISTS attachment_links (
       attachment_id INTEGER PRIMARY KEY REFERENCES attachments(id),
       message_id INTEGER NOT NULL REFERENCES conversation_queued_messages(id),
       attached_at TEXT NOT NULL
     )`,
    `CREATE INDEX IF NOT EXISTS idx_attachments_card_user ON attachments (card_id, user, state)`,
    `UPDATE app_meta SET value = '83' WHERE key = 'schema_version'`,
  ],
};
