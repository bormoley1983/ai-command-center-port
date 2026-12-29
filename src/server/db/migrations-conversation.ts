import type { Migration } from './migrations.js';

/** P08 D3a: per-task text history and editable drafts. Additive only.
 *  History entries are append-only, sequenced per card, and deduplicated
 *  by (card, client intent) so a retried send lands exactly once.
 *  Drafts are unique per user/project/card/composer purpose with an
 *  optimistic revision; they survive project switches and reconnects
 *  because they are durable rows, not client memory. No queued input,
 *  attachments, or review/application state in this slice. */
export const conversationMigration: Migration = {
  version: 78,
  name: 'conversation_history_drafts',
  sql: [
    `CREATE TABLE IF NOT EXISTS conversation_entries (
       id INTEGER PRIMARY KEY,
       card_id INTEGER NOT NULL REFERENCES cards(id),
       project_id INTEGER NOT NULL REFERENCES projects(id),
       seq INTEGER NOT NULL,
       kind TEXT NOT NULL CHECK (kind IN ('user','agent','tool','system')),
       body TEXT NOT NULL CHECK (length(body) BETWEEN 1 AND 20000),
       client_intent TEXT NOT NULL,
       created_at TEXT NOT NULL,
       UNIQUE (card_id, seq),
       UNIQUE (card_id, client_intent)
     )`,
    `CREATE INDEX IF NOT EXISTS idx_conversation_entries_card_seq ON conversation_entries (card_id, seq DESC)`,
    `CREATE TABLE IF NOT EXISTS conversation_drafts (
       user TEXT NOT NULL,
       project_id INTEGER NOT NULL REFERENCES projects(id),
       card_id INTEGER NOT NULL REFERENCES cards(id),
       purpose TEXT NOT NULL,
       body TEXT NOT NULL CHECK (length(body) <= 20000),
       revision INTEGER NOT NULL CHECK (revision >= 1),
       updated_at TEXT NOT NULL,
       PRIMARY KEY (user, project_id, card_id, purpose)
     )`,
    `UPDATE app_meta SET value = '78' WHERE key = 'schema_version'`,
  ],
};
