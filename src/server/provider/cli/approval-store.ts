import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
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

  /** Canonical SQLite target (resolves legacy JSON snapshots and FS aliases). */
  canonicalTarget(): string {
    const target =
      this.isSqliteSnapshot(`${this.path}.db`) || !this.isSqliteSnapshot(this.path)
        ? `${this.path}.db`
        : this.path;
    try {
      return realpathSync.native(target);
    } catch {
      return resolve(target);
    }
  }

  private open(): DatabaseSync {
    mkdirSync(dirname(this.path), { recursive: true });
    // A pre-SQLite JSON snapshot is imported from its unchanged file
    // into a separate SQLite sibling (`<path>.db`). SQLite itself
    // coordinates concurrent importers: the import runs inside
    // BEGIN IMMEDIATE with ON CONFLICT DO NOTHING, so a delayed
    // importer never overwrites a newer committed row. The JSON file
    // is never renamed or deleted, so no claim/migration race exists.
    // The store lives at the sibling `<path>.db`. An existing SQLite
    // database at the established path (written by an earlier
    // revision) is used only when no sibling exists yet; when both
    // exist, the sibling is authoritative and the in-place row is
    // merged into it (by hostKey, never replaced or deleted).
    const sibling = `${this.path}.db`;
    const dbPath = this.isSqliteSnapshot(sibling)
      ? sibling
      : this.isSqliteSnapshot(this.path)
        ? this.path
        : sibling;
    const jsonSource = this.isJsonSnapshot(this.path) ? this.path : undefined;
    const db = new DatabaseSyncCtor(dbPath);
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
      db.exec(
        'CREATE TABLE IF NOT EXISTS approval_imports (source TEXT PRIMARY KEY, imported_at INTEGER NOT NULL)',
      );
      if (jsonSource !== undefined) {
        this.importJsonSnapshot(db, jsonSource);
      }
      if (dbPath !== this.path && this.isSqliteSnapshot(this.path)) {
        this.mergeSnapshotFrom(db, this.path);
      }
    } catch (err) {
      db.close();
      throw err;
    }
    return db;
  }

  /** Merge the approval row from another SQLite store file into this
   *  connection, unioning pending/decided entries by hostKey. Entries
   *  already present here take precedence; the source file is opened
   *  read-only and left untouched. */
  private mergeSnapshotFrom(db: DatabaseSync, sourcePath: string): void {
    let source: DatabaseSync;
    try {
      source = new DatabaseSyncCtor(sourcePath, { readOnly: true });
    } catch {
      return;
    }
    try {
      let incoming: ApprovalStoreSnapshot;
      try {
        const row = source.prepare('SELECT data FROM approval_snapshot WHERE id = 1').get() as
          { data: string } | undefined;
        if (!row) {
          return;
        }
        incoming = JSON.parse(row.data) as ApprovalStoreSnapshot;
      } catch {
        return;
      }
      // Stable migration identity: equivalent spellings of the same
      // file (e.g. different casing on a case-insensitive filesystem)
      // resolve to one canonical real path, so the import-once marker
      // is shared across spellings.
      let importKey: string;
      try {
        importKey = realpathSync(sourcePath);
      } catch {
        importKey = resolve(sourcePath);
      }
      // realpathSync preserves the caller's casing on Windows/macOS;
      // fold it so equivalent spellings share one import-once key.
      if (process.platform === 'win32' || process.platform === 'darwin') {
        importKey = importKey.toLowerCase();
      }
      db.exec('BEGIN IMMEDIATE');
      try {
        // Import-once marker, written in the same transaction as the
        // merge: later opens skip the source entirely, so a
        // replacement save can durably delete entries without the
        // preserved source reintroducing them.
        // Accept markers written under any spelling of this source:
        // normalize each stored marker the same way as importKey and
        // compare canonical identities, so a marker recorded through
        // a differently-cased path by an earlier revision still
        // blocks a re-import. Backfill the canonical key before
        // returning so future opens hit the fast path.
        const normalizeMarker = (stored: string): string => {
          let key: string;
          try {
            key = realpathSync(stored);
          } catch {
            key = resolve(stored);
          }
          return process.platform === 'win32' || process.platform === 'darwin'
            ? key.toLowerCase()
            : key;
        };
        const existing = db.prepare('SELECT source FROM approval_imports').all() as Array<{
          source: string;
        }>;
        if (existing.some((row) => normalizeMarker(row.source) === importKey)) {
          const insertMarker = db.prepare(
            'INSERT OR IGNORE INTO approval_imports (source, imported_at) VALUES (?, ?)',
          );
          insertMarker.run(importKey, Date.now());
          if (sourcePath !== importKey) {
            insertMarker.run(sourcePath, Date.now());
          }
          db.exec('COMMIT');
          return;
        }
        const current = this.readSnapshot(db);
        const seenPending = new Set(current.pending.map((r) => r.hostKey));
        const seenDecided = new Set(current.decided.map((r) => r.hostKey));
        const pending = [
          ...current.pending,
          ...(incoming.pending ?? []).filter((r) => !seenPending.has(r.hostKey)),
        ];
        const decided = [
          ...current.decided,
          ...(incoming.decided ?? []).filter((r) => !seenDecided.has(r.hostKey)),
        ];
        if (
          pending.length !== current.pending.length ||
          decided.length !== current.decided.length
        ) {
          this.writeSnapshot(db, { pending, decided });
        }
        const insertMarker = db.prepare(
          'INSERT OR IGNORE INTO approval_imports (source, imported_at) VALUES (?, ?)',
        );
        insertMarker.run(importKey, Date.now());
        if (sourcePath !== importKey) {
          insertMarker.run(sourcePath, Date.now());
        }
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    } finally {
      source.close();
    }
  }

  /** True when the file exists and starts with the SQLite header. */
  private isSqliteSnapshot(path: string): boolean {
    try {
      const head = readFileSync(path, { flag: 'r' }).subarray(0, 15);
      return head.toString('utf-8') === 'SQLite format 3';
    } catch {
      return false;
    }
  }

  /** True when the file exists and holds a JSON snapshot rather than
   *  a SQLite database (which starts with 'SQLite format 3'). */
  private isJsonSnapshot(path: string): boolean {
    try {
      const head = readFileSync(path, { flag: 'r' }).subarray(0, 16);
      if (head.length === 0) {
        return false;
      }
      if (head.subarray(0, 15).toString('utf-8') === 'SQLite format 3') {
        return false;
      }
      const trimmed = head.toString('utf-8').trimStart();
      return trimmed.startsWith('{') || trimmed.startsWith('[');
    } catch {
      return false;
    }
  }

  /** Import a legacy JSON snapshot into the SQLite row, only if no
   *  row exists yet. Runs inside BEGIN IMMEDIATE so concurrent
   *  importers serialize on SQLite's own lock. */
  private importJsonSnapshot(db: DatabaseSync, jsonPath: string): void {
    let parsed: ApprovalStoreSnapshot;
    try {
      parsed = JSON.parse(readFileSync(jsonPath, 'utf-8')) as ApprovalStoreSnapshot;
    } catch {
      return; // unreadable legacy file: keep the empty store
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(
        'INSERT INTO approval_snapshot (id, data) VALUES (1, ?) ON CONFLICT (id) DO NOTHING',
      ).run(JSON.stringify({ pending: parsed.pending ?? [], decided: parsed.decided ?? [] }));
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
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
