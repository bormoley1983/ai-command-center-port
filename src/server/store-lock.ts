import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';

export class StoreLockedError extends Error {
  constructor(message = 'State is locked by another writer') {
    super(message);
  }
}
function readLockRecord(lock: string): LockRecord | null {
  try {
    const st = statSync(lock);
    // A record being published (owner created the file but has not
    // written JSON yet) looks corrupt for a brief window. Never reclaim
    // a young unreadable lock.
    const age = Date.now() - st.mtimeMs;
    const raw = readFileSync(lock, 'utf8');
    if (raw.trim() === '' && age < RECORD_GRACE_MS) {
      return { pid: process.pid }; // owner may still be publishing its record
    }
    try {
      return JSON.parse(raw) as LockRecord;
    } catch {
      // Past the grace window an unreadable record is an abandoned
      // lock (owner died before publishing); reclaim it.
      return age >= RECORD_GRACE_MS ? {} : { pid: process.pid };
    }
  } catch {
    return null;
  }
}
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}
interface LockRecord {
  pid?: unknown;
  at?: unknown;
  token?: unknown;
}
/**
 * Single-writer lock via exclusive-create with an ownership token. A
 * lock is reclaimed only when its owner pid is provably dead (or the
 * record is missing/corrupt and the pid is dead/absent); age alone
 * never displaces a live writer. Release unlinks only when the
 * on-disk token still matches ours, so a suspended writer returning
 * after a reclaim cannot remove a replacement owner's lock.
 */
const RECORD_GRACE_MS = 2000;
const CLAIM_GRACE_MS = 2000;
const MAX_ATTEMPTS = 100;

export function withStoreLock<T>(path: string, fn: () => T, lockedMessage?: string): T {
  mkdirSync(dirname(path), { recursive: true });
  const lock = `${path}.lock`;
  const token = randomUUID();
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    let fd: number;
    try {
      fd = openSync(lock, 'wx');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw e;
      }
      // Ownership-safe reclaim: observe the current owner, then claim
      // recovery with an exclusive claim file. Only the contender that
      // wins the claim may remove the observed lock, and it re-verifies
      // that the on-disk record is still the one it observed before
      // removing it. A contender that loses the claim (or finds the
      // record changed) retries against the new owner instead of
      // deleting a replacement lock.
      const observed = readLockRecord(lock);
      // Unparseable/empty record: claimers write atomically via rename,
      // so this cannot be a live writer's claim.
      const stale =
        observed === null || typeof observed.pid !== 'number' || !pidAlive(observed.pid);
      if (!stale) {
        throw new StoreLockedError(lockedMessage);
      }
      // A single fixed claim path: only one contender can win the
      // exclusive create, so only one may reclaim the observed lock.
      const claim = `${lock}.claim`;
      try {
        const claimFd = openSync(claim, 'wx');
        closeSync(claimFd);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw e;
        }
        // An abandoned claim (owner crashed after exclusive creation)
        // must not block recovery forever: once past the grace window,
        // remove it and retry; a young claim belongs to a live reclaimer.
        try {
          if (Date.now() - statSync(claim).mtimeMs >= CLAIM_GRACE_MS) {
            rmSync(claim, { force: true });
          }
        } catch {
          /* claim vanished concurrently; retry against its result */
        }
        continue;
      }
      try {
        if (JSON.stringify(readLockRecord(lock)) === JSON.stringify(observed)) {
          rmSync(lock, { force: true });
        }
      } finally {
        rmSync(claim, { force: true });
      }
      continue;
    }
    try {
      writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now(), token }));
    } catch (e) {
      // Never enter the critical section with an unpublished owner
      // record: the lock would look abandoned and be reclaimable.
      closeSync(fd);
      rmSync(lock, { force: true });
      throw e;
    }
    try {
      return fn();
    } finally {
      closeSync(fd);
      try {
        const current = JSON.parse(readFileSync(lock, 'utf8')) as LockRecord;
        if (current.token === token) {
          unlinkSync(lock);
        }
      } catch {
        /* lock already gone or unreadable; leave it for the next owner */
      }
    }
  }
  throw new StoreLockedError(lockedMessage);
}
