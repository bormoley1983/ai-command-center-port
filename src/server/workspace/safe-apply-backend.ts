import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
  chmodSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { ApplyBackend, MutationBoundaryHooks, MutationIdentity } from './apply.js';

/**
 * Identity-preserving mutation backend implementing ADR 0014 design
 * (a): same-directory temp file + rename-over, with digest verification
 * of the exact post-image after replacement, and ancestor-chain
 * symlink/junction refusal for deletions. This is the demonstrated
 * primitive that gates production F6 apply.
 *
 * Known limitation (ADR 0014, binding): rename-over replaces the
 * pathname; it does not bind the verified source identity to the
 * target path. A swap between staging and rename is detected after
 * the fact (digest mismatch), not prevented. The check-then-act
 * boundary is not race-free with pathname-based primitives.
 */

function digestOf(content: Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

function refuseSymlinkedAncestors(rootDir: string, relPath: string): void {
  let current = resolve(rootDir);
  for (const part of relPath.split('/').filter(Boolean)) {
    current = join(current, part);
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(current);
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return;
      } // not yet created: no link to traverse
      throw e;
    }
    if (st.isSymbolicLink()) {
      throw new Error(`refusing to mutate through symlinked path component ${current}`);
    }
  }
}

function verifyExpected(rootDir: string, relPath: string, expected: MutationIdentity | null): void {
  const abs = join(rootDir, relPath);
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(abs);
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') {
      if (expected !== null) {
        throw new Error(`expected ${relPath} to exist but it is absent`);
      }
      return;
    }
    throw e;
  }
  if (expected === null) {
    throw new Error(`expected ${relPath} to be absent but it exists`);
  }
  if (!st.isFile()) {
    throw new Error(`expected ${relPath} to be a file`);
  }
  if (st.dev !== expected.dev || st.ino !== expected.ino || st.nlink !== expected.nlink) {
    throw new Error(`identity dev/ino/nlink for ${relPath} changed since preflight`);
  }
  const expectedModeBits = (expected as { modeBits?: number }).modeBits;
  if (expectedModeBits !== undefined && (st.mode & 0o777) !== expectedModeBits) {
    throw new Error(`identity mode for ${relPath} changed since preflight`);
  }
  const expectedDigest = (expected as { digest?: string | null }).digest;
  if (
    expectedDigest !== null &&
    expectedDigest !== undefined &&
    expectedDigest !== digestOf(readFileSync(abs))
  ) {
    throw new Error(`identity digest for ${relPath} changed since preflight`);
  }
}

export class SafeApplyBackend implements ApplyBackend {
  readonly id = 'safe-apply-backend';

  writeFile(input: {
    rootDir: string;
    relPath: string;
    content: Buffer;
    mode: number;
    expectedIdentity: MutationIdentity | null;
    hooks: MutationBoundaryHooks;
  }): void {
    const abs = join(input.rootDir, input.relPath);
    refuseSymlinkedAncestors(input.rootDir, input.relPath);
    verifyExpected(input.rootDir, input.relPath, input.expectedIdentity);
    input.hooks.beforeMutation?.({ relPath: input.relPath } as never);
    // Stage in the target's own directory (same-volume guarantee).
    const tempPath = join(dirname(abs), `.f6-temp-${randomUUID()}`);
    const fd = openSync(tempPath, 'wx');
    try {
      writeSync(fd, input.content);
      chmodSync(tempPath, input.mode);
      // Verify the staged bytes before the rename boundary.
      if (digestOf(readFileSync(tempPath)) !== digestOf(input.content)) {
        throw new Error(`staged digest mismatch for ${input.relPath}`);
      }
    } finally {
      closeSync(fd);
    }
    renameSync(tempPath, abs);
    input.hooks.afterMutation?.({ relPath: input.relPath } as never);
    // Verify the exact post-image after replacement.
    if (digestOf(readFileSync(abs)) !== digestOf(input.content)) {
      throw new Error(`post-image digest mismatch for ${input.relPath} after rename`);
    }
  }

  removeFile(input: {
    rootDir: string;
    relPath: string;
    expectedIdentity: MutationIdentity;
    hooks: MutationBoundaryHooks;
  }): void {
    // ADR 0014 C3: deletion is gated on ancestor-chain identity
    // verification — no symlinked component may be traversed.
    refuseSymlinkedAncestors(input.rootDir, input.relPath);
    verifyExpected(input.rootDir, input.relPath, input.expectedIdentity);
    input.hooks.beforeMutation?.({ relPath: input.relPath } as never);
    unlinkSync(join(input.rootDir, input.relPath));
    input.hooks.afterMutation?.({ relPath: input.relPath } as never);
  }

  moveFile(input: {
    rootDir: string;
    fromRelPath: string;
    toRelPath: string;
    sourceIdentity: MutationIdentity;
    destIdentity: MutationIdentity | null;
    hooks: MutationBoundaryHooks;
  }): void {
    refuseSymlinkedAncestors(input.rootDir, input.fromRelPath);
    refuseSymlinkedAncestors(input.rootDir, input.toRelPath);
    verifyExpected(input.rootDir, input.fromRelPath, input.sourceIdentity);
    verifyExpected(input.rootDir, input.toRelPath, input.destIdentity);
    input.hooks.beforeMutation?.({
      relPath: input.fromRelPath,
      fromRelPath: input.fromRelPath,
      toRelPath: input.toRelPath,
    } as never);
    renameSync(join(input.rootDir, input.fromRelPath), join(input.rootDir, input.toRelPath));
    input.hooks.afterMutation?.({
      relPath: input.toRelPath,
      fromRelPath: input.fromRelPath,
      toRelPath: input.toRelPath,
    } as never);
    if (
      input.sourceIdentity.digest !== null &&
      digestOf(readFileSync(join(input.rootDir, input.toRelPath))) !== input.sourceIdentity.digest
    ) {
      // Source identity carries the pre-move digest; a mismatch means
      // the rename landed different bytes than were verified.
      throw new Error(`post-move digest mismatch for ${input.toRelPath}`);
    }
  }
}
