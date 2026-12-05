/**
 * SQLite database layer (F0 bootstrap).
 *
 * Driver: built-in `node:sqlite` (DatabaseSync), validated per ADR 0003.
 * - WAL journal mode for concurrent readers during short writer transactions
 *   (switched with a bounded retry: a failed mode switch can return
 *   SQLITE_BUSY without invoking the busy handler — see execWalWithRetry)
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

/**
 * SQLite result code for SQLITE_BUSY ("database is locked").
 */
const SQLITE_BUSY = 5;

/**
 * True for transient SQLite lock errors worth retrying.
 * Exported for unit tests (tests/unit/database-init.test.ts): the transient
 * paths are otherwise only reachable cross-process.
 */
export function isTransientLockError(err: unknown): boolean {
  if (err === null || typeof err !== 'object') {
    return false;
  }
  const e = err as { errcode?: number; message?: string };
  return e.errcode === SQLITE_BUSY || /database is locked|SQLITE_BUSY/i.test(e.message ?? '');
}

/** Synchronous sleep (openDatabase is called at startup and in tests). */
function sleepMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Switch the database to WAL journal mode with a bounded retry.
 *
 * `PRAGMA journal_mode = WAL` acquires locks to rewrite the file header and,
 * unlike ordinary statements, a failed mode switch can return SQLITE_BUSY
 * WITHOUT invoking the busy handler — so busy_timeout alone does not cover
 * it. Reproduced on all three CI platforms: two processes opening the same
 * fresh database at (near-)simultaneously failed ~28% of synchronized runs
 * with "database is locked" at this exact pragma. Retrying with small
 * backoff until a deadline makes fresh-start initialization reliable; the
 * other process wins the switch within milliseconds and the loser then
 * observes the (persistent) WAL mode and returns immediately.
 *
 * Exported for unit tests (tests/unit/database-init.test.ts): the retry
 * branches are exercised with a fake DatabaseSync because real transient
 * mode-switch locks are only reachable cross-process.
 */
export function execWalWithRetry(db: DatabaseSync, deadlineMs: number): void {
  const deadline = Date.now() + deadlineMs;
  let backoffMs = 5;
  for (;;) {
    try {
      // journal_mode returns a row; read it so we can verify the mode
      // actually took effect instead of trusting a silent exec().
      const row = db.prepare('PRAGMA journal_mode = WAL').get() as
        { journal_mode?: string } | undefined;
      const mode = String(row?.journal_mode ?? '').toLowerCase();
      // ':memory:' databases report 'memory' — that is success, not failure.
      if (mode === 'wal' || mode === 'memory') {
        return;
      }
      throw new Error(`journal_mode did not become WAL (database reports "${mode}")`);
    } catch (err) {
      if (!isTransientLockError(err) || Date.now() >= deadline) {
        throw err;
      }
      sleepMs(backoffMs);
      backoffMs = Math.min(backoffMs * 2, 100);
    }
  }
}

/**
 * Run one pragma-setup stage, attributing failures to the stage and
 * preserving the SQLite error code and underlying cause.
 */
function runInitStage(stage: string, fn: () => void): void {
  try {
    fn();
  } catch (err) {
    const code =
      err !== null && typeof err === 'object' && 'errcode' in err
        ? String((err as { errcode?: unknown }).errcode)
        : '(none)';
    throw new Error(
      `database initialization failed at stage "${stage}" (SQLite code ${code}): ${
        err instanceof Error ? err.message : String(err)
      }`,
      { cause: err },
    );
  }
}

export function openDatabase(options: OpenDatabaseOptions): AppDatabase {
  const { path, busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS, configure = true } = options;

  if (path !== ':memory:') {
    mkdirSync(dirname(resolve(path)), { recursive: true });
  }

  const db = new DatabaseSyncCtor(path);

  if (configure) {
    try {
      // busy_timeout MUST be set before journal_mode: the WAL pragma acquires
      // an exclusive lock, and the default timeout of 0 makes ordinary
      // statements fail immediately ("database is locked") when another
      // connection is mid-transaction — observed on simultaneous start
      // during F0 crash-recovery validation. The mode switch itself can
      // bypass the busy handler entirely, so it additionally gets a bounded
      // retry below (execWalWithRetry).
      runInitStage('busy_timeout', () => {
        db.exec(`PRAGMA busy_timeout = ${Math.trunc(busyTimeoutMs)}`);
      });
      runInitStage('journal_mode=WAL', () => {
        execWalWithRetry(db, busyTimeoutMs);
      });
      runInitStage('foreign_keys', () => {
        db.exec('PRAGMA foreign_keys = ON');
      });
      runInitStage('synchronous', () => {
        db.exec('PRAGMA synchronous = NORMAL');
      });
    } catch (err) {
      // A connection whose initialization failed must not be left open.
      try {
        db.close();
      } catch {
        // Closing a partially-initialized connection is best-effort.
      }
      throw err;
    }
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
