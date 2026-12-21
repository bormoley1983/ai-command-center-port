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
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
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

/**
 * OS-level exclusive lock for Windows: a helper PowerShell process
 * holds a named .NET Mutex and writes a marker file once acquired.
 * The mutex is released by the OS when the helper exits — including
 * when the owning Node process dies — so there is no stale-lock
 * reclamation and no check-then-unlink window. The helper blocks on
 * stdin; Node signals release by writing a newline, and the OS
 * closing the stdin pipe on Node exit also terminates the helper.
 */
class WindowsMutexLock {
  private static readonly HELPER_SCRIPT =
    '$mutex = New-Object System.Threading.Mutex($false, $env:CLI_MUTEX_NAME)' +
    '; [void]$mutex.WaitOne()' +
    '; Set-Content -LiteralPath $env:CLI_MUTEX_MARKER -Value acquired -NoNewline' +
    '; $null = [Console]::ReadLine()' +
    '; Remove-Item -LiteralPath $env:CLI_MUTEX_MARKER -Force -ErrorAction SilentlyContinue' +
    '; $mutex.ReleaseMutex(); $mutex.Dispose()';

  private child: ChildProcess | undefined;
  private marker: string | undefined;

  constructor(private readonly key: string) {}

  acquire(): void {
    const hash = createHash('sha256').update(resolve(this.key)).digest('hex');
    this.marker = join(dirname(resolve(this.key)), `.mutex-${hash}.marker`);
    try {
      unlinkSync(this.marker);
    } catch {
      /* no stale marker */
    }
    this.child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', WindowsMutexLock.HELPER_SCRIPT],
      {
        env: {
          ...process.env,
          CLI_MUTEX_NAME: `CliApproval-${hash}`,
          CLI_MUTEX_MARKER: this.marker,
        },
        stdio: ['pipe', 'ignore', 'ignore'],
        windowsHide: true,
      },
    );
    const deadline = Date.now() + 10000;
    const wait = new Int32Array(new SharedArrayBuffer(4));
    while (Date.now() < deadline) {
      if (existsSync(this.marker)) {
        return;
      }
      if (this.child.exitCode !== null) {
        break;
      }
      Atomics.wait(wait, 0, 0, 5);
    }
    this.child.kill();
    throw new Error(`Approval store ${this.key} is locked by another writer`);
  }

  release(): void {
    const child = this.child;
    this.child = undefined;
    if (!child) {
      return;
    }
    try {
      child.stdin?.write('\n');
    } catch {
      /* already gone */
    }
    // Poll liveness synchronously: exitCode is only updated by the
    // event loop, which Atomics.wait blocks.
    const deadline = Date.now() + 5000;
    const wait = new Int32Array(new SharedArrayBuffer(4));
    const isAlive = (): boolean => {
      if (!child.pid) {
        return false;
      }
      try {
        process.kill(child.pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    while (isAlive() && Date.now() < deadline) {
      Atomics.wait(wait, 0, 0, 5);
    }
    if (isAlive()) {
      child.kill();
    }
  }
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
  /** Returns the retained unique private name on claim, undefined if held.
   *  The unique name is kept for the transaction: canonical and unique
   *  are the same inode, binding ownership to that inode. */
  private claimLock(lockPath: string, token: string): string | undefined {
    const unique = `${lockPath}.claim-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    try {
      writeFileSync(unique, token, { flag: 'wx' });
    } catch {
      return undefined;
    }
    try {
      linkSync(unique, lockPath);
      return unique;
    } catch {
      try {
        unlinkSync(unique);
      } catch {
        /* best effort */
      }
      return undefined;
    }
  }

  /** Stale handling (dead-owner only): require an aged lock, stable
   *  content+inode across two reads, and a confirmed-dead owner
   *  (ESRCH) — live owners are never reclaimed. The unlink is followed
   *  by a fresh atomic claim attempt, so a replacement arriving in
   *  between makes the claim fail rather than double-owning. */
  private reclaimStaleLock(lockPath: string, token: string): string | undefined {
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
    const third = readRecord();
    if (third?.content !== first.content || third.dev !== first.dev || third.ino !== first.ino) {
      return undefined;
    }
    // Serialize against a live holder's commit/release, then
    // re-validate the stale record INSIDE the guard so a competing
    // reclaimer/writer cannot swap the canonical path underneath us.
    if (!this.acquireGuardRecoverable(`${lockPath}.guard`, token)) {
      return undefined;
    }
    try {
      const underGuard = readRecord();
      if (
        underGuard?.content !== first.content ||
        underGuard?.dev !== first.dev ||
        underGuard?.ino !== first.ino
      ) {
        return undefined;
      }
      unlinkSync(lockPath);
    } catch {
      return undefined;
    } finally {
      this.releaseGuard(`${lockPath}.guard`, token);
    }
    return this.claimLock(lockPath, token);
  }

  /** Exclusive guard: wx creation is atomic, so exactly one of
   *  {commit, release, stale reclaim} is in its critical section. */
  private acquireGuard(guardPath: string, token: string): boolean {
    try {
      writeFileSync(guardPath, token, { flag: 'wx' });
      return true;
    } catch {
      return false;
    }
  }

  /** Acquire the guard, recovering an abandoned one: an aged guard
   *  whose owner pid is dead (or whose content is empty/partial from a
   *  crash between creation and write) is removed and retried once.
   *  Live owners' guards are never removed. */
  private acquireGuardRecoverable(guardPath: string, token: string): boolean {
    if (this.acquireGuard(guardPath, token)) {
      return true;
    }
    let record: { content: string; ageMs: number; dev: number; ino: number } | undefined;
    try {
      const st = statSync(guardPath);
      record = {
        content: readFileSync(guardPath, 'utf-8'),
        ageMs: Date.now() - st.mtimeMs,
        dev: st.dev,
        ino: st.ino,
      };
    } catch {
      return false;
    }
    if (record.ageMs < FileCliApprovalStore.STALE_LOCK_AGE_MS) {
      return false;
    }
    const ownerPid = Number(record.content.split('\n')[0]);
    if (Number.isInteger(ownerPid) && ownerPid > 0) {
      let dead = false;
      try {
        process.kill(ownerPid, 0);
      } catch (err) {
        dead = (err as NodeJS.ErrnoException).code === 'ESRCH';
      }
      if (!dead) {
        return false;
      }
    }
    // Move the guard aside and verify the moved inode/content before
    // deleting it: a concurrent recoverer that already replaced the
    // guard leaves a different inode in the trash, which is restored
    // (rename fails if a live guard now occupies the path).
    const trash = `${guardPath}.reclaim-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    try {
      renameSync(guardPath, trash);
      const moved = statSync(trash);
      if (
        moved.dev !== record.dev ||
        moved.ino !== record.ino ||
        readFileSync(trash, 'utf-8') !== record.content
      ) {
        try {
          renameSync(trash, guardPath);
        } catch {
          /* occupied or gone: leave trash orphaned */
        }
        return false;
      }
      unlinkSync(trash);
    } catch {
      return false;
    }
    return this.acquireGuard(guardPath, token);
  }

  private releaseGuard(guardPath: string, token: string): void {
    try {
      if (readFileSync(guardPath, 'utf-8') === token) {
        unlinkSync(guardPath);
      }
    } catch {
      /* foreign or gone */
    }
  }

  /** Release under the exclusive guard, only if the canonical lock
   *  still names this acquisition (same inode + token). A replacement
   *  (only possible after a takeover, which requires a dead owner and
   *  the guard) has a different inode and is left intact. */
  private releaseLock(lockPath: string, token: string, unique: string, ino: number): void {
    const guardPath = `${lockPath}.guard`;
    if (!this.acquireGuardRecoverable(guardPath, token)) {
      // Guard unavailable (e.g. an unaged orphan): never strand a
      // canonical claim naming this live process. Fall back to the
      // inode+token identity check for the canonical path; a
      // replacement has a different inode and is left intact.
      try {
        unlinkSync(unique);
      } catch {
        /* already gone */
      }
      try {
        const st = statSync(lockPath);
        if (st.ino === ino && readFileSync(lockPath, 'utf-8') === token) {
          unlinkSync(lockPath);
        }
      } catch {
        /* foreign, replaced or gone */
      }
      return;
    }
    try {
      try {
        unlinkSync(unique);
      } catch {
        /* already gone */
      }
      try {
        const st = statSync(lockPath);
        if (st.ino === ino && readFileSync(lockPath, 'utf-8') === token) {
          unlinkSync(lockPath);
        }
      } catch {
        /* foreign, replaced or gone */
      }
    } finally {
      this.releaseGuard(guardPath, token);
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
    if (process.platform === 'win32' && !process.env.CLI_APPROVAL_FS_LOCK) {
      // OS mutex: exclusive through the snapshot rename and through
      // process exit; no filesystem lock state to reclaim.
      mkdirSync(dirname(this.path), { recursive: true });
      const lock = new WindowsMutexLock(this.path);
      lock.acquire();
      try {
        const snapshot = this.load();
        const [result, changed] = mutate(snapshot);
        if (changed) {
          hooks.beforeCommit?.(`${this.path}.lock`);
          this.save(snapshot);
        }
        return { result, snapshot };
      } finally {
        lock.release();
      }
    }
    return this.withFilesystemTransaction(mutate, hooks);
  }

  private withFilesystemTransaction<T>(
    mutate: (snapshot: ApprovalStoreSnapshot) => readonly [T, boolean],
    hooks: TransactionHooks = {},
  ): {
    result: T;
    snapshot: ApprovalStoreSnapshot;
  } {
    mkdirSync(dirname(this.path), { recursive: true });
    const lockPath = `${this.path}.lock`;
    let token: string | undefined;
    let unique: string | undefined;
    let heldIno: number | undefined;
    for (let attempt = 0; attempt < 2 && token === undefined; attempt++) {
      const candidate = FileCliApprovalStore.makeToken();
      const claimed =
        this.claimLock(lockPath, candidate) ?? this.reclaimStaleLock(lockPath, candidate);
      if (claimed !== undefined) {
        token = candidate;
        unique = claimed;
        heldIno = statSync(claimed).ino;
        break;
      }
      throw new Error(`Approval store ${this.path} is locked by another writer`);
    }
    if (token === undefined || unique === undefined || heldIno === undefined) {
      throw new Error(`Approval store ${this.path} is locked by another writer`);
    }
    const assertOwnership = (): void => {
      try {
        const st = statSync(lockPath);
        if (st.ino !== heldIno || statSync(unique as string).ino !== heldIno) {
          throw new Error(`Approval store ${this.path} lock ownership lost`);
        }
      } catch (err) {
        if ((err as Error).message.includes('ownership lost')) {
          throw err;
        }
        throw new Error(`Approval store ${this.path} lock ownership lost`);
      }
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
        // Commit under the exclusive guard: a stale reclaim cannot
        // unlink/replace the canonical lock while the snapshot rename
        // runs, and vice versa.
        if (!this.acquireGuardRecoverable(`${lockPath}.guard`, token)) {
          throw new Error(`Approval store ${this.path} lock ownership lost`);
        }
        try {
          assertOwnership();
          this.save(snapshot);
          assertOwnership();
        } finally {
          this.releaseGuard(`${lockPath}.guard`, token);
        }
      }
      return { result, snapshot };
    } finally {
      this.releaseLock(lockPath, token, unique, heldIno);
    }
  }
}
