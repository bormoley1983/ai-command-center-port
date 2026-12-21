import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import type { CliApprovalRequest, CliDecision } from './adapter.js';

/**
 * Durable, synchronous approval persistence (M1-1a.2).
 * Mutations run as a locked read-modify-write transaction: acquire an
 * exclusive lock file, re-read the current snapshot, mutate it, save
 * atomically (sibling temp file + rename), release the lock, and only
 * then publish the new state in memory. A failed save therefore leaves
 * no in-memory state claiming a change was persisted, and overlapping
 * ledgers on one path cannot overwrite each other's records.
 */
export interface ApprovalStoreSnapshot {
  pending: CliApprovalRequest[];
  decided: Array<{ hostKey: string; decision: CliDecision }>;
}

export class FileCliApprovalStore {
  constructor(private readonly path: string) {}

  load(): ApprovalStoreSnapshot {
    if (!existsSync(this.path)) {
      return { pending: [], decided: [] };
    }
    const parsed = JSON.parse(readFileSync(this.path, 'utf-8')) as ApprovalStoreSnapshot;
    return { pending: parsed.pending ?? [], decided: parsed.decided ?? [] };
  }

  save(snapshot: ApprovalStoreSnapshot): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = join(
      dirname(this.path),
      `.${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`,
    );
    writeFileSync(tmp, JSON.stringify(snapshot, null, 2), 'utf-8');
    renameSync(tmp, this.path);
  }

  /** Age (ms) after which an unowned or dead-owned lock may be reclaimed. */
  private static readonly STALE_LOCK_AGE_MS = 5000;

  private reclaimStaleLock(lockPath: string): boolean {
    const readRecord = (): { content: string; ageMs: number } | undefined => {
      try {
        const content = readFileSync(lockPath, 'utf-8');
        const ageMs = Date.now() - statSync(lockPath).mtimeMs;
        return { content, ageMs };
      } catch {
        return undefined;
      }
    };
    const first = readRecord();
    if (first?.ageMs === undefined || first.ageMs < FileCliApprovalStore.STALE_LOCK_AGE_MS) {
      return false;
    }
    const second = readRecord();
    if (second?.content !== first.content) {
      return false;
    }
    const ownerPid = Number(first.content.split('\n')[0]);
    const emptyOrPartial =
      first.content.trim() === '' || !Number.isInteger(ownerPid) || ownerPid <= 0;
    if (!emptyOrPartial) {
      let confirmedDead = false;
      try {
        process.kill(ownerPid, 0);
      } catch (err) {
        // Only ESRCH (no such process) proves death; EPERM means the
        // owner exists but signal is not permitted — treat as live.
        confirmedDead = (err as NodeJS.ErrnoException).code === 'ESRCH';
      }
      if (!confirmedDead) {
        return false;
      }
    }
    // Final stability check immediately before removal.
    const third = readRecord();
    if (third?.content !== first.content) {
      return false;
    }
    try {
      unlinkSync(lockPath);
      return true;
    } catch {
      return false;
    }
  }

  /** Locked read-modify-write. `mutate` edits the freshly loaded snapshot and returns [result, changed]. */
  withTransaction<T>(mutate: (snapshot: ApprovalStoreSnapshot) => readonly [T, boolean]): {
    result: T;
    snapshot: ApprovalStoreSnapshot;
  } {
    mkdirSync(dirname(this.path), { recursive: true });
    const lockPath = `${this.path}.lock`;
    let fd: number | undefined;
    let token: string | undefined;
    for (let attempt = 0; attempt < 2 && fd === undefined; attempt++) {
      try {
        fd = openSync(lockPath, 'wx');
        try {
          token = `${process.pid}\n${Date.now()}\n${Math.random().toString(36).slice(2)}`;
          writeFileSync(fd, token);
          // Ownership verification: if a contender reclaimed this lock
          // while we were paused between creation and the owner write,
          // the pathname no longer names our acquisition — abort
          // rather than transact under a foreign lock.
          if (readFileSync(lockPath, 'utf-8') !== token) {
            throw new Error(`Approval store ${this.path} lock ownership lost`);
          }
        } catch (writeErr) {
          closeSync(fd);
          try {
            unlinkSync(lockPath);
          } catch {
            /* best-effort cleanup of our own just-created lock */
          }
          throw writeErr;
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw err;
        }
        // Stale-owner recovery: only reclaim an aged lock whose owner
        // record is stable across two reads and whose owner is
        // confirmed dead (ESRCH) — or, for a crash between lock
        // creation and the owner write, an aged empty/partial record.
        // Re-reading twice before unlink makes it very unlikely a
        // replacement owner's fresh lock is removed on stale data.
        if (this.reclaimStaleLock(lockPath)) {
          continue;
        }
        throw new Error(`Approval store ${this.path} is locked by another writer`);
      }
    }
    if (fd === undefined) {
      throw new Error(`Approval store ${this.path} is locked by another writer`);
    }
    try {
      const snapshot = this.load();
      const [result, changed] = mutate(snapshot);
      if (changed) {
        this.save(snapshot);
      }
      return { result, snapshot };
    } finally {
      closeSync(fd);
      // Release only if the pathname still names this acquisition;
      // never unlink a replacement owner's lock.
      try {
        if (readFileSync(lockPath, 'utf-8') === token) {
          unlinkSync(lockPath);
        }
      } catch {
        // lock already gone or foreign; nothing safe to release
      }
    }
  }
}
