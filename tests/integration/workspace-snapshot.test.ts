/**
 * F4.2 live baseline snapshot integration tests.
 *
 * Covers src/server/workspace/snapshot.ts:
 * - capture: eligible live files (unstaged + untracked included) with
 *   content hash / type / executable metadata; exclusions enforced;
 *   absent-path markers; the race policy (per-file stat-hash-stat +
 *   path-set recheck, bounded whole-capture retries, typed 409 on
 *   persistent instability — "do not mix snapshots").
 * - persistence: the snapshot as a durable operation of kind 'snapshot'
 *   (intent -> paths -> started -> completed) with identity round-trip.
 * - comparison: changed/added/removed vs the live tree (the staleness
 *   basis).
 * - materialization: reported private copy (non-Git / git unavailable /
 *   unborn HEAD fallback) and the private DETACHED worktree (Git
 *   fixtures: content synced to the snapshot, original index + branch
 *   preserved, checkout hooks disabled, extras pruned, tree verified
 *   before exposure).
 *
 * Git-fixture tests gate on gitAvailable() (CI installs git; the
 * capability-probes job proves it per platform).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';

/**
 * F4 review P2 (gap 6): TOCTOU fixture for the re-verification pass —
 * replace an already-visited EMPTY directory with a regular file
 * DURING the path-set recheck (the second readdir of the root), so the
 * capture walk saw a directory but the re-verification pass sees a
 * file at the same path. The old digest-only re-verification returned
 * on attempt 1 still recording the directory; the full-identity pass
 * must catch the type swap and retry.
 */
const snapshotFsMock = vi.hoisted(() => ({
  /**
   * The path-set recheck interception: when the SECOND readdir of the
   * root happens (the recheck), run `mutate` ONCE — the capture walk
   * saw the old tree state, the re-verification pass will see the new
   * one (deterministic TOCTOU, no timing dependence).
   */
  swap: null as null | { root: string; mutate: (rootPath: string) => void },
  rootReaddirCount: 0,
  swapDone: false,
  /**
   * F4 review P2 (gap 6): fake lstat facts for platform-unreachable
   * states (the executable bit never sets via chmod on Windows). The
   * fake is derived from the REAL stats with only the field under test
   * overridden; `afterSwap` gates it to the re-verification pass.
   */
  lstatOverride: null as null | { suffix: string; afterSwap: boolean; mode?: number },
  /**
   * F4 review P2 (gap 6): force lstatSync/readFileSync to THROW for a
   * suffix (the re-verification pass's vanished/unreadable catches —
   * entries vanishing or becoming unreadable mid-capture cannot be
   * scheduled against the real fs). `afterSwap` gates to the
   * re-verification pass; `times` bounds the throws.
   */
  lstatThrow: null as null | { suffix: string; afterSwap: boolean; times: number },
  readThrow: null as null | { suffix: string; afterSwap: boolean; times: number },
  materializedLink: null as null | { path: string; target: string; replaced: boolean },
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    symlinkSync: ((target: string, path: string) => {
      if (snapshotFsMock.materializedLink?.path === path) {
        actual.writeFileSync(path, target);
        return;
      }
      actual.symlinkSync(target, path);
    }) as typeof actual.symlinkSync,
    readlinkSync: ((path: unknown, options?: unknown) => {
      const link = snapshotFsMock.materializedLink;
      if (link !== null && path === link.path) {
        return link.target;
      }
      return (actual.readlinkSync as (...args: unknown[]) => unknown)(path, options);
    }) as typeof actual.readlinkSync,
    readdirSync: ((target: unknown, options?: unknown) => {
      const fixture = snapshotFsMock.swap;
      if (fixture !== null && String(target) === fixture.root) {
        snapshotFsMock.rootReaddirCount += 1;
        if (snapshotFsMock.rootReaddirCount === 2 && !snapshotFsMock.swapDone) {
          snapshotFsMock.swapDone = true;
          // The path-set recheck is running: mutate the tree (the
          // capture walk already saw the old state).
          fixture.mutate(fixture.root);
        }
      }
      return (actual.readdirSync as (...args: unknown[]) => unknown)(target, options);
    }) as typeof actual.readdirSync,
    lstatSync: ((target: unknown, options?: unknown) => {
      const link = snapshotFsMock.materializedLink;
      if (link !== null && target === link.path) {
        const stats = actual.lstatSync(link.path);
        stats.isSymbolicLink = (): boolean => !link.replaced;
        return stats;
      }
      const thrower = snapshotFsMock.lstatThrow;
      if (
        thrower !== null &&
        String(target).endsWith(thrower.suffix) &&
        (!thrower.afterSwap || snapshotFsMock.swapDone) &&
        thrower.times > 0
      ) {
        thrower.times -= 1;
        const error = new Error(`ENOENT: no such file or directory, lstat '${String(target)}'`);
        (error as NodeJS.ErrnoException).code = 'ENOENT';
        throw error;
      }
      const override = snapshotFsMock.lstatOverride;
      const active =
        override !== null &&
        String(target).endsWith(override.suffix) &&
        (!override.afterSwap || snapshotFsMock.swapDone);
      if (!active) {
        return (actual.lstatSync as (...args: unknown[]) => unknown)(target, options);
      }
      const stats = (actual.lstatSync as (...a: unknown[]) => import('node:fs').Stats)(
        target,
        options as never,
      );
      if (override?.mode === undefined) {
        return stats;
      }
      // Derived from the REAL stats; only the field under test differs.
      return {
        isFile: (): boolean => stats.isFile(),
        isDirectory: (): boolean => stats.isDirectory(),
        isSymbolicLink: (): boolean => stats.isSymbolicLink(),
        size: stats.size,
        mode: override.mode,
        mtimeMs: stats.mtimeMs,
      };
    }) as typeof actual.lstatSync,
    readFileSync: ((target: unknown, options?: unknown) => {
      const thrower = snapshotFsMock.readThrow;
      if (
        thrower !== null &&
        String(target).endsWith(thrower.suffix) &&
        (!thrower.afterSwap || snapshotFsMock.swapDone) &&
        thrower.times > 0
      ) {
        thrower.times -= 1;
        const error = new Error(`EACCES: permission denied, open '${String(target)}'`);
        (error as NodeJS.ErrnoException).code = 'EACCES';
        throw error;
      }
      return (actual.readFileSync as (...args: unknown[]) => unknown)(target, options);
    }) as typeof actual.readFileSync,
  };
});
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { createRun } from '../../src/server/runs/store.js';
import {
  captureBaseline,
  compareSnapshotToLive,
  getSnapshot,
  materializeBaseline,
  minimalGitEnv,
  recordSnapshot,
  type SnapshotEntry,
} from '../../src/server/workspace/snapshot.js';
import { isCredentialPath } from '../../src/server/workspace/exclusions.js';
import {
  recordOperationIntent,
  recordOperationPaths,
  listOperations,
} from '../../src/server/workspace/operations.js';
import { acquireReservation } from '../../src/server/workspace/reservations.js';
import type { WorkspaceError } from '../../src/server/workspace/errors.js';
import {
  createGitProject,
  createNonGitProject,
  createSandbox,
  gitAvailable,
  type GitProjectFixture,
  type ProjectFixture,
  type Sandbox,
} from '../fixtures/harness.js';

let app: AppDatabase;
let sandbox: Sandbox;
let projectId: number;
let cardId: number;
let runId: number;

const DEPS = { now: (): Date => new Date('2026-12-07T12:00:00.000Z'), actor: 'owner' };

/**
 * Synchronous platform stub for platform-parity tests (the platform
 * branch under test is chosen SYNCHRONOUSLY; async flows that re-check
 * the platform across an await need the host's real branch).
 */
function withPlatformSync<T>(platform: NodeJS.Platform, fn: () => T): T {
  const original = process.platform;
  try {
    Object.defineProperty(process, 'platform', { value: platform, configurable: true });
    return fn();
  } finally {
    Object.defineProperty(process, 'platform', { value: original, configurable: true });
  }
}

// Conditional child_process mock: the git-AVAILABILITY PROBE
// (`git --version`) can be made to fail deterministically so the
// copy-fallback path is testable on machines WITH git. Everything
// else (the test's own git helper, worktree operations) passes
// through to the real implementation.
const cpMockState = vi.hoisted(() => ({ probeFails: false }));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFileSync: ((command: string, args?: readonly string[], options?: unknown) => {
      if (cpMockState.probeFails && Array.isArray(args) && args[0] === '--version') {
        throw new Error('spawn git ENOENT');
      }
      return (actual.execFileSync as (...a: unknown[]) => unknown)(command, args, options);
    }) as typeof actual.execFileSync,
  };
});

function sha256(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

function expectStatus(fn: () => unknown, statusCode: number, part?: string): void {
  try {
    fn();
    expect.unreachable('expected a throw');
  } catch (error) {
    expect((error as WorkspaceError).statusCode).toBe(statusCode);
    if (part !== undefined) {
      expect((error as Error).message).toContain(part);
    }
  }
}

function git(cwd: string, ...args: string[]): string {
  // NOTE: no whole-output trim — porcelain status lines can START with
  // a space (' M path' = unstaged modification); trim would eat the
  // first line's leading space. Split + filter instead (the harness's
  // gitStatus does the same).
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function entryFor(entries: SnapshotEntry[], relPath: string): SnapshotEntry | undefined {
  return entries.find((entry) => entry.relPath === relPath);
}

beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  sandbox = createSandbox('acc-snapshot-');
  cpMockState.probeFails = false;
  snapshotFsMock.swap = null;
  snapshotFsMock.rootReaddirCount = 0;
  snapshotFsMock.swapDone = false;
  snapshotFsMock.lstatOverride = null;
  snapshotFsMock.lstatThrow = null;
  snapshotFsMock.readThrow = null;
  snapshotFsMock.materializedLink = null;
  projectId = Number(
    app
      .statement(
        "INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES ('fixture', ?, 0, '2026-12-06T00:00:00.000Z', 1)",
      )
      .run(sandbox.root).lastInsertRowid,
  );
  cardId = Number(
    app
      .statement(
        "INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (?, 'default', 'feature', '', 'open', 1, '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')",
      )
      .run(projectId).lastInsertRowid,
  );
  runId = createRun(app, { cardId, projectId, goal: 'feature' }, DEPS).id;
});

afterEach(() => {
  app.close();
  sandbox.cleanup();
});

describe('captureBaseline — eligible live files', () => {
  it('captures files with content hash, type and executable metadata (non-Git fixture)', () => {
    const fixture = createNonGitProject(sandbox);
    const result = captureBaseline(fixture.path, { now: DEPS.now });
    expect(result.attempts).toBe(1);
    expect(result.capturedAt).toBe('2026-12-07T12:00:00.000Z');

    const readme = entryFor(result.entries, 'README.md');
    expect(readme?.identity.kind).toBe('file');
    expect(readme?.identity.digest).toBe(sha256(readFileSync(join(fixture.path, 'README.md'))));
    expect(readme?.identity.size).toBeGreaterThan(0);
    expect(readme?.identity.executable).toBe(false);

    // Directories are recorded (structure survives materialization).
    expect(entryFor(result.entries, 'src')?.identity.kind).toBe('directory');
    expect(entryFor(result.entries, 'src/util')?.identity.kind).toBe('directory');

    // Untracked-style content is included: the walk reads the LIVE
    // tree, so every eligible file is there regardless of any VCS.
    const paths = result.entries
      .filter((entry) => entry.identity.kind === 'file')
      .map((entry) => entry.relPath);
    expect(paths.sort()).toEqual([
      'README.md',
      'data/records.csv',
      'src/main.txt',
      'src/util/helper.txt',
    ]);
  });

  it('enforces the exclusion policy (control dirs + generated caches)', () => {
    const fixture = createNonGitProject(sandbox);
    mkdirSync(join(fixture.path, 'node_modules', 'pkg'), { recursive: true });
    writeFileSync(join(fixture.path, 'node_modules', 'pkg', 'index.js'), 'module.exports = {}');
    mkdirSync(join(fixture.path, 'dist'), { recursive: true });
    writeFileSync(join(fixture.path, 'dist', 'bundle.js'), 'console.log(1)');
    mkdirSync(join(fixture.path, '.venv', 'lib'), { recursive: true });
    writeFileSync(join(fixture.path, '.venv', 'lib', 'x.py'), 'pass');

    const result = captureBaseline(fixture.path);
    const paths = result.entries.map((entry) => entry.relPath);
    expect(paths.some((path) => path.startsWith('node_modules'))).toBe(false);
    expect(paths.some((path) => path.startsWith('dist'))).toBe(false);
    expect(paths.some((path) => path.startsWith('.venv'))).toBe(false);
    // Eligible content is untouched.
    expect(entryFor(result.entries, 'README.md')).toBeDefined();
  });

  it('excludes credential-bearing files from eligibility (F4 review P2, gap 5)', () => {
    const fixture = createNonGitProject(sandbox);
    // Ordinary credential-bearing files at various depths + names.
    writeFileSync(join(fixture.path, '.env'), 'SECRET=one');
    writeFileSync(join(fixture.path, '.env.local'), 'SECRET=two');
    writeFileSync(join(fixture.path, 'id_rsa'), 'PRIVATE KEY');
    writeFileSync(join(fixture.path, 'server.key'), 'PRIVATE KEY');
    writeFileSync(join(fixture.path, 'cert.pem'), 'CERT');
    writeFileSync(join(fixture.path, '.npmrc'), '//registry/:_authToken=***');
    mkdirSync(join(fixture.path, 'config'), { recursive: true });
    writeFileSync(join(fixture.path, 'config', 'credentials.json'), '{"token":"***"}');
    // A NON-credential file that merely MENTIONS credentials must still
    // be captured (exclusion is filename-based, not content-based).
    writeFileSync(join(fixture.path, 'src', 'credentials-guide.txt'), 'how to store secrets');

    const result = captureBaseline(fixture.path);
    const paths = result.entries.map((entry) => entry.relPath);
    for (const cred of [
      '.env',
      '.env.local',
      'id_rsa',
      'server.key',
      'cert.pem',
      '.npmrc',
      'config/credentials.json',
    ]) {
      expect(paths, cred).not.toContain(cred);
    }
    // The legitimate guide is captured (only credential FILENAMES excluded).
    expect(paths).toContain('src/credentials-guide.txt');
    // Eligible content is untouched.
    expect(entryFor(result.entries, 'README.md')).toBeDefined();
  });

  it('isCredentialPath matches credential filenames at any depth (unit)', () => {
    expect(isCredentialPath('.env')).toBe(true);
    expect(isCredentialPath('.env.production')).toBe(true);
    expect(isCredentialPath('config/id_ed25519')).toBe(true);
    expect(isCredentialPath('tls/server.key')).toBe(true);
    expect(isCredentialPath('certs/ca.pem')).toBe(true);
    expect(isCredentialPath('.npmrc')).toBe(true);
    expect(isCredentialPath('secrets/credentials.json')).toBe(true);
    expect(isCredentialPath('back\\slashes\\.env')).toBe(true); // backslash normalization
    // Non-credential paths.
    expect(isCredentialPath('src/main.txt')).toBe(false);
    expect(isCredentialPath('src/credentials-guide.txt')).toBe(false);
    expect(isCredentialPath('keyboards.txt')).toBe(false); // not *.key
    expect(isCredentialPath('monkey.pem.txt')).toBe(false); // not *.pem
  });

  it('records absent-path markers for expected paths that do not exist', () => {
    const fixture = createNonGitProject(sandbox);
    const result = captureBaseline(fixture.path, {
      expectedPaths: ['src/new-feature.ts', 'src/main.txt'],
    });
    const absent = entryFor(result.entries, 'src/new-feature.ts');
    expect(absent?.identity.kind).toBe('absent');
    // A present expected path is captured normally (no absent marker).
    expect(entryFor(result.entries, 'src/main.txt')?.identity.kind).toBe('file');
    expect(entryFor(result.entries, 'src/new-feature.ts')?.identity.kind).toBe('absent');
  });

  it('retries the WHOLE capture when a file changes during its hash window', () => {
    const fixture = createNonGitProject(sandbox);
    let mutated = false;
    const result = captureBaseline(fixture.path, {
      onBeforeHash: (relPath) => {
        if (relPath === 'README.md' && !mutated) {
          mutated = true;
          // Mutate BETWEEN the stability stat and the hash: the
          // size/mtime drift marks attempt 1 unstable.
          writeFileSync(join(fixture.path, 'README.md'), 'changed mid-capture');
        }
      },
    });
    expect(result.attempts).toBe(2);
    // The recorded digest is of the STABLE (post-mutation) content.
    const readme = entryFor(result.entries, 'README.md');
    expect(readme?.identity.digest).toBe(sha256('changed mid-capture'));
  });

  it('retries when an EARLIER file changes while a LATER file is hashed (F4 review P2, gap 4)', () => {
    const fixture = createNonGitProject(sandbox);
    // Mutate README.md (already hashed by the time this fires) while a
    // DIFFERENT file is being hashed. The per-file stat-hash-stat cannot
    // see this (README's own window was clean) and the path-set recheck
    // only compares names — the post-pass digest re-verification must
    // catch the stale digest and retry the WHOLE capture.
    let mutated = false;
    const result = captureBaseline(fixture.path, {
      onBeforeHash: (relPath) => {
        if (relPath !== 'README.md' && !mutated) {
          mutated = true;
          writeFileSync(join(fixture.path, 'README.md'), 'changed after its hash window');
        }
      },
    });
    expect(result.attempts).toBeGreaterThan(1);
    const readme = entryFor(result.entries, 'README.md');
    expect(readme?.identity.digest).toBe(sha256('changed after its hash window'));
  });

  it('retries when the tree structure changes mid-capture (path-set recheck)', () => {
    const fixture = createNonGitProject(sandbox);
    let added = false;
    const result = captureBaseline(fixture.path, {
      onEntryCaptured: (relPath) => {
        if (relPath === 'README.md' && !added) {
          added = true;
          // Add a path mid-capture: the settling walk sees it, the
          // captured set does not -> mixed -> retry.
          writeFileSync(join(fixture.path, 'late-added.txt'), 'late');
        }
      },
    });
    expect(result.attempts).toBe(2);
    expect(entryFor(result.entries, 'late-added.txt')?.identity.kind).toBe('file');
  });

  it('fails with a typed 409 when the tree stays unstable (no mixed snapshot)', () => {
    const fixture = createNonGitProject(sandbox);
    expectStatus(
      () =>
        captureBaseline(fixture.path, {
          maxAttempts: 2,
          onBeforeHash: (relPath) => {
            if (relPath === 'README.md') {
              // DETERMINISTIC instability: grow the file by a fixed
              // delta on EVERY call, so the stat-hash-stat size drift
              // ALWAYS fires. A same-size rewrite can slip past the
              // size comparison, and on Windows the file-time clock
              // granularity (~15ms) can make mtimeMs equal too — a
              // probabilistic forcing mechanism (e.g. random content
              // of varying length) would let an attempt settle and
              // the capture return a consistent snapshot instead of
              // failing with the typed 409.
              const abs = join(fixture.path, 'README.md');
              writeFileSync(abs, 'x'.repeat(statSync(abs).size + 64));
            }
          },
        }),
      409,
      'never mix',
    );
  });

  it('re-verifies the COMPLETE identity: a directory replaced by a file mid-capture retries (F4 review P2, gap 6)', () => {
    const fixture = createNonGitProject(sandbox);
    mkdirSync(join(fixture.path, 'emptydir'));
    // The swap fires during the path-set recheck (the second readdir of
    // the root): the capture walk saw an EMPTY DIRECTORY, the
    // re-verification pass sees a regular file at the same path. The
    // old digest-only pass re-hashed regular files only and returned on
    // attempt 1 still recording the directory; the full-identity pass
    // must catch the type swap and retry.
    snapshotFsMock.swap = {
      root: fixture.path,
      mutate: (rootPath): void => {
        rmSync(join(rootPath, 'emptydir'), { recursive: true, force: true });
        writeFileSync(join(rootPath, 'emptydir'), 'now-a-file');
      },
    };
    const result = captureBaseline(fixture.path);
    expect(result.attempts).toBe(2);
    expect(entryFor(result.entries, 'emptydir')?.identity.kind).toBe('file');
  });

  it('re-verifies the COMPLETE identity: a FILE replaced by a directory mid-capture retries (F4 review P2, gap 6)', () => {
    const fixture = createNonGitProject(sandbox);
    // 'README.md' is captured as a file; during the recheck it becomes
    // a directory — the re-verification pass must see the type change
    // (the old pass compared digests of regular files only).
    snapshotFsMock.swap = {
      root: fixture.path,
      mutate: (rootPath): void => {
        rmSync(join(rootPath, 'README.md'), { recursive: true, force: true });
        mkdirSync(join(rootPath, 'README.md'));
      },
    };
    const result = captureBaseline(fixture.path);
    expect(result.attempts).toBe(2);
    expect(entryFor(result.entries, 'README.md')?.identity.kind).toBe('directory');
  });

  it('re-verifies the COMPLETE identity: a vanished entry retries via the path-set recheck (F4 review P2, gap 6)', () => {
    const fixture = createNonGitProject(sandbox);
    snapshotFsMock.swap = {
      root: fixture.path,
      mutate: (rootPath): void => {
        rmSync(join(rootPath, 'README.md'), { force: true });
      },
    };
    // The entry is gone by the path-set recheck (the captured set and
    // the settled set disagree): the capture retries; the second pass
    // records the tree WITHOUT the vanished file.
    const result = captureBaseline(fixture.path);
    expect(result.attempts).toBe(2);
    expect(entryFor(result.entries, 'README.md')).toBeUndefined();
  });

  it('re-verifies the COMPLETE identity: a size change retries (F4 review P2, gap 6)', () => {
    const fixture = createNonGitProject(sandbox);
    snapshotFsMock.swap = {
      root: fixture.path,
      mutate: (rootPath): void => {
        writeFileSync(join(rootPath, 'README.md'), 'grown content beyond the original size');
      },
    };
    const result = captureBaseline(fixture.path);
    expect(result.attempts).toBe(2);
  });

  it('re-verifies the COMPLETE identity: a same-size content change retries via the digest (F4 review P2, gap 6)', () => {
    const fixture = createNonGitProject(sandbox);
    const originalLength = readFileSync(join(fixture.path, 'README.md')).length;
    // Same LENGTH, different content: the size check passes, the
    // digest check must catch it.
    snapshotFsMock.swap = {
      root: fixture.path,
      mutate: (rootPath): void => {
        writeFileSync(join(rootPath, 'README.md'), 'X'.repeat(originalLength));
      },
    };
    const result = captureBaseline(fixture.path);
    expect(result.attempts).toBe(2);
    const readme = entryFor(result.entries, 'README.md');
    expect(readme?.identity.digest).toBe(
      createHash('sha256').update('X'.repeat(originalLength)).digest('hex'),
    );
  });

  it('re-verifies the COMPLETE identity: an executable-bit change retries (F4 review P2, gap 6, faked mode)', () => {
    const fixture = createNonGitProject(sandbox);
    // The executable bit never sets via chmod on Windows — the fake
    // lstat facts carry it (derived from the real stats; only the mode
    // is overridden), gated to the re-verification pass.
    snapshotFsMock.lstatOverride = { suffix: 'README.md', afterSwap: true, mode: 0o755 };
    snapshotFsMock.swap = { root: fixture.path, mutate: (): void => {} }; // trigger point only
    const result = captureBaseline(fixture.path);
    expect(result.attempts).toBe(2);
    // The second pass recorded the CURRENT (executable) state.
    expect(entryFor(result.entries, 'README.md')?.identity.executable).toBe(true);
  });

  it('threads the volume case rules through capture (F4 review P2, gap 7)', () => {
    // An explicit-case-rules capture exercises the case-rules
    // construction branch (the platform default covers the other side).
    const fixture = createNonGitProject(sandbox);
    const result = captureBaseline(fixture.path, { caseSensitive: true });
    expect(result.entries.length).toBeGreaterThan(0);
  });

  it('excludes credential paths from expected-path markers (F4 review P2, gap 7)', () => {
    // Credential expected paths are excluded from eligibility entirely
    // — no absent marker either way (case-folded on an insensitive
    // volume: `.ENV` === `.env`).
    const fixture = createNonGitProject(sandbox);
    const result = captureBaseline(fixture.path, {
      expectedPaths: ['.env', '.ENV', 'src/missing.ts'],
      caseSensitive: false,
    });
    expect(entryFor(result.entries, '.env')).toBeUndefined();
    expect(entryFor(result.entries, '.ENV')).toBeUndefined();
    // A non-credential absent expected path still gets its marker.
    expect(entryFor(result.entries, 'src/missing.ts')?.identity.kind).toBe('absent');
  });

  it('re-verifies the COMPLETE identity: an entry that vanishes at re-verification retries (F4 review P2, gap 6)', () => {
    const fixture = createNonGitProject(sandbox);
    // The entry is GONE by the re-verification pass (lstat throws):
    // the capture retries. (The real-fs vanish test above covers the
    // path-set recheck; this covers the re-verification lstat catch.)
    // times:2 — the FIRST active lstat is walkPathSet's (the path-set
    // recheck lstats every path; the throw there is absorbed — the
    // path stays in the settled set); the SECOND is the re-verification
    // pass's, which must see the entry as gone.
    snapshotFsMock.lstatThrow = { suffix: 'README.md', afterSwap: true, times: 2 };
    snapshotFsMock.swap = { root: fixture.path, mutate: (): void => {} }; // trigger point only
    const result = captureBaseline(fixture.path);
    expect(result.attempts).toBe(2);
  });

  it('re-verifies the COMPLETE identity: an unreadable entry at re-verification retries (F4 review P2, gap 6)', () => {
    const fixture = createNonGitProject(sandbox);
    // The file becomes UNREADABLE by the re-verification pass (the
    // digest read throws): the capture retries.
    snapshotFsMock.readThrow = { suffix: 'README.md', afterSwap: true, times: 1 };
    snapshotFsMock.swap = { root: fixture.path, mutate: (): void => {} }; // trigger point only
    const result = captureBaseline(fixture.path);
    expect(result.attempts).toBe(2);
  });

  it('re-verifies LINK entries: a link replaced by a file retries (F4 review P2, gap 6)', () => {
    if (process.platform === 'win32') {
      // Symlinks need privileges on Windows; the link re-verification
      // is covered by the POSIX run (the CI matrix covers both).
      return;
    }
    const fixture = createNonGitProject(sandbox);
    symlinkSync('src/main.txt', join(fixture.path, 'link.txt'));
    snapshotFsMock.swap = {
      root: fixture.path,
      mutate: (rootPath): void => {
        rmSync(join(rootPath, 'link.txt'), { force: true });
        writeFileSync(join(rootPath, 'link.txt'), 'now-a-file');
      },
    };
    const result = captureBaseline(fixture.path);
    expect(result.attempts).toBe(2);
    expect(entryFor(result.entries, 'link.txt')?.identity.kind).toBe('file');
  });

  it('re-verifies LINK entries: a changed link target retries (F4 review P2, gap 6)', () => {
    if (process.platform === 'win32') {
      return;
    }
    const fixture = createNonGitProject(sandbox);
    symlinkSync('src/main.txt', join(fixture.path, 'link.txt'));
    snapshotFsMock.swap = {
      root: fixture.path,
      mutate: (rootPath): void => {
        rmSync(join(rootPath, 'link.txt'), { force: true });
        symlinkSync('README.md', join(rootPath, 'link.txt')); // DIFFERENT target
      },
    };
    const result = captureBaseline(fixture.path);
    expect(result.attempts).toBe(2);
    expect(entryFor(result.entries, 'link.txt')?.identity.target).toBe('README.md');
  });
});

describe('snapshot persistence', () => {
  it('records the snapshot as a durable operation with identity round-trip', () => {
    const fixture = createNonGitProject(sandbox);
    const captured = captureBaseline(fixture.path);
    const operation = recordSnapshot(app, {
      runId,
      projectId,
      entries: captured.entries,
      capturedAt: captured.capturedAt,
      mode: 'copy',
      path: join(sandbox.root, 'materialized'),
    });
    expect(operation.kind).toBe('snapshot');
    expect(operation.status).toBe('completed');
    expect(operation.reconciliationStatus).toBe('verified');
    const output = JSON.parse(operation.output ?? '{}') as { mode: string; entryCount: number };
    expect(output.mode).toBe('copy');
    expect(output.entryCount).toBe(captured.entries.length);

    const snapshot = getSnapshot(app, operation.id);
    expect(snapshot.operation.id).toBe(operation.id);
    expect(snapshot.entries).toHaveLength(captured.entries.length);
    const readme = entryFor(snapshot.entries, 'README.md');
    expect(readme?.identity.kind).toBe('file');
    expect(readme?.identity.digest).toBe(sha256(readFileSync(join(fixture.path, 'README.md'))));
  });

  it('400s a non-snapshot operation and 404s an unknown one', () => {
    const other = recordOperationIntent(app, { kind: 'file_write', runId, projectId }, DEPS);
    expectStatus(() => getSnapshot(app, other.id), 400, "kind 'file_write'");
    expectStatus(() => getSnapshot(app, 'missing-id'), 404);
  });
});

describe('compareSnapshotToLive — staleness basis', () => {
  function seedSnapshot(fixture: ProjectFixture): string {
    const captured = captureBaseline(fixture.path);
    const operation = recordSnapshot(app, {
      runId,
      projectId,
      entries: captured.entries,
      capturedAt: captured.capturedAt,
      mode: 'copy',
      path: join(sandbox.root, 'materialized'),
    });
    return operation.id;
  }

  it('reports an unchanged tree as empty', () => {
    const fixture = createNonGitProject(sandbox);
    const operationId = seedSnapshot(fixture);
    const comparison = compareSnapshotToLive(app, operationId, fixture.path, { now: DEPS.now });
    expect(comparison.changed).toEqual([]);
    expect(comparison.added).toEqual([]);
    expect(comparison.removed).toEqual([]);
    expect(comparison.comparedAt).toBe('2026-12-07T12:00:00.000Z');
  });

  it('detects changed, added and removed paths', () => {
    const fixture = createNonGitProject(sandbox);
    const operationId = seedSnapshot(fixture);

    // Changed: content drift on an existing file.
    writeFileSync(join(fixture.path, 'src/main.txt'), 'drifted content');
    // Added: a new eligible file.
    writeFileSync(join(fixture.path, 'src/new.txt'), 'new file');
    // Removed: a snapshot file deleted live.
    rmSync(join(fixture.path, 'data/records.csv'));

    const comparison = compareSnapshotToLive(app, operationId, fixture.path);
    expect(comparison.changed).toEqual(['src/main.txt']);
    expect(comparison.added).toEqual(['src/new.txt']);
    expect(comparison.removed).toEqual(['data/records.csv']);
  });

  it('detects a file appearing at an absent-marker path (F4 review P2, gap 3)', () => {
    const fixture = createNonGitProject(sandbox);
    // Capture with an expected path that does not exist yet -> absent marker.
    const captured = captureBaseline(fixture.path, { expectedPaths: ['src/planned.ts'] });
    expect(entryFor(captured.entries, 'src/planned.ts')?.identity.kind).toBe('absent');
    const operation = recordSnapshot(app, {
      runId,
      projectId,
      entries: captured.entries,
      capturedAt: captured.capturedAt,
      mode: 'copy',
      path: join(sandbox.root, 'materialized'),
    });
    // The previously-absent path is now occupied live.
    writeFileSync(join(fixture.path, 'src', 'planned.ts'), 'now present');
    const comparison = compareSnapshotToLive(app, operation.id, fixture.path);
    // The absent expectation is violated -> changed (NOT silently empty,
    // and NOT "added": the snapshot already knew the path). Before the
    // fix this produced an EMPTY diff — the absent marker was skipped in
    // the snapshot pass and counted as "known" in the added pass.
    expect(comparison.changed).toEqual(['src/planned.ts']);
    expect(comparison.added).toEqual([]);
    expect(comparison.removed).toEqual([]);
  });
});

describe('materializeBaseline — reported private copy', () => {
  it('materializes a non-Git project as a verified private copy', () => {
    const fixture = createNonGitProject(sandbox);
    const captured = captureBaseline(fixture.path);
    const targetDir = join(sandbox.root, 'materialized');
    const result = materializeBaseline(fixture.path, captured.entries, {
      targetDir,
      gitDetected: false,
    });
    expect(result.mode).toBe('copy');
    expect(result.gitReason).toContain('not a Git repository');
    expect(result.verified).toBe(true);
    expect(result.path).toBe(targetDir);

    // Content matches the snapshot digests; structure survives.
    const readme = readFileSync(join(targetDir, 'README.md'));
    expect(sha256(readme)).toBe(entryFor(captured.entries, 'README.md')?.identity.digest);
    expect(lstatSync(join(targetDir, 'src', 'util')).isDirectory()).toBe(true);
  });

  it('falls back to a reported copy when git is unavailable for a Git project', () => {
    if (!gitAvailable()) {
      // Without git the fixture itself cannot be built; the copy path
      // is already covered by the non-Git test.
      return;
    }
    const fixture = createGitProject(sandbox);
    const captured = captureBaseline(fixture.path);
    const targetDir = join(sandbox.root, 'materialized');
    const result = materializeBaseline(fixture.path, captured.entries, {
      targetDir,
      gitDetected: true,
      gitAvailable: false,
    });
    expect(result.mode).toBe('copy');
    expect(result.gitReason).toBe('git executable unavailable');
    expect(result.verified).toBe(true);
    expect(existsSync(join(targetDir, 'scratch', 'notes.txt'))).toBe(true);
  });

  it('refuses to expose a tree that drifted after capture (verification failure)', () => {
    const fixture = createNonGitProject(sandbox);
    const captured = captureBaseline(fixture.path);
    // Drift AFTER capture: the live file no longer matches the
    // snapshot — copying it would expose unverified content.
    writeFileSync(join(fixture.path, 'README.md'), 'drifted after capture');
    const targetDir = join(sandbox.root, 'materialized');
    expectStatus(
      () =>
        materializeBaseline(fixture.path, captured.entries, {
          targetDir,
          gitDetected: false,
        }),
      409,
      'verification failed',
    );
  });

  it('verification checks the COMPLETE identity: a size mismatch fails (F4 review P2, gap 6)', () => {
    const fixture = createNonGitProject(sandbox);
    const captured = captureBaseline(fixture.path);
    // A TAMPERED snapshot identity (wrong size): the materialized
    // content is fine, but verification must reject the mismatch —
    // the bytes-only check would have passed it.
    const entries = captured.entries.map((entry) =>
      entry.relPath === 'README.md'
        ? { ...entry, identity: { ...entry.identity, size: (entry.identity.size ?? 0) + 1 } }
        : entry,
    );
    const targetDir = join(sandbox.root, 'materialized');
    expectStatus(
      () => materializeBaseline(fixture.path, entries, { targetDir, gitDetected: false }),
      409,
      'size mismatch',
    );
  });

  it('verification checks the COMPLETE identity: an executable-metadata mismatch fails (F4 review P2, gap 6)', () => {
    const fixture = createNonGitProject(sandbox);
    const captured = captureBaseline(fixture.path);
    // A TAMPERED snapshot identity (claims executable): the materialized
    // file is NOT executable (the fixture never sets the bit; the copy
    // does not invent it) — verification must reject the metadata
    // mismatch (the bytes-only check would have passed it).
    const entries = captured.entries.map((entry) =>
      entry.relPath === 'README.md'
        ? { ...entry, identity: { ...entry.identity, executable: true } }
        : entry,
    );
    const targetDir = join(sandbox.root, 'materialized');
    expectStatus(
      () => materializeBaseline(fixture.path, entries, { targetDir, gitDetected: false }),
      409,
      'executable metadata mismatch',
    );
  });

  it('verification skips "other" entries (recorded as-is, not verifiable by content) (F4 review P2, gap 6)', () => {
    const fixture = createNonGitProject(sandbox);
    const captured = captureBaseline(fixture.path);
    // An "other" entry (a FIFO/socket/device — never hashable): both
    // materialization and verification skip it; the tree verifies.
    const entries: SnapshotEntry[] = [
      ...captured.entries,
      { relPath: 'some/socket', identity: { kind: 'other' } },
    ];
    const targetDir = join(sandbox.root, 'materialized');
    const result = materializeBaseline(fixture.path, entries, { targetDir, gitDetected: false });
    expect(result.verified).toBe(true);
    expect(existsSync(join(targetDir, 'some', 'socket'))).toBe(false);
  });

  it('minimalGitEnv uses the Windows allow-list on Windows platforms (parity)', () => {
    // Coverage parity (F4 review): the win32 arm of the allow-list (and
    // the NUL null-device) must execute on EVERY platform. Caller
    // GIT_*/ambient variables never leak into the credential-free
    // identity.
    process.env.MYAPP_PARENT_ONLY = 'parent-value';
    process.env.GIT_AUTHOR_NAME = 'caller-name';
    try {
      const env = withPlatformSync('win32', () => minimalGitEnv());
      expect(env.MYAPP_PARENT_ONLY).toBeUndefined();
      expect(env.GIT_AUTHOR_NAME).toBe('AI Command Center');
      expect(typeof env.PATH).toBe('string');
      // The null device is NUL on Windows (the branch under test).
      expect(env.GIT_CONFIG_GLOBAL).toBe('NUL');
      expect(env.GIT_CONFIG_SYSTEM).toBe('NUL');
    } finally {
      delete process.env.MYAPP_PARENT_ONLY;
      delete process.env.GIT_AUTHOR_NAME;
    }
  });

  it('materializes symlink entries as symlinks (POSIX)', () => {
    if (process.platform === 'win32') {
      // Windows symlink privileges vary; the typed-failure path is
      // covered by the verification tests. Skip here.
      return;
    }
    const fixture = createNonGitProject(sandbox);
    symlinkSync('src/main.txt', join(fixture.path, 'link.txt'));
    const captured = captureBaseline(fixture.path);
    const link = entryFor(captured.entries, 'link.txt');
    expect(link?.identity.kind).toBe('link');
    expect(link?.identity.target).toBe('src/main.txt');

    const targetDir = join(sandbox.root, 'materialized');
    const result = materializeBaseline(fixture.path, captured.entries, {
      targetDir,
      gitDetected: false,
    });
    expect(result.verified).toBe(true);
    expect(lstatSync(join(targetDir, 'link.txt')).isSymbolicLink()).toBe(true);
  });

  it.each([
    ['absent', 'expected absent but present'],
    ['file', 'expected a file'],
  ] as const)('rejects a conflicting materialized %s identity', (kind, reason) => {
    const fixture = createNonGitProject(sandbox);
    const targetDir = join(sandbox.root, 'materialized');
    const entries: SnapshotEntry[] =
      kind === 'file'
        ? [
            { relPath: 'missing', identity: { kind: 'directory' } },
            { relPath: 'missing', identity: { kind: 'file' } },
          ]
        : [
            entryFor(captureBaseline(fixture.path).entries, 'README.md')!,
            { relPath: 'README.md', identity: { kind } },
          ];
    const options = { targetDir, gitDetected: false };
    expectStatus(() => materializeBaseline(fixture.path, entries, options), 409, reason);
  });

  it('materializes older file identities without optional metadata', () => {
    const fixture = createNonGitProject(sandbox);
    const entry = entryFor(captureBaseline(fixture.path).entries, 'README.md')!;
    const { digest } = entry.identity;
    const legacyEntry: SnapshotEntry = {
      relPath: entry.relPath,
      identity: { kind: 'file', digest: digest! },
    };
    expect(
      materializeBaseline(fixture.path, [legacyEntry], {
        targetDir: join(sandbox.root, 'materialized'),
        gitDetected: false,
      }).verified,
    ).toBe(true);
  });

  it.each([
    { target: 'src/main.txt', replaced: false, reason: undefined },
    { target: 'different.txt', replaced: false, reason: 'link target mismatch' },
    { target: 'src/main.txt', replaced: true, reason: 'expected a symlink' },
  ])('verifies the materialized link identity ($reason)', ({ target, replaced, reason }) => {
    const fixture = createNonGitProject(sandbox);
    const targetDir = join(sandbox.root, 'materialized');
    const relPath = 'link.txt';
    // Simulate what lstat/readlink report after materialization, including
    // on Windows hosts whose test process cannot create real symlinks.
    snapshotFsMock.materializedLink = { path: join(targetDir, relPath), target, replaced };
      const materialize = (): ReturnType<typeof materializeBaseline> =>
      materializeBaseline(
        fixture.path,
        [{ relPath, identity: { kind: 'link', target: 'src/main.txt' } }],
        { targetDir, gitDetected: false },
      );
    if (reason === undefined) {
      expect(materialize().verified).toBe(true);
    } else {
      expectStatus(materialize, 409, reason);
    }
  });

  it('keeps an absent marker unchanged in a case-insensitive comparison', () => {
    const fixture = createNonGitProject(sandbox);
    const captured = captureBaseline(fixture.path, { expectedPaths: ['src/future.txt'] });
    const snapshot = recordSnapshot(app, {
      runId,
      projectId,
      entries: captured.entries,
      capturedAt: captured.capturedAt,
      mode: 'copy',
      path: join(sandbox.root, 'materialized'),
    });
    expect(
      compareSnapshotToLive(app, snapshot.id, fixture.path, {
        caseSensitive: false,
      }),
    ).toMatchObject({ changed: [], added: [], removed: [] });
  });
});

describe('materializeBaseline — private detached worktree (Git fixtures)', () => {
  beforeEach(() => {
    if (!gitAvailable()) {
      // CI installs git (capability-probes proves it per platform);
      // locally, skip the worktree stories without git.
      return;
    }
  });

  it('syncs the snapshot content into a detached worktree, preserving the original index and branch', () => {
    if (!gitAvailable()) {
      return;
    }
    const fixture: GitProjectFixture = createGitProject(sandbox);
    const captured = captureBaseline(fixture.path);
    const targetDir = join(sandbox.root, 'materialized');
    const result = materializeBaseline(fixture.path, captured.entries, {
      targetDir,
      gitDetected: true,
    });
    expect(result.mode).toBe('worktree');
    expect(result.verified).toBe(true);

    // The worktree pointer exists (private detached worktree).
    expect(lstatSync(join(targetDir, '.git')).isFile()).toBe(true);

    // Content matches the SNAPSHOT (not HEAD): the modified tracked
    // file carries its working-tree content, the staged and untracked
    // files are present.
    for (const relPath of [
      'README.md',
      'src/app.txt',
      'src/staged.txt',
      'src/lib/core.txt',
      'scratch/notes.txt',
    ]) {
      const entry = entryFor(captured.entries, relPath);
      expect(entry?.identity.kind, relPath).toBe('file');
      const materialized = readFileSync(join(targetDir, relPath));
      expect(sha256(materialized), relPath).toBe(entry?.identity.digest);
    }

    // The ORIGINAL repository is untouched: same branch, same index
    // state (staged still staged, modified still unstaged, untracked
    // still untracked).
    expect(git(fixture.path, 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('main');
    const status = git(fixture.path, 'status', '--porcelain', '-uall')
      .split('\n')
      .filter((line) => line.length > 0);
    expect(status).toContain('A  src/staged.txt');
    expect(status).toContain(' M src/app.txt');
    expect(status).toContain('?? scratch/notes.txt');
  });

  it('disables checkout hooks (a post-checkout hook never runs)', () => {
    if (!gitAvailable()) {
      return;
    }
    const fixture = createGitProject(sandbox);
    // A hostile post-checkout hook in the ORIGINAL repo's hook dir:
    // with core.hooksPath pointed at an empty dir, git must never run
    // it during the worktree checkout.
    const hooksDir = join(fixture.path, '.git', 'hooks');
    mkdirSync(hooksDir, { recursive: true });
    const marker = join(fixture.path, 'hook-ran.txt');
    writeFileSync(
      join(hooksDir, 'post-checkout'),
      `#!/bin/sh\ntouch "${marker.replace(/\\/g, '/')}"\n`,
      { mode: 0o755 },
    );

    const captured = captureBaseline(fixture.path);
    const targetDir = join(sandbox.root, 'materialized');
    const result = materializeBaseline(fixture.path, captured.entries, {
      targetDir,
      gitDetected: true,
    });
    expect(result.mode).toBe('worktree');
    expect(existsSync(marker)).toBe(false);
  });

  it('performs NO checkout — the worktree index stays empty (F4 review P1, gap 2)', () => {
    if (!gitAvailable()) {
      return;
    }
    const fixture = createGitProject(sandbox);
    const captured = captureBaseline(fixture.path);
    const targetDir = join(sandbox.root, 'materialized');
    const result = materializeBaseline(fixture.path, captured.entries, {
      targetDir,
      gitDetected: true,
    });
    expect(result.mode).toBe('worktree');
    // --no-checkout: the worktree index was never populated from HEAD.
    // External (repo-local) filters run during CHECKOUT — with no
    // checkout there is no filter execution surface at all. The
    // snapshot content is supplied by the sync, so nothing is lost.
    expect(git(targetDir, 'ls-files').trim()).toBe('');
    // The working tree still carries the snapshot content.
    expect(existsSync(join(targetDir, 'README.md'))).toBe(true);
  });

  it('never runs a repository-configured external filter (F4 review P1, gap 2)', () => {
    if (!gitAvailable()) {
      return;
    }
    const fixture = createGitProject(sandbox);
    // A repository-LOCAL external filter: defined in the repo's OWN
    // .git/config (which the global/system config neutralization cannot
    // reach) and bound to tracked files via .gitattributes. The smudge
    // command fails — under a checkout-based materialization git would
    // run it during `worktree add` and the checkout would FAIL (copy
    // fallback). With --no-checkout the filter never runs, so
    // materialization stays a verified worktree.
    git(fixture.path, 'config', 'filter.hostile.smudge', 'exit 1');
    writeFileSync(join(fixture.path, '.gitattributes'), '*.txt filter=hostile\n');
    git(fixture.path, 'add', '--', '.gitattributes');
    git(fixture.path, 'commit', '-m', 'bind txt files to hostile filter');
    const captured = captureBaseline(fixture.path);
    const targetDir = join(sandbox.root, 'materialized');
    const result = materializeBaseline(fixture.path, captured.entries, {
      targetDir,
      gitDetected: true,
    });
    expect(result.mode).toBe('worktree');
    expect(result.gitReason).toBeUndefined();
    expect(existsSync(join(targetDir, 'README.md'))).toBe(true);
  });

  it('prunes checked-out content that is not in the snapshot', () => {
    if (!gitAvailable()) {
      return;
    }
    const fixture = createGitProject(sandbox);
    // Delete a tracked file live BEFORE capture: the worktree checkout
    // would still produce it (HEAD), but the snapshot does not know
    // it -> it must be pruned before exposure.
    rmSync(join(fixture.path, 'src/app.txt'));
    const captured = captureBaseline(fixture.path);
    expect(entryFor(captured.entries, 'src/app.txt')).toBeUndefined();

    const targetDir = join(sandbox.root, 'materialized');
    const result = materializeBaseline(fixture.path, captured.entries, {
      targetDir,
      gitDetected: true,
    });
    expect(result.mode).toBe('worktree');
    expect(existsSync(join(targetDir, 'src', 'app.txt'))).toBe(false);
    // The rest of the snapshot survives.
    expect(existsSync(join(targetDir, 'README.md'))).toBe(true);
  });

  it('falls back to a reported copy on an unborn HEAD', () => {
    if (!gitAvailable()) {
      return;
    }
    // A git repo with NO commits: `worktree add HEAD` cannot work.
    const emptyRepo = join(sandbox.root, 'unborn');
    mkdirSync(emptyRepo, { recursive: true });
    git(emptyRepo, 'init', '--initial-branch=main');
    writeFileSync(join(emptyRepo, 'file.txt'), 'content');

    const captured = captureBaseline(emptyRepo);
    const targetDir = join(sandbox.root, 'materialized');
    const result = materializeBaseline(emptyRepo, captured.entries, {
      targetDir,
      gitDetected: true,
    });
    expect(result.mode).toBe('copy');
    expect(result.gitReason).toBeTruthy();
    expect(result.verified).toBe(true);
    expect(existsSync(join(targetDir, 'file.txt'))).toBe(true);
  });

  it('prunes directories that become empty (whole-directory prune)', () => {
    if (!gitAvailable()) {
      return;
    }
    const fixture = createGitProject(sandbox);
    // Delete src/lib (file AND directory) live BEFORE capture: the
    // worktree checkout still produces both (HEAD), but the snapshot
    // knows neither -> the file is pruned and the now-empty directory
    // (NOT a snapshot entry) is removed too.
    rmSync(join(fixture.path, 'src/lib'), { recursive: true, force: true });
    const captured = captureBaseline(fixture.path);
    expect(entryFor(captured.entries, 'src/lib/core.txt')).toBeUndefined();
    expect(entryFor(captured.entries, 'src/lib')).toBeUndefined();

    const targetDir = join(sandbox.root, 'materialized');
    const result = materializeBaseline(fixture.path, captured.entries, {
      targetDir,
      gitDetected: true,
    });
    expect(result.mode).toBe('worktree');
    expect(existsSync(join(targetDir, 'src/lib'))).toBe(false);
    // Sibling content survives.
    expect(existsSync(join(targetDir, 'src/staged.txt'))).toBe(true);
  });
});

describe('materializeBaseline — verification failures + probe fallback', () => {
  it('refuses a tree whose live file vanished after capture (missing from tree)', () => {
    const fixture = createNonGitProject(sandbox);
    const captured = captureBaseline(fixture.path);
    // The live file vanishes AFTER capture: syncEntry must not fabricate
    // content, and verification refuses the incomplete tree.
    rmSync(join(fixture.path, 'README.md'));
    const targetDir = join(sandbox.root, 'materialized');
    expectStatus(
      () =>
        materializeBaseline(fixture.path, captured.entries, {
          targetDir,
          gitDetected: false,
        }),
      409,
      'missing from the materialized tree',
    );
  });

  it('materializes absent markers without exposing anything for them', () => {
    const fixture = createNonGitProject(sandbox);
    const captured = captureBaseline(fixture.path, {
      expectedPaths: ['src/planned-feature.ts'],
    });
    const targetDir = join(sandbox.root, 'materialized');
    const result = materializeBaseline(fixture.path, captured.entries, {
      targetDir,
      gitDetected: false,
    });
    expect(result.verified).toBe(true);
    // The absent marker materializes nothing; real content is there.
    expect(existsSync(join(targetDir, 'src/planned-feature.ts'))).toBe(false);
    expect(existsSync(join(targetDir, 'README.md'))).toBe(true);
  });

  it('falls back to a reported copy when the git availability probe fails', () => {
    // The probe (`git --version`) fails via the conditional mock even
    // though git IS installed — the fallback must not depend on the
    // machine's git presence.
    const fixture = createNonGitProject(sandbox);
    const captured = captureBaseline(fixture.path);
    cpMockState.probeFails = true;
    const targetDir = join(sandbox.root, 'materialized');
    const result = materializeBaseline(fixture.path, captured.entries, {
      targetDir,
      gitDetected: true,
      // No gitAvailable injection: the real (mocked) probe runs.
    });
    expect(result.mode).toBe('copy');
    expect(result.gitReason).toBe('git executable unavailable');
    expect(result.verified).toBe(true);
  });

  it('builds the POSIX git environment when the platform reports linux', () => {
    // The minimal-env builder has platform-specific allow lists; stub
    // the platform to exercise the POSIX branch (the worktree op then
    // fails on this Windows host — the REPORTED copy fallback proves
    // the env was built and the failure handled, never silent).
    const fixture = createNonGitProject(sandbox);
    const captured = captureBaseline(fixture.path);
    const targetDir = join(sandbox.root, 'materialized');
    const originalPlatform = process.platform;
    try {
      Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
      const result = materializeBaseline(fixture.path, captured.entries, {
        targetDir,
        gitDetected: true,
        gitAvailable: true,
      });
      // Whatever mode resulted, the tree is verified and present.
      expect(result.verified).toBe(true);
      expect(existsSync(join(result.path, 'README.md'))).toBe(true);
    } finally {
      Object.defineProperty(process, 'platform', {
        value: originalPlatform,
        configurable: true,
      });
    }
  });
});

describe('recordSnapshot + comparison extras', () => {
  it('records the reservation binding and a reported gitReason', () => {
    const fixture = createNonGitProject(sandbox);
    const captured = captureBaseline(fixture.path);
    const reservation = acquireReservation(app, { projectId, runId }, DEPS);
    const operation = recordSnapshot(app, {
      runId,
      projectId,
      reservationId: reservation.id,
      entries: captured.entries,
      capturedAt: captured.capturedAt,
      mode: 'copy',
      path: join(sandbox.root, 'materialized'),
      gitReason: 'git executable unavailable',
    });
    expect(operation.reservationId).toBe(reservation.id);
    const output = JSON.parse(operation.output ?? '{}') as { gitReason?: string };
    expect(output.gitReason).toBe('git executable unavailable');
    expect(getSnapshot(app, operation.id).entries).toHaveLength(captured.entries.length);
  });

  it('skips path rows without an identity document', () => {
    // A path recorded without a before-identity (defensive shape):
    // getSnapshot skips it rather than crashing on null JSON.
    const operation = recordOperationIntent(app, { kind: 'snapshot', runId, projectId }, DEPS);
    recordOperationPaths(app, operation.id, [{ relPath: 'no-identity.txt' }]);
    const snapshot = getSnapshot(app, operation.id);
    expect(snapshot.entries).toEqual([]);
  });

  it('detects a kind change (file replaced by a directory) as changed', () => {
    const fixture = createNonGitProject(sandbox);
    const captured = captureBaseline(fixture.path);
    const operation = recordSnapshot(app, {
      runId,
      projectId,
      entries: captured.entries,
      capturedAt: captured.capturedAt,
      mode: 'copy',
      path: join(sandbox.root, 'materialized'),
    });
    // Replace the file with a directory: same path, different kind.
    rmSync(join(fixture.path, 'src/main.txt'));
    mkdirSync(join(fixture.path, 'src/main.txt'), { recursive: true });
    const comparison = compareSnapshotToLive(app, operation.id, fixture.path, { now: DEPS.now });
    expect(comparison.changed).toEqual(['src/main.txt']);
  });

  it('honors explicit exclusion rules in the live comparison walk', () => {
    const fixture = createNonGitProject(sandbox);
    const captured = captureBaseline(fixture.path);
    const operation = recordSnapshot(app, {
      runId,
      projectId,
      entries: captured.entries,
      capturedAt: captured.capturedAt,
      mode: 'copy',
      path: join(sandbox.root, 'materialized'),
    });
    // Exclude 'data' from the LIVE walk: the snapshot's data DIRECTORY
    // and its file now look removed (the rules changed, not the tree).
    const comparison = compareSnapshotToLive(app, operation.id, fixture.path, {
      now: DEPS.now,
      exclusionRules: [{ component: 'data', reason: 'test policy' }],
    });
    expect(comparison.removed).toEqual(['data', 'data/records.csv']);
    expect(comparison.changed).toEqual([]);
  });

  it('rolls back the intent when path recording fails (F4 review P2, gap 10)', () => {
    // The second entry has an EMPTY relPath -> recordOperationPaths
    // throws mid-loop (after the first path row). The intent was
    // recorded BEFORE the paths. With ATOMIC recording the whole unit
    // rolls back — no orphaned intent survives the throw. Before the
    // fix the intent committed in its own transaction and was stranded.
    const entries: SnapshotEntry[] = [
      {
        relPath: 'README.md',
        identity: { kind: 'file', digest: 'a'.repeat(64), size: 1, executable: false },
      },
      {
        relPath: '   ',
        identity: { kind: 'file', digest: 'b'.repeat(64), size: 1, executable: false },
      },
    ];
    expect(() =>
      recordSnapshot(app, {
        runId,
        projectId,
        entries,
        capturedAt: '2026-12-07T00:00:00.000Z',
        mode: 'copy',
        path: join(sandbox.root, 'materialized'),
      }),
    ).toThrow();
    // No orphaned intent: the run has no operations at all.
    expect(listOperations(app, { runId })).toHaveLength(0);
  });
});
