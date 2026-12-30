import {
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';

const { DatabaseSync } = createRequire(import.meta.url)(
  'node:sqlite',
) as typeof import('node:sqlite');

export class StoreLockedError extends Error {
  constructor(message = 'State is locked by another writer') {
    super(message);
  }
}
type LockObservation =
  | { kind: 'absent'; raw?: undefined }
  | { kind: 'corrupt'; raw: string }
  | { kind: 'record'; raw: string; record: LockRecord };
function readLockRecord(lock: string): LockObservation {
  let raw: string;
  try {
    raw = readFileSync(lock, 'utf8');
  } catch (e) {
    // Absence must be retried from scratch, never auto-eligible: the
    // next raw record may belong to a live successor. Any other I/O
    // error (EIO, EACCES, ...) propagates: treating it as absent
    // would make a live lock look stale.
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
      return { kind: 'absent' };
    }
    throw e;
  }
  try {
    // Records are published atomically (temp file + linkSync), so a
    // visible lock always contains a complete record. An unparseable
    // record is corrupt/abandoned and reclaimable.
    return { kind: 'record', raw, record: JSON.parse(raw) as LockRecord };
  } catch {
    return { kind: 'corrupt', raw };
  }
}

/** Only recovery uses this short, crash-released OS lock. No claimant
 * can be replaced while a reclaimer compares tokens and detaches a
 * stale record. The file is permanent: unlinking it would split the gate. */
function recover(lock: string, expected: string, token: string): void {
  const gate = new DatabaseSync(lock + '.recovery.sqlite', { timeout: 1000 });
  try {
    gate.exec('BEGIN IMMEDIATE');
    const claim = lock + '.claim';
    const content = JSON.stringify({ pid: process.pid, token, at: Date.now() });
    if (!publishExclusive(claim, content, token)) {
      const owner = readLockRecord(claim);
      if (
        owner.kind === 'absent' ||
        (owner.kind === 'record' &&
          typeof owner.record.pid === 'number' &&
          pidAlive(owner.record.pid))
      ) {
        return;
      }
      // Compare the very bytes on which the dead-owner decision was made.
      if (readLockRecord(claim).raw !== owner.raw) {
        return;
      }
      unlinkSync(claim);
      return;
    }
    try {
      if (readLockRecord(claim).raw === content && readLockRecord(lock).raw === expected) {
        const detached = detachAndVerify(lock, expected);
        if (detached) {
          rmSync(detached, { force: true });
        }
      }
    } finally {
      if (readLockRecord(claim).raw === content) {
        unlinkSync(claim);
      }
    }
  } finally {
    // Closing rolls back the empty transaction, including on exceptions.
    gate.close();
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
  try {
    // A normal writer may already have acquired the vacant path.
    linkSync(quarantine, path);
    unlinkSync(quarantine);
  } catch {
    /* Never replace a successor. */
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
      if (observed.kind === 'absent') {
        // The lock vanished between publish and observation; retry
        // from scratch so a live successor's record is re-observed.
        continue;
      }
      // Unparseable record: publication is atomic, so this is an
      // abandoned/corrupt lock, reclaimable as stale.
      const stale =
        observed.kind === 'corrupt' ||
        typeof observed.record.pid !== 'number' ||
        !pidAlive(observed.record.pid);
      if (!stale) {
        throw new StoreLockedError(lockedMessage);
      }
      recover(lock, observed.raw, token);
    }
  }
  throw new StoreLockedError(lockedMessage);
}
