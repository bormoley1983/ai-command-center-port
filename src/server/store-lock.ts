import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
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
function readLockRecord(lock: string): LockRecord | null {
  let raw: string;
  try {
    raw = readFileSync(lock, 'utf8');
  } catch (e) {
    // Absence is the only "no record" signal. Any other I/O error
    // (EIO, EACCES, ...) must propagate: treating it as null would
    // make a live lock look stale and let a contender remove it.
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw e;
  }
  try {
    // Records are published atomically (temp file + linkSync), so a
    // visible lock always contains a complete record. An unparseable
    // record is corrupt/abandoned and reclaimable.
    return JSON.parse(raw) as LockRecord;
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
  let raw: string;
  try {
    raw = readFileSync(claim, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw e;
  }
  try {
    return JSON.parse(raw) as ClaimRecord;
  } catch {
    return null;
  }
}
/**
 * Detach `path` to a unique quarantine name and verify the detached
 * record matches `expected`. Only the contender whose rename wins
 * sees the file; a suspended contender that resumes after a
 * successor has recreated the canonical path only ever touches its
 * own quarantine, never the successor's file. Returns the quarantine
 * path when the detached record matched (caller may delete the
 * quarantine), or null on mismatch (restoring the file only when the
 * canonical path is still free, so a restore never overwrites a
 * successor).
 */
function detachAndVerify(path: string, expected: string): string | null {
  const quarantine = `${path}.quarantine-${randomUUID()}`;
  try {
    renameSync(path, quarantine);
  } catch {
    return null; // already gone or taken by another contender
  }
  try {
    if (readFileSync(quarantine, 'utf8') === expected) {
      return quarantine;
    }
  } catch {
    /* unreadable detached record: restore if possible, never delete blindly */
  }
  if (!existsSync(path)) {
    try {
      renameSync(quarantine, path);
    } catch {
      /* canonical path now occupied; leave the quarantine */
    }
  }
  return null;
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
      // Recovery claim: a unique file per contender (never a shared
      // path a suspended contender could detach from a successor).
      // The claim records intent only; the reclaim itself detaches
      // the lock to a unique quarantine and verifies the detached
      // record, so at most one contender can detach a given lock and
      // a paused contender only ever touches its own quarantine.
      // Per-attempt claim: a failed detach must not leave a claim
      // that blocks this same call's retry on its own token.
      const claim = `${lock}.claim-${process.pid}-${token}-${attempt}`;
      if (
        !publishExclusive(claim, JSON.stringify({ pid: process.pid, token, at: Date.now() }), token)
      ) {
        continue;
      }
      try {
        // Re-verify our own claim is intact before detaching.
        if (readClaimRecord(claim)?.token !== token) {
          continue;
        }
        // Detach the observed lock only if it is still the record we
        // observed (or, when the observed record was absent/corrupt,
        // the raw snapshot itself); detachAndVerify restores a
        // mismatched detach.
        let observedRaw: string;
        try {
          observedRaw = readFileSync(lock, 'utf8');
        } catch {
          // Another contender detached the lock first; retry below.
          continue;
        }
        let stillObserved = observed === null;
        if (!stillObserved) {
          try {
            stillObserved = JSON.stringify(JSON.parse(observedRaw)) === JSON.stringify(observed);
          } catch {
            stillObserved = false;
          }
        }
        // Delete only our own detached quarantine, never the
        // canonical path: a successor may already have acquired it.
        const quarantine = stillObserved ? detachAndVerify(lock, observedRaw) : null;
        if (quarantine) {
          rmSync(quarantine, { force: true });
        }
      } finally {
        // Mark the claim done; unique claim files are never removed
        // by anyone else, so a suspended contender cannot detach a
        // successor's claim.
        try {
          publishExclusive(`${claim}.done`, JSON.stringify({ token }), token);
        } catch {
          /* best effort */
        }
      }
      continue;
    }
  }
  throw new StoreLockedError(lockedMessage);
}
