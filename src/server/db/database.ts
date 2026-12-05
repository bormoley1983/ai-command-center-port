/**
 * SQLite database layer (F0 bootstrap).
 *
 * Driver: built-in `node:sqlite` (DatabaseSync), validated per ADR 0003.
 * - WAL journal mode for concurrent readers during short writer transactions
 * - Foreign keys enforced per connection
 * - busy_timeout to serialize concurrent opens (simultaneous start)
 * - Prepared statements are cached per SQL string
 *
 * Backup strategy: `VACUUM INTO ?` (online backup, verified in F0).
 * `serialize()/deserialize()` was found unreliable in Node 26 and is not used.
 */
import { copyFileSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

// node:sqlite is a Node builtin that Vite's bundled resolver (and some test
// runner pipelines) do not yet recognize. Loading it through createRequire
// keeps the import working under vitest, tsx, and compiled ESM output alike.
const nodeRequire = createRequire(import.meta.url);
const { DatabaseSync: DatabaseSyncCtor } = nodeRequire(
  'node:sqlite',
) as typeof import('node:sqlite');

export interface OpenDatabaseOptions {
  /** File path, or ':memory:' for tests. */
  path: string;
  /** Milliseconds to wait when the database file is locked by another writer. */
  busyTimeoutMs?: number;
  /** When false, skips pragma setup (used by low-level driver tests). */
  configure?: boolean;
}

export interface AppDatabase {
  db: DatabaseSync;
  /** Absolute (or ':memory:') path the database was opened from. */
  path: string;
  /** Close the database and clear the statement cache. */
  close(): void;
  /** Execute one or more SQL statements with no result rows (DDL, pragmas, BEGIN/COMMIT). */
  exec(sql: string): void;
  /** Raw prepared statement (uncached); prefer statement() for repeated SQL. */
  prepare(sql: string): ReturnType<DatabaseSync['prepare']>;
  /** Run a prepared statement with parameter caching. */
  statement<T>(sql: string): {
    get(...params: SqlValue[]): T | undefined;
    all(...params: SqlValue[]): T[];
    run(...params: SqlValue[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  };
}

export type SqlValue = string | number | bigint | Uint8Array | null;

export interface CachedStatement<T> {
  get(...params: SqlValue[]): T | undefined;
  all(...params: SqlValue[]): T[];
  run(...params: SqlValue[]): { changes: number | bigint; lastInsertRowid: number | bigint };
}

const DEFAULT_BUSY_TIMEOUT_MS = 5000;

export function openDatabase(options: OpenDatabaseOptions): AppDatabase {
  const { path, busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS, configure = true } = options;

  if (path !== ':memory:') {
    mkdirSync(dirname(resolve(path)), { recursive: true });
  }

  const db = new DatabaseSyncCtor(path);

  if (configure) {
    // busy_timeout MUST be set before journal_mode: the WAL pragma acquires
    // an exclusive lock, and the default timeout of 0 makes it fail
    // immediately ("database is locked") when another connection is
    // mid-transaction — observed on simultaneous start during F0
    // crash-recovery validation. With the timeout set first, the pragma
    // waits for the other writer instead of failing.
    db.exec(`PRAGMA busy_timeout = ${Math.trunc(busyTimeoutMs)}`);
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('PRAGMA synchronous = NORMAL');
  }

  const cache = new Map<string, ReturnType<DatabaseSync['prepare']>>();

  function statement<T>(sql: string): CachedStatement<T> {
    let stmt = cache.get(sql);
    if (!stmt) {
      stmt = db.prepare(sql);
      cache.set(sql, stmt);
    }
    const prepared = stmt;
    return {
      get: (...params: SqlValue[]): T | undefined =>
        prepared.get(...(params as never[])) as T | undefined,
      all: (...params: SqlValue[]): T[] => prepared.all(...(params as never[])) as T[],
      run: (...params: SqlValue[]) => prepared.run(...(params as never[])),
    };
  }

  return {
    db,
    path,
    close: (): void => {
      cache.clear();
      db.close();
    },
    exec: (sql: string): void => {
      db.exec(sql);
    },
    prepare: (sql: string) => db.prepare(sql),
    statement,
  };
}

/**
 * Online backup via `VACUUM INTO`. Produces a consistent single-file copy
 * suitable for restore and crash-recovery drills. The target must not exist.
 */
export function backupDatabase(source: AppDatabase, targetPath: string): void {
  source.statement('VACUUM INTO ?').run(targetPath);
}

/**
 * Restore a backup file over the live database path. The source database must
 * be closed first. Refuses non-file sources and clears stale WAL/SHM
 * sidecars so the restored file opens cleanly.
 */
export function restoreDatabase(backupPath: string, targetPath: string): void {
  const stats = statSync(backupPath);
  if (!stats.isFile()) {
    throw new Error(`Backup source is not a file: ${backupPath}`);
  }
  copyFileSync(backupPath, targetPath);
  for (const suffix of ['-wal', '-shm']) {
    rmSync(targetPath + suffix, { force: true });
  }
}
