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
/**
 * Single-writer lock via exclusive-create. An abandoned lock (owner pid
 * dead, or older than 60s) is reclaimed; a live owner's lock is never
 * displaced.
 */
export function withStoreLock<T>(path: string, fn: () => T, lockedMessage?: string): T {
  mkdirSync(dirname(path), { recursive: true });
  const lock = `${path}.lock`;
  for (let attempt = 0; attempt < 2; attempt++) {
    let fd: number;
    try {
      fd = openSync(lock, 'wx');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw e;
      }
      let stale = false;
      try {
        const st = statSync(lock);
        if (Date.now() - st.mtimeMs > 60_000) {
          stale = true;
        } else {
          const owner = JSON.parse(readFileSync(lock, 'utf8')) as { pid?: unknown };
          if (typeof owner.pid === 'number' && !pidAlive(owner.pid)) {
            stale = true;
          }
        }
      } catch {
        stale = false;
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
      writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
    } catch {
      /* owner record is best-effort; age fallback still applies */
    }
    try {
      return fn();
    } finally {
      closeSync(fd);
      try {
        unlinkSync(lock);
      } catch {
        /* lock already gone */
      }
    }
  }
  throw new StoreLockedError(lockedMessage);
}
