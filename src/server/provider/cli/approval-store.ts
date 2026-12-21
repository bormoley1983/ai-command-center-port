import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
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

  /** Locked read-modify-write. `mutate` edits the freshly loaded snapshot and returns [result, changed]. */
  withTransaction<T>(mutate: (snapshot: ApprovalStoreSnapshot) => readonly [T, boolean]): {
    result: T;
    snapshot: ApprovalStoreSnapshot;
  } {
    mkdirSync(dirname(this.path), { recursive: true });
    const lockPath = `${this.path}.lock`;
    let fd: number | undefined;
    for (let attempt = 0; attempt < 2 && fd === undefined; attempt++) {
      try {
        fd = openSync(lockPath, 'wx');
        writeFileSync(fd, `${process.pid}\n${Date.now()}`);
      } catch {
        // Stale-owner recovery: if the recorded owner pid is dead, the
        // lock survived an abrupt exit — remove it and retry once.
        // A live owner (or unreadable lock) means genuine contention.
        let ownerPid: number | undefined;
        try {
          ownerPid = Number(readFileSync(lockPath, 'utf-8').split('\n')[0]);
        } catch {
          /* unreadable: treat as live */
        }
        const dead =
          ownerPid !== undefined &&
          Number.isInteger(ownerPid) &&
          ((): boolean => {
            try {
              process.kill(ownerPid, 0);
              return false;
            } catch {
              return true;
            }
          })();
        if (dead) {
          try {
            unlinkSync(lockPath);
          } catch {
            /* raced with another recovery; next attempt fails cleanly */
          }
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
      try {
        unlinkSync(lockPath);
      } catch {
        // lock already gone; nothing to release
      }
    }
  }
}
