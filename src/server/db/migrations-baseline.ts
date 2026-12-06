/**
 * Baseline migration (version 1) + the migration registry.
 *
 * F0 established the migration mechanism and application metadata. F1 adds
 * the auth tables (accounts, credentials, sessions) as version 2; F2 domain
 * tables (projects, cards, runs, events) will arrive as further new
 * immutable versions. `allMigrations` is the single registry every runtime
 * path uses (server startup, host commands, backup interchange, tests) —
 * new milestones append here, never edit an applied version.
 */
import type { Migration } from './migrations.js';
import { authMigration } from './migrations-auth.js';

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

export const allMigrations: readonly Migration[] = [baselineMigration, authMigration];
