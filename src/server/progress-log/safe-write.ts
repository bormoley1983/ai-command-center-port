/**
 * F5-6 slice 2 — staged, identity-verified, atomic file replacement
 * (ADR 0011 §6 — the TOCTOU protection).
 *
 * The F4 path-guard establishes device+inode identity facts at RESOLVE time
 * and requires the caller to protect subsequent access. Node's fs is
 * pathname-based for create/rename (no openat), so the demonstrated
 * equivalent used here is:
 *
 *   - the root identity (dev+ino) is PINNED at resolve time and RE-VERIFIED
 *     (lstat of the canonical root path) at EVERY stage — before temp, after
 *     the test hook, after temp, before rename, after rename, and AGAIN after
 *     the rename hook — a symlink/junction swap or a replaced directory
 *     changes the lstat identity and FAILS CLOSED;
 *   - the temp is created EXCLUSIVELY (`wx` = O_CREAT|O_EXCL) with a UNIQUE
 *     name, so a pre-existing (possibly linked) temp entry can never be
 *     written THROUGH — the exclusive open fails closed instead;
 *   - the content is written THROUGH the opened file descriptor (not a
 *     pathname re-resolution);
 *   - cleanup is OWNERSHIP-SAFE: the temp is unlinked only when its current
 *     dev+ino still matches the identity captured at creation (a swapped-in
 *     entry is never deleted);
 *   - the replacement is an ATOMIC sibling-temp + rename.
 *
 * RESIDUAL LIMIT (recorded in ADR 0011 §6): the rename itself is
 * pathname-based, so a directory swap in the window between the final
 * pre-rename verification and the rename syscall is not undoable by
 * post-operation detection. Runtime ENABLEMENT therefore stays gated on
 * platform-specific F5-6 mutation evidence (ADR 0011 §7 — "unsupported
 * writes disabled" until that evidence is recorded).
 *
 * Injectable hook points (beforeTemp / beforeRename) let the deterministic
 * swap-race tests replace the root between verification and each operation.
 */
import {
  lstatSync,
  openSync,
  closeSync,
  fstatSync,
  writeFileSync,
  renameSync,
  unlinkSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ProgressLogError } from './types.js';
import { requireMutationBackend } from './mutation-backend.js';

export interface IdentityFacts {
  dev: number;
  ino: number;
}

export interface SafeWriteHooks {
  beforeTemp?: () => void | Promise<void>;
  beforeRename?: () => void | Promise<void>;
  /** Test seam: runs after guard setup, before the post-setup identity re-verification. */
  afterGuardSetup?: () => void | Promise<void>;
}

export interface SafeWriteOptions {
  hooks?: SafeWriteHooks;
}

/** Pin the current identity of an existing directory (resolve time). */
export function pinDirectoryIdentity(canonicalDir: string): IdentityFacts {
  const st = statSync(canonicalDir);
  return { dev: st.dev, ino: st.ino };
}

/**
 * Re-verify the canonical root path still resolves to the pinned identity.
 * A symlink/junction swap or a replaced directory changes the lstat
 * identity (or makes the path a symlink / non-directory) — all fail closed.
 */
function verifyRootIdentity(canonicalRoot: string, facts: IdentityFacts, stage: string): void {
  let st;
  try {
    st = lstatSync(canonicalRoot);
  } catch {
    throw new ProgressLogError(
      'identity-mismatch',
      `root is no longer accessible at ${stage} — failing closed`,
    );
  }
  if (st.isSymbolicLink()) {
    throw new ProgressLogError(
      'identity-mismatch',
      `root is a symlink at ${stage} — failing closed`,
    );
  }
  if (!st.isDirectory()) {
    throw new ProgressLogError(
      'identity-mismatch',
      `root is no longer a directory at ${stage} — failing closed`,
    );
  }
  if (st.dev !== facts.dev || st.ino !== facts.ino) {
    throw new ProgressLogError(
      'identity-mismatch',
      `root identity changed at ${stage} — failing closed`,
    );
  }
}

/**
 * OWNERSHIP-SAFE cleanup: unlink the temp only when its current dev+ino
 * still matches the identity captured at creation. A swapped-in / redirected
 * entry is NEVER deleted (we do not modify a target we do not own).
 */
function unlinkOwned(tempPath: string, owned: IdentityFacts | undefined): void {
  if (owned === undefined) {
    return;
  }
  try {
    const st = lstatSync(tempPath);
    if (st.isFile() && st.dev === owned.dev && st.ino === owned.ino) {
      unlinkSync(tempPath);
    }
  } catch {
    /* the temp is already gone */
  }
}

/**
 * Write `content` to `join(canonicalRoot, relTarget)` as an atomic,
 * identity-verified replacement. Fails closed (typed ProgressLogError) if
 * the root identity changes at any stage or the temp cannot be created
 * exclusively; cleans up only the temp it owns.
 */
export function safeWriteFileVerified(
  canonicalRoot: string,
  facts: IdentityFacts,
  relTarget: string,
  content: string,
  options: SafeWriteOptions = {},
): void {
  // CAPABILITY GATE (ADR 0011 §6): fail BEFORE ANY filesystem mutation when
  // the verified identity-preserving mutation backend is unavailable (the
  // current runtime — node:fs is pathname-based). Nothing is touched.
  requireMutationBackend();
  const { hooks = {} } = options;
  // A UNIQUE temp name: an attacker cannot pre-place a linked temp at a
  // predictable path.
  const tempPath = join(canonicalRoot, `${relTarget}.${randomUUID()}.tmp`);

  // Stage 1: verify the root identity, run the test hook, then RE-verify
  // (the hook may have swapped the root — the re-verification is what closes
  // the gap the hook introduces).
  verifyRootIdentity(canonicalRoot, facts, 'before-temp');
  if (hooks.beforeTemp) {
    hooks.beforeTemp();
  }
  verifyRootIdentity(canonicalRoot, facts, 'after-beforeTemp-hook');

  // Stage 2: EXCLUSIVE temp creation + write THROUGH the fd.
  let tempIdentity: IdentityFacts | undefined;
  let tempFd: number | undefined;
  try {
    tempFd = openSync(tempPath, 'wx'); // O_WRONLY|O_CREAT|O_EXCL — fails if it exists.
    const st = fstatSync(tempFd);
    tempIdentity = { dev: st.dev, ino: st.ino };
    writeFileSync(tempFd, content); // write through the fd (no pathname re-resolution).
    closeSync(tempFd);
    tempFd = undefined;
  } catch (err) {
    if (tempFd !== undefined) {
      try {
        closeSync(tempFd);
      } catch {
        /* already closed */
      }
    }
    unlinkOwned(tempPath, tempIdentity);
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'EEXIST') {
      throw new ProgressLogError(
        'write-failed',
        'temp entry already exists — refusing to write through a pre-existing entry',
      );
    }
    throw new ProgressLogError('write-failed', 'temp write failed', { cause: err });
  }

  try {
    // Stage 3: re-verify after the temp write.
    verifyRootIdentity(canonicalRoot, facts, 'after-temp');
    // Stage 4: the rename hook, then re-verify (again — the hook may swap).
    if (hooks.beforeRename) {
      hooks.beforeRename();
    }
    verifyRootIdentity(canonicalRoot, facts, 'before-rename');
    // Stage 5: atomic replacement.
    renameSync(tempPath, join(canonicalRoot, relTarget));
    // Stage 6: re-verify the root after the rename.
    verifyRootIdentity(canonicalRoot, facts, 'after-rename');
  } catch (err) {
    unlinkOwned(tempPath, tempIdentity);
    if (err instanceof ProgressLogError) {
      throw err;
    }
    throw new ProgressLogError('write-failed', 'replacement failed', { cause: err });
  }
}
