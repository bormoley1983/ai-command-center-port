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
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { allMigrations } from './migrations-baseline.js';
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
 * Exported for unit tests (tests/unit/database-init.test.ts).
 */
export function runInitStage(stage: string, fn: () => void): void {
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
 * Restore a verified backup over the live database path.
 *
 * Safety contract (F0 review item 4) — a failed restore must never discard
 * committed data:
 * - The backup is staged beside the target and validated read-only
 *   (integrity_check + schema/migration metadata) BEFORE anything is
 *   touched; an invalid backup never reaches the target.
 * - The target must be exclusively accessible: a live write lock is
 *   refused. A corrupt target is replaceable (that is the recovery path).
 * - The original database and its WAL/SHM sidecars are moved aside (never
 *   deleted) until the replacement rename succeeds; any replacement
 *   failure rolls the original back into place.
 * - Stale sidecars of the replaced database are removed only after the
 *   replacement is in place.
 *
 * The source database must be closed before restoring. Backups are
 * expected to be `VACUUM INTO` output (a consistent single file).
 */
export interface RestoreDatabaseOptions {
  /** Retain the staging directory (saved original + sidecars) after a
   * successful replacement; the caller must verify the installed
   * database and then call restoreSavedOriginal() or clean it up. */
  retainSavedOriginal?: boolean;
}

export function restoreDatabase(
  backupPath: string,
  targetPath: string,
  options?: RestoreDatabaseOptions,
): string | undefined {
  const resolvedTarget = resolve(targetPath);
  const resolvedSource = resolve(backupPath);
  const sidecarSuffixes = ['-wal', '-shm'] as const;
  // Each restore gets a fresh, uniquely-named staging directory beside the
  // target. It is never deleted by a later restore, so a retry cannot
  // erase an earlier recovery copy.
  const stagingDir = `${resolvedTarget}.restore-staging-${process.pid}-${randomUUID()}`;
  const stagedPath = `${stagingDir}/staged`;
  const savedPath = `${stagingDir}/saved`;

  assertRestorePathsDistinct(resolvedSource, resolvedTarget, stagingDir, sidecarSuffixes);

  runRestoreStage('source-check', () => {
    const stats = statSync(resolvedSource);
    if (!stats.isFile()) {
      throw new Error(`Backup source is not a file: ${backupPath}`);
    }
  });

  let stagingOwned = false;
  try {
    runRestoreStage('staging', () => {
      mkdirSync(dirname(resolvedTarget), { recursive: true });
      // Exclusive leaf creation only: never adopt a pre-existing directory.
      mkdirSync(stagingDir);
      stagingOwned = true;
      assertRestorePathsDistinct(
        resolvedSource,
        resolvedTarget,
        stagingDir,
        sidecarSuffixes,
        stagedPath,
        savedPath,
      );
      copyFileSync(resolvedSource, stagedPath);
    });
    runRestoreStage('validation', () => {
      validateBackupFile(stagedPath);
    });
    runRestoreStage('exclusivity', () => {
      assertTargetExclusivelyAccessible(resolvedTarget);
    });
  } catch (err) {
    // Nothing has touched the target yet; drop only a staging dir we created.
    if (stagingOwned) {
      rmSync(stagingDir, { force: true, recursive: true });
    }
    throw err;
  }

  let movedAside = false;
  try {
    if (existsSync(resolvedTarget)) {
      runRestoreStage('move-aside', () => {
        renameSync(resolvedTarget, savedPath);
        movedAside = true;
        for (const suffix of sidecarSuffixes) {
          const sidecar = resolvedTarget + suffix;
          if (existsSync(sidecar)) {
            renameSync(sidecar, savedPath + suffix);
          }
        }
      });
    }
    runRestoreStage('replace', () => {
      renameSync(stagedPath, resolvedTarget);
    });
  } catch (err) {
    if (movedAside) {
      let rollbackOk = false;
      let rollbackErr: unknown;
      try {
        if (existsSync(resolvedTarget)) {
          rmSync(resolvedTarget, { force: true });
        }
        renameSync(savedPath, resolvedTarget);
        for (const suffix of sidecarSuffixes) {
          const savedSidecar = savedPath + suffix;
          if (existsSync(savedSidecar)) {
            renameSync(savedSidecar, resolvedTarget + suffix);
          }
        }
        rollbackOk = true;
      } catch (e) {
        rollbackErr = e;
      }
      if (rollbackOk) {
        rmSync(stagingDir, { force: true, recursive: true });
        throw new Error(
          `Restore replacement failed; the previous database was restored to ${resolvedTarget}: ${restoreMessage(err)}`,
          { cause: err },
        );
      }
      throw new Error(
        `Restore replacement failed AND rollback failed — manual recovery required. ` +
          `Staging directory (original database and validated backup): ${stagingDir}. ` +
          `Underlying error: ${restoreMessage(err)}; rollback error: ${restoreMessage(rollbackErr)}`,
        { cause: err },
      );
    }
    rmSync(stagingDir, { force: true, recursive: true });
    throw new Error(
      `Restore failed during replacement; the existing database was not touched: ${restoreMessage(err)}`,
      { cause: err },
    );
  }

  // Success: drop only this restore's staging directory (saved original),
  // unless the caller asked to retain it for post-install verification.
  if (options?.retainSavedOriginal) {
    return stagingDir;
  }
  try {
    rmSync(stagingDir, { force: true, recursive: true });
  } catch {
    // Intentionally swallowed (see above).
  }
  return undefined;
}

/** Roll back a retained restore: move the saved original (and sidecars)
 * back into place and remove the staging directory. */
export function restoreSavedOriginal(stagingDir: string, targetPath: string): void {
  const resolvedTarget = resolve(targetPath);
  const savedPath = `${stagingDir}/saved`;
  if (existsSync(resolvedTarget)) {
    rmSync(resolvedTarget, { force: true });
  }
  renameSync(savedPath, resolvedTarget);
  for (const suffix of ['-wal', '-shm'] as const) {
    const savedSidecar = savedPath + suffix;
    if (existsSync(savedSidecar)) {
      renameSync(savedSidecar, resolvedTarget + suffix);
    }
  }
  rmSync(stagingDir, { force: true, recursive: true });
}

function isEnoent(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: unknown }).code === 'ENOENT'
  );
}

function canonicalPath(path: string): string {
  let current = resolve(path);
  const remainder: string[] = [];
  for (;;) {
    try {
      return resolve(realpathSync(current), ...remainder.reverse());
    } catch (err) {
      if (isEnoent(err)) {
        // A dangling symbolic link is an ambiguous alias, not an absence:
        // realpath fails ENOENT but the link itself exists.
        try {
          if (lstatSync(current).isSymbolicLink()) {
            throw new Error(
              `Restore refused: dangling symbolic link (ambiguous filesystem alias): ${current}`,
            );
          }
        } catch (lerr) {
          if (lerr instanceof Error && lerr.message.startsWith('Restore refused:')) {
            throw lerr;
          }
          if (!isEnoent(lerr)) {
            throw lerr;
          }
        }
        const parent = dirname(current);
        if (parent === current) {
          return resolve(path).toLowerCase();
        }
        remainder.push(current.slice(parent.length).replace(/^[/\\]/, ''));
        current = parent;
        continue;
      }
      throw err;
    }
  }
}

function fileIdentity(path: string): string | undefined {
  try {
    const s = statSync(path);
    // Windows reports ino 0 for many files/directories; identity is
    // only meaningful for regular files with a non-zero inode.
    return s.isFile() && s.ino !== 0 ? `${s.dev}:${s.ino}` : undefined;
  } catch (err) {
    if (isEnoent(err)) {
      return undefined;
    }
    throw err;
  }
}

function assertRestorePathsDistinct(
  source: string,
  target: string,
  stagingDir: string,
  sidecarSuffixes: readonly string[],
  stagedPath?: string,
  savedPath?: string,
): void {
  const entries: { label: string; path: string }[] = [
    { label: 'backup source', path: source },
    { label: 'target', path: target },
    { label: 'staging directory', path: stagingDir },
    ...sidecarSuffixes.map((s) => ({ label: `source sidecar ${s}`, path: source + s })),
    ...sidecarSuffixes.map((s) => ({ label: `target sidecar ${s}`, path: target + s })),
    ...(stagedPath ? [{ label: 'staged file', path: stagedPath }] : []),
    ...(savedPath
      ? [
          { label: 'saved original', path: savedPath },
          ...sidecarSuffixes.map((s) => ({ label: `saved sidecar ${s}`, path: savedPath + s })),
        ]
      : []),
    // Legacy reserved names remain reserved even though no longer written.
    { label: 'legacy staged path', path: `${target}.restore-staged` },
    { label: 'legacy saved path', path: `${target}.pre-restore` },
  ];
  const seen = new Map<string, string>();
  for (const entry of entries) {
    const canonical = canonicalPath(entry.path).toLowerCase();
    const identity = fileIdentity(entry.path);
    const keys = [canonical, ...(identity ? [`inode:${identity}`] : [])];
    for (const key of keys) {
      const prior = seen.get(key);
      if (prior && prior !== entry.label) {
        throw new Error(
          `Restore refused: ambiguous filesystem alias (reserved restore path) — ${entry.label} (${entry.path}) aliases ${prior}`,
        );
      }
      seen.set(key, entry.label);
    }
  }
  // A fresh staging path must not be a legacy reserved name itself.
  if (stagingDir.toLowerCase() === `${target}.restore-staged`.toLowerCase()) {
    throw new Error('Restore refused: staging path is a reserved restore path');
  }
}

function restoreMessage(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  if (
    err !== null &&
    typeof err === 'object' &&
    'message' in err &&
    typeof (err as { message?: unknown }).message === 'string'
  ) {
    return (err as { message: string }).message;
  }
  return String(err);
}

function runRestoreStage(stage: string, fn: () => void): void {
  try {
    fn();
  } catch (err) {
    throw new Error(`Restore failed at stage "${stage}": ${restoreMessage(err)}`, { cause: err });
  }
}

/**
 * Open a candidate backup read-only and verify integrity plus the expected
 * schema/migration metadata. A corrupt or foreign file fails here — before
 * the target is touched.
 */
export function validateBackupFile(path: string): void {
  const db = new DatabaseSyncCtor(path, { readOnly: true });
  try {
    const integrity = db.prepare('PRAGMA integrity_check').get() as
      { integrity_check?: string } | undefined;
    if (integrity?.integrity_check !== 'ok') {
      throw new Error(`integrity_check did not return ok (got ${JSON.stringify(integrity)})`);
    }
    // The schema must be queryable, and the file must be an application
    // database: `schema_migrations` is required, and every recorded
    // version/checksum must match the migration registry (current or
    // declared predecessor SQL). A foreign SQLite database that merely
    // passes integrity_check is not a restorable backup.
    db.prepare('SELECT COUNT(*) AS c FROM sqlite_master').get();
    const tables = db
      .prepare(
        "SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'",
      )
      .get() as { c?: number } | undefined;
    if ((tables?.c ?? 0) === 0) {
      throw new Error('backup has no schema_migrations table (not an application backup)');
    }
    const byVersion = new Map(allMigrations.map((m) => [m.version, m]));
    const rows = db
      .prepare('SELECT version, checksum FROM schema_migrations ORDER BY version')
      .all() as unknown as readonly { version: number; checksum: string }[];
    // Require a complete supported history: non-empty and a prefix of
    // the registry in order (the registry itself skips some numbers).
    // An empty registry or a partial history is not an application
    // backup, even if every checksum matches.
    if (rows.length === 0 || rows[0]!.version !== 1) {
      throw new Error('backup has an empty or non-baseline schema_migrations history');
    }
    rows.forEach((row, index) => {
      const expected = allMigrations[index]?.version;
      if (row.version !== expected) {
        throw new Error(
          `backup schema_migrations history is not a registry prefix (expected ${expected}, got ${row.version})`,
        );
      }
    });
    for (const row of rows) {
      const migration = byVersion.get(row.version);
      if (!migration) {
        throw new Error(`backup records unknown migration version ${row.version}`);
      }
      const accepted = [
        createHash('sha256').update(migration.sql.join('\n;\n')).digest('hex'),
        ...(migration.predecessorSql ?? []).map((sql) =>
          createHash('sha256').update(sql.join('\n;\n')).digest('hex'),
        ),
      ];
      if (!accepted.includes(row.checksum)) {
        throw new Error(
          `backup migration ${row.version} checksum mismatch (not a verified backup)`,
        );
      }
    }
  } finally {
    db.close();
  }
}

/**
 * Refuse to replace a target another process is actively writing. A corrupt
 * target (not a database) is replaceable — restoring over it is the
 * recovery path; anything else unexpected is refused.
 */
function assertTargetExclusivelyAccessible(path: string): void {
  if (!existsSync(path)) {
    return;
  }
  let db: DatabaseSync;
  try {
    db = new DatabaseSyncCtor(path);
  } catch (err) {
    if (isCorruptTargetError(err)) {
      // Corrupt/unreadable target: replacement is the recovery path.
      return;
    }
    throw new Error(`Restore target could not be opened: ${restoreMessage(err)}`, { cause: err });
  }
  try {
    db.exec('PRAGMA busy_timeout = 250');
    db.exec('BEGIN IMMEDIATE');
    db.exec('ROLLBACK');
  } catch (err) {
    // A corrupt target can surface here instead of at open: the file header
    // is only validated at the first file-touching statement, and the open
    // may succeed lazily. Restoring over it is still the recovery path.
    if (isCorruptTargetError(err)) {
      return;
    }
    throw new Error(
      `Restore target is not exclusively accessible — close all connections to ${path} and retry: ${restoreMessage(err)}`,
      { cause: err },
    );
  } finally {
    try {
      db.close();
    } catch {
      // Best-effort close of the probe connection.
    }
  }
}

/**
 * True for errors saying the target file is not a usable database
 * (26 = SQLITE_NOTADB, also used for encrypted files; 11 = SQLITE_CORRUPT).
 * Exported for unit tests (tests/unit/database-init.test.ts).
 */
export function isCorruptTargetError(err: unknown): boolean {
  const code = (err as { errcode?: number } | null)?.errcode;
  return (
    code === 26 ||
    code === 11 ||
    /not a database|malformed|encrypted|corrupt/i.test(restoreMessage(err))
  );
}
