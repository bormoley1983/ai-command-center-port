import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  fstatSync,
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
/** Test-only hooks to deterministically interleave a competing writer. */
export interface TransactionHooks {
  /** Runs after our owner token is written and read back, before load/mutate. */
  afterLockWrite?: (lockPath: string) => void;
  /** Test-only: runs after the initial owner read-back, before the re-check. */
  afterOwnershipReadback?: (lockPath: string) => void;
  /** Runs after mutate, immediately before the commit save. */
  beforeCommit?: (lockPath: string) => void;
}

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

  /** Remove `lockPath` only if it is still the exact file instance (dev+ino)
   *  and token checked. Renames to a unique trash name first (atomic claim);
   *  the trash is deleted only after re-verifying its identity, and a
   *  mismatch is restored if the path is free. A replacement owner's lock
   *  therefore cannot be deleted by a delayed check-then-unlink. */
  private removeLockIfOurs(
    lockPath: string,
    expected: { dev: number; ino: number; token: string },
  ): boolean {
    let cur;
    try {
      cur = statSync(lockPath);
    } catch {
      return false;
    }
    if (cur.dev !== expected.dev || cur.ino !== expected.ino) {
      return false;
    }
    try {
      if (readFileSync(lockPath, 'utf-8') !== expected.token) {
        return false;
      }
    } catch {
      return false;
    }
    const trash = `${lockPath}.trash-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    try {
      renameSync(lockPath, trash);
    } catch {
      return false;
    }
    let t;
    try {
      t = statSync(trash);
    } catch {
      return false;
    }
    if (
      t.dev !== expected.dev ||
      t.ino !== expected.ino ||
      readFileSync(trash, 'utf-8') !== expected.token
    ) {
      // Moved a different instance than checked: attempt restore.
      // On Windows rename fails if the path is now occupied, so this
      // can never replace a live owner's lock; if occupied, leave the
      // trash orphaned (fail-closed: its holder's pre-commit check fails).
      try {
        renameSync(trash, lockPath);
      } catch {
        /* occupied or gone */
      }
      return false;
    }
    try {
      unlinkSync(trash);
      return true;
    } catch {
      return false;
    }
  }

  /** Age (ms) after which an unowned or dead-owned lock may be reclaimed. */
  private static readonly STALE_LOCK_AGE_MS = 5000;

  private reclaimStaleLock(lockPath: string): boolean {
    const readRecord = ():
      { content: string; ageMs: number; dev: number; ino: number } | undefined => {
      try {
        const content = readFileSync(lockPath, 'utf-8');
        const st = statSync(lockPath);
        return { content, ageMs: Date.now() - st.mtimeMs, dev: st.dev, ino: st.ino };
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
    return this.removeLockIfOurs(lockPath, {
      dev: third.dev,
      ino: third.ino,
      token: first.content,
    });
  }

  /** Locked read-modify-write. `mutate` edits the freshly loaded snapshot and returns [result, changed]. */
  withTransaction<T>(
    mutate: (snapshot: ApprovalStoreSnapshot) => readonly [T, boolean],
    hooks: TransactionHooks = {},
  ): {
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
          hooks.afterOwnershipReadback?.(lockPath);
          if (readFileSync(lockPath, 'utf-8') !== token) {
            throw new Error(`Approval store ${this.path} lock ownership lost`);
          }
        } catch (writeErr) {
          let held;
          try {
            held = fstatSync(fd);
          } catch {
            held = undefined;
          }
          closeSync(fd);
          // Only remove the lock if it still names this acquisition.
          // If a contender reclaimed and replaced it while we were
          // paused, the pathname is the contender's and must survive.
          if (token !== undefined) {
            if (held) {
              this.removeLockIfOurs(lockPath, { dev: held.dev, ino: held.ino, token });
            }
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
    const assertOwnership = (): void => {
      if (readFileSync(lockPath, 'utf-8') !== token) {
        throw new Error(`Approval store ${this.path} lock ownership lost`);
      }
    };
    try {
      hooks.afterLockWrite?.(lockPath);
      assertOwnership();
      const snapshot = this.load();
      const [result, changed] = mutate(snapshot);
      if (changed) {
        hooks.beforeCommit?.(lockPath);
        assertOwnership(); // commit point: no save under a foreign lock
        this.save(snapshot);
        assertOwnership(); // committed state must not be published after loss
      }
      return { result, snapshot };
    } finally {
      let held;
      try {
        held = fstatSync(fd);
      } catch {
        held = undefined;
      }
      closeSync(fd);
      if (held && token !== undefined) {
        this.removeLockIfOurs(lockPath, { dev: held.dev, ino: held.ino, token });
      }
    }
  }
}
