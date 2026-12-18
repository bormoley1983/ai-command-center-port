/**
 * F6-0 fixture acceptance tests (red → green with tests/fixtures/f6-workspace.ts).
 *
 * The F6 development plan (F6-0 requirement 4) requires CREATED sanitized
 * Git and non-Git fixtures plus a fault-injection matrix with distinct
 * injection points. These tests prove the fixtures exist, are sanitized,
 * and expose the shapes F6-1/2/4 need:
 * - Git fixture: clean committed baseline, dirty unrelated file, staged
 *   change, recorded case-collision behavior, plantable mid-flight symlink.
 * - Non-Git fixture: mode bits and recorded absent markers.
 * - Fault injector: distinct, deterministic injection points around each
 *   file mutation/checkpoint, gated child release, rollback and startup
 *   reconciliation.
 */
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { lstatSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  createSandbox,
  gitAvailable,
  gitStatus,
  type Sandbox,
} from '../fixtures/harness.js';
import {
  createF6GitFixture,
  createF6NonGitFixture,
  createFaultInjector,
  plantSymlink,
  FAULT_POINTS,
} from '../fixtures/f6-workspace.js';

let sandbox: Sandbox | undefined;

beforeEach(() => {
  sandbox = createSandbox('f6-fixture-');
});

afterEach(() => {
  sandbox?.cleanup();
  sandbox = undefined;
});

describe('F6 sanitized Git fixture', () => {
  it('provides a clean committed baseline plus dirty and staged shapes', () => {
    const fx = createF6GitFixture(sandbox!);
    // Clean committed baseline exists.
    expect(fx.baseline).toContain('docs/overview.txt');
    // Dirty unrelated file: tracked, modified in the working tree, not staged.
    expect(fx.dirtyUnrelated).toHaveLength(1);
    const dirtyRel = fx.dirtyUnrelated[0]!;
    expect(fx.baseline).toContain(dirtyRel);
    // Staged change exists in the index.
    expect(fx.staged).toHaveLength(1);
    const status = gitStatus(fx.path);
    expect(status.some((line) => line.includes('src/staged-entry.txt'))).toBe(true);
    // The dirty file shows as unstaged modification in porcelain status.
    expect(status.some((line) => line.startsWith(' M ') && line.includes(dirtyRel))).toBe(true);
  });

  it('records case-collision behavior per filesystem instead of assuming it', () => {
    const fx = createF6GitFixture(sandbox!);
    expect(['both', 'collapsed']).toContain(fx.caseCollision);
    if (fx.caseCollision === 'both') {
      expect(fx.casePair.length).toBe(2);
    } else {
      // Collapsed filesystem: exactly one of the pair survived.
      expect(fx.casePair.length).toBe(1);
    }
  });

  it('can plant a symlink mid-flight and detect it via lstat', () => {
    if (process.platform === 'win32') {
      // Symlink creation may require privileges on Windows; the fixture
      // records support instead of failing.
      const fx = createF6GitFixture(sandbox!);
      const planted = plantSymlink(fx.baseline[0]!, join(fx.path, 'planted-link.txt'));
      expect(typeof planted).toBe('boolean');
      return;
    }
    const fx = createF6GitFixture(sandbox!);
    const planted = plantSymlink(fx.baseline[0]!, join(fx.path, 'planted-link.txt'));
    expect(planted).toBe(true);
    const st = lstatSync(join(fx.path, 'planted-link.txt'));
    expect(st.isSymbolicLink()).toBe(true);
  });

  it('fixture git operations are sanitized: a poisoned parent GIT_DIR cannot reach them', () => {
    if (!gitAvailable()) {
      return;
    }
    // Poison the parent environment; the fixture must still build a working repo.
    const poisoned = process.env.GIT_DIR;
    process.env.GIT_DIR = join(sandbox!.root, 'does-not-exist');
    try {
      const fx = createF6GitFixture(sandbox!);
      expect(gitStatus(fx.path).length).toBeGreaterThan(0);
    } finally {
      if (poisoned === undefined) {
        delete process.env.GIT_DIR;
      } else {
        process.env.GIT_DIR = poisoned;
      }
    }
  });
});

describe('F6 sanitized non-Git fixture', () => {
  it('exposes mode bits and recorded absent markers', () => {
    const fx = createF6NonGitFixture(sandbox!);
    expect(fx.files.length).toBeGreaterThan(0);
    // Absent markers: recorded paths that must NOT exist (delete-op targets).
    expect(fx.absentMarkers.length).toBeGreaterThan(0);
    for (const rel of fx.absentMarkers) {
      expect(() => statSync(join(fx.path, rel))).toThrow();
    }
    // Mode bits: the executable fixture file's mode is readable and recorded.
    const exe = fx.executableFile;
    expect(exe).toBeTruthy();
    const mode = statSync(join(fx.path, exe!)).mode & 0o777;
    if (process.platform !== 'win32') {
      // POSIX: the 0o755 mode set at creation is observable.
      expect(mode & 0o111).not.toBe(0);
    }
    expect(fx.modeBits[exe!]).toBeDefined();
    // No Git metadata of any kind.
    expect(() => statSync(join(fx.path, '.git'))).toThrow();
  });
});

describe('F6 fault-injection harness', () => {
  it('exposes the distinct injection points required by the F6 fault matrix', () => {
    expect(FAULT_POINTS).toEqual([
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
    ]);
  });

  it('can target one path so a later path still runs independently', () => {
    // Review round 2 finding 5: a fault keyed only by point fires on the
    // FIRST invocation and cannot select the second path after the first
    // was written. The path selector makes per-path faults expressible.
    const injector = createFaultInjector([
      { point: 'afterMutation', message: 'crash on second path', path: 'src/b.txt' },
    ]);
    expect(() => injector.fire('afterMutation', { path: 'src/a.txt' })).not.toThrow();
    expect(() => injector.fire('afterMutation', { path: 'src/b.txt' })).toThrow(
      'crash on second path',
    );
    // The first path can still complete on a later attempt.
    expect(() => injector.fire('afterMutation', { path: 'src/a.txt' })).not.toThrow();
    expect(injector.fired).toEqual(['afterMutation']);
  });

  it('can target a specific occurrence of a point', () => {
    const injector = createFaultInjector([
      { point: 'beforeCheckpoint', message: 'crash on second checkpoint', occurrence: 2 },
    ]);
    expect(() => injector.fire('beforeCheckpoint', { path: 'p1' })).not.toThrow();
    expect(() => injector.fire('beforeCheckpoint', { path: 'p2' })).toThrow(
      'crash on second checkpoint',
    );
    // Third invocation passes again (occurrence selector is exact).
    expect(() => injector.fire('beforeCheckpoint', { path: 'p3' })).not.toThrow();
  });

  it('rejects duplicate registrations for the same point+path+occurrence selector', () => {
    expect(
      () =>
        createFaultInjector([
          { point: 'afterMutation', message: 'a', path: 'x' },
          { point: 'afterMutation', message: 'b', path: 'x' },
        ]),
    ).toThrow(/duplicate fault registration/);
    // Different selectors for the same point are allowed.
    expect(
      () =>
        createFaultInjector([
          { point: 'afterMutation', message: 'a', path: 'x' },
          { point: 'afterMutation', message: 'b', path: 'y' },
          { point: 'afterMutation', message: 'c', occurrence: 3 },
        ]),
    ).not.toThrow();
  });

  it('fires deterministically at the registered point and records firing order', () => {
    const injector = createFaultInjector([
      { point: 'beforeMutation', message: 'crash before write' },
      { point: 'afterCheckpoint', message: 'crash after checkpoint' },
    ]);
    expect(() => injector.fire('beforeMutation')).toThrow('crash before write');
    expect(() => injector.fire('afterCheckpoint')).toThrow('crash after checkpoint');
    expect(injector.fired).toEqual(['beforeMutation', 'afterCheckpoint']);
    // Points without a registered fault pass through.
    expect(() => injector.fire('duringRollback')).not.toThrow();
    expect(injector.fired).toEqual(['beforeMutation', 'afterCheckpoint']);
  });

  it('throws a typed fault error carrying the point and message', () => {
    const injector = createFaultInjector([{ point: 'beforeChildRelease', message: 'x' }]);
    try {
      injector.fire('beforeChildRelease');
      expect.unreachable('should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
      const injected = error as Error & { injectedFaultPoint?: string };
      expect(injected.injectedFaultPoint).toBe('beforeChildRelease');
      expect(injected.message).toContain('x');
    }
  });

  it('reset clears faults and firing history so suites stay independent', () => {
    const injector = createFaultInjector([{ point: 'beforeMutation', message: 'm' }]);
    expect(() => injector.fire('beforeMutation')).toThrow();
    injector.reset();
    expect(injector.fired).toEqual([]);
    expect(() => injector.fire('beforeMutation')).not.toThrow();
  });
});
