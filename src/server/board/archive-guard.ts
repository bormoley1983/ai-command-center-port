import type { AppDatabase } from '../db/database.js';

/** Pre-v86 databases (upgrade fixtures) have no archived_cards table;
 * archive guards must no-op there instead of raising "no such table". */
export function hasArchiveTable(app: AppDatabase): boolean {
  return (
    app
      .statement<{ c: number }>(
        "SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'archived_cards'",
      )
      .get()?.c === 1
  );
}

export function isArchived(app: AppDatabase, cardId: number): boolean {
  if (!hasArchiveTable(app)) {
    return false;
  }
  return (
    app
      .statement<{ c: number }>(
        'SELECT COUNT(*) AS c FROM archived_cards WHERE card_id = ? AND restored_at IS NULL',
      )
      .get(cardId)?.c === 1
  );
}

export const ARCHIVE_VISIBILITY_FILTER =
  'NOT EXISTS (SELECT 1 FROM archived_cards a WHERE a.card_id = cards.id AND a.restored_at IS NULL)';
