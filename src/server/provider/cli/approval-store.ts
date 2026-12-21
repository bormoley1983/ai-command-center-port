import { createRequire } from 'node:module';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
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
    this.moveLegacyJsonAside();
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

  /** Serialize the JSON→SQLite format transition across processes:
   *  exactly one opener holds the exclusive `.migrating` claim (wx
   *  creation) while it detects and moves a legacy JSON snapshot
   *  aside. Other openers wait for the claim to clear (or give up
   *  after a bounded wait) and then open the database normally, so a
   *  delayed opener never renames a freshly created database. */
  private moveLegacyJsonAside(): void {
    const claimPath = `${this.path}.migrating`;
    const claimToken = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2)}`;
    let claimed = false;
    for (let attempt = 0; attempt < 4 && !claimed; attempt++) {
      try {
        writeFileSync(claimPath, claimToken, { flag: 'wx' });
        claimed = true;
      } catch {
        if (this.recoverAbandonedClaim(claimPath)) {
          continue; // abandoned claim cleared; retry acquisition
        }
        // A live migrator holds the claim: wait for the transition to
        // finish, then retry. Never open SQLite while migration is
        // incomplete — an unmigrated JSON snapshot is not a database.
        if (!this.waitForClaimClear(claimPath)) {
          throw new Error(
            `Approval store ${this.path} migration is in progress; retry after the current opener finishes`,
          );
        }
      }
    }
    if (!claimed) {
      throw new Error(
        `Approval store ${this.path} migration is in progress; retry after the current opener finishes`,
      );
    }
    try {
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
        renameSync(this.path, `${this.path}.legacy.${process.pid}-${Date.now()}`);
      }
    } finally {
      if (claimed) {
        try {
          if (readFileSync(claimPath, 'utf-8') === claimToken) {
            rmSync(claimPath);
          }
        } catch {
          /* gone */
        }
      }
    }
  }

  /** Wait (bounded) for a live migrator's claim to clear. Returns
   *  false when the claim is still held after the timeout. */
  private waitForClaimClear(claimPath: string): boolean {
    for (let i = 0; i < 1000 && existsSync(claimPath); i++) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
    return !existsSync(claimPath);
  }

  /** Recover a `.migrating` claim left by a process that exited before
   *  its transition completed: only when the claim is aged and its
   *  owner pid is dead (or unparseable). The claim is moved aside and
   *  the moved inode/content re-verified before deletion. Returns
   *  false when a live owner still holds it — callers wait instead. */
  private recoverAbandonedClaim(claimPath: string): boolean {
    let record: { content: string; ageMs: number; dev: number; ino: number };
    try {
      const st = statSync(claimPath);
      record = {
        content: readFileSync(claimPath, 'utf-8'),
        ageMs: Date.now() - st.mtimeMs,
        dev: st.dev,
        ino: st.ino,
      };
    } catch {
      return true; // claim vanished; retry acquisition
    }
    if (record.ageMs < 2000) {
      return false; // fresh claim: live transition in progress
    }
    const ownerPid = Number(record.content.split(':')[0]);
    if (Number.isInteger(ownerPid) && ownerPid > 0) {
      let dead = false;
      try {
        process.kill(ownerPid, 0);
      } catch (err) {
        dead = (err as NodeJS.ErrnoException).code === 'ESRCH';
      }
      if (!dead) {
        return false;
      } // live owner, however old the claim
    }
    // Re-verify identity immediately before moving the claim aside;
    // a replacement claim is never moved, and a mismatched move is
    // restored (rename fails when a live claim occupies the path).
    try {
      const st = statSync(claimPath);
      if (
        st.dev !== record.dev ||
        st.ino !== record.ino ||
        readFileSync(claimPath, 'utf-8') !== record.content
      ) {
        return false;
      }
    } catch {
      return false;
    }
    const trash = `${claimPath}.reclaim-${process.pid}-${Date.now()}`;
    try {
      renameSync(claimPath, trash);
      const moved = statSync(trash);
      if (
        moved.dev !== record.dev ||
        moved.ino !== record.ino ||
        readFileSync(trash, 'utf-8') !== record.content
      ) {
        try {
          renameSync(trash, claimPath);
        } catch {
          /* occupied */
        }
        return false;
      }
      unlinkSync(trash);
      return true; // retry acquisition
    } catch {
      return false;
    }
  }

  /** Import a moved-aside legacy snapshot only if the row is still
   *  absent, checked inside BEGIN IMMEDIATE with a DO NOTHING insert,
   *  so a concurrent importer or a normal write that lands first is
   *  never overwritten. The legacy file is deleted only after COMMIT. */
  private importLegacyFileIfRowAbsent(db: DatabaseSync): void {
    const dir = dirname(this.path);
    const prefix = `${basename(this.path)}.legacy.`;
    let candidates: string[] = [];
    try {
      // Case-insensitive match only where the filesystem itself is
      // case-insensitive (Windows, macOS): differently-cased spellings
      // then resolve to the same store. On case-sensitive filesystems
      // each spelling is a distinct store and must never cross-import.
      const caseInsensitive = process.platform === 'win32' || process.platform === 'darwin';
      candidates = readdirSync(dir).filter((name) =>
        caseInsensitive
          ? name.toLowerCase().startsWith(prefix.toLowerCase())
          : name.startsWith(prefix),
      );
    } catch {
      return;
    }
    for (const name of candidates) {
      const legacyPath = join(dir, name);
      let parsed: ApprovalStoreSnapshot;
      try {
        parsed = JSON.parse(readFileSync(legacyPath, 'utf-8')) as ApprovalStoreSnapshot;
      } catch {
        return; // unreadable legacy file: keep the empty store
      }
      db.exec('BEGIN IMMEDIATE');
      let inserted = false;
      try {
        inserted =
          db
            .prepare(
              'INSERT INTO approval_snapshot (id, data) VALUES (1, ?) ON CONFLICT (id) DO NOTHING',
            )
            .run(JSON.stringify({ pending: parsed.pending ?? [], decided: parsed.decided ?? [] }))
            .changes > 0;
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
      // Delete the backup only if this import actually included it;
      // otherwise a newer committed row must not lose its only copy.
      if (inserted) {
        try {
          rmSync(legacyPath);
        } catch {
          /* a later opener will retry the (now no-op) import */
        }
      }
      return;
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
