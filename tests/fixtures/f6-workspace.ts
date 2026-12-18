/**
 * F6-0 sanitized workspace fixtures and fault-injection harness.
 *
 * Created for the F6 development plan (F6-0 requirement 4): sanitized Git
 * and non-Git fixtures plus distinct fault-injection points for the F6
 * fault matrix. Builds on `harness.ts` (sandbox, deterministic synthetic
 * content, sanitized Git env); adds the shapes F6-1/2/4 need:
 *
 * - `createF6GitFixture`: committed baseline + dirty unrelated tracked file
 *   + staged index entry + recorded per-filesystem case-collision behavior.
 * - `createF6NonGitFixture`: plain directory with observable mode bits and
 *   recorded absent markers (delete-op targets that must never exist).
 * - `plantSymlink`: mid-flight symlink planting for TOCTOU/swap faults;
 *   returns whether the platform allowed it (Windows may lack privileges).
 * - `createFaultInjector`: deterministic faults at the distinct injection
 *   points of the F6 fault model (each file mutation and checkpoint, gated
 *   child release, rollback, startup reconciliation).
 *
 * All fixtures live inside the caller's sandbox and are removed by its
 * `cleanup()`. Content is deterministic from seeds so failures reproduce.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  createSandbox,
  gitAvailable,
  sanitizedGitEnv,
  syntheticContent,
  type Sandbox,
} from './harness.js';
import { execFileSync } from 'node:child_process';

export interface F6GitFixture {
  /** Absolute path to the project directory. */
  path: string;
  /** Relative paths in the committed baseline (forward slashes). */
  baseline: string[];
  /** Tracked file modified in the working tree but NOT staged. */
  dirtyUnrelated: string[];
  /** Files staged in the index but not committed. */
  staged: string[];
  /** Untracked files. */
  untracked: string[];
  /**
   * Case-collision outcome recorded per filesystem: `both` when two paths
   * differing only in case coexist (case-sensitive FS), `collapsed` when
   * the second write collided with the first (case-insensitive FS).
   * F6 must never assume either behavior (capability C5).
   */
  caseCollision: 'both' | 'collapsed';
  /** The case-pair paths that actually exist on this filesystem. */
  casePair: string[];
}

export interface F6NonGitFixture {
  /** Absolute path to the project directory (no .git of any kind). */
  path: string;
  /** Relative paths of files created (forward slashes). */
  files: string[];
  /** Recorded paths that MUST NOT exist — delete-op targets / absent markers. */
  absentMarkers: string[];
  /** The fixture file carrying non-default mode bits. */
  executableFile: string | null;
  /** Observed mode bits (low 9 bits, octal-as-number) per recorded file. */
  modeBits: Record<string, number>;
}

function writeIn(root: string, rel: string, content: string): string {
  const abs = join(root, rel);
  mkdirSync(join(abs, '..'), { recursive: true });
  writeFileSync(abs, content, 'utf8');
  return abs;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: sanitizedGitEnv(),
  });
}

/**
 * Sanitized Git fixture for F6: an initial commit (clean baseline), one
 * tracked file dirtied in the working tree without staging (the "dirty
 * unrelated file" F6 apply must preserve), one staged-but-uncommitted
 * entry (index state F6 must not corrupt), and a recorded case-collision
 * pair. Throws when git is unavailable; callers gate on `gitAvailable()`.
 */
export function createF6GitFixture(sandbox: Sandbox, seed = 6): F6GitFixture {
  if (!gitAvailable()) {
    throw new Error('git is not available; F6 Git fixtures require a git executable');
  }
  const path = join(sandbox.root, `f6-git-${seed}`);
  mkdirSync(path, { recursive: true });

  git(path, 'init', '--initial-branch=main');
  git(path, 'config', 'user.name', 'Fixture');
  git(path, 'config', 'user.email', 'fixture@example.invalid');
  git(path, 'config', 'commit.gpgsign', 'false');

  // Committed baseline (clean tree after commit).
  const baseline = ['docs/overview.txt', 'src/app.txt', 'src/lib/core.txt'];
  for (let i = 0; i < baseline.length; i++) {
    writeIn(path, baseline[i]!, syntheticContent(seed * 1000 + i));
  }
  git(path, 'add', '--', '.');
  git(path, 'commit', '-m', 'f6 baseline');

  // Dirty unrelated tracked file: modified in the working tree, NOT staged.
  const dirtyRel = 'src/app.txt';
  writeIn(path, dirtyRel, syntheticContent(seed * 1000 + 20, 512));

  // Staged index entry: added, not committed.
  const stagedRel = 'src/staged-entry.txt';
  writeIn(path, stagedRel, syntheticContent(seed * 1000 + 10));
  git(path, 'add', '--', stagedRel);

  // Untracked file.
  const untrackedRel = 'scratch/notes.txt';
  writeIn(path, untrackedRel, syntheticContent(seed * 1000 + 30));

  // Case-collision pair: two paths differing only in case, written as
  // untracked working-tree files. On a case-sensitive filesystem both
  // coexist; on a case-insensitive filesystem the second write collides
  // with the first and exactly one survives. The fixture RECORDS which
  // happened instead of assuming (capability C5).
  const caseA = 'Case/Report.txt';
  const caseB = 'case/report.txt';
  writeIn(path, caseA, syntheticContent(seed * 1000 + 40));
  let secondWriteExists = true;
  try {
    writeIn(path, caseB, syntheticContent(seed * 1000 + 41));
  } catch {
    secondWriteExists = false;
  }
  const aExists = existsSync(join(path, caseA));
  const bExists = existsSync(join(path, caseB));
  let caseCollision: 'both' | 'collapsed';
  let casePair: string[];
  if (aExists && bExists && secondWriteExists) {
    // Distinguish "both exist" from "one file answered both lookups":
    // on a collapsed FS both existsSync calls hit the same inode, which
    // git itself would also collapse; treat same-size content check via
    // distinct seeds — contents differ, so compare what is on disk.
    const aContent = readFileSync(join(path, caseA), 'utf8');
    const bContent = readFileSync(join(path, caseB), 'utf8');
    if (aContent === bContent) {
      caseCollision = 'collapsed';
      casePair = [caseA];
    } else {
      caseCollision = 'both';
      casePair = [caseA, caseB];
    }
  } else if (aExists || bExists) {
    caseCollision = 'collapsed';
    casePair = [aExists ? caseA : caseB];
  } else {
    // Neither survived (hostile FS): record collapsed with an empty pair;
    // F6 must treat an unrecordable case behavior as unsupported.
    caseCollision = 'collapsed';
    casePair = [];
  }

  return {
    path,
    baseline,
    dirtyUnrelated: [dirtyRel],
    staged: [stagedRel],
    untracked: [untrackedRel],
    caseCollision,
    casePair,
  };
}

/**
 * Plant a symbolic link at `linkAbsPath` pointing at `targetRelPath`
 * (interpreted relative to the link's own directory) — the mid-flight swap
 * fault for TOCTOU and link/reparse guards. Returns true when the platform
 * allowed creation; Windows without developer mode/privileges may refuse
 * (EPERM), which is itself recorded platform behavior, not a fixture failure.
 */
export function plantSymlink(targetRelPath: string, linkAbsPath: string): boolean {
  try {
    symlinkSync(targetRelPath, linkAbsPath);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EPERM' || code === 'EEXIST' || code === 'ENOTSUP' || code === 'UNSUPPORTED') {
      return false;
    }
    throw error;
  }
}

/**
 * Sanitized non-Git fixture for F6: a plain directory (no version-control
 * metadata) with an executable file carrying observable mode bits and
 * recorded absent markers — paths F6 delete operations target that must
 * never exist. Mode observability is platform-dependent: on POSIX the
 * 0o755 mode is set and readable; on Windows chmod only toggles the write
 * bit, so the fixture records the observed mode instead of asserting it.
 */
export function createF6NonGitFixture(sandbox: Sandbox, seed = 7): F6NonGitFixture {
  const path = join(sandbox.root, `f6-nogit-${seed}`);
  mkdirSync(path, { recursive: true });

  const files = ['README.md', 'src/main.txt', 'data/records.csv'];
  for (let i = 0; i < files.length; i++) {
    writeIn(path, files[i]!, syntheticContent(seed * 1000 + i));
  }

  // Executable fixture file with non-default mode bits (POSIX observable).
  const exeRel = 'bin/tool.sh';
  const exeAbs = writeIn(path, exeRel, syntheticContent(seed * 1000 + 5, 64));
  if (process.platform !== 'win32') {
    chmodSync(exeAbs, 0o755);
  }

  // Recorded absent markers: delete-op targets that must NOT exist.
  const absentMarkers = ['deleted/legacy.txt', 'missing-note.txt'];

  const modeBits: Record<string, number> = {};
  for (const rel of [...files, exeRel]) {
    modeBits[rel] = statSync(join(path, rel)).mode & 0o777;
  }

  return {
    path,
    files: [...files, exeRel],
    absentMarkers,
    executableFile: exeRel,
    modeBits,
  };
}

/**
 * The distinct injection points of the F6 fault model (docs/dev/
 * f6-0-baseline-fault-model.md §5): around each file mutation and its
 * checkpoint, gated child release, rollback, and startup reconciliation.
 * F6-1+ tests register faults per point; the harness fails the suite
 * deterministically when a guard is bypassed because the injected fault
 * fires (or fails to fire) exactly where registered.
 */
export const FAULT_POINTS = [
  'beforeMutation',
  'afterMutation',
  'beforeCheckpoint',
  'afterCheckpoint',
  'beforeChildRelease',
  'afterChildRelease',
  'beforeRollback',
  'duringRollback',
  'beforeStartupReconciliation',
  'duringStartupReconciliation',
] as const;

export type FaultPoint = (typeof FAULT_POINTS)[number];

export interface InjectedFault {
  point: FaultPoint;
  message: string;
  /**
   * Fire only when the invocation carries this path (undefined = any path).
   * Lets a suite crash on the SECOND path after the first completed, instead
   * of on the first invocation at that point.
   */
  path?: string;
  /**
   * Fire only on the Nth invocation of this point, counting every `fire`
   * call for the point regardless of selector (undefined = every match).
   */
  occurrence?: number;
}

export interface FaultInjectionContext {
  /** The path the operation is mutating, when the call site knows it. */
  path?: string;
}

export interface FaultInjector {
  /** Throw the registered fault for `point`, if any; record firing order. */
  fire(point: FaultPoint, context?: FaultInjectionContext): void;
  /** Points at which a fault has fired, in order. */
  readonly fired: FaultPoint[];
  /** Clear faults and firing history (suite independence). */
  reset(): void;
}

/** Error thrown by `fire`, carrying the injection point for assertions. */
export class InjectedFaultError extends Error {
  readonly injectedFaultPoint: FaultPoint;
  constructor(point: FaultPoint, message: string) {
    super(`injected fault at ${point}: ${message}`);
    this.name = 'InjectedFaultError';
    this.injectedFaultPoint = point;
  }
}

/**
 * Deterministic fault injector: faults are registered up front per point;
 * `fire` throws the registered fault (with the point attached) or passes
 * through. No randomness, no timing — suites reproduce exactly.
 */
export function createFaultInjector(faults: readonly InjectedFault[] = []): FaultInjector {
  const byPoint = new Map<FaultPoint, InjectedFault[]>();
  const seenSelectors = new Set<string>();
  for (const fault of faults) {
    const selector = `${fault.point}\u0000${fault.path ?? ''}\u0000${fault.occurrence ?? ''}`;
    if (seenSelectors.has(selector)) {
      throw new Error(
        `duplicate fault registration for point ${fault.point}` +
          (fault.path !== undefined ? ` path ${fault.path}` : '') +
          (fault.occurrence !== undefined ? ` occurrence ${fault.occurrence}` : ''),
      );
    }
    seenSelectors.add(selector);
    const list = byPoint.get(fault.point) ?? [];
    list.push(fault);
    byPoint.set(fault.point, list);
  }
  const fired: FaultPoint[] = [];
  const invocations = new Map<FaultPoint, number>();
  return {
    fire(point: FaultPoint, context?: FaultInjectionContext): void {
      const invocation = (invocations.get(point) ?? 0) + 1;
      invocations.set(point, invocation);
      const match = (byPoint.get(point) ?? []).find(
        (fault) =>
          (fault.path === undefined || fault.path === context?.path) &&
          (fault.occurrence === undefined || fault.occurrence === invocation),
      );
      if (match !== undefined) {
        fired.push(point);
        throw new InjectedFaultError(point, match.message);
      }
    },
    get fired(): FaultPoint[] {
      return [...fired];
    },
    reset(): void {
      byPoint.clear();
      seenSelectors.clear();
      fired.length = 0;
      invocations.clear();
    },
  };
}

// Re-export for fixture authors that need a sandbox of their own.
export { createSandbox };
