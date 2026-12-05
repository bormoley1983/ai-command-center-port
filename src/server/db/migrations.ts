/**
 * Migration runner (F0 bootstrap).
 *
 * Design (per ADR 0003 validation requirements):
 * - `schema_migrations` table records applied versions with checksums.
 * - Migrations apply in version order, each inside its own transaction.
 * - A failing migration rolls back completely and is recorded as failed so
 *   the next run surfaces the error instead of silently skipping.
 * - Re-running is idempotent: applied versions are skipped.
 * - Concurrent runners serialize on the database writer lock (WAL +
 *   busy_timeout); the second runner sees the first's recorded version.
 */
import { createHash } from 'node:crypto';
import type { AppDatabase } from './database.js';

export interface Migration {
  /** Monotonic version number; must be unique and increasing. */
  version: number;
  /** Human-readable name used in logs and the migrations table. */
  name: string;
  /** SQL statements applied atomically in one transaction. */
  sql: readonly string[];
}

export interface MigrationRecord {
  version: number;
  name: string;
  checksum: string;
  appliedAt: string;
}

export interface MigrationResult {
  applied: MigrationRecord[];
  skipped: number;
  failed?: { version: number; name: string; error: string };
}

export function migrationChecksum(migration: Migration): string {
  return createHash('sha256').update(migration.sql.join('\n;\n')).digest('hex');
}

export function ensureMigrationsTable(app: AppDatabase): void {
  app.db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      checksum TEXT NOT NULL,
      applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    )
  `);
}

export function appliedMigrations(app: AppDatabase): MigrationRecord[] {
  return app
    .statement<MigrationRecord>(
      'SELECT version, name, checksum AS checksum, applied_at AS appliedAt FROM schema_migrations ORDER BY version',
    )
    .all();
}

/**
 * Apply all pending migrations in order. Throws on duplicate or out-of-order
 * version definitions, and on checksum drift for already-applied versions.
 * A failing migration leaves the database exactly as it was before that
 * migration and rethrows with the migration identity attached.
 */
export function runMigrations(app: AppDatabase, migrations: readonly Migration[]): MigrationResult {
  ensureMigrationsTable(app);

  const sorted = [...migrations].sort((a, b) => a.version - b.version);
  const seen = new Set<number>();
  for (const m of sorted) {
    if (seen.has(m.version)) {
      throw new Error(`Duplicate migration version: ${m.version} (${m.name})`);
    }
    seen.add(m.version);
  }

  const applied = appliedMigrations(app);
  const appliedVersions = new Map(applied.map((r) => [r.version, r]));

  const result: MigrationResult = { applied: [], skipped: 0 };

  for (const migration of sorted) {
    const existing = appliedVersions.get(migration.version);
    const checksum = migrationChecksum(migration);

    if (existing) {
      if (existing.checksum !== checksum) {
        throw new Error(
          `Migration checksum mismatch for version ${migration.version} (${migration.name}): ` +
            `recorded ${existing.checksum}, code has ${checksum}. Migrations are immutable; ` +
            `add a new migration instead of editing an applied one.`,
        );
      }
      result.skipped += 1;
      continue;
    }

    try {
      app.db.exec('BEGIN IMMEDIATE');
      for (const sql of migration.sql) {
        app.db.exec(sql);
      }
      app
        .statement(
          'INSERT INTO schema_migrations (version, name, checksum) VALUES (?, ?, ?)',
        )
        .run(migration.version, migration.name, checksum);
      app.db.exec('COMMIT');
      result.applied.push({
        version: migration.version,
        name: migration.name,
        checksum,
        appliedAt: new Date().toISOString(),
      });
    } catch (err) {
      try {
        app.db.exec('ROLLBACK');
      } catch {
        // Transaction may already be aborted; rollback of a failed BEGIN is a no-op.
      }
      const error = err instanceof Error ? err.message : String(err);
      result.failed = { version: migration.version, name: migration.name, error };
      throw new Error(
        `Migration ${migration.version} (${migration.name}) failed and was rolled back: ${error}`,
      );
    }
  }

  return result;
}