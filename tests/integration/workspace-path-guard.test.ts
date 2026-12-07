/**
 * F4.3a path identity guard — M0-05 acceptance tests.
 *
 * Development plan M0-05: "Exercise traversal, ancestor link swaps,
 * hard links, reparse points, mode and case collisions, and protected
 * paths. Operations with unverifiable path identity pause or fail
 * before mutation."
 *
 * The guard never mutates — every refusal below happens BEFORE any
 * operation could touch the filesystem. Platform coverage rule (F2
 * identity.ts): platform-dependent branches are exercised via
 * platform/case-sensitivity OVERRIDES, never gated on the host OS —
 * Windows-only shape checks run under a stubbed platform; case
 * collisions run under a case-insensitive guard option on any host.
 *
 * Link fixtures: POSIX symlinks where privileges allow; Windows
 * junctions (which need no privilege) otherwise — both are exercised
 * for the ancestor-swap and final-link stories.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createPathGuard,
  resolveToolPath,
  type PathRefusalReason,
} from '../../src/server/workspace/path-guard.js';

// --- conditional node:fs mock (special files, vanishing entries) -------------

const fsMockState = vi.hoisted(() => ({
  /** Suffixes whose lstat reports a non-file/non-dir/non-link (special). */
  fakeSpecial: new Set<string>(),
  /** Suffixes whose lstat throws (vanishing entry). */
  vanishLstat: new Set<string>(),
  /** Suffixes whose realpathSync throws (unresolvable ancestor/final). */
  vanishRealpath: new Set<string>(),
  /** Suffixes whose realpathSync resolves to a DIFFERENT path (reparse). */
  fakeReparses: new Map<string, string>(),
  /** Suffixes whose readdirSync throws (case-collision parent race). */
  vanishReaddir: new Set<string>(),
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const endsWithAny = (path: unknown, suffixes: Iterable<string>): boolean => {
    const text = String(path).replaceAll('\\', '/');
    for (const suffix of suffixes) {
      if (text.endsWith(suffix)) {
        return true;
      }
    }
    return false;
  };
  const enoent = (): Error =>
    Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' });
  return {
    ...actual,
    lstatSync: ((target: unknown, options?: unknown) => {
      if (endsWithAny(target, fsMockState.vanishLstat)) {
        throw enoent();
      }
      if (endsWithAny(target, fsMockState.fakeSpecial)) {
        return {
          isSymbolicLink: (): boolean => false,
          isDirectory: (): boolean => false,
          isFile: (): boolean => false,
          mode: 0o100000,
        };
      }
      // A reparse node node does NOT flag as a symlink: ordinary file
      // stats (the realpath override below exposes the difference).
      const text = String(target).replaceAll('\\', '/');
      for (const suffix of fsMockState.fakeReparses.keys()) {
        if (text.endsWith(suffix)) {
          return {
            isSymbolicLink: (): boolean => false,
            isDirectory: (): boolean => false,
            isFile: (): boolean => true,
            nlink: 1,
            mode: 0o100644,
          };
        }
      }
      return (actual.lstatSync as (...args: unknown[]) => unknown)(target, options);
    }) as typeof actual.lstatSync,
    realpathSync: ((target: unknown, options?: unknown) => {
      const text = String(target).replaceAll('\\', '/');
      if (endsWithAny(target, fsMockState.vanishRealpath)) {
        throw enoent();
      }
      for (const [suffix, resolved] of fsMockState.fakeReparses) {
        if (text.endsWith(suffix)) {
          return resolved;
        }
      }
      return (actual.realpathSync as (...args: unknown[]) => unknown)(target, options);
    }) as typeof actual.realpathSync,
    readdirSync: ((target: unknown, options?: unknown) => {
      if (endsWithAny(target, fsMockState.vanishReaddir)) {
        throw enoent();
      }
      return (actual.readdirSync as (...args: unknown[]) => unknown)(target, options);
    }) as typeof actual.readdirSync,
  };
});

// --- fixtures ------------------------------------------------------------------

let sandboxRoot: string;
let projectRoot: string;
let outsideRoot: string;

function refusalReason(result: {
  ok: boolean;
  reason?: PathRefusalReason;
}): PathRefusalReason | undefined {
  return result.ok ? undefined : result.reason;
}

/** Create a directory link: POSIX symlink, Windows junction on EPERM. */
function createDirectoryLink(target: string, linkPath: string): void {
  try {
    symlinkSync(target, linkPath);
  } catch (error) {
    if (process.platform === 'win32' && (error as { code?: string }).code === 'EPERM') {
      symlinkSync(target, linkPath, 'junction');
      return;
    }
    throw error;
  }
}

function withPlatform<T>(platform: NodeJS.Platform, fn: () => T): T {
  const original = process.platform;
  try {
    Object.defineProperty(process, 'platform', { value: platform, configurable: true });
    return fn();
  } finally {
    Object.defineProperty(process, 'platform', { value: original, configurable: true });
  }
}

beforeEach(() => {
  sandboxRoot = realpathSync(mkdtempSync(join(tmpdir(), 'acc-pathguard-')));
  projectRoot = join(sandboxRoot, 'project');
  outsideRoot = join(sandboxRoot, 'outside');
  mkdirSync(join(projectRoot, 'src'), { recursive: true });
  mkdirSync(outsideRoot, { recursive: true });
  writeFileSync(join(projectRoot, 'src/main.txt'), 'content');
  writeFileSync(join(projectRoot, 'file.txt'), 'root file');
  fsMockState.fakeSpecial.clear();
  fsMockState.vanishLstat.clear();
  fsMockState.vanishRealpath.clear();
  fsMockState.fakeReparses.clear();
  fsMockState.vanishReaddir.clear();
});

afterEach(() => {
  rmSync(sandboxRoot, { recursive: true, force: true });
});

describe('shape refusals (before any filesystem access)', () => {
  it('refuses empty paths', () => {
    const guard = createPathGuard(projectRoot);
    for (const path of ['', '   ', '.']) {
      expect(refusalReason(resolveToolPath(guard, path))).toBe('empty');
    }
  });

  it('refuses absolute paths and drive changes', () => {
    const guard = createPathGuard(projectRoot);
    expect(refusalReason(resolveToolPath(guard, '/etc/passwd'))).toBe('absolute');
    expect(refusalReason(resolveToolPath(guard, 'C:\\Windows\\system32'))).toBe('absolute');
    expect(refusalReason(resolveToolPath(guard, 'c:/foo'))).toBe('absolute');
  });

  it('refuses UNC and device-namespace paths', () => {
    const guard = createPathGuard(projectRoot);
    expect(refusalReason(resolveToolPath(guard, '\\\\server\\share\\file'))).toBe('device-path');
    expect(refusalReason(resolveToolPath(guard, '\\\\.\\C:\\foo'))).toBe('device-path');
    expect(refusalReason(resolveToolPath(guard, '//./host/share'))).toBe('device-path');
  });

  it('refuses parent traversal (both separator styles)', () => {
    const guard = createPathGuard(projectRoot);
    expect(refusalReason(resolveToolPath(guard, '../escape.txt'))).toBe('traversal');
    expect(refusalReason(resolveToolPath(guard, 'src/../../escape.txt'))).toBe('traversal');
    expect(refusalReason(resolveToolPath(guard, '..\\escape.txt'))).toBe('traversal');
    expect(refusalReason(resolveToolPath(guard, '..'))).toBe('traversal');
  });

  it('refuses alternate data streams (Windows, via platform stub)', () => {
    const guard = createPathGuard(projectRoot);
    withPlatform('win32', () => {
      expect(refusalReason(resolveToolPath(guard, 'file.txt:hidden'))).toBe('alternate-stream');
      expect(refusalReason(resolveToolPath(guard, 'src\\main.txt:stream'))).toBe(
        'alternate-stream',
      );
    });
    // POSIX allows ':' in filenames — the refusal is Windows-only.
    withPlatform('linux', () => {
      expect(resolveToolPath(guard, 'file.txt:hidden').ok).toBe(true);
    });
  });

  it('refuses reserved device names (Windows, via platform stub)', () => {
    const guard = createPathGuard(projectRoot);
    withPlatform('win32', () => {
      for (const path of ['CON', 'NUL.txt', 'COM1', 'LPT9.log', 'con', 'src\\PRN']) {
        expect(refusalReason(resolveToolPath(guard, path)), path).toBe('reserved-name');
      }
    });
    // POSIX has no reserved names — 'CON' is an ordinary filename.
    withPlatform('linux', () => {
      expect(resolveToolPath(guard, 'CON').ok).toBe(true);
    });
  });

  it('refuses mustExist paths that do not exist', () => {
    const guard = createPathGuard(projectRoot);
    expect(refusalReason(resolveToolPath(guard, 'src/missing.txt', { mustExist: true }))).toBe(
      'not-found',
    );
    // Without mustExist, a new path under a verified ancestor resolves.
    const result = resolveToolPath(guard, 'src/new-file.txt');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.exists).toBe(false);
      expect(result.absPath).toBe(join(realpathSync(projectRoot), 'src/new-file.txt'));
    }
  });
});

describe('protected paths', () => {
  it('refuses exclusion components (control dirs, caches)', () => {
    const guard = createPathGuard(projectRoot);
    expect(refusalReason(resolveToolPath(guard, '.git/config'))).toBe('protected-path');
    expect(refusalReason(resolveToolPath(guard, 'node_modules/pkg/index.js'))).toBe(
      'protected-path',
    );
    expect(refusalReason(resolveToolPath(guard, 'dist/bundle.js'))).toBe('protected-path');
    expect(refusalReason(resolveToolPath(guard, 'src/.git/hooks/x'))).toBe('protected-path');
  });
});

describe('normal resolution (identity facts)', () => {
  it('resolves an existing file with its identity facts', () => {
    const guard = createPathGuard(projectRoot);
    const result = resolveToolPath(guard, 'src/main.txt', { mustExist: true });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.relPath).toBe('src/main.txt');
    expect(result.absPath).toBe(realpathSync(join(projectRoot, 'src/main.txt')));
    expect(result.exists).toBe(true);
    expect(result.isFile).toBe(true);
    expect(result.isDirectory).toBe(false);
    expect(result.nlink).toBe(1);
    expect(result.size).toBe('content'.length);
    expect(typeof result.mode).toBe('number');
  });

  it('resolves directories and normalizes separators/dot components', () => {
    const guard = createPathGuard(projectRoot);
    const dir = resolveToolPath(guard, 'src', { mustExist: true });
    expect(dir.ok).toBe(true);
    if (dir.ok) {
      expect(dir.isDirectory).toBe(true);
    }
    // Backslash separators + dot components normalize.
    const normalized = resolveToolPath(guard, 'src\\./main.txt', { mustExist: true });
    expect(normalized.ok).toBe(true);
    if (normalized.ok) {
      expect(normalized.relPath).toBe('src/main.txt');
    }
  });
});

describe('M0-05 identity refusals', () => {
  it('refuses an ancestor link swap (link resolving outside the root)', () => {
    const guard = createPathGuard(projectRoot);
    // A directory link inside the root pointing OUTSIDE it: the walk
    // realpath-resolves the ancestor and refuses before the final
    // target is touched.
    createDirectoryLink(outsideRoot, join(projectRoot, 'swapped-dir'));
    expect(refusalReason(resolveToolPath(guard, 'swapped-dir/file.txt'))).toBe('link-swap');
    // Even a bare path THROUGH the swap is refused.
    expect(refusalReason(resolveToolPath(guard, 'swapped-dir'))).toBe('symlink');
  });

  it('refuses a final link/reparse target (even when its target is inside the root)', () => {
    const guard = createPathGuard(projectRoot);
    createDirectoryLink(join(projectRoot, 'src'), join(projectRoot, 'inner-link'));
    const result = resolveToolPath(guard, 'inner-link');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      // node reports junctions as symbolic links; either refusal is correct.
      expect(['symlink', 'reparse-point']).toContain(result.reason);
    }
  });

  it('refuses multiply linked files (hard links)', () => {
    const guard = createPathGuard(projectRoot);
    // A hard link makes nlink = 2 — identity cannot be attributed to a
    // single name, so the operation is refused.
    linkSync(join(projectRoot, 'file.txt'), join(projectRoot, 'file-copy.txt'));
    expect(refusalReason(resolveToolPath(guard, 'file.txt', { mustExist: true }))).toBe(
      'hard-link',
    );
    expect(refusalReason(resolveToolPath(guard, 'file-copy.txt', { mustExist: true }))).toBe(
      'hard-link',
    );
  });

  it('refuses case collisions on case-insensitive filesystems', () => {
    // The guard option (not the host OS) decides: a case-INSENSITIVE
    // guard refuses a differently-cased spelling of an existing entry.
    const guard = createPathGuard(projectRoot, { caseSensitive: false });
    expect(refusalReason(resolveToolPath(guard, 'FILE.TXT'))).toBe('case-collision');
    expect(refusalReason(resolveToolPath(guard, 'File.txt'))).toBe('case-collision');
    // The exact on-disk spelling is fine.
    expect(resolveToolPath(guard, 'file.txt').ok).toBe(true);
    // A genuinely different name is fine.
    expect(resolveToolPath(guard, 'other.txt').ok).toBe(true);
  });

  it('allows case-differing names on case-sensitive filesystems', () => {
    const guard = createPathGuard(projectRoot, { caseSensitive: true });
    // A case-sensitive guard never refuses a case-differing spelling
    // (whether it exists depends on the HOST filesystem — the platform-
    // independent point is: no case-collision refusal).
    const result = resolveToolPath(guard, 'FILE.TXT');
    expect(result.ok).toBe(true);
  });

  it('refuses special files (FIFO/socket/device)', () => {
    const guard = createPathGuard(projectRoot);
    // The mock reports a non-file/non-dir/non-link lstat for this path.
    fsMockState.fakeSpecial.add('pipe-file');
    writeFileSync(join(projectRoot, 'pipe-file'), 'placeholder');
    expect(refusalReason(resolveToolPath(guard, 'pipe-file'))).toBe('special-file');
  });

  it('treats a lstat failure as absent (mustExist -> not-found)', () => {
    const guard = createPathGuard(projectRoot);
    fsMockState.vanishLstat.add('vanish-file');
    writeFileSync(join(projectRoot, 'vanish-file'), 'placeholder');
    expect(refusalReason(resolveToolPath(guard, 'vanish-file', { mustExist: true }))).toBe(
      'not-found',
    );
    // Without mustExist: resolves as a new (absent) path.
    expect(resolveToolPath(guard, 'vanish-file').ok).toBe(true);
  });
});

describe('M0-05 containment walk + defensive branches', () => {
  it('keeps every component under a missing ancestor (walk-break regression)', () => {
    // Regression: when the walk breaks at a MISSING ancestor, the
    // remaining components (not just the final one) must stay in the
    // resolved path — 'missing-dir/sub/new.txt' must NOT collapse to
    // 'root/new.txt'.
    const guard = createPathGuard(projectRoot);
    const result = resolveToolPath(guard, 'missing-dir/sub/new.txt');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.relPath).toBe('missing-dir/sub/new.txt');
      expect(result.absPath).toBe(join(realpathSync(projectRoot), 'missing-dir/sub/new.txt'));
      expect(result.exists).toBe(false);
    }
  });

  it('refuses a link resolving to an ANCESTOR of the root (shorter path)', () => {
    const guard = createPathGuard(projectRoot);
    // The link points to the PARENT of the root: the resolved path is
    // SHORTER than the root — containment must still refuse it.
    createDirectoryLink(sandboxRoot, join(projectRoot, 'parent-link'));
    expect(refusalReason(resolveToolPath(guard, 'parent-link/file.txt'))).toBe('link-swap');
  });

  it('allows a self-link resolving back to the root itself', () => {
    const guard = createPathGuard(projectRoot);
    // A directory link pointing at the ROOT: containment holds (the
    // resolved path IS the root), so the walk continues and the final
    // component resolves against the root.
    createDirectoryLink(realpathSync(projectRoot), join(projectRoot, 'self-link'));
    const result = resolveToolPath(guard, 'self-link/file.txt');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.absPath).toBe(realpathSync(join(projectRoot, 'file.txt')));
      expect(result.exists).toBe(true);
    }
  });

  it('refuses an ancestor whose realpath fails (unresolvable ancestor)', () => {
    const guard = createPathGuard(projectRoot);
    mkdirSync(join(projectRoot, 'vanish-ancestor'), { recursive: true });
    fsMockState.vanishRealpath.add('vanish-ancestor');
    expect(refusalReason(resolveToolPath(guard, 'vanish-ancestor/file.txt'))).toBe('outside-root');
  });

  it('continues past a case-collision parent that cannot be read', () => {
    const guard = createPathGuard(projectRoot, { caseSensitive: false });
    mkdirSync(join(projectRoot, 'collide-dir'), { recursive: true });
    writeFileSync(join(projectRoot, 'collide-dir/file.txt'), 'content');
    // The collision check cannot read the parent (race/permission):
    // it must not crash — resolution continues to the kind checks.
    fsMockState.vanishReaddir.add('collide-dir');
    const result = resolveToolPath(guard, 'collide-dir/file.txt');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.isFile).toBe(true);
    }
  });

  it('refuses a final target whose realpath fails (unresolvable final)', () => {
    const guard = createPathGuard(projectRoot);
    writeFileSync(join(projectRoot, 'vanish-final'), 'content');
    fsMockState.vanishRealpath.add('vanish-final');
    expect(refusalReason(resolveToolPath(guard, 'vanish-final', { mustExist: true }))).toBe(
      'outside-root',
    );
  });

  it('refuses a reparse node that is not flagged as a symlink', () => {
    const guard = createPathGuard(projectRoot);
    // The mock reports ordinary file stats for lstat (node does not
    // flag this node as a symlink) but a DIFFERENT realpath — the
    // final-component reparse detection must catch it.
    writeFileSync(join(projectRoot, 'fake-reparse'), 'placeholder');
    fsMockState.fakeReparses.set(
      'fake-reparse',
      join(sandboxRoot, 'elsewhere-target').replaceAll('\\', '/'),
    );
    expect(refusalReason(resolveToolPath(guard, 'fake-reparse'))).toBe('reparse-point');
  });
});
