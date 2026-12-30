import { linkSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';

export class StoreLockedError extends Error {
  constructor(message = 'State is locked by another writer') {
    super(message);
  }
}
function readLockRecord(lock: string): LockRecord | null {
  try {
    // Records are published atomically (temp file + linkSync), so a
    // visible lock always contains a complete record. An unparseable
    // record is corrupt/abandoned and reclaimable.
    return JSON.parse(readFileSync(lock, 'utf8')) as LockRecord;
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
const MAX_ATTEMPTS = 100;
/**
 * Publish `content` at `target` atomically and exclusively: write a
 * fully-initialized temp file in the same directory, then hard-link
 * it into place. linkSync fails with EEXIST when the target exists,
 * so a visible target always holds a complete record and a crash
 * mid-publication leaves only an orphan temp file, never a corrupt
 * lock. Returns false when the target already exists.
 */
function publishExclusive(target: string, content: string, token: string): boolean {
  const tmp = `${target}.tmp-${token}`;
  writeFileSync(tmp, content);
  try {
    linkSync(tmp, target);
  } catch (e) {
    rmSync(tmp, { force: true });
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') {
      return false;
    }
    throw e;
  }
  rmSync(tmp, { force: true });
  return true;
}

export function withStoreLock<T>(path: string, fn: () => T, lockedMessage?: string): T {
  mkdirSync(dirname(path), { recursive: true });
  const lock = `${path}.lock`;
  const token = randomUUID();
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    if (
      publishExclusive(lock, JSON.stringify({ pid: process.pid, at: Date.now(), token }), token)
    ) {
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
    {
      // Contention (target already existed): ownership-safe reclaim.
      // Observe the current owner, then claim
      // recovery with an exclusive claim file. Only the contender that
      // wins the claim may remove the observed lock, and it re-verifies
      // that the on-disk record is still the one it observed before
      // removing it. A contender that loses the claim (or finds the
      // record changed) retries against the new owner instead of
      // deleting a replacement lock.
      const observed = readLockRecord(lock);
      // Unparseable record: publication is atomic, so this is an
      // abandoned/corrupt lock, reclaimable as stale.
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
      if (
        !publishExclusive(claim, JSON.stringify({ pid: process.pid, token, at: Date.now() }), token)
      ) {
        // Another contender owns recovery. Reclaim its claim only when
        // its owner pid is provably dead (never by age alone) and the
        // record still carries the same token on re-read; a live owner
        // keeps the claim until it finishes or dies.
        const claimRecord = readClaimRecord(claim);
        if (claimRecord && typeof claimRecord.pid === 'number' && !pidAlive(claimRecord.pid)) {
          const again = readClaimRecord(claim);
          if (again && again.token === claimRecord.token) {
            rmSync(claim, { force: true });
          }
        }
        continue;
      }
      const claimOwned = true;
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
  }
  throw new StoreLockedError(lockedMessage);
}
