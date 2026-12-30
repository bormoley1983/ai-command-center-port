import { mkdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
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
interface ClaimRecord {
  pid?: unknown;
  token?: unknown;
  at?: unknown;
}
function readClaimRecord(claim: string): ClaimRecord | null {
  try {
    return JSON.parse(readFileSync(claim, 'utf8')) as ClaimRecord;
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
const MAX_ATTEMPTS = 100;

export function withStoreLock<T>(path: string, fn: () => T, lockedMessage?: string): T {
  mkdirSync(dirname(path), { recursive: true });
  const lock = `${path}.lock`;
  const token = randomUUID();
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    try {
      // Single exclusive-create write: the owner record is published
      // atomically with acquisition, never in a separate step.
      writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now(), token }), {
        flag: 'wx',
      });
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
      // Unparseable/empty record: claimers publish atomically via
      // so this cannot be a live writer's claim.
      const stale =
        observed === null || typeof observed.pid !== 'number' || !pidAlive(observed.pid);
      if (!stale) {
        throw new StoreLockedError(lockedMessage);
      }
      // A single fixed claim path: only one contender can win the
      // exclusive create, so only one may reclaim the observed lock.
      // The claim carries an owner pid and token: a suspended reclaimer
      // can never lose its claim by age alone, and release removes the
      // claim only when the on-disk token is still ours.
      const claim = `${lock}.claim`;
      let claimOwned = false;
      try {
        writeFileSync(claim, JSON.stringify({ pid: process.pid, token, at: Date.now() }), {
          flag: 'wx',
        });
        claimOwned = true;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw e;
        }
        // Another contender owns recovery. Reclaim its claim only when
        // its owner pid is provably dead (never by age alone); a live
        // owner keeps the claim until it finishes or dies.
        const claimRecord = readClaimRecord(claim);
        if (claimRecord && typeof claimRecord.pid === 'number' && !pidAlive(claimRecord.pid)) {
          const again = readClaimRecord(claim);
          if (again && again.token === claimRecord.token) {
            rmSync(claim, { force: true });
          }
        }
        continue;
      }
      try {
        // Remove the observed lock only while we still own the claim
        // and the record is still the one we observed.
        const claimRecord = readClaimRecord(claim);
        if (
          claimRecord?.token === token &&
          JSON.stringify(readLockRecord(lock)) === JSON.stringify(observed)
        ) {
          rmSync(lock, { force: true });
        }
      } finally {
        if (claimOwned) {
          const claimRecord = readClaimRecord(claim);
          if (claimRecord?.token === token) {
            rmSync(claim, { force: true });
          }
        }
      }
      continue;
    }
    try {
      return fn();
    } finally {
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
