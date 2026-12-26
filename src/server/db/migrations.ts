/**
 * Migration runner (F0 bootstrap).
 *
 * Design (per ADR 0003 validation requirements):
 * - `schema_migrations` table records applied versions with checksums.
 * - Migrations apply in version order, each inside its own transaction.
 * - A failing migration rolls back completely; the thrown error names the
 *   migration and the underlying SQL error. Nothing is recorded for a
 *   failed migration, so the next run retries it and surfaces the error
 *   again rather than silently skipping.
 * - Re-running is idempotent: applied versions are skipped.
 * - Concurrent runners serialize on the database writer lock (WAL +
 *   busy_timeout). Because a runner's initial "what is applied" read can
 *   be stale by the time it acquires the lock, each migration re-checks
 *   inside its write transaction (see applyMigration) instead of trusting
 *   the initial read — a version is never applied twice.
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
  /**
   * Optional procedural step run inside the same write transaction,
   * after `sql`. For forward upgrades that must inspect the live
   * schema (e.g. adding a column only when absent) — the checksum
   * covers `sql` only and is unchanged by `up`.
   */
  up?: (app: AppDatabase) => void;
  /**
   * SQL of known predecessor revisions of this migration whose
   * checksums are accepted as a verified superset evolution: a
   * database recorded with one of these checksums is re-recorded
   * at the current checksum and skipped, not treated as drift.
   * Unrelated checksum drift still throws.
   */
  predecessorSql?: readonly (readonly string[])[];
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
}

/**
 * Outcome of applying a single migration inside its write transaction.
 * `skipped` means another runner applied (or is applying) the same
 * version; the in-transaction re-check caught it.
 */
export type ApplyOutcome = 'applied' | 'skipped';

export function migrationChecksum(migration: Migration): string {
  return createHash('sha256').update(migration.sql.join('\n;\n')).digest('hex');
}

/**
 * Checksum drift for an already-applied version. Both the fast path
 * (`runMigrations`) and the in-transaction re-check (`applyMigration`)
 * throw this, so a sequential run and a concurrent runner report the same
 * error semantics when two builds disagree about a version's SQL.
 */
export class ChecksumMismatchError extends Error {
  readonly version: number;
  readonly migrationName: string;
  readonly recordedChecksum: string;
  readonly candidateChecksum: string;

  constructor(
    version: number,
    migrationName: string,
    recordedChecksum: string,
    candidateChecksum: string,
  ) {
    super(
      `Migration checksum mismatch for version ${version} (${migrationName}): ` +
        `recorded ${recordedChecksum}, code has ${candidateChecksum}. Migrations are immutable; ` +
        `add a new migration instead of editing an applied one.`,
    );
    this.name = 'ChecksumMismatchError';
    this.version = version;
    this.migrationName = migrationName;
    this.recordedChecksum = recordedChecksum;
    this.candidateChecksum = candidateChecksum;
  }
}

export function checksumMismatchError(
  migration: Migration,
  recordedChecksum: string,
  candidateChecksum: string,
): ChecksumMismatchError {
  return new ChecksumMismatchError(
    migration.version,
    migration.name,
    recordedChecksum,
    candidateChecksum,
  );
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
      'SELECT version, name, checksum, applied_at AS appliedAt FROM schema_migrations ORDER BY version',
    )
    .all();
}

/**
 * Apply one migration atomically, or skip it when the version is already
 * recorded with the same checksum.
 *
 * The applied-state re-check happens AFTER `BEGIN IMMEDIATE` acquires the
 * write lock: the caller's initial read (outside any transaction) can be
 * stale when a concurrent runner commits in between, and only the
 * in-transaction view is authoritative. Without this re-check two
 * concurrent runners can both decide a version is pending; the loser then
 * fails on the version primary key (or re-runs non-idempotent DDL).
 *
 * The re-check compares the recorded CHECKSUM, not just version existence:
 * a concurrently applied version whose SQL disagrees with the candidate is
 * reported with the same `ChecksumMismatchError` semantics as the fast
 * path, so two builds can never silently disagree about the schema while
 * one of them reports a successful skip.
 *
 * A failing migration rolls back completely and rethrows with the
 * migration identity and the underlying SQLite error attached as `cause`;
 * nothing is recorded, so the next run retries and surfaces the error again.
 */
/** Checksums of the migration's declared predecessor SQL revisions. */
function knownPredecessorChecksums(migration: Migration): string[] {
  return (migration.predecessorSql ?? []).map((sql) =>
    createHash('sha256').update(sql.join('\n;\n')).digest('hex'),
  );
}

export function applyMigration(
  app: AppDatabase,
  migration: Migration,
  checksum: string,
): ApplyOutcome {
  try {
    app.db.exec('BEGIN IMMEDIATE');
    const row = app
      .statement<{ checksum: string }>('SELECT checksum FROM schema_migrations WHERE version = ?')
      .get(migration.version);
    if (row !== undefined) {
      app.db.exec('ROLLBACK');
      // A known predecessor checksum is accepted as a superset
      // evolution, but the recorded history is preserved as-is.
      if (
        row.checksum !== checksum &&
        !knownPredecessorChecksums(migration).includes(row.checksum)
      ) {
        throw checksumMismatchError(migration, row.checksum, checksum);
      }
      return 'skipped';
    }

    for (const sql of migration.sql) {
      app.db.exec(sql);
    }
    migration.up?.(app);
    app
      .statement('INSERT INTO schema_migrations (version, name, checksum) VALUES (?, ?, ?)')
      .run(migration.version, migration.name, checksum);
    app.db.exec('COMMIT');
    return 'applied';
  } catch (err) {
    // Checksum drift is a contract error, not a failed migration: surface
    // it with the same semantics as the fast path (no rollback wrapping).
    if (err instanceof ChecksumMismatchError) {
      throw err;
    }
    try {
      app.db.exec('ROLLBACK');
    } catch {
      // Transaction may already be aborted; rollback of a failed BEGIN is a no-op.
    }
    const error = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Migration ${migration.version} (${migration.name}) failed and was rolled back: ${error}`,
      { cause: err },
    );
  }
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
      // A known predecessor checksum is accepted as a superset
      // evolution; the recorded checksum is left untouched —
      // migration history is immutable and later schema changes
      // land in new recorded versions.
      if (
        existing.checksum !== checksum &&
        !knownPredecessorChecksums(migration).includes(existing.checksum)
      ) {
        throw checksumMismatchError(migration, existing.checksum, checksum);
      }
      result.skipped += 1;
      continue;
    }

    const outcome = applyMigration(app, migration, checksum);
    if (outcome === 'applied') {
      result.applied.push({
        version: migration.version,
        name: migration.name,
        checksum,
        appliedAt: new Date().toISOString(),
      });
    } else {
      // Another runner applied this version between our initial read and
      // our write transaction; the re-check caught it.
      result.skipped += 1;
    }
  }

  return result;
}
