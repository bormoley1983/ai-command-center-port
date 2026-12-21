import {
  existsSync,
  linkSync,
  mkdirSync,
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

  /** Age (ms) after which a dead owner's lock may be reclaimed. */
  private static readonly STALE_LOCK_AGE_MS = 5000;

  private static makeToken(): string {
    return `${process.pid}\n${Date.now()}\n${Math.random().toString(36).slice(2)}`;
  }

  /** Atomic exclusive claim: write the token to a unique private file,
   *  then linkSync it to the canonical lock path. Hard-link creation
   *  fails with EEXIST if the canonical path already exists, so exactly
   *  one contender claims the lock — no check-then-create window and no
   *  rename of a live lock. Returns the token on claim, undefined if held. */
  private claimLock(lockPath: string, token: string): boolean {
    const unique = `${lockPath}.claim-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    try {
      writeFileSync(unique, token, { flag: 'wx' });
    } catch {
      return false;
    }
    try {
      linkSync(unique, lockPath);
      return true;
    } catch {
      return false;
    } finally {
      try {
        unlinkSync(unique);
      } catch {
        /* already claimed via canonical */
      }
    }
  }

  /** Stale handling (dead-owner only): require an aged lock, stable
   *  content+inode across two reads, and a confirmed-dead owner
   *  (ESRCH) — live owners are never reclaimed. The unlink is followed
   *  by a fresh atomic claim attempt, so a replacement arriving in
   *  between makes the claim fail rather than double-owning. */
  private reclaimStaleLock(lockPath: string, token: string): boolean {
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
    if (!first || first.ageMs < FileCliApprovalStore.STALE_LOCK_AGE_MS) {
      return false;
    }
    const second = readRecord();
    if (second?.content !== first.content || second.dev !== first.dev || second.ino !== first.ino) {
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
        confirmedDead = (err as NodeJS.ErrnoException).code === 'ESRCH';
      }
      if (!confirmedDead) {
        return false;
      }
    }
    const third = readRecord();
    if (third?.content !== first.content || third.dev !== first.dev || third.ino !== first.ino) {
      return false;
    }
    try {
      unlinkSync(lockPath);
    } catch {
      return false;
    }
    return this.claimLock(lockPath, token);
  }

  /** Release only if the canonical lock still names this acquisition.
   *  A replacement (only possible after a takeover, which requires a
   *  dead owner) has a different token and is left intact; the owner's
   *  pre-commit token check also fails closed if the path vanished. */
  private releaseLock(lockPath: string, token: string): void {
    try {
      if (readFileSync(lockPath, 'utf-8') === token) {
        unlinkSync(lockPath);
      }
    } catch {
      /* foreign or gone */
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
    for (let attempt = 0; attempt < 2 && token === undefined; attempt++) {
      const candidate = FileCliApprovalStore.makeToken();
      if (this.claimLock(lockPath, candidate)) {
        token = candidate;
        break;
      }
      if (this.reclaimStaleLock(lockPath, candidate)) {
        token = candidate;
        break;
      }
      throw new Error(`Approval store ${this.path} is locked by another writer`);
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
      hooks.afterOwnershipReadback?.(lockPath);
      assertOwnership();
      hooks.afterLockWrite?.(lockPath);
      assertOwnership();
      const snapshot = this.load();
      const [result, changed] = mutate(snapshot);
      if (changed) {
        hooks.beforeCommit?.(lockPath);
        assertOwnership(); // commit point: snapshot rename only while we own the lock
        this.save(snapshot);
        assertOwnership();
      }
      return { result, snapshot };
    } finally {
      this.releaseLock(lockPath, token);
    }
  }
}
