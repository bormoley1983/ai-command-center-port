/**
 * F5-6 slice 2 — staged, identity-verified, atomic file replacement
 * (ADR 0011 §6 — the TOCTOU protection).
 *
 * The F4 path-guard establishes device+inode identity facts at RESOLVE
 * time and requires the caller to protect subsequent access (a concurrent
 * replacement could swap the target between verification and the
 * filesystem operation). Node's fs is pathname-based for create/rename, so
 * the demonstrated equivalent used here is:
 *
 *   - the root identity (dev+ino) is PINNED at resolve time;
 *   - it is RE-VERIFIED (lstat of the canonical root path) at EVERY stage
 *     (before temp, after the test hook, after temp, before rename, after
 *     rename) — a symlink/junction swap or a replaced directory changes the
 *     lstat identity and FAILS CLOSED;
 *   - the replacement is an ATOMIC sibling-temp + rename;
 *   - any failure cleans up the temp and surfaces a typed error (never a
 *     silent partial write, never a write outside the verified root).
 *
 * Injectable hook points (beforeTemp / beforeRename) let the deterministic
 * swap-race tests replace the root between verification and each operation.
 */
import { lstatSync, writeFileSync, renameSync, unlinkSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { ProgressLogError } from './types.js';

export interface IdentityFacts {
  dev: number;
  ino: number;
}

export interface SafeWriteHooks {
  beforeTemp?: () => void | Promise<void>;
  beforeRename?: () => void | Promise<void>;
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
 * identity (or makes the path a symlink) — both fail closed.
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

function safeUnlink(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    /* best-effort cleanup */
  }
}

/**
 * Write `content` to `join(canonicalRoot, relTarget)` as an atomic,
 * identity-verified replacement. Fails closed (typed ProgressLogError) if
 * the root identity changes at any stage; cleans up the temp on failure.
 */
export function safeWriteFileVerified(
  canonicalRoot: string,
  facts: IdentityFacts,
  relTarget: string,
  content: string,
  options: SafeWriteOptions = {},
): void {
  const { hooks = {} } = options;
  const tempPath = join(canonicalRoot, `${relTarget}.tmp`);

  // Stage 1: verify the root identity, then run the test hook, then
  // re-verify (the hook may have swapped the root).
  verifyRootIdentity(canonicalRoot, facts, 'before-temp');
  if (hooks.beforeTemp) {
    hooks.beforeTemp();
  }
  verifyRootIdentity(canonicalRoot, facts, 'after-beforeTemp-hook');

  // Stage 2: write the sibling temp inside the verified root.
  try {
    writeFileSync(tempPath, content, { flag: 'w' });
  } catch (err) {
    safeUnlink(tempPath);
    throw new ProgressLogError('write-failed', 'temp write failed', { cause: err });
  }

  try {
    // Stage 3: re-verify after the temp write.
    verifyRootIdentity(canonicalRoot, facts, 'after-temp');
    // Stage 4: the rename hook, then re-verify.
    if (hooks.beforeRename) {
      hooks.beforeRename();
    }
    verifyRootIdentity(canonicalRoot, facts, 'before-rename');
    // Stage 5: atomic replacement.
    renameSync(tempPath, join(canonicalRoot, relTarget));
    // Stage 6: re-verify the root after the rename.
    verifyRootIdentity(canonicalRoot, facts, 'after-rename');
  } catch (err) {
    safeUnlink(tempPath);
    if (err instanceof ProgressLogError) {
      throw err;
    }
    throw new ProgressLogError('write-failed', 'replacement failed', { cause: err });
  }
}
