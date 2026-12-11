/**
 * F4.3b bounded tool dispatch integration tests.
 *
 * Covers src/server/workspace/tools.ts:
 * - ROLES: coordinator/reviewer read-only (writes 403); worker full.
 * - CURRENT PLAN: every tool needs a plan revision (409 without; 404
 *   for an unknown run).
 * - SCOPE: reads confined to readScope (403 outside); writes require
 *   an APPROVED (frozen) revision containing the exact operation +
 *   path (moves: path AND destination) — new scopes are refused,
 *   never granted.
 * - BOUNDS: read/list/search/write caps enforced (400, never silent
 *   truncation).
 * - PATH IDENTITY: guard refusals map to typed errors (shape 400 /
 *   identity 403) — hard links and traversal exercised through the
 *   tools.
 * - PROPOSALS ARE INTENTS: propose-write records a durable intent
 *   operation with per-path before identities + the authorizing
 *   revision (+ reason); nothing is applied.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
  type Dirent,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import {
  createRun,
  freezePlanRevision,
  savePlanRevision,
  type PlanRevisionRecord,
} from '../../src/server/runs/store.js';
import type { PlanRevisionInput } from '../../src/server/runs/plan-schema.js';
import { createPathGuard, resolveToolPath } from '../../src/server/workspace/path-guard.js';
import {
  listDirTool,
  proposeWriteTool,
  readFileTool,
  searchTool,
  type ToolDispatchContext,
  type ToolRole,
} from '../../src/server/workspace/tools.js';
import { listOperationPaths } from '../../src/server/workspace/operations.js';
import type { WorkspaceError } from '../../src/server/workspace/errors.js';

let app: AppDatabase;
let sandboxRoot: string;
let workspaceRoot: string;
let privateDir: string;
let projectId: number;
let cardId: number;
let runId: number;

const DEPS = { now: (): Date => new Date('2026-12-07T12:00:00.000Z'), actor: 'owner' };

// Conditional node:fs mock (same pattern as the path-guard/race tests):
// drives the defensive catches + platform-dependent file states (links,
// special files, exec bits, vanished entries) deterministically on any
// host. Path-suffix-conditional — every other fs call passes through.
const toolsFsMock = vi.hoisted(() => ({
  throwReaddir: new Set<string>(),
  throwLstat: new Set<string>(),
  throwRead: new Set<string>(),
  symlinkSuffixes: new Set<string>(),
  specialSuffixes: new Set<string>(),
  execModeSuffixes: new Set<string>(),
  // F4 review #4 (P1): TOCTOU simulation fixtures — replace the target
  // with a NEW inode at the SAME path at the first matching call (once
  // per suffix), so the handle-verified access cross-checks a STALE
  // guard fact against a REPLACED target (the concurrent-replacement
  // race, deterministic on any host).
  swapFileOnOpen: new Set<string>(),
  swapDirOnReaddir: new Set<string>(),
  swapDirOnLstat: new Set<string>(),
  // F4 review #4 (P1): replace the directory CONTAINING an entry when
  // that entry's lstat runs — a directory swapped DURING the listing's
  // metadata collection (the identity bracket now spans it, so this must
  // fail closed; the old bracket — checked before the entry loop — missed
  // exactly this window).
  swapDirOnEntryLstat: new Set<string>(),
  swappedSuffixes: new Set<string>(),
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const { dirname } = await import('node:path');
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
  // F4 review #4 (P1): TOCTOU simulation — replace the target with a
  // NEW inode at the SAME path at the first matching call (once per
  // fixture), so the handle-verified access cross-checks a STALE guard
  // fact against a REPLACED target (the concurrent-replacement race,
  // deterministic on any host).
  const swapFileOnce = (target: unknown, suffixes: Iterable<string>): void => {
    const text = String(target).replaceAll('\\', '/');
    for (const suffix of suffixes) {
      const key = `file:${suffix}`;
      if (text.endsWith(suffix) && !toolsFsMock.swappedSuffixes.has(key)) {
        toolsFsMock.swappedSuffixes.add(key);
        actual.renameSync(text, `${text}.swapped-aside`);
        actual.writeFileSync(text, 'SWAPPED');
      }
    }
  };
  const swapDirOnce = (target: unknown, suffixes: Iterable<string>, key: string): void => {
    const text = String(target).replaceAll('\\', '/');
    for (const suffix of suffixes) {
      if (text.endsWith(suffix) && !toolsFsMock.swappedSuffixes.has(key)) {
        toolsFsMock.swappedSuffixes.add(key);
        actual.renameSync(text, `${text}-swapped-aside`);
        actual.mkdirSync(text);
      }
    }
  };
  // F4 review #4 (P1): with `withFileTypes` the entry TYPE comes from
  // the readdir result (a Dirent). The symlink/special kind fixtures must
  // drive THAT path, so a matching entry's Dirent is replaced with a fake
  // carrying the mocked type (the real Dirent is opaque — its type
  // methods cannot be patched in place).
  const fakeDirent = (name: string, kind: 'link' | 'other'): Dirent =>
    ({
      name,
      isSymbolicLink: (): boolean => kind === 'link',
      isDirectory: (): boolean => false,
      isFile: (): boolean => false,
      isBlockDevice: (): boolean => false,
      isCharacterDevice: (): boolean => false,
      isFIFO: (): boolean => false,
      isSocket: (): boolean => false,
    }) as unknown as Dirent;
  return {
    ...actual,
    readdirSync: ((target: unknown, options?: unknown) => {
      swapDirOnce(target, toolsFsMock.swapDirOnReaddir, 'readdir');
      if (endsWithAny(target, toolsFsMock.throwReaddir)) {
        throw enoent();
      }
      const result = (actual.readdirSync as (...args: unknown[]) => unknown)(target, options);
      const opts = options as { withFileTypes?: boolean } | undefined;
      if (opts?.withFileTypes === true && Array.isArray(result)) {
        const text = String(target).replaceAll('\\', '/');
        return (result as Dirent[]).map((dirent) => {
          const entryText = `${text}/${dirent.name}`;
          if (endsWithAny(entryText, toolsFsMock.symlinkSuffixes)) {
            return fakeDirent(dirent.name, 'link');
          }
          if (endsWithAny(entryText, toolsFsMock.specialSuffixes)) {
            return fakeDirent(dirent.name, 'other');
          }
          return dirent;
        });
      }
      return result;
    }) as typeof actual.readdirSync,
    lstatSync: ((target: unknown, options?: unknown) => {
      if (endsWithAny(target, toolsFsMock.throwLstat)) {
        throw enoent();
      }
      if (endsWithAny(target, toolsFsMock.symlinkSuffixes)) {
        return {
          isSymbolicLink: (): boolean => true,
          isDirectory: (): boolean => false,
          isFile: (): boolean => false,
          mode: 0o120777,
        };
      }
      if (endsWithAny(target, toolsFsMock.specialSuffixes)) {
        return {
          isSymbolicLink: (): boolean => false,
          isDirectory: (): boolean => false,
          isFile: (): boolean => false,
          mode: 0o100000,
        };
      }
      if (endsWithAny(target, toolsFsMock.execModeSuffixes)) {
        // The exec-bit fixture keeps the REAL identity facts (dev/ino):
        // the handle-verified read (F4 review #4) cross-checks the
        // guard's lstat facts against the opened handle's fstat — a
        // fake identity would fail the check. Only the mode is faked.
        const real = actual.lstatSync(target as string);
        return {
          isSymbolicLink: real.isSymbolicLink.bind(real),
          isDirectory: real.isDirectory.bind(real),
          isFile: real.isFile.bind(real),
          nlink: real.nlink,
          mode: 0o100755,
          size: real.size,
          dev: real.dev,
          ino: real.ino,
        };
      }
      // F4 review #4 (P1): replace the directory CONTAINING the entry
      // when an entry's lstat runs — a directory swapped DURING the
      // listing's metadata collection (the identity bracket now spans
      // enumeration + metadata, so this must fail closed).
      const entryText = String(target).replaceAll('\\', '/');
      for (const suffix of toolsFsMock.swapDirOnEntryLstat) {
        const key = `entry:${suffix}`;
        if (entryText.endsWith(suffix) && !toolsFsMock.swappedSuffixes.has(key)) {
          toolsFsMock.swappedSuffixes.add(key);
          const dir = dirname(entryText);
          actual.renameSync(dir, `${dir}-swapped-aside`);
          actual.mkdirSync(dir);
        }
      }
      const lstatResult = (actual.lstatSync as (...args: unknown[]) => unknown)(target, options);
      swapDirOnce(target, toolsFsMock.swapDirOnLstat, 'lstat');
      return lstatResult;
    }) as typeof actual.lstatSync,
    readFileSync: ((target: unknown, options?: unknown) => {
      if (endsWithAny(target, toolsFsMock.throwRead)) {
        throw enoent();
      }
      return (actual.readFileSync as (...args: unknown[]) => unknown)(target, options);
    }) as typeof actual.readFileSync,
    // The tool reads go THROUGH A HANDLE (F4 review #4): openSync is
    // the read entry point the throwRead fixture must intercept.
    openSync: ((target: unknown, flags?: unknown, mode?: unknown) => {
      swapFileOnce(target, toolsFsMock.swapFileOnOpen);
      if (endsWithAny(target, toolsFsMock.throwRead)) {
        throw enoent();
      }
      return (actual.openSync as (...args: unknown[]) => unknown)(target, flags, mode);
    }) as typeof actual.openSync,
  };
});

function sha256(content: string): string {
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

function seedWorkspace(): void {
  workspaceRoot = realpathSync(mkdtempSync(join(tmpdir(), 'acc-tools-')));
  mkdirSync(join(workspaceRoot, 'src/util'), { recursive: true });
  mkdirSync(join(workspaceRoot, 'data'), { recursive: true });
  mkdirSync(join(workspaceRoot, 'node_modules/pkg'), { recursive: true });
  writeFileSync(join(workspaceRoot, 'README.md'), 'root readme');
  writeFileSync(join(workspaceRoot, 'src/main.txt'), 'main content');
  writeFileSync(join(workspaceRoot, 'src/util/helper.txt'), 'helper content');
  writeFileSync(join(workspaceRoot, 'data/records.csv'), 'a,b,c');
  writeFileSync(join(workspaceRoot, 'node_modules/pkg/index.js'), 'module.exports = {}');
}

function makeCtx(
  overrides: { runId?: number; bounds?: Partial<ToolDispatchContext['bounds']> } = {},
): ToolDispatchContext {
  return {
    app,
    root: workspaceRoot,
    guard: createPathGuard(workspaceRoot),
    runId: overrides.runId ?? runId,
    actor: 'worker-1',
    now: DEPS.now,
    privateDataDir: privateDir,
    ...(overrides.bounds !== undefined ? { bounds: overrides.bounds } : {}),
  };
}

function basePlan(overrides: Partial<PlanRevisionInput> = {}): PlanRevisionInput {
  return {
    goal: 'feature',
    steps: [
      {
        kind: 'files',
        changes: [
          { operation: 'create', path: 'src/new-feature.ts' },
          { operation: 'edit', path: 'src/main.txt' },
          { operation: 'delete', path: 'data/records.csv' },
          { operation: 'move', path: 'src/util/helper.txt', destination: 'src/helper.txt' },
        ],
        dependencies: [],
        checkResources: [],
        checkFiles: [],
        checks: '',
        reason: 'implements the feature',
      },
    ],
    roleAssignments: { coordinator: 'local', worker: 'local', reviewer: 'local' },
    readScope: ['src', 'data'],
    commands: [],
    ...overrides,
  };
}

/** Save a plan revision; freeze it when `frozen`. Returns the record. */
function seedPlan(
  options: { frozen?: boolean; plan?: PlanRevisionInput } = {},
): PlanRevisionRecord {
  const revision = savePlanRevision(app, { runId, plan: options.plan ?? basePlan() }, DEPS);
  if (options.frozen === true) {
    freezePlanRevision(app, runId, revision.revision, DEPS);
  }
  return revision;
}

beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  sandboxRoot = mkdtempSync(join(tmpdir(), 'acc-tools-sandbox-'));
  // The proposed-content store fails closed without a private directory
  // (F4.5: "Keep snapshots in private storage").
  privateDir = join(sandboxRoot, 'private');
  mkdirSync(privateDir, { recursive: true });
  seedWorkspace();
  toolsFsMock.throwReaddir.clear();
  toolsFsMock.throwLstat.clear();
  toolsFsMock.throwRead.clear();
  toolsFsMock.symlinkSuffixes.clear();
  toolsFsMock.specialSuffixes.clear();
  toolsFsMock.execModeSuffixes.clear();
  toolsFsMock.swapFileOnOpen.clear();
  toolsFsMock.swapDirOnReaddir.clear();
  toolsFsMock.swapDirOnLstat.clear();
  toolsFsMock.swapDirOnEntryLstat.clear();
  toolsFsMock.swappedSuffixes.clear();
  projectId = Number(
    app
      .statement(
        "INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES ('fixture', ?, 0, '2026-12-06T00:00:00.000Z', 1)",
      )
      .run(workspaceRoot).lastInsertRowid,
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
  rmSync(sandboxRoot, { recursive: true, force: true });
  rmSync(workspaceRoot, { recursive: true, force: true });
});

describe('readFileTool', () => {
  it('reads an in-scope file for every role', () => {
    seedPlan({ frozen: true });
    for (const role of ['worker', 'coordinator', 'reviewer'] as ToolRole[]) {
      const result = readFileTool(makeCtx(), { role, relPath: 'src/main.txt' });
      expect(result.content).toBe('main content');
      expect(result.digest).toBe(sha256('main content'));
      expect(result.size).toBe('main content'.length);
      expect(result.relPath).toBe('src/main.txt');
    }
  });

  it('refuses reads outside the read scope (403)', () => {
    seedPlan({ frozen: true }); // readScope ['src', 'data']
    expectStatus(
      () => readFileTool(makeCtx(), { role: 'worker', relPath: 'README.md' }),
      403,
      'read scope',
    );
  });

  it('refuses reading a directory and over-bound files', () => {
    seedPlan({ frozen: true });
    expectStatus(
      () => readFileTool(makeCtx(), { role: 'worker', relPath: 'src' }),
      400,
      'not a regular file',
    );
    expectStatus(
      () =>
        readFileTool(makeCtx({ bounds: { maxReadBytes: 5 } }), {
          role: 'worker',
          relPath: 'src/main.txt',
        }),
      400,
      'read bound',
    );
  });

  it('requires a current plan and a known run', () => {
    expectStatus(
      () => readFileTool(makeCtx(), { role: 'worker', relPath: 'src/main.txt' }),
      409,
      'no plan revision',
    );
    expectStatus(
      () => readFileTool(makeCtx({ runId: 999 }), { role: 'worker', relPath: 'src/main.txt' }),
      404,
    );
  });

  it('maps guard refusals to typed errors (shape 400 / identity 403)', () => {
    seedPlan({ frozen: true });
    // Scope is checked BEFORE the guard (no fs access to out-of-scope
    // paths — no existence/identity leak), so the guard's shape refusal
    // surfaces for an IN-SCOPE-prefix traversal: 'src/../escape.txt'
    // passes the 'src' scope prefix, then the guard refuses the '..'.
    expectStatus(
      () => readFileTool(makeCtx(), { role: 'worker', relPath: 'src/../escape.txt' }),
      400,
      'traversal',
    );
    // A bare '../escape.txt' is refused at SCOPE (403) before any fs
    // access — the guard never sees it.
    expectStatus(
      () => readFileTool(makeCtx(), { role: 'worker', relPath: '../escape.txt' }),
      403,
      'read scope',
    );
    // Hard link: identity refusal (403) — M0-05 through the tool.
    linkSync(join(workspaceRoot, 'src/main.txt'), join(workspaceRoot, 'src/main-link.txt'));
    expectStatus(
      () => readFileTool(makeCtx(), { role: 'worker', relPath: 'src/main-link.txt' }),
      403,
      'hard-link',
    );
  });
});

describe('listDirTool', () => {
  it('lists the workspace root (excluded + out-of-scope entries skipped)', () => {
    seedPlan({ frozen: true });
    const result = listDirTool(makeCtx(), { role: 'worker' });
    const names = result.entries.map((entry) => entry.name).sort();
    // F4 review #5 (P2): EVERY returned entry is scope-filtered — the
    // root listing no longer bypasses the filter (README.md sits
    // outside readScope ['src', 'data']).
    expect(names).toEqual(['data', 'src']);
    expect(names).not.toContain('node_modules');
    expect(names).not.toContain('README.md');
    expect(result.entries.find((entry) => entry.name === 'src')?.kind).toBe('directory');
  });

  it('lists an in-scope subdirectory and refuses out-of-scope paths', () => {
    seedPlan({ frozen: true });
    const result = listDirTool(makeCtx(), { role: 'worker', relPath: 'src/util' });
    expect(result.entries.map((entry) => entry.name)).toEqual(['helper.txt']);
    expectStatus(
      () => listDirTool(makeCtx(), { role: 'worker', relPath: 'node_modules' }),
      403,
      'read scope',
    );
    expectStatus(
      () => listDirTool(makeCtx(), { role: 'worker', relPath: 'src/main.txt' }),
      400,
      'not a directory',
    );
  });

  it('enforces the list bound', () => {
    seedPlan({ frozen: true });
    expectStatus(
      () => listDirTool(makeCtx({ bounds: { maxListEntries: 2 } }), { role: 'worker' }),
      400,
      'list bound',
    );
  });
});

describe('searchTool', () => {
  it('matches substrings and globs, confined to the read scope', () => {
    seedPlan({ frozen: true }); // readScope ['src', 'data']
    const substring = searchTool(makeCtx(), { role: 'worker', pattern: 'main' });
    expect(substring.matches.map((match) => match.relPath)).toEqual(['src/main.txt']);

    const glob = searchTool(makeCtx(), { role: 'worker', pattern: '*.txt' });
    expect(glob.matches.map((match) => match.relPath).sort()).toEqual([
      'src/main.txt',
      'src/util/helper.txt',
    ]);

    // Out-of-scope matches are filtered (defense in depth).
    const all = searchTool(makeCtx(), { role: 'worker', pattern: 'records' });
    expect(all.matches.map((match) => match.relPath)).toEqual(['data/records.csv']);
    const readme = searchTool(makeCtx(), { role: 'worker', pattern: 'readme' });
    expect(readme.matches).toEqual([]);
  });

  it('searches from an in-scope root and refuses a file root', () => {
    seedPlan({ frozen: true });
    const scoped = searchTool(makeCtx(), { role: 'worker', pattern: 'helper', relPath: 'src' });
    expect(scoped.matches.map((match) => match.relPath)).toEqual(['src/util/helper.txt']);
    expectStatus(
      () => searchTool(makeCtx(), { role: 'worker', pattern: 'x', relPath: 'src/main.txt' }),
      400,
      'not a directory',
    );
    expectStatus(
      () => searchTool(makeCtx(), { role: 'worker', pattern: 'x', relPath: 'node_modules' }),
      403,
      'read scope',
    );
  });

  it('enforces the search bound', () => {
    seedPlan({ frozen: true });
    expectStatus(
      () =>
        searchTool(makeCtx({ bounds: { maxSearchResults: 1 } }), {
          role: 'worker',
          pattern: '.txt',
        }),
      400,
      'matches for pattern',
    );
  });
});

describe('proposeWriteTool — roles, approval, scope', () => {
  it('refuses writes from coordinator and reviewer (403)', () => {
    seedPlan({ frozen: true });
    for (const role of ['coordinator', 'reviewer'] as ToolRole[]) {
      expectStatus(
        () =>
          proposeWriteTool(makeCtx(), {
            role,
            operation: 'create',
            relPath: 'src/new-feature.ts',
            content: 'x',
          }),
        403,
        'read-only',
      );
    }
  });

  it('refuses writes without an approved (frozen) revision (409)', () => {
    seedPlan(); // unfrozen
    expectStatus(
      () =>
        proposeWriteTool(makeCtx(), {
          role: 'worker',
          operation: 'create',
          relPath: 'src/new-feature.ts',
          content: 'x',
        }),
      409,
      'no approved',
    );
  });

  it('refuses writes outside the approved plan operations (403)', () => {
    seedPlan({ frozen: true });
    // 'README.md' is not in the plan's changes.
    expectStatus(
      () =>
        proposeWriteTool(makeCtx(), {
          role: 'worker',
          operation: 'edit',
          relPath: 'README.md',
          content: 'x',
        }),
      403,
      'plan operations',
    );
    // A move with the WRONG destination is refused (path AND destination).
    expectStatus(
      () =>
        proposeWriteTool(makeCtx(), {
          role: 'worker',
          operation: 'move',
          relPath: 'src/util/helper.txt',
          moveTo: 'src/elsewhere.txt',
        }),
      403,
      'plan operations',
    );
  });

  it('records the intent operation with authorization + reason', () => {
    const record = seedPlan({ frozen: true });
    const result = proposeWriteTool(makeCtx(), {
      role: 'worker',
      operation: 'create',
      relPath: 'src/new-feature.ts',
      content: 'new content',
      reason: 'needed for the feature',
    });
    expect(result.operation.kind).toBe('file_create');
    expect(result.operation.status).toBe('intent'); // proposals are intents — nothing applied
    expect(result.authorization.revisionId).toBe(record.id);

    const identity = JSON.parse(result.operation.authorizedInputIdentity ?? '{}') as {
      kind: string;
      revisionId: number;
      reason?: string;
    };
    expect(identity.kind).toBe('plan_revision');
    expect(identity.revisionId).toBe(record.id);
    expect(identity.reason).toBe('needed for the feature');

    // Per-path before identity: the create target is absent.
    const paths = listOperationPaths(app, result.operation.id);
    expect(paths).toHaveLength(1);
    expect(paths[0]!.relPath).toBe('src/new-feature.ts');
    expect(JSON.parse(paths[0]!.beforeIdentity ?? '{}')).toEqual({ kind: 'absent' });
  });

  it('records edit/move intents with before identities', () => {
    seedPlan({ frozen: true });
    const edit = proposeWriteTool(makeCtx(), {
      role: 'worker',
      operation: 'edit',
      relPath: 'src/main.txt',
      content: 'updated',
    });
    const editPaths = listOperationPaths(app, edit.operation.id);
    expect(editPaths).toHaveLength(1);
    const editIdentity = JSON.parse(editPaths[0]!.beforeIdentity ?? '{}') as {
      kind: string;
      digest: string;
    };
    expect(editIdentity.kind).toBe('file');
    expect(editIdentity.digest).toBe(sha256('main content'));

    const move = proposeWriteTool(makeCtx(), {
      role: 'worker',
      operation: 'move',
      relPath: 'src/util/helper.txt',
      moveTo: 'src/helper.txt',
    });
    const movePaths = listOperationPaths(app, move.operation.id);
    expect(movePaths.map((path) => path.relPath)).toEqual([
      'src/util/helper.txt',
      'src/helper.txt',
    ]);
    expect(JSON.parse(movePaths[0]!.beforeIdentity ?? '{}').kind).toBe('file');
    expect(JSON.parse(movePaths[1]!.beforeIdentity ?? '{}')).toEqual({
      kind: 'absent',
      moveTo: 'src/util/helper.txt',
    });

    const del = proposeWriteTool(makeCtx(), {
      role: 'worker',
      operation: 'delete',
      relPath: 'data/records.csv',
    });
    expect(del.operation.kind).toBe('file_delete');
  });

  it('stores the BASE content snapshot at intent time (F5-1 review round 2, P1-A)', () => {
    seedPlan({ frozen: true });
    // The verified review path delivers the recorded before-bytes — the
    // base snapshot must be stored content-addressed at intent time for
    // edit/delete/move (create has no base).
    const edit = proposeWriteTool(makeCtx(), {
      role: 'worker',
      operation: 'edit',
      relPath: 'src/main.txt',
      content: 'updated',
    });
    const editBaseDigest = (
      JSON.parse(listOperationPaths(app, edit.operation.id)[0]!.beforeIdentity ?? '{}') as {
        digest: string;
      }
    ).digest;
    expect(editBaseDigest).toBe(sha256('main content'));
    expect(readFileSync(join(privateDir, 'proposal-content', editBaseDigest), 'utf8')).toBe(
      'main content',
    );

    const del = proposeWriteTool(makeCtx(), {
      role: 'worker',
      operation: 'delete',
      relPath: 'data/records.csv',
    });
    const delBaseDigest = (
      JSON.parse(listOperationPaths(app, del.operation.id)[0]!.beforeIdentity ?? '{}') as {
        digest: string;
      }
    ).digest;
    expect(delBaseDigest).toBe(sha256('a,b,c'));
    expect(readFileSync(join(privateDir, 'proposal-content', delBaseDigest), 'utf8')).toBe('a,b,c');

    const move = proposeWriteTool(makeCtx(), {
      role: 'worker',
      operation: 'move',
      relPath: 'src/util/helper.txt',
      moveTo: 'src/helper.txt',
    });
    const moveSourceDigest = (
      JSON.parse(listOperationPaths(app, move.operation.id)[0]!.beforeIdentity ?? '{}') as {
        digest: string;
      }
    ).digest;
    expect(moveSourceDigest).toBe(sha256('helper content'));
    expect(readFileSync(join(privateDir, 'proposal-content', moveSourceDigest), 'utf8')).toBe(
      'helper content',
    );
    // The move destination reuses the source identity facts (the content
    // is unchanged — the same content-addressed object backs it).
    const destAfter = JSON.parse(
      listOperationPaths(app, move.operation.id)[1]!.afterIdentity ?? '{}',
    ) as { digest?: string; moveTo?: string };
    expect(destAfter.digest).toBe(moveSourceDigest);
    expect(destAfter.moveTo).toBe('src/util/helper.txt');
  });

  it('records no base snapshot for a create (the target is absent)', () => {
    seedPlan({ frozen: true });
    const created = proposeWriteTool(makeCtx(), {
      role: 'worker',
      operation: 'create',
      relPath: 'src/new-feature.ts',
      content: 'brand new',
    });
    expect(
      JSON.parse(listOperationPaths(app, created.operation.id)[0]!.beforeIdentity ?? '{}'),
    ).toEqual({
      kind: 'absent',
    });
    // Only the proposed object exists in the private store.
    expect(readdirSync(join(privateDir, 'proposal-content'))).toEqual([sha256('brand new')]);
  });

  it('enforces action state (create/edit/delete/move preconditions)', () => {
    // NOTE: scope is checked BEFORE the action state (an out-of-plan
    // operation is a 403 scope refusal — never an fs probe), so the
    // state preconditions below use dedicated plans whose changes are
    // APPROVED (the state check is what fires).
    // create/edit without content (approved create target).
    seedPlan({ frozen: true });
    expectStatus(
      () =>
        proposeWriteTool(makeCtx(), {
          role: 'worker',
          operation: 'create',
          relPath: 'src/new-feature.ts',
        }),
      400,
      'requires content',
    );
    // An unapproved path is a scope refusal even when it also fails a
    // state precondition (edit of a missing file).
    expectStatus(
      () =>
        proposeWriteTool(makeCtx(), {
          role: 'worker',
          operation: 'edit',
          relPath: 'src/no-such-file.ts',
          content: 'x',
        }),
      403,
      'plan operations',
    );
    // move without a destination: the approved move change binds a
    // destination — an unspecified one matches nothing (403 scope).
    expectStatus(
      () =>
        proposeWriteTool(makeCtx(), {
          role: 'worker',
          operation: 'move',
          relPath: 'src/util/helper.txt',
        }),
      403,
      'plan operations',
    );

    // delete on a directory (approved delete target).
    const deletePlan = savePlanRevision(
      app,
      {
        runId,
        plan: basePlan({
          steps: [
            {
              kind: 'files',
              changes: [{ operation: 'delete', path: 'src' }],
              dependencies: [],
              checkResources: [],
              checkFiles: [],
              checks: '',
              reason: 'test',
            },
          ],
        }),
      },
      DEPS,
    );
    freezePlanRevision(app, runId, deletePlan.revision, DEPS);
    expectStatus(
      () => proposeWriteTool(makeCtx(), { role: 'worker', operation: 'delete', relPath: 'src' }),
      400,
      'delete target is a directory',
    );

    // move onto an EXISTING destination (approved move, existing dest).
    const movePlan = savePlanRevision(
      app,
      {
        runId,
        plan: basePlan({
          steps: [
            {
              kind: 'files',
              changes: [
                { operation: 'move', path: 'src/util/helper.txt', destination: 'src/main.txt' },
              ],
              dependencies: [],
              checkResources: [],
              checkFiles: [],
              checks: '',
              reason: 'test',
            },
          ],
        }),
      },
      DEPS,
    );
    freezePlanRevision(app, runId, movePlan.revision, DEPS);
    expectStatus(
      () =>
        proposeWriteTool(makeCtx(), {
          role: 'worker',
          operation: 'move',
          relPath: 'src/util/helper.txt',
          moveTo: 'src/main.txt',
        }),
      400,
      'destination already exists',
    );
  });

  it('refuses create on an existing create-target (dedicated plan)', () => {
    // A plan whose CREATE target already exists on disk.
    const revision = savePlanRevision(
      app,
      {
        runId,
        plan: basePlan({
          steps: [
            {
              kind: 'files',
              changes: [{ operation: 'create', path: 'src/main.txt' }],
              dependencies: [],
              checkResources: [],
              checkFiles: [],
              checks: '',
              reason: 'test',
            },
          ],
        }),
      },
      DEPS,
    );
    freezePlanRevision(app, runId, revision.revision, DEPS);
    expectStatus(
      () =>
        proposeWriteTool(makeCtx(), {
          role: 'worker',
          operation: 'create',
          relPath: 'src/main.txt',
          content: 'x',
        }),
      400,
      'already exists',
    );
  });

  it('enforces the write bound and refuses non-regular edit targets', () => {
    const revision = savePlanRevision(
      app,
      {
        runId,
        plan: basePlan({
          steps: [
            {
              kind: 'files',
              changes: [
                { operation: 'create', path: 'src/new-feature.ts' },
                { operation: 'edit', path: 'src' },
              ],
              dependencies: [],
              checkResources: [],
              checkFiles: [],
              checks: '',
              reason: 'test',
            },
          ],
        }),
      },
      DEPS,
    );
    freezePlanRevision(app, runId, revision.revision, DEPS);

    expectStatus(
      () =>
        proposeWriteTool(makeCtx({ bounds: { maxWriteBytes: 5 } }), {
          role: 'worker',
          operation: 'create',
          relPath: 'src/new-feature.ts',
          content: 'over the bound',
        }),
      400,
      'above the bound',
    );
    // Editing a directory: not a regular file (M0 rule).
    expectStatus(
      () =>
        proposeWriteTool(makeCtx(), {
          role: 'worker',
          operation: 'edit',
          relPath: 'src',
          content: 'x',
        }),
      400,
      'not a regular file',
    );
  });

  it('maps guard refusals on in-scope write paths to typed errors', () => {
    // Scope is checked BEFORE the guard on purpose: an out-of-scope
    // path never reaches the filesystem (no existence/identity leak).
    // So the guard's identity refusals surface for IN-SCOPE paths:
    // the hard link is an approved edit target — scope passes, then
    // the guard refuses the unverifiable identity (403).
    linkSync(join(workspaceRoot, 'src/main.txt'), join(workspaceRoot, 'src/main-linked.txt'));
    const revision = savePlanRevision(
      app,
      {
        runId,
        plan: basePlan({
          steps: [
            {
              kind: 'files',
              changes: [{ operation: 'edit', path: 'src/main-linked.txt' }],
              dependencies: [],
              checkResources: [],
              checkFiles: [],
              checks: '',
              reason: 'test',
            },
          ],
        }),
      },
      DEPS,
    );
    freezePlanRevision(app, runId, revision.revision, DEPS);
    expectStatus(
      () =>
        proposeWriteTool(makeCtx(), {
          role: 'worker',
          operation: 'edit',
          relPath: 'src/main-linked.txt',
          content: 'x',
        }),
      403,
      'hard-link',
    );
    // An out-of-scope traversal write is refused at SCOPE (403) before
    // any filesystem access — the guard never sees it.
    expectStatus(
      () =>
        proposeWriteTool(makeCtx(), {
          role: 'worker',
          operation: 'create',
          relPath: '../escape.ts',
          content: 'x',
        }),
      403,
      'plan operations',
    );
  });
});

describe('tools — mock-driven branch coverage', () => {
  it('honors a case-sensitive guard (fold + pattern matching stay exact)', () => {
    seedPlan({ frozen: true });
    const ctx: ToolDispatchContext = {
      ...makeCtx(),
      guard: createPathGuard(workspaceRoot, { caseSensitive: true }),
    };
    // Exact-case reads work under a case-sensitive guard.
    const read = readFileTool(ctx, { role: 'worker', relPath: 'src/main.txt' });
    expect(read.content).toBe('main content');
    // Substring search under case-sensitive matching.
    const found = searchTool(ctx, { role: 'worker', pattern: 'MAIN' });
    expect(found.matches).toEqual([]); // 'MAIN' != 'main' (case-sensitive)
    const exact = searchTool(ctx, { role: 'worker', pattern: 'main' });
    expect(exact.matches.map((match) => match.relPath)).toContain('src/main.txt');
  });

  it('refuses reads when the read scope contains an empty entry', () => {
    seedPlan({ frozen: true, plan: basePlan({ readScope: [''] }) });
    expectStatus(
      () => readFileTool(makeCtx(), { role: 'worker', relPath: 'src/main.txt' }),
      403,
      'read scope',
    );
  });

  it('anchors glob patterns (leading literal + trailing literal)', () => {
    seedPlan({ frozen: true });
    writeFileSync(join(workspaceRoot, 'src/xmain.txt'), 'x');
    writeFileSync(join(workspaceRoot, 'src/mainx.txt'), 'x');
    writeFileSync(join(workspaceRoot, 'src/xxmain'), 'x');

    // 'main*' — the leading literal must ANCHOR: 'xmain.txt' excluded,
    // 'main.txt' + 'mainx.txt' match.
    const leading = searchTool(makeCtx(), { role: 'worker', pattern: 'main*' });
    expect(leading.matches.map((match) => match.relPath).sort()).toEqual([
      'src/main.txt',
      'src/mainx.txt',
    ]);

    // '*main' — the trailing literal must ANCHOR: only 'xxmain' matches.
    const trailing = searchTool(makeCtx(), { role: 'worker', pattern: '*main' });
    expect(trailing.matches.map((match) => match.relPath)).toEqual(['src/xxmain']);
  });

  it('lists a directory whose readdir fails as empty (defensive catch)', () => {
    seedPlan({ frozen: true });
    mkdirSync(join(workspaceRoot, 'src/unreadable-dir'), { recursive: true });
    toolsFsMock.throwReaddir.add('unreadable-dir');
    const result = listDirTool(makeCtx(), { role: 'worker', relPath: 'src/unreadable-dir' });
    expect(result.entries).toEqual([]);
  });

  it('skips entries whose lstat fails (defensive catch) and reports link/other kinds', () => {
    seedPlan({ frozen: true });
    writeFileSync(join(workspaceRoot, 'src/vanished-entry.txt'), 'x');
    writeFileSync(join(workspaceRoot, 'src/link-entry.txt'), 'x');
    writeFileSync(join(workspaceRoot, 'src/special-entry.txt'), 'x');
    toolsFsMock.throwLstat.add('vanished-entry.txt');
    toolsFsMock.symlinkSuffixes.add('link-entry.txt');
    toolsFsMock.specialSuffixes.add('special-entry.txt');

    const result = listDirTool(makeCtx(), { role: 'worker', relPath: 'src' });
    const names = result.entries.map((entry) => entry.name);
    expect(names).not.toContain('vanished-entry.txt'); // skipped
    expect(result.entries.find((entry) => entry.name === 'link-entry.txt')?.kind).toBe('link');
    expect(result.entries.find((entry) => entry.name === 'special-entry.txt')?.kind).toBe('other');
    expect(result.entries.find((entry) => entry.name === 'main.txt')?.kind).toBe('file');

    // The search walk reports the same mocked kinds.
    const linkMatch = searchTool(makeCtx(), { role: 'worker', pattern: 'link-entry' });
    expect(linkMatch.matches[0]?.kind).toBe('link');
    const specialMatch = searchTool(makeCtx(), { role: 'worker', pattern: 'special-entry' });
    expect(specialMatch.matches[0]?.kind).toBe('other');
  });

  it('search survives a readdir failure in the walk (defensive catch)', () => {
    seedPlan({ frozen: true });
    mkdirSync(join(workspaceRoot, 'src/unreadable-search'), { recursive: true });
    toolsFsMock.throwReaddir.add('unreadable-search');
    // The walk starts at the root and reaches the unreadable dir: it
    // must skip it, not crash.
    const result = searchTool(makeCtx(), { role: 'worker', pattern: 'main' });
    expect(result.matches.map((match) => match.relPath)).toContain('src/main.txt');
  });

  it('records the executable bit in the before identity (mocked mode)', () => {
    writeFileSync(join(workspaceRoot, 'src/exec-file.txt'), 'exec content');
    toolsFsMock.execModeSuffixes.add('exec-file.txt');
    const revision = savePlanRevision(
      app,
      {
        runId,
        plan: basePlan({
          steps: [
            {
              kind: 'files',
              changes: [{ operation: 'edit', path: 'src/exec-file.txt' }],
              dependencies: [],
              checkResources: [],
              checkFiles: [],
              checks: '',
              reason: 'test',
            },
          ],
        }),
      },
      DEPS,
    );
    freezePlanRevision(app, runId, revision.revision, DEPS);
    const result = proposeWriteTool(makeCtx(), {
      role: 'worker',
      operation: 'edit',
      relPath: 'src/exec-file.txt',
      content: 'x',
    });
    const identity = JSON.parse(
      listOperationPaths(app, result.operation.id)[0]!.beforeIdentity ?? '{}',
    ) as { executable: boolean; digest: string };
    expect(identity.executable).toBe(true);
    expect(typeof identity.digest).toBe('string');
  });

  it('omits the before-identity digest above the write bound', () => {
    seedPlan({ frozen: true });
    // 'src/main.txt' is 12 bytes; a 5-byte bound skips the digest.
    const result = proposeWriteTool(makeCtx({ bounds: { maxWriteBytes: 5 } }), {
      role: 'worker',
      operation: 'edit',
      relPath: 'src/main.txt',
      content: 'x',
    });
    const identity = JSON.parse(
      listOperationPaths(app, result.operation.id)[0]!.beforeIdentity ?? '{}',
    ) as { size: number; digest?: string };
    expect(identity.size).toBe('main content'.length);
    expect(identity.digest).toBeUndefined();
  });

  it('keeps size/mode facts when the before-identity read fails (defensive catch)', () => {
    seedPlan({ frozen: true });
    toolsFsMock.throwRead.add('main.txt');
    const result = proposeWriteTool(makeCtx(), {
      role: 'worker',
      operation: 'edit',
      relPath: 'src/main.txt',
      content: 'x',
    });
    const identity = JSON.parse(
      listOperationPaths(app, result.operation.id)[0]!.beforeIdentity ?? '{}',
    ) as { size: number; digest?: string };
    expect(identity.size).toBe('main content'.length);
    expect(identity.digest).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// F4 review round — finding #4 (P1) + #5 (P2)
// ---------------------------------------------------------------------------

describe('handle-verified file access (F4 review #4)', () => {
  it('the guard carries identity facts matching the live inode', () => {
    const guard = createPathGuard(workspaceRoot);
    const resolved = resolveToolPath(guard, 'src/main.txt', { mustExist: true });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) {
      return;
    }
    const live = statSync(resolved.absPath);
    expect(resolved.dev).toBe(live.dev);
    expect(resolved.ino).toBe(live.ino);
  });

  it('refuses a read when the file is REPLACED between verification and open', () => {
    seedPlan({ frozen: true });
    toolsFsMock.swapFileOnOpen.add('src/main.txt');
    // The guard verifies the ORIGINAL file; the mock replaces it with a
    // NEW inode (a fresh file) at the same path at open time — the
    // handle identity cross-check must catch the replacement (403,
    // fail closed).
    expectStatus(
      () => readFileTool(makeCtx(), { role: 'worker', relPath: 'src/main.txt' }),
      403,
      'identity-race',
    );
  });

  it('propagates the identity race from a before-identity read (not swallowed)', () => {
    // propose-write edit: the before-identity digest reads through the
    // handle; a REPLACEMENT must propagate (only a VANISHED file —
    // ENOENT — keeps the size/mode facts).
    const revision = savePlanRevision(
      app,
      {
        runId,
        plan: basePlan({
          steps: [
            {
              kind: 'files',
              changes: [{ operation: 'edit', path: 'src/main.txt' }],
              dependencies: [],
              checkResources: [],
              checkFiles: [],
              checks: '',
              reason: 'test',
            },
          ],
        }),
      },
      DEPS,
    );
    freezePlanRevision(app, runId, revision.revision, DEPS);
    toolsFsMock.swapFileOnOpen.add('src/main.txt');
    expectStatus(
      () =>
        proposeWriteTool(makeCtx(), {
          role: 'worker',
          operation: 'edit',
          relPath: 'src/main.txt',
          content: 'x',
        }),
      403,
      'identity-race',
    );
  });

  it('fails closed when the directory is REPLACED during the listing', () => {
    seedPlan({ frozen: true });
    toolsFsMock.swapDirOnReaddir.add('src');
    expectStatus(
      () => listDirTool(makeCtx(), { role: 'worker', relPath: 'src' }),
      403,
      'identity-race',
    );
  });

  it('fails closed when the directory changes between verification and listing', () => {
    seedPlan({ frozen: true });
    toolsFsMock.swapDirOnLstat.add('src');
    expectStatus(
      () => listDirTool(makeCtx(), { role: 'worker', relPath: 'src' }),
      403,
      'identity-race',
    );
  });

  it('fails closed when the directory is REPLACED during metadata collection (F4 review #4)', () => {
    seedPlan({ frozen: true });
    // The directory is replaced while the listing's per-entry metadata
    // pass runs (an entry's lstat triggers the swap). The identity
    // bracket now SPANS enumeration + metadata collection, so this must
    // fail closed — the old bracket (checked before the entry loop) let
    // a swap in exactly this window slip through.
    toolsFsMock.swapDirOnEntryLstat.add('main.txt');
    expectStatus(
      () => listDirTool(makeCtx(), { role: 'worker', relPath: 'src' }),
      403,
      'identity-race',
    );
  });

  it('fails closed when the search walk directory is replaced during metadata collection', () => {
    seedPlan({ frozen: true });
    toolsFsMock.swapDirOnEntryLstat.add('main.txt');
    expectStatus(
      () => searchTool(makeCtx(), { role: 'worker', pattern: 'main' }),
      403,
      'identity-race',
    );
  });
});

describe('single effective revision (F4 review #5)', () => {
  it('reads use the latest FROZEN revision scope, never an unfrozen draft', () => {
    seedPlan({ frozen: true }); // readScope ['src', 'data']
    // A newer UNFROZEN draft with a different scope must NOT govern
    // reads: the effective revision is the latest FROZEN one.
    savePlanRevision(app, { runId, plan: basePlan({ readScope: ['other'] }) }, DEPS);
    const result = readFileTool(makeCtx(), { role: 'worker', relPath: 'src/main.txt' });
    expect(result.content).toBe('main content');
    mkdirSync(join(workspaceRoot, 'other'));
    writeFileSync(join(workspaceRoot, 'other/x.txt'), 'x');
    expectStatus(
      () => readFileTool(makeCtx(), { role: 'worker', relPath: 'other/x.txt' }),
      403,
      'read scope',
    );
  });

  it('a superseded frozen revision no longer authorizes writes', () => {
    // Revision 1 (frozen) authorizes editing src/old.txt.
    const rev1 = savePlanRevision(
      app,
      {
        runId,
        plan: basePlan({
          steps: [
            {
              kind: 'files',
              changes: [{ operation: 'edit', path: 'src/old.txt' }],
              dependencies: [],
              checkResources: [],
              checkFiles: [],
              checks: '',
              reason: 'r1',
            },
          ],
        }),
      },
      DEPS,
    );
    freezePlanRevision(app, runId, rev1.revision, DEPS);
    writeFileSync(join(workspaceRoot, 'src/old.txt'), 'old');
    // Revision 2 (frozen) supersedes it: authorizes src/new.txt only.
    const rev2 = savePlanRevision(
      app,
      {
        runId,
        plan: basePlan({
          steps: [
            {
              kind: 'files',
              changes: [{ operation: 'edit', path: 'src/new.txt' }],
              dependencies: [],
              checkResources: [],
              checkFiles: [],
              checks: '',
              reason: 'r2',
            },
          ],
        }),
      },
      DEPS,
    );
    freezePlanRevision(app, runId, rev2.revision, DEPS);
    writeFileSync(join(workspaceRoot, 'src/new.txt'), 'new');
    // The write authorized by the SUPERSEDED revision 1 is refused...
    expectStatus(
      () =>
        proposeWriteTool(makeCtx(), {
          role: 'worker',
          operation: 'edit',
          relPath: 'src/old.txt',
          content: 'x',
        }),
      403,
      'plan operations',
    );
    // ...while the effective (latest frozen) revision's write is allowed.
    const result = proposeWriteTool(makeCtx(), {
      role: 'worker',
      operation: 'edit',
      relPath: 'src/new.txt',
      content: 'x',
    });
    expect(result.authorization.revision).toBe(rev2.revision);
  });

  it('refuses reads when no frozen revision exists (draft-only plan)', () => {
    seedPlan(); // unfrozen draft only
    expectStatus(
      () => readFileTool(makeCtx(), { role: 'worker', relPath: 'src/main.txt' }),
      409,
      'approved',
    );
  });
});
