import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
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
export function withStoreLock<T>(path: string, fn: () => T, lockedMessage?: string): T {
  mkdirSync(dirname(path), { recursive: true });
  const lock = `${path}.lock`;
  const token = randomUUID();
  for (;;) {
    let fd: number;
    try {
      fd = openSync(lock, 'wx');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw e;
      }
      let stale = false;
      try {
        const owner = JSON.parse(readFileSync(lock, 'utf8')) as LockRecord;
        if (typeof owner.pid !== 'number' || !pidAlive(owner.pid)) {
          stale = true;
        }
      } catch {
        stale = false; // unreadable record: never displace a live owner blindly
      }
      if (!stale) {
        throw new StoreLockedError(lockedMessage);
      }
      try {
        rmSync(lock, { force: true });
      } catch {
        /* raced with another reclaimer; loop retries */
      }
      continue;
    }
    try {
      writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now(), token }));
    } catch {
      /* owner record is best-effort; pid/token still guard release */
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
}
