import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { CliApprovalRequest, CliDecision } from './adapter.js';

// node:sqlite is a Node builtin that Vite's bundled resolver (and some
// test runner pipelines) do not yet recognize. Loading it through
// createRequire keeps the import working under vitest, tsx, and
// compiled ESM output alike (same pattern as src/server/db/database.ts).
const nodeRequire = createRequire(import.meta.url);
const { DatabaseSync: DatabaseSyncCtor } = nodeRequire(
  'node:sqlite',
) as typeof import('node:sqlite');

/**
 * Durable approval persistence (M1-1a.2), backed by `node:sqlite`
 * (ADR 0003). The whole snapshot lives in a single row; every
 * mutation runs inside a `BEGIN IMMEDIATE` transaction, so concurrent
 * writers serialize at the SQLite level across processes and
 * platforms, and a crash mid-transaction rolls back cleanly. There
 * are no lock or guard files to reclaim.
 */
/** Test-only hooks for transaction interleaving. */
export interface TransactionHooks {
  /** Runs after the transaction begins, before the snapshot is read. */
  afterLockWrite?: (lockPath: string) => void;
  /** Test-only: runs after the initial snapshot read, before mutation. */
  afterOwnershipReadback?: (lockPath: string) => void;
  /** Runs after mutate, immediately before the commit write. */
  beforeCommit?: (lockPath: string) => void;
}

export interface ApprovalStoreSnapshot {
  pending: CliApprovalRequest[];
  decided: Array<{ hostKey: string; decision: CliDecision }>;
}

export class FileCliApprovalStore {
  constructor(private readonly path: string) {}

  private open(): DatabaseSync {
    mkdirSync(dirname(this.path), { recursive: true });
    this.importLegacyJsonIfPresent();
    const db = new DatabaseSyncCtor(this.path);
    try {
      db.exec('PRAGMA busy_timeout = 10000');
      try {
        db.exec('PRAGMA journal_mode = WAL');
      } catch {
        /* WAL unavailable on this filesystem; transactions still serialize */
      }
      db.exec(
        'CREATE TABLE IF NOT EXISTS approval_snapshot (' +
          'id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL)',
      );
      this.importLegacyFileIfRowAbsent(db);
    } catch (err) {
      db.close();
      throw err;
    }
    return db;
  }

  /** Detect a pre-SQLite JSON snapshot at the store path and move it
   *  aside so the file can open as a database; the moved snapshot is
   *  imported idempotently by importLegacyFileIfRowAbsent. */
  private importLegacyJsonIfPresent(): void {
    if (!existsSync(this.path)) {
      return;
    }
    let head: Buffer;
    try {
      head = readFileSync(this.path, { flag: 'r' }).subarray(0, 16);
    } catch {
      return;
    }
    if (head.length === 0 || head.subarray(0, 15).toString('utf-8') === 'SQLite format 3') {
      return;
    }
    const trimmed = head.toString('utf-8').trimStart();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      renameSync(this.path, `${this.path}.legacy.json`);
    }
  }

  private importLegacyFileIfRowAbsent(db: DatabaseSync): void {
    const row = db.prepare('SELECT data FROM approval_snapshot WHERE id = 1').get();
    if (row) {
      return;
    }
    const dir = dirname(this.path);
    const prefix = `${basename(this.path)}.legacy.`;
    let candidates: string[] = [];
    try {
      candidates = readdirSync(dir).filter((name) => name.startsWith(prefix));
    } catch {
      return;
    }
    for (const name of candidates) {
      const legacyPath = join(dir, name);
      try {
        const parsed = JSON.parse(readFileSync(legacyPath, 'utf-8')) as ApprovalStoreSnapshot;
        db.exec('BEGIN IMMEDIATE');
        try {
          this.writeSnapshot(db, { pending: parsed.pending ?? [], decided: parsed.decided ?? [] });
          db.exec('COMMIT');
        } catch (err) {
          db.exec('ROLLBACK');
          throw err;
        }
        rmSync(legacyPath);
        return;
      } catch {
        /* unreadable legacy file: leave it and keep the empty store */
        return;
      }
    }
  }

  private readSnapshot(db: DatabaseSync): ApprovalStoreSnapshot {
    const row = db.prepare('SELECT data FROM approval_snapshot WHERE id = 1').get() as
      { data: string } | undefined;
    if (!row) {
      return { pending: [], decided: [] };
    }
    const parsed = JSON.parse(row.data) as ApprovalStoreSnapshot;
    return { pending: parsed.pending ?? [], decided: parsed.decided ?? [] };
  }

  private writeSnapshot(db: DatabaseSync, snapshot: ApprovalStoreSnapshot): void {
    db.prepare(
      'INSERT INTO approval_snapshot (id, data) VALUES (1, ?) ' +
        'ON CONFLICT (id) DO UPDATE SET data = excluded.data',
    ).run(JSON.stringify(snapshot));
  }

  load(): ApprovalStoreSnapshot {
    const db = this.open();
    try {
      return this.readSnapshot(db);
    } finally {
      db.close();
    }
  }

  save(snapshot: ApprovalStoreSnapshot): void {
    const db = this.open();
    try {
      db.exec('BEGIN IMMEDIATE');
      try {
        this.writeSnapshot(db, snapshot);
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    } finally {
      db.close();
    }
  }

  /** Serialized read-modify-write under BEGIN IMMEDIATE. `mutate`
   *  edits the freshly loaded snapshot and returns [result, changed]. */
  withTransaction<T>(
    mutate: (snapshot: ApprovalStoreSnapshot) => readonly [T, boolean],
    hooks: TransactionHooks = {},
  ): {
    result: T;
    snapshot: ApprovalStoreSnapshot;
  } {
    const db = this.open();
    try {
      db.exec('BEGIN IMMEDIATE');
      try {
        hooks.afterLockWrite?.(`${this.path}.lock`);
        const snapshot = this.readSnapshot(db);
        hooks.afterOwnershipReadback?.(`${this.path}.lock`);
        const [result, changed] = mutate(snapshot);
        if (changed) {
          hooks.beforeCommit?.(`${this.path}.lock`);
          this.writeSnapshot(db, snapshot);
        }
        db.exec('COMMIT');
        return { result, snapshot };
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    } finally {
      db.close();
    }
  }
}
