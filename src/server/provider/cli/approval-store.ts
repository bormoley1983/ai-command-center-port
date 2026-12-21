import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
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

  /** Age (ms) after which an unowned or dead-owned lock may be taken over. */
  private static readonly STALE_LOCK_AGE_MS = 5000;

  /** Lock file is NEVER unlinked or renamed: pathname+inode are stable for
   *  the store's life. Exclusion is by owner token in that one file.
   *  Takeover overwrites the token in place and re-reads; only the last
   *  writer whose re-read still names its token owns the lock, so a
   *  delayed reclaimer cannot displace a live owner — it loses the
   *  re-read and aborts, and the owner's pre-commit token check still
   *  catches any takeover that did win. */
  private tryTakeover(lockPath: string): string | undefined {
    const readRecord = ():
      { content: string; ageMs: number; dev: number; ino: number } | undefined => {
      try {
        const st = statSync(lockPath);
        return {
          content: readFileSync(lockPath, 'utf-8'),
          ageMs: Date.now() - st.mtimeMs,
          dev: st.dev,
          ino: st.ino,
        };
      } catch {
        return undefined;
      }
    };
    const first = readRecord();
    const released = first?.content.split('\n')[0] === '0';
    if (!first || (!released && first.ageMs < FileCliApprovalStore.STALE_LOCK_AGE_MS)) {
      return undefined;
    }
    const second = readRecord();
    if (second?.content !== first.content || second.dev !== first.dev || second.ino !== first.ino) {
      return undefined;
    }
    const ownerPid = Number(first.content.split('\n')[0]);
    const emptyOrPartial =
      first.content.trim() === '' || !Number.isInteger(ownerPid) || ownerPid <= 0;
    if (!emptyOrPartial) {
      let confirmedDead = false;
      try {
        process.kill(ownerPid, 0);
      } catch (err) {
        confirmedDead = (err as NodeJS.ErrnoException).code === 'ESRCH';
      }
      if (!confirmedDead) {
        return undefined;
      }
    }
    const token = `${process.pid}\n${Date.now()}\n${Math.random().toString(36).slice(2)}`;
    try {
      writeFileSync(lockPath, token);
      const after = readRecord();
      if (after?.content !== token || after?.dev !== first.dev || after?.ino !== first.ino) {
        return undefined;
      }
      return token;
    } catch {
      return undefined;
    }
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
    let token: string | undefined;
    // Acquire: exclusive create, or in-place takeover of a stale/dead
    // lock. The lock file is never unlinked, so there is no
    // check-then-unlink window for a delayed contender.
    for (let attempt = 0; attempt < 2 && token === undefined; attempt++) {
      let fd: number | undefined;
      try {
        fd = openSync(lockPath, 'wx');
        token = `${process.pid}\n${Date.now()}\n${Math.random().toString(36).slice(2)}`;
        try {
          writeFileSync(fd, token);
          if (readFileSync(lockPath, 'utf-8') !== token) {
            throw new Error(`Approval store ${this.path} lock ownership lost`);
          }
          hooks.afterOwnershipReadback?.(lockPath);
          if (readFileSync(lockPath, 'utf-8') !== token) {
            throw new Error(`Approval store ${this.path} lock ownership lost`);
          }
        } catch (writeErr) {
          closeSync(fd);
          // Clear only if still ours; never delete the lock file.
          try {
            if (readFileSync(lockPath, 'utf-8') === token) {
              writeFileSync(lockPath, `0\n${Date.now()}`);
            }
          } catch {
            /* keep foreign token */
          }
          throw writeErr;
        }
        closeSync(fd);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw err;
        }
        token = this.tryTakeover(lockPath);
        if (token === undefined) {
          throw new Error(`Approval store ${this.path} is locked by another writer`);
        }
        // Verify the takeover still names us after the hook surface.
        hooks.afterOwnershipReadback?.(lockPath);
        if (readFileSync(lockPath, 'utf-8') !== token) {
          throw new Error(`Approval store ${this.path} lock ownership lost`);
        }
      }
    }
    if (token === undefined) {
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
        assertOwnership(); // commit point: snapshot rename only while we own the token
        this.save(snapshot);
        assertOwnership();
      }
      return { result, snapshot };
    } finally {
      // Release in place, only if still ours; file (and inode) persist.
      try {
        if (readFileSync(lockPath, 'utf-8') === token) {
          writeFileSync(lockPath, `0\n${Date.now()}`);
        }
      } catch {
        /* foreign or gone */
      }
    }
  }
}
