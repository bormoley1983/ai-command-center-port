/**
 * Baseline migration (version 1).
 *
 * F0 establishes the migration mechanism and application metadata only.
 * Domain tables (accounts, sessions, projects, cards, runs, events) arrive
 * with F1/F2 per the development plan; each will be a new immutable version.
 */
import type { Migration } from './migrations.js';

export const baselineMigration: Migration = {
  version: 1,
  name: 'baseline',
  sql: [
    `
    CREATE TABLE IF NOT EXISTS app_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )
    `,
    `
    INSERT OR IGNORE INTO app_meta (key, value) VALUES ('schema_version', '1')
    `,
  ],
};

export const allMigrations: readonly Migration[] = [baselineMigration];
