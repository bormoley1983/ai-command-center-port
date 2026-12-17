/**
 * F2.1 integration tests: workspace registration against the real SQLite
 * database (migration v3) and real temp-directory fixtures.
 *
 * Covers the technical specification "accounts and board" contract:
 * canonical identity storage, duplicate/overlap/private-data rejection
 * (all 409), input validation (400), registration-time Git recognition,
 * the injectable clock, listing/getting, and restart recovery of
 * registrations (the M0-02 seed).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import {
  createNonGitProject,
  createSandbox,
  type ProjectFixture,
  type Sandbox,
} from '../fixtures/harness.js';
import { WorkspaceError } from '../../src/server/workspace/errors.js';
import {
  MAX_ALIAS_LENGTH,
  detectGit,
  getProject,
  listProjects,
  projectCapabilitySnapshot,
  registerProject,
} from '../../src/server/workspace/registration.js';

let sandbox: Sandbox;
let app: AppDatabase;
let privateDir: string;

/** A fresh project directory inside the sandbox (sibling of privateDir). */
function projectDir(name: string): string {
  const dir = join(sandbox.root, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function register(path: string, alias: string): void {
  registerProject(app, { path, alias }, { privateDataDir: privateDir });
}

/** Assert fn throws a WorkspaceError with the given status and message part. */
function expectWorkspaceError(fn: () => unknown, statusCode: number, messagePart: string): void {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(WorkspaceError);
    const workspaceError = err as WorkspaceError;
    expect(workspaceError.statusCode).toBe(statusCode);
    expect(workspaceError.message).toContain(messagePart);
    return;
  }
  throw new Error('expected a WorkspaceError to be thrown');
}

beforeEach(() => {
  sandbox = createSandbox('acc-ws-');
  app = openDatabase({ path: join(sandbox.root, 'test.sqlite') });
  runMigrations(app, allMigrations);
  privateDir = join(sandbox.root, 'private-data');
  mkdirSync(privateDir, { recursive: true });
});

afterEach(() => {
  app.close();
  sandbox.cleanup();
});

describe('migration v3', () => {
  it('applies the board-projects migration (the marker reflects the latest version)', () => {
    const record = app
      .statement<{ version: number; name: string }>(
        'SELECT version, name FROM schema_migrations WHERE version = 3',
      )
      .get()!;
    expect(record.name).toBe('board-projects');
    // The marker tracks the LATEST applied migration (v33
    // provider-retry-config, F5 remediation slice-3 — following v4
    // board-state through v32 worker-handoff-remediation in the
    // registry), never disagreeing with schema_migrations.
    const marker = app
      .statement<{ value: string }>("SELECT value FROM app_meta WHERE key = 'schema_version'")
      .get()!;
    expect(marker.value).toBe('33');
    // The projects table is queryable.
    expect(app.statement<{ c: number }>('SELECT COUNT(*) AS c FROM projects').get()!.c).toBe(0);
  });
});

describe('registerProject', () => {
  it('registers a non-Git directory with its canonical identity', () => {
    const project: ProjectFixture = createNonGitProject(sandbox, 7);
    const record = registerProject(
      app,
      { path: project.path, alias: 'Non-Git Project' },
      { privateDataDir: privateDir },
    );
    expect(record.id).toBeGreaterThan(0);
    expect(record.alias).toBe('Non-Git Project');
    expect(record.rootPath).toBe(realpathSync(project.path));
    expect(record.gitDetected).toBe(false);
    expect(record.revision).toBe(1);
    expect(record.registeredAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
  });

  it('records Git recognition for a repository root (.git directory)', () => {
    const project = createNonGitProject(sandbox, 8);
    mkdirSync(join(project.path, '.git'));
    const record = registerProject(
      app,
      { path: project.path, alias: 'Git Project' },
      { privateDataDir: privateDir },
    );
    expect(record.gitDetected).toBe(true);
    expect(detectGit(record.rootPath)).toBe(true);
  });

  it('records Git recognition for a linked worktree (.git file)', () => {
    const project = createNonGitProject(sandbox, 9);
    writeFileSync(join(project.path, '.git'), 'gitdir: /elsewhere/.git');
    const record = registerProject(
      app,
      { path: project.path, alias: 'Worktree' },
      { privateDataDir: privateDir },
    );
    expect(record.gitDetected).toBe(true);
  });

  it('writes registered_at from the injected clock', () => {
    const dir = projectDir('clock');
    const fixed = new Date('2026-01-02T03:04:05.678Z');
    const record = registerProject(
      app,
      { path: dir, alias: 'Clock' },
      { privateDataDir: privateDir, now: () => fixed },
    );
    expect(record.registeredAt).toBe('2026-01-02T03:04:05.678Z');
  });

  it('trims the alias before storing', () => {
    const dir = projectDir('trim');
    const record = registerProject(
      app,
      { path: dir, alias: '  Trimmed  ' },
      { privateDataDir: privateDir },
    );
    expect(record.alias).toBe('Trimmed');
  });

  it('guards the ACTIVE database directory by default (F2 review finding 6)', () => {
    // No privateDataDir override: the guard derives from the ACTIVE
    // database — this suite's database lives in the sandbox, so a
    // project INSIDE the database's directory is rejected even though
    // config.dbPath points elsewhere.
    const inside = projectDir('inside-db-dir');
    expectWorkspaceError(
      () => registerProject(app, { path: inside, alias: 'Inside Guard' }),
      409,
      'private state',
    );
  });

  it('rejects a workspace inside a SYMLINKED private data directory (F2 review P3)', () => {
    // The guard canonicalizes the ACTIVE database directory before
    // comparing: a database reached through a symlink/junction still
    // guards its REAL directory. This is the macOS CI failure the fix
    // addresses — /tmp is a symlink to /private/tmp there, and the
    // uncanonicalized guard let a project inside the database's
    // directory through (the overlap comparison missed it).
    const realRoot = join(sandbox.root, 'real-db-dir');
    mkdirSync(realRoot, { recursive: true });
    const linkRoot = join(sandbox.root, 'link-db-dir');
    symlinkSync(realRoot, linkRoot, process.platform === 'win32' ? 'junction' : 'dir');
    // A database opened THROUGH the link: its private directory derives
    // from the LINKED path but must canonicalize to the real one.
    const linkedApp = openDatabase({ path: join(linkRoot, 'linked.sqlite') });
    try {
      runMigrations(linkedApp, allMigrations);
      const project = join(linkRoot, 'project');
      mkdirSync(project, { recursive: true });
      expectWorkspaceError(
        () => registerProject(linkedApp, { path: project, alias: 'Symlinked Guard' }),
        409,
        'private state',
      );
    } finally {
      linkedApp.close();
      rmSync(linkRoot, { force: true });
    }
  });

  it('allows registration outside the active database directory', () => {
    // A sibling sandbox (outside dirname of the active database)
    // registers fine with the default guard.
    const outside = createSandbox('acc-ws-outside-');
    try {
      const project = createNonGitProject(outside, 11);
      const record = registerProject(app, { path: project.path, alias: 'Outside Guard' });
      expect(record.alias).toBe('Outside Guard');
    } finally {
      outside.cleanup();
    }
  });
});

describe('registerProject rejections', () => {
  it('rejects a duplicate alias (409)', () => {
    register(projectDir('dup-a'), 'Shared Name');
    expectWorkspaceError(() => register(projectDir('dup-b'), 'Shared Name'), 409, 'Shared Name');
    // The failed registration left no second row.
    expect(listProjects(app)).toHaveLength(1);
  });

  it('rejects re-registering the same directory (409 duplicate root)', () => {
    const dir = projectDir('same');
    register(dir, 'First');
    expectWorkspaceError(() => register(dir, 'Second'), 409, 'already registered');
    expect(listProjects(app)).toHaveLength(1);
  });

  it('rejects a nested registration (409 overlap): child after parent', () => {
    const parent = projectDir('parent');
    register(parent, 'Parent');
    const child = join(parent, 'child');
    mkdirSync(child, { recursive: true });
    expectWorkspaceError(() => register(child, 'Child'), 409, 'overlaps');
  });

  it('rejects a parent registration after a child (409 overlap)', () => {
    const parent = projectDir('parent2');
    const child = join(parent, 'child');
    mkdirSync(child, { recursive: true });
    register(child, 'Child');
    expectWorkspaceError(() => register(parent, 'Parent'), 409, 'overlaps');
  });

  it('allows sibling directories', () => {
    register(projectDir('sib-a'), 'Sibling A');
    register(projectDir('sib-b'), 'Sibling B');
    expect(listProjects(app)).toHaveLength(2);
  });

  it('rejects the private data directory itself (409)', () => {
    expectWorkspaceError(() => register(privateDir, 'Private'), 409, 'private');
  });

  it('rejects a path inside the private data directory (409)', () => {
    const inner = join(privateDir, 'inner');
    mkdirSync(inner, { recursive: true });
    expectWorkspaceError(() => register(inner, 'Inner'), 409, 'private');
  });

  it('rejects an ancestor of the private data directory (409)', () => {
    // The sandbox root CONTAINS the private data directory — registering
    // it would expose app-private state as a workspace.
    expectWorkspaceError(() => register(sandbox.root, 'Ancestor'), 409, 'private');
  });

  it('rejects a missing path (400)', () => {
    expectWorkspaceError(
      () => register(join(sandbox.root, 'missing'), 'Missing'),
      400,
      'does not exist',
    );
  });

  it('rejects a file path (400 not a directory)', () => {
    const file = join(sandbox.root, 'file.txt');
    writeFileSync(file, 'x');
    expectWorkspaceError(() => register(file, 'File'), 400, 'Not a directory');
  });

  it('rejects an inaccessible directory (400) via the injected check', () => {
    const dir = projectDir('inaccessible');
    expectWorkspaceError(
      () =>
        registerProject(
          app,
          { path: dir, alias: 'NoRead' },
          {
            privateDataDir: privateDir,
            isReadable: () => false,
          },
        ),
      400,
      'not accessible',
    );
  });

  it('rejects a path under a file (400, platform-tolerant message)', () => {
    const file = join(sandbox.root, 'under-file.txt');
    writeFileSync(file, 'x');
    // POSIX surfaces ENOTDIR ("not accessible"), Windows may surface
    // ENOENT ("does not exist") — the contract is the 400 status.
    try {
      register(join(file, 'sub'), 'Under');
      throw new Error('expected a WorkspaceError');
    } catch (err) {
      expect(err).toBeInstanceOf(WorkspaceError);
      expect((err as WorkspaceError).statusCode).toBe(400);
    }
  });

  it('rejects empty and oversized aliases (400)', () => {
    const dir = projectDir('alias');
    expectWorkspaceError(() => register(dir, '   '), 400, 'empty');
    expectWorkspaceError(
      () => register(dir, 'x'.repeat(MAX_ALIAS_LENGTH + 1)),
      400,
      String(MAX_ALIAS_LENGTH),
    );
    expect(listProjects(app)).toHaveLength(0);
  });
});

describe('listProjects / getProject', () => {
  it('lists projects ordered by alias and gets by id', () => {
    register(projectDir('bravo-dir'), 'bravo');
    register(projectDir('alpha-dir'), 'alpha');
    const projects = listProjects(app);
    expect(projects.map((p) => p.alias)).toEqual(['alpha', 'bravo']);
    const alpha = projects[0]!;
    expect(getProject(app, alpha.id)?.alias).toBe('alpha');
    expect(getProject(app, alpha.id)?.rootPath).toBe(alpha.rootPath);
    expect(getProject(app, 999999)).toBeUndefined();
  });
});

describe('restart recovery (M0-02 seed)', () => {
  it('persists registrations across close and reopen', () => {
    const dir = projectDir('persist');
    mkdirSync(join(dir, '.git'));
    const fixed = new Date('2026-06-01T12:00:00.000Z');
    const record = registerProject(
      app,
      { path: dir, alias: 'Persisted' },
      { privateDataDir: privateDir, now: () => fixed },
    );
    const dbPath = app.path;
    app.close();

    app = openDatabase({ path: dbPath });
    // Re-applying the registry is a no-op on an already-migrated database.
    runMigrations(app, allMigrations);

    const projects = listProjects(app);
    expect(projects).toHaveLength(1);
    expect(projects[0]!.alias).toBe('Persisted');
    expect(projects[0]!.rootPath).toBe(record.rootPath);
    expect(projects[0]!.gitDetected).toBe(true);
    expect(projects[0]!.registeredAt).toBe('2026-06-01T12:00:00.000Z');
    expect(projects[0]!.revision).toBe(1);
  });
});

describe('projectCapabilitySnapshot', () => {
  it('probes git availability and the filesystem probes scoped to the root', () => {
    const project = createNonGitProject(sandbox, 11);
    const results = projectCapabilitySnapshot(project.path);
    expect(results).toHaveLength(3);
    const ids = results.map((result) => result.id);
    expect(ids).toContain('tool.git');
    expect(ids).toContain('fs.canonical-identity');
    expect(ids).toContain('fs.case-sensitivity');
    for (const result of results) {
      expect(['supported', 'unsupported', 'unproven']).toContain(result.status);
      expect(result.detail).not.toBe('');
    }
    // The filesystem probes are scoped to the registered root.
    const scoped = results.filter((result) => result.id.startsWith('fs.'));
    expect(scoped.length).toBeGreaterThan(0);
    for (const result of scoped) {
      expect(realpathSync(result.probedIn ?? '')).toBe(realpathSync(project.path));
    }
  });
});
