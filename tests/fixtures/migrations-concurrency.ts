/**
 * Migration list shared by the cross-process migration concurrency test
 * (tests/integration/sqlite-driver.test.ts + scripts/migrate-child.ts).
 *
 * v1 uses a plain (non-idempotent) CREATE TABLE on purpose: if the
 * in-transaction re-check in applyMigration regresses, the losing runner
 * fails with "table widgets already exists" instead of silently
 * double-applying.
 */
import type { Migration } from '../../src/server/db/migrations.js';

export const concurrencyMigrations: readonly Migration[] = [
  {
    version: 1,
    name: 'create_widgets',
    sql: ['CREATE TABLE widgets (id INTEGER PRIMARY KEY, label TEXT NOT NULL)'],
  },
  {
    version: 2,
    name: 'seed_widgets',
    sql: ["INSERT INTO widgets (label) VALUES ('alpha'), ('beta')"],
  },
];
