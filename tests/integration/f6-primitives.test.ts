/**
 * F6-0 platform primitive selection — behavior-level proof tests (Windows, this host).
 *
 * Review round 2 finding 1 demanded recorded selections with actual proof;
 * review round 3 finding 2 (at 8bb48f8) correctly required these tests to
 * separate OBSERVED FILESYSTEM BEHAVIOR from proof of the SAFETY CONTRACT.
 * They do:
 *
 * - These tests demonstrate the SELECTED primitives' observable behavior
 *   (exact replacement, digest verification, ancestor-chain refusal shape,
 *   tombstone verification with a durable journal, liveness semantics).
 * - They do NOT prove race-freedom of the check-then-act mutation boundary:
 *   pathname operations re-resolve the path after verification, and no
 *   identity-bound mutation primitive (handle-based) is selected or proven
 *   yet. That requirement is carried forward under disabled modes and
 *   recorded in docs/dev/f6-0-baseline-fault-model.md §3.1 (round 3
 *   finding 1). Skips are recorded, never counted as passes.
 *
 * - C2 safe replacement: same-volume temp file + rename-over
 *   (`fs.renameSync`), verified by exact content digest comparison.
 *   Precedent: the shipped SQLite writer already uses staged-replace via
 *   renameSync (src/server/database.ts:290-312).
 * - C3 safe deletion: `fs.unlinkSync` gated on ancestor-chain identity
 *   verification recorded at preflight and re-verified before the unlink.
 * - C4 ancestor identity: lstat-based identity snapshots (dev+ino+mtimeMs)
 *   detect replacement/linking of an ancestor.
 * - C6 absent markers: a durable JSON tombstone journal survives a simulated
 *   restart; verification fails closed on out-of-band recreation.
 * - C7 liveness: `process.kill(pid, 0)` semantics (ESRCH ⇒ dead) demonstrated
 *   on a reaped child; post-restart IDENTITY proof remains unproven (§3.1).
 */
import { describe, it, expect, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { createSandbox, type Sandbox } from '../fixtures/harness.js';
import { plantSymlink } from '../fixtures/f6-workspace.js';

let sandbox: Sandbox | undefined;

function freshSandbox(): Sandbox {
  sandbox = createSandbox('f6-primitives-');
  return sandbox;
}

afterEach(() => {
  sandbox?.cleanup();
  sandbox = undefined;
});

function sha256(content: string | NodeJS.ArrayBufferView): string {
  return createHash('sha256').update(content).digest('hex');
}

/** Identity snapshot used by the selected C3/C4 verification primitive. */
interface AncestorIdentity {
  dev: number;
  ino: number;
  mtimeMs: number;
  isLink: boolean;
}

function identityOf(absPath: string): AncestorIdentity {
  const st = lstatSync(absPath);
  return { dev: st.dev, ino: st.ino, mtimeMs: st.mtimeMs, isLink: st.isSymbolicLink() };
}

/**
 * Selected C3/C4 primitive (behavior shape): record the ancestor chain
 * identity from `root` down to the parent of `target`, then re-verify.
 * Refuses when any ancestor is a symlink/junction or its identity changed.
 * KNOWN LIMITATION (recorded, round 3 finding 1): verification and the
 * subsequent mutation are separate pathname operations; the identity is not
 * bound to the mutation itself, so a swap in the interval is not prevented
 * by this shape alone.
 */
function recordAncestorChain(root: string, target: string): AncestorIdentity[] {
  const chain: AncestorIdentity[] = [];
  let dir = root;
  const segments = target
    .slice(root.length + 1)
    .split(/[\\/]/)
    .slice(0, -1);
  for (const segment of segments) {
    dir = join(dir, segment);
    chain.push(identityOf(dir));
  }
  return chain;
}

function verifyAncestorChain(root: string, target: string, recorded: AncestorIdentity[]): void {
  const segments = target.slice(root.length + 1).split(/[\\/]/);
  let dir = root;
  for (const [index, expected] of recorded.entries()) {
    dir = join(dir, segments[index]);
    const current = identityOf(dir);
    if (current.isLink) {
      throw new Error(`ancestor ${dir} is a symlink/junction — refusing mutation`);
    }
    if (
      current.dev !== expected.dev ||
      current.ino !== expected.ino ||
      current.mtimeMs !== expected.mtimeMs
    ) {
      throw new Error(`ancestor ${dir} identity changed — refusing mutation`);
    }
  }
}

describe('C2 safe replacement — same-volume temp + rename-over (behavior proof)', () => {
  it('replaces content atomically with exact post-image verification', () => {
    const { root } = freshSandbox();
    const target = join(root, 'target.txt');
    writeFileSync(target, 'PRE-IMAGE', 'utf8');
    const preDigest = sha256(readFileSync(target));

    // Selected primitive: temp file in the SAME directory (same volume),
    // then renameSync over the target. libuv implements rename-over via
    // MoveFileExW(REPLACE_EXISTING) on Windows / rename(2) on POSIX.
    const tmp = join(root, 'target.txt.f6-tmp');
    writeFileSync(tmp, 'POST-IMAGE', 'utf8');
    renameSync(tmp, target);

    expect(readFileSync(target, 'utf8')).toBe('POST-IMAGE');
    expect(existsSync(tmp)).toBe(false);
    // Verification step F6-2 will run: digest comparison detects the
    // mismatch against any recorded pre-image and confirms the post-image.
    const postDigest = sha256(readFileSync(target));
    expect(postDigest).not.toBe(preDigest);
    expect(postDigest).toBe(sha256('POST-IMAGE'));
  });

  it('leaves the target at its pre-image when the replacement is interrupted before rename', () => {
    const { root } = freshSandbox();
    const target = join(root, 'target.txt');
    writeFileSync(target, 'PRE-IMAGE', 'utf8');
    // Simulate an interruption between staging the temp and the rename:
    // the target must still verify against its recorded pre-image, and the
    // staged temp is a reclaimable orphan (C10 owner record covers it).
    const tmp = join(root, 'target.txt.f6-tmp');
    writeFileSync(tmp, 'POST-IMAGE', 'utf8');
    // (interrupted here — renameSync never runs)
    expect(sha256(readFileSync(target))).toBe(sha256('PRE-IMAGE'));
    expect(existsSync(tmp)).toBe(true); // orphan temp, reclaimed by C10 sweep
  });

  it('rename-over preserves the target path even when content is identical', () => {
    const { root } = freshSandbox();
    const target = join(root, 'same.txt');
    writeFileSync(target, 'X', 'utf8');
    const tmp = join(root, 'same.txt.f6-tmp');
    writeFileSync(tmp, 'X', 'utf8');
    renameSync(tmp, target);
    expect(readFileSync(target, 'utf8')).toBe('X');
    expect(existsSync(tmp)).toBe(false);
  });
});

describe('C3 safe deletion — unlink gated on ancestor-chain verification', () => {
  it('deletes a file when the ancestor chain still matches the record', () => {
    const { root } = freshSandbox();
    mkdirSync(join(root, 'src', 'nested'), { recursive: true });
    const file = join(root, 'src', 'nested', 'file.txt');
    writeFileSync(file, 'content', 'utf8');
    const recorded = recordAncestorChain(root, file);
    verifyAncestorChain(root, file, recorded);
    unlinkSync(file);
    expect(existsSync(file)).toBe(false);
  });

  it('refuses when the RECORDED ancestor path was swapped for a symlink mid-flight', (ctx) => {
    const { root } = freshSandbox();
    mkdirSync(join(root, 'real', 'nested'), { recursive: true });
    writeFileSync(join(root, 'real', 'nested', 'file.txt'), 'content', 'utf8');
    mkdirSync(join(root, 'src', 'nested'), { recursive: true });
    const file = join(root, 'src', 'nested', 'file.txt');
    writeFileSync(file, 'content', 'utf8');
    // Record the chain over the REAL `src` directory (the path the operation
    // will use), then swap `src` itself for a symlink pointing at `real`.
    const recorded = recordAncestorChain(root, file);
    const src = join(root, 'src');
    const srcMoved = join(root, 'src-real-backup');
    renameSync(src, srcMoved);
    const allowed = plantSymlink('real', src);
    if (!allowed) {
      // Windows without symlink privilege: recorded skip, NOT a pass.
      // Restore the real directory so sandbox cleanup is deterministic.
      try {
        if (lstatSync(src).isSymbolicLink()) {
          unlinkSync(src);
        }
      } catch {
        // src absent — nothing to restore
      }
      renameSync(srcMoved, src);
      ctx.skip();
      return;
    }
    // The recorded chain was taken over a real directory; the same path now
    // resolves through a link — verification must refuse (lstat sees it).
    expect(() => verifyAncestorChain(root, file, recorded)).toThrow(
      /symlink\/junction|identity changed/,
    );
  });

  it('refuses deletion when an ancestor directory was replaced out-of-band', (ctx) => {
    const { root } = freshSandbox();
    mkdirSync(join(root, 'src', 'nested'), { recursive: true });
    const file = join(root, 'src', 'nested', 'file.txt');
    writeFileSync(file, 'content', 'utf8');
    const recorded = recordAncestorChain(root, file);

    // Out-of-band replacement of the `nested` ancestor: rename it away and
    // recreate an empty directory at the same path (new inode/mtime).
    const nested = join(root, 'src', 'nested');
    const moved = join(root, 'src', 'nested-moved');
    const before = identityOf(nested);
    renameSync(nested, moved);
    mkdirSync(nested);
    const after = identityOf(nested);
    if (after.ino === before.ino && after.mtimeMs === before.mtimeMs) {
      // Platform did not surface a distinguishable identity; skip rather
      // than assert something unproven.
      ctx.skip();
      return;
    }
    expect(() => verifyAncestorChain(root, file, recorded)).toThrow(/identity changed/);
  });
});

describe('C6 absent markers — durable tombstone journal with restart simulation', () => {
  interface Tombstone {
    path: string;
    digestBeforeDeletion: string;
    deletedAt: string;
  }
  interface TombstoneJournal {
    entries: Tombstone[];
  }

  /** Durable journal written to disk; "restart" = re-read from disk. */
  function writeJournal(journalPath: string, entries: Tombstone[]): void {
    writeFileSync(journalPath, JSON.stringify({ entries }, null, 2), 'utf8');
  }

  function readJournal(journalPath: string): Tombstone[] {
    return (JSON.parse(readFileSync(journalPath, 'utf8')) as TombstoneJournal).entries;
  }

  /** Selected C6 verification: live state vs the DURABLE tombstone record. */
  function verifyTombstones(journalPath: string): Tombstone[] {
    const mismatches: Tombstone[] = [];
    for (const tombstone of readJournal(journalPath)) {
      // Expected outcome is ABSENT; a live path is a fail-closed mismatch.
      if (existsSync(tombstone.path)) {
        mismatches.push(tombstone);
      }
    }
    return mismatches;
  }

  it('accepts the tombstone after a simulated restart while the path is still absent', () => {
    const { root } = freshSandbox();
    const file = join(root, 'gone.txt');
    writeFileSync(file, 'original', 'utf8');
    const digest = sha256(readFileSync(file));
    unlinkSync(file);
    const journalPath = join(root, 'f6-tombstones.json');
    writeJournal(journalPath, [
      { path: file, digestBeforeDeletion: digest, deletedAt: '2026-12-18T00:00:00Z' },
    ]);

    // Simulated restart: verification re-reads the DURABLE journal (not an
    // in-memory record) and compares against live state.
    const mismatches = verifyTombstones(journalPath);
    expect(mismatches).toEqual([]);
    expect(readJournal(journalPath)).toHaveLength(1);
  });

  it('fails closed when the path is recreated out-of-band after deletion', () => {
    const { root } = freshSandbox();
    const file = join(root, 'recreated.txt');
    writeFileSync(file, 'original', 'utf8');
    const digest = sha256(readFileSync(file));
    unlinkSync(file);
    const journalPath = join(root, 'f6-tombstones.json');
    writeJournal(journalPath, [
      { path: file, digestBeforeDeletion: digest, deletedAt: '2026-12-18T00:00:00Z' },
    ]);
    // Out-of-band recreation between the deletion and verification.
    writeFileSync(file, 'recreated-by-another-process', 'utf8');

    // F6-2 verification rule: a tombstone whose path is live again is a
    // MISMATCH — the operation must not report `deleted`; it fails closed
    // into the unresolved/recovery path (never counts toward completion).
    const mismatches = verifyTombstones(journalPath);
    expect(mismatches).toHaveLength(1);
    expect(mismatches[0].path).toBe(file);
    expect(mismatches[0].digestBeforeDeletion).toBe(sha256('original'));
  });
});

describe('C4 ancestor identity — lstat chain semantics (behavior proof)', () => {
  it('lstat detects a symlinked ancestor that stat would follow through', (ctx) => {
    const { root } = freshSandbox();
    mkdirSync(join(root, 'real'), { recursive: true });
    writeFileSync(join(root, 'real', 'f.txt'), 'x', 'utf8');
    const link = join(root, 'linkdir');
    if (!plantSymlink('real', link)) {
      ctx.skip();
      return;
    }
    // lstat on the link sees the link itself; the identity primitive must
    // use lstat (not stat) for every ancestor so a swapped-in link is
    // detected instead of silently followed.
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(() => symlinkSync('real', link)).toThrow(); // EEXIST: not replaced
  });
});

describe('C7 liveness primitive — process.kill(pid, 0) semantics (behavior proof)', () => {
  it('reports a reaped child as dead (ESRCH) and the current process as alive', async () => {
    const child = spawn(process.execPath, ['-e', 'process.exit(0)']);
    await new Promise((resolve) => child.once('exit', resolve));
    const deadPid = child.pid;
    expect(deadPid).toBeTypeOf('number');
    // Selected liveness primitive: signal 0 probes existence without
    // delivering a signal; ESRCH means provably dead.
    expect(() => process.kill(deadPid as number, 0)).toThrow();
    try {
      process.kill(deadPid as number, 0);
      expect.unreachable('expected ESRCH for the reaped child');
    } catch (error) {
      expect((error as NodeJS.ErrnoException).code).toBe('ESRCH');
    }
    // Current process is alive by definition.
    expect(() => process.kill(process.pid, 0)).not.toThrow();
    // NOTE: this proves LIVENESS semantics only. Post-restart IDENTITY
    // (a recycled pid is not the original owner) is NOT proven here and
    // stays disabled per §3.1 until F6-4 supplies the evidence.
  });
});
