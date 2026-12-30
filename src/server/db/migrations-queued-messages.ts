import type { Migration } from './migrations.js';

/** P08 D3b: durable queued follow-up input. Additive only.
 *  Ordered per card by seq, deduplicated by (card, user, client intent),
 *  and owned by one user/project/card so switching projects or reconnecting
 *  neither resends nor drops items and never discloses another project's
 *  queue. Statuses: queued -> claimed -> delivered, or withdrawn (only from
 *  queued), or claimed -> uncertain -> claimed on reconcile. Delivery is
 *  guarded by history_entry_id so a claimed message appends one history
 *  record exactly once. No attachments/previews (D3c) in this slice. */
export const queuedMessagesMigration: Migration = {
  version: 79,
  name: 'conversation_queued_messages',
  sql: [
    `CREATE TABLE IF NOT EXISTS conversation_queued_messages (
       id INTEGER PRIMARY KEY,
       user TEXT NOT NULL,
       card_id INTEGER NOT NULL REFERENCES cards(id),
       project_id INTEGER NOT NULL REFERENCES projects(id),
       seq INTEGER NOT NULL,
       body TEXT NOT NULL CHECK (length(trim(body)) >= 1 AND length(body) <= 20000),
       delivery_kind TEXT NOT NULL CHECK (delivery_kind = 'queued'),
       status TEXT NOT NULL CHECK (status IN ('queued','claimed','delivered','withdrawn','failed','uncertain')),
       client_intent TEXT NOT NULL,
       draft_purpose TEXT,
       draft_revision INTEGER,
       history_entry_id INTEGER,
       created_at TEXT NOT NULL,
       claimed_at TEXT,
       delivered_at TEXT,
       UNIQUE (card_id, seq),
       UNIQUE (card_id, user, client_intent)
     )`,
    `CREATE INDEX IF NOT EXISTS idx_queued_card_status_seq ON conversation_queued_messages (card_id, user, status, seq)`,
    `UPDATE app_meta SET value = '79' WHERE key = 'schema_version'`,
  ],
};
