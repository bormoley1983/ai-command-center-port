/**
 * F6-2 S5 — fixture matrix tests (plan §F6-2; F6-0 fixtures).
 *
 * Pins the plan's fixture-matrix requirements against the canonical F6-0
 * fixtures (extend, never replace):
 * - Git fixture: guarded apply mutates ONLY planned paths; the branch, the
 *   index (staged entries), unrelated dirty/untracked user changes and the
 *   committed baseline all stay intact; rollback likewise leaves the
 *   repository untouched.
 * - non-Git fixture: exact bytes and the mode signal for edit/create.
 * - case-collision capability C5: the guard refuses case collisions on
 *   case-insensitive filesystems and never assumes either behavior.
 * - database failure mid-apply: no silent success; the unjournaled FS
 *   effect stays discoverable for F6-4 reconciliation.
 *
 * Filesystem/backend fault injection, restart persistence and the coverage
 * gate are pinned by f6-2-apply.test.ts / f6-2-rollback.test.ts.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createSandbox, gitAvailable, sanitizedGitEnv, type Sandbox } from '../fixtures/harness.js';
import { createF6GitFixture, createF6NonGitFixture } from '../fixtures/f6-workspace.js';
import type { AppDatabase } from '../../src/server/db/database.js';
import { openDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import {
  storeProposedContent,
  type ContentStoreOptions,
} from '../../src/server/workspace/content-store.js';
import { recordApplyPlan } from '../../src/server/workspace/operations.js';
import {
  applyOperation,
  assertMutationIdentity,
  type ApplyBackend,
  type MutationBoundaryHooks,
  type MutationIdentity,
} from '../../src/server/workspace/apply.js';
import { WorkspaceError } from '../../src/server/workspace/errors.js';

function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function readBytesOrNull(path: string): Buffer | null {
  try {
    return readFileSync(path);
  } catch {
    return null;
  }
}

/** Real-mutation backend for fixture-matrix runs (no fault injection). */
class FixtureBackend implements ApplyBackend {
  readonly id = 'fixture-backend';
  readonly calls: string[] = [];
  /** Invoked at the start of the first write (database-failure pin). */
  onFirstWrite: (() => void) | null = null;
  private wrote = false;

  writeFile(input: {
    rootDir: string;
    relPath: string;
    content: Buffer;
    mode: number;
    expectedIdentity: MutationIdentity | null;
    hooks: MutationBoundaryHooks;
  }): void {
    this.calls.push(`write:${input.relPath}`);
    if (!this.wrote) {
      this.wrote = true;
      this.onFirstWrite?.();
    }
    input.hooks.beforeMutation?.({ relPath: input.relPath });
    assertMutationIdentity(input.expectedIdentity, join(input.rootDir, input.relPath));
    mkdirSync(dirname(join(input.rootDir, input.relPath)), { recursive: true });
    writeFileSync(join(input.rootDir, input.relPath), input.content);
    chmodSync(join(input.rootDir, input.relPath), input.mode & 0o7777);
    input.hooks.afterMutation?.({ relPath: input.relPath });
  }

  removeFile(input: {
    rootDir: string;
    relPath: string;
    expectedIdentity: MutationIdentity;
    hooks: MutationBoundaryHooks;
  }): void {
    this.calls.push(`remove:${input.relPath}`);
    input.hooks.beforeMutation?.({ relPath: input.relPath });
    assertMutationIdentity(input.expectedIdentity, join(input.rootDir, input.relPath));
    rmSync(join(input.rootDir, input.relPath));
    input.hooks.afterMutation?.({ relPath: input.relPath });
  }

  moveFile(input: {
    rootDir: string;
    fromRelPath: string;
    toRelPath: string;
    sourceIdentity: MutationIdentity;
    destIdentity: MutationIdentity | null;
    hooks: MutationBoundaryHooks;
  }): void {
    this.calls.push(`move:${input.fromRelPath}->${input.toRelPath}`);
    input.hooks.beforeMutation?.({ relPath: input.toRelPath });
    assertMutationIdentity(input.sourceIdentity, join(input.rootDir, input.fromRelPath));
    assertMutationIdentity(input.destIdentity, join(input.rootDir, input.toRelPath));
    mkdirSync(dirname(join(input.rootDir, input.toRelPath)), { recursive: true });
    renameSync(join(input.rootDir, input.fromRelPath), join(input.rootDir, input.toRelPath));
    input.hooks.afterMutation?.({ relPath: input.toRelPath });
  }
}

function gitRepoSnapshot(root: string): { head: string; indexHash: string; staged: string } {
  const head = readFileSync(join(root, '.git/HEAD'), 'utf8');
  const indexHash = sha256(readFileSync(join(root, '.git/index')));
  const staged = execFileSync('git', ['ls-files', '--stage'], {
    cwd: root,
    encoding: 'utf8',
    env: sanitizedGitEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return { head, indexHash, staged };
}

describe.skipIf(!gitAvailable())('F6-2 S5 Git fixture matrix', () => {
  let sandbox: Sandbox;
  let app: AppDatabase;
  let projectId: number;
  let privateDataDir: string;

  // Template fixture built once per file and copied per test: building
  // the fixture costs ~8 git spawns, which pushed the Git matrix tests
  // past the 5s timeout under full-suite parallel load on CI
  // (run 52808007584; measured ~700ms isolated per test).
  let templateSandbox: Sandbox;
  let templateFixture: ReturnType<typeof createF6GitFixture>;
  let fixtureCopyCounter = 0;

  beforeAll(() => {
    templateSandbox = createSandbox('f6-2-template-');
    templateFixture = createF6GitFixture(templateSandbox);
  });

  afterAll(() => {
    templateSandbox.cleanup();
  });

  function gitFixture() {
    const dest = join(sandbox.root, `f6-git-copy-${fixtureCopyCounter++}`);
    cpSync(templateFixture.path, dest, { recursive: true });
    return { ...templateFixture, path: dest };
  }

  beforeEach(() => {
    sandbox = createSandbox('f6-2-matrix-');
    app = openDatabase({ path: ':memory:' });
    runMigrations(app, allMigrations);
    app.exec('PRAGMA foreign_keys = OFF');
    privateDataDir = join(sandbox.root, 'private');
    mkdirSync(privateDataDir, { recursive: true });
  });

  afterEach(() => {
    app.close();
    sandbox.cleanup();
  });

  const contentOptions = (): ContentStoreOptions => ({ privateDataDir });

  function seedProjectAt(rootPath: string): void {
    app
      .prepare(
        `INSERT INTO projects (alias, root_path, git_detected, registered_at, revision)
         VALUES (?, ?, 1, '2026-01-01T00:00:00.000Z', 1)`,
      )
      .run('matrix-project', rootPath);
    const row = app.prepare('SELECT last_insert_rowid() AS id').get() as { id: number };
    projectId = row.id;
  }

  function seedOperation(): string {
    const id = randomUUID();
    app
      .prepare(
        `INSERT INTO operations (id, kind, run_id, project_id, status, intent_at)
         VALUES (?, 'file_apply', 1, ?, 'intent', '2026-01-01T00:00:00.000Z')`,
      )
      .run(id, projectId);
    return id;
  }

  function seedPath(
    operationId: string,
    relPath: string,
    beforeIdentity: string | null = null,
  ): void {
    app
      .prepare(
        `INSERT INTO operation_paths (operation_id, rel_path, before_identity, after_identity, state)
         VALUES (?, ?, ?, NULL, 'pending')`,
      )
      .run(operationId, relPath, beforeIdentity);
  }

  function identityOf(absPath: string): string {
    const bytes = readFileSync(absPath);
    const st = lstatSync(absPath);
    return JSON.stringify({
      kind: 'file',
      digest: sha256(bytes),
      size: bytes.length,
      mode: st.mode,
      nlink: st.nlink,
      executable: (st.mode & 0o111) !== 0,
    });
  }

  function pathRow(operationId: string, relPath: string): Record<string, unknown> {
    return app
      .prepare('SELECT * FROM operation_paths WHERE operation_id = ? AND rel_path = ?')
      .get(operationId, relPath) as Record<string, unknown>;
  }

  it('apply mutates only planned paths; branch, index and unrelated user changes stay intact', () => {
    const fixture = gitFixture();
    seedProjectAt(fixture.path);
    const created = Buffer.from('f6 created\n');
    const updatedCore = Buffer.from('f6 updated core\n');
    const movedBytes = Buffer.from('f6 moved bytes\n');
    storeProposedContent(app, created, contentOptions());
    storeProposedContent(app, updatedCore, contentOptions());
    storeProposedContent(app, movedBytes, contentOptions());

    const coreAbs = join(fixture.path, 'src/lib/core.txt');
    const moveSrcAbs = join(fixture.path, 'f6-src.txt');
    writeFileSync(moveSrcAbs, movedBytes);

    const operationId = seedOperation();
    seedPath(operationId, 'f6-new.txt');
    seedPath(operationId, 'src/lib/core.txt', identityOf(coreAbs));
    seedPath(operationId, 'docs/overview.txt', identityOf(join(fixture.path, 'docs/overview.txt')));
    // The proposal records the destination's preimage as ABSENT (a move
    // target); the engine re-validates that record against live state (F2).
    seedPath(operationId, 'f6-dst.txt', JSON.stringify({ kind: 'absent', moveTo: 'f6-src.txt' }));
    recordApplyPlan(app, operationId, [
      {
        relPath: 'f6-new.txt',
        operationType: 'create',
        orderIndex: 0,
        expectedPostimageDigest: sha256(created),
        expectedMode: 0o100644,
      },
      {
        relPath: 'src/lib/core.txt',
        operationType: 'edit',
        orderIndex: 1,
        expectedPostimageDigest: sha256(updatedCore),
        expectedMode: 0o100644,
      },
      {
        relPath: 'docs/overview.txt',
        operationType: 'delete',
        orderIndex: 2,
        expectedPostimageDigest: sha256('absent-marker'),
      },
      {
        relPath: 'f6-dst.txt',
        operationType: 'move',
        orderIndex: 3,
        expectedPostimageDigest: sha256(movedBytes),
        expectedMode: 0o100644,
        sourceRelPath: 'f6-src.txt',
      },
    ]);

    const repoBefore = gitRepoSnapshot(fixture.path);
    const dirtyBefore = readBytesOrNull(join(fixture.path, 'src/app.txt'));
    const untrackedBefore = readBytesOrNull(join(fixture.path, 'scratch/notes.txt'));
    expect(dirtyBefore).not.toBeNull();
    expect(untrackedBefore).not.toBeNull();

    const result = applyOperation(app, operationId, {
      backend: new FixtureBackend(),
      contentOptions: contentOptions(),
    });

    expect(result.status).toBe('completed');
    expect(result.paths.every((entry) => entry.state === 'completed')).toBe(true);
    // Planned mutations landed with exact bytes.
    expect(readFileSync(join(fixture.path, 'f6-new.txt'))).toEqual(created);
    expect(readFileSync(coreAbs)).toEqual(updatedCore);
    expect(existsSync(join(fixture.path, 'docs/overview.txt'))).toBe(false);
    expect(existsSync(join(fixture.path, 'f6-src.txt'))).toBe(false);
    expect(readFileSync(join(fixture.path, 'f6-dst.txt'))).toEqual(movedBytes);
    // The repository itself is untouched: branch, index and staged entries.
    const repoAfter = gitRepoSnapshot(fixture.path);
    expect(repoAfter.head).toBe(repoBefore.head);
    expect(repoAfter.indexHash).toBe(repoBefore.indexHash);
    expect(repoAfter.staged).toBe(repoBefore.staged);
    // Unrelated user changes survive.
    expect(readBytesOrNull(join(fixture.path, 'src/app.txt'))).toEqual(dirtyBefore);
    expect(readBytesOrNull(join(fixture.path, 'scratch/notes.txt'))).toEqual(untrackedBefore);
  });

  it('rollback over a Git fixture restores planned paths and leaves the repository untouched', () => {
    const fixture = gitFixture();
    seedProjectAt(fixture.path);
    const created = Buffer.from('f6 created\n');
    storeProposedContent(app, created, contentOptions());

    const coreAbs = join(fixture.path, 'src/lib/core.txt');
    const operationId = seedOperation();
    seedPath(operationId, 'f6-created.txt');
    // before_identity deliberately mismatches the live core.txt content:
    // a deterministic precondition failure AFTER the first path applied.
    const coreSt = lstatSync(coreAbs);
    seedPath(
      operationId,
      'src/lib/core.txt',
      JSON.stringify({
        kind: 'file',
        digest: sha256('stale base\n'),
        size: 11,
        mode: coreSt.mode,
        nlink: coreSt.nlink,
        executable: false,
      }),
    );
    recordApplyPlan(app, operationId, [
      {
        relPath: 'f6-created.txt',
        operationType: 'create',
        orderIndex: 0,
        expectedPostimageDigest: sha256(created),
        expectedMode: 0o100644,
      },
      {
        relPath: 'src/lib/core.txt',
        operationType: 'edit',
        orderIndex: 1,
        expectedPostimageDigest: sha256('other\n'),
        expectedMode: 0o100644,
      },
    ]);

    const repoBefore = gitRepoSnapshot(fixture.path);
    const dirtyBefore = readBytesOrNull(join(fixture.path, 'src/app.txt'));
    const untrackedBefore = readBytesOrNull(join(fixture.path, 'scratch/notes.txt'));
    const coreBefore = readBytesOrNull(coreAbs);

    expect(() =>
      applyOperation(app, operationId, {
        backend: new FixtureBackend(),
        contentOptions: contentOptions(),
      }),
    ).toThrowError(WorkspaceError);

    expect(existsSync(join(fixture.path, 'f6-created.txt'))).toBe(false);
    expect(pathRow(operationId, 'f6-created.txt').state).toBe('restored');
    expect(pathRow(operationId, 'src/lib/core.txt').state).toBe('pending');
    expect(readBytesOrNull(coreAbs)).toEqual(coreBefore);
    const repoAfter = gitRepoSnapshot(fixture.path);
    expect(repoAfter.head).toBe(repoBefore.head);
    expect(repoAfter.indexHash).toBe(repoBefore.indexHash);
    expect(repoAfter.staged).toBe(repoBefore.staged);
    expect(readBytesOrNull(join(fixture.path, 'src/app.txt'))).toEqual(dirtyBefore);
    expect(readBytesOrNull(join(fixture.path, 'scratch/notes.txt'))).toEqual(untrackedBefore);
    expect(app.prepare('SELECT status FROM operations WHERE id = ?').get(operationId)).toEqual({
      status: 'failed',
    });
  });

  it('the case-collision capability is enforced without assuming either filesystem behavior (C5)', () => {
    const fixture = gitFixture();
    seedProjectAt(fixture.path);
    writeFileSync(join(fixture.path, 'Case/BrandNew.txt'), 'baseline case\n');
    const wanted = Buffer.from('colliding case\n');
    storeProposedContent(app, wanted, contentOptions());

    const operationId = seedOperation();
    seedPath(operationId, 'case/BrandNew.txt');
    recordApplyPlan(app, operationId, [
      {
        relPath: 'case/BrandNew.txt',
        operationType: 'create',
        orderIndex: 0,
        expectedPostimageDigest: sha256(wanted),
        expectedMode: 0o100644,
      },
    ]);

    const backend = new FixtureBackend();
    if (fixture.caseCollision === 'collapsed') {
      // Case-insensitive filesystem: the collision is refused (the engine's
      // precondition or the path guard, platform-honestly) and nothing is
      // mutated.
      expect(() =>
        applyOperation(app, operationId, { backend, contentOptions: contentOptions() }),
      ).toThrow(/Apply precondition failed|refused by the path guard/);
      expect(backend.calls).toEqual([]);
      expect(readFileSync(join(fixture.path, 'Case/BrandNew.txt'), 'utf8')).toBe('baseline case\n');
      expect(pathRow(operationId, 'case/BrandNew.txt').state).toBe('pending');
    } else {
      // Case-sensitive filesystem: both spellings coexist as distinct files
      // (F6 never assumes the collapsed behavior).
      const result = applyOperation(app, operationId, {
        backend,
        contentOptions: contentOptions(),
      });
      expect(result.status).toBe('completed');
      expect(readFileSync(join(fixture.path, 'Case/BrandNew.txt'), 'utf8')).toBe('baseline case\n');
      expect(readFileSync(join(fixture.path, 'case/BrandNew.txt'), 'utf8')).toBe(
        'colliding case\n',
      );
    }
  });
});

describe('F6-2 S5 non-Git fixture matrix', () => {
  let sandbox: Sandbox;
  let app: AppDatabase;
  let projectId: number;
  let privateDataDir: string;

  beforeEach(() => {
    sandbox = createSandbox('f6-2-nogit-');
    app = openDatabase({ path: ':memory:' });
    runMigrations(app, allMigrations);
    app.exec('PRAGMA foreign_keys = OFF');
    privateDataDir = join(sandbox.root, 'private');
    mkdirSync(privateDataDir, { recursive: true });
  });

  afterEach(() => {
    app.close();
    sandbox.cleanup();
  });

  const contentOptions = (): ContentStoreOptions => ({ privateDataDir });

  it('apply preserves exact bytes and the mode signal on a non-Git fixture', () => {
    const fixture = createF6NonGitFixture(sandbox);
    app
      .prepare(
        `INSERT INTO projects (alias, root_path, git_detected, registered_at, revision)
         VALUES (?, ?, 0, '2026-01-01T00:00:00.000Z', 1)`,
      )
      .run('nogit-project', fixture.path);
    const row = app.prepare('SELECT last_insert_rowid() AS id').get() as { id: number };
    projectId = row.id;

    const updatedTool = Buffer.from('f6 updated tool\n');
    const recreated = Buffer.from('f6 recreated bytes\n');
    storeProposedContent(app, updatedTool, contentOptions());
    storeProposedContent(app, recreated, contentOptions());

    const exeAbs = join(fixture.path, fixture.executableFile ?? 'bin/tool.sh');
    const exeBefore = readFileSync(exeAbs);
    const operationId = randomUUID();
    app
      .prepare(
        `INSERT INTO operations (id, kind, run_id, project_id, status, intent_at)
         VALUES (?, 'file_apply', 1, ?, 'intent', '2026-01-01T00:00:00.000Z')`,
      )
      .run(operationId, projectId);
    const seed = (relPath: string, beforeIdentity: string | null): void => {
      app
        .prepare(
          `INSERT INTO operation_paths (operation_id, rel_path, before_identity, after_identity, state)
           VALUES (?, ?, ?, NULL, 'pending')`,
        )
        .run(operationId, relPath, beforeIdentity);
    };
    const exeSt = lstatSync(exeAbs);
    seed(
      fixture.executableFile ?? 'bin/tool.sh',
      JSON.stringify({
        kind: 'file',
        digest: sha256(exeBefore),
        size: exeBefore.length,
        mode: exeSt.mode,
        nlink: exeSt.nlink,
        // The executable signal is derived from the platform-stored mode
        // (win32 does not persist execute bits through chmod).
        executable: (exeSt.mode & 0o111) !== 0,
      }),
    );
    seed(fixture.absentMarkers[0] ?? 'deleted/legacy.txt', null);
    recordApplyPlan(app, operationId, [
      {
        relPath: fixture.executableFile ?? 'bin/tool.sh',
        operationType: 'edit',
        orderIndex: 0,
        expectedPostimageDigest: sha256(updatedTool),
        expectedMode: 0o755,
      },
      {
        relPath: fixture.absentMarkers[0] ?? 'deleted/legacy.txt',
        operationType: 'create',
        orderIndex: 1,
        expectedPostimageDigest: sha256(recreated),
        expectedMode: 0o100644,
      },
    ]);

    const othersBefore = new Map(
      fixture.files
        .filter((f) => f !== fixture.executableFile)
        .map((f) => [f, readBytesOrNull(join(fixture.path, f))]),
    );

    const result = applyOperation(app, operationId, {
      backend: new FixtureBackend(),
      contentOptions: contentOptions(),
    });

    expect(result.status).toBe('completed');
    expect(readFileSync(exeAbs)).toEqual(updatedTool);
    const actualMode = lstatSync(exeAbs).mode & 0o7777;
    if (process.platform === 'win32') {
      // Windows stores only the writable/read-only signal.
      expect(actualMode & 0o222).not.toBe(0);
    } else {
      expect(actualMode).toBe(0o755);
    }
    const recreatedAbs = join(fixture.path, fixture.absentMarkers[0] ?? 'deleted/legacy.txt');
    expect(readFileSync(recreatedAbs)).toEqual(recreated);
    for (const [rel, before] of othersBefore) {
      expect(readBytesOrNull(join(fixture.path, rel))).toEqual(before);
    }
  });
});

describe('F6-2 S5 database-failure pin', () => {
  let sandbox: Sandbox;

  afterEach(() => {
    sandbox.cleanup();
  });

  it('a database failure mid-apply never reports success; the unjournaled effect stays discoverable', () => {
    sandbox = createSandbox('f6-2-dbfail-');
    const workspaceRoot = join(sandbox.root, 'workspace');
    mkdirSync(workspaceRoot, { recursive: true });
    const dbPath = join(sandbox.root, 'db.sqlite');
    const privateDataDir = join(sandbox.root, 'private');
    mkdirSync(privateDataDir, { recursive: true });

    let app = openDatabase({ path: dbPath });
    runMigrations(app, allMigrations);
    app.exec('PRAGMA foreign_keys = OFF');
    app
      .prepare(
        `INSERT INTO projects (alias, root_path, git_detected, registered_at, revision)
         VALUES (?, ?, 0, '2026-01-01T00:00:00.000Z', 1)`,
      )
      .run('dbfail-project', workspaceRoot);
    const projectRow = app.prepare('SELECT last_insert_rowid() AS id').get() as { id: number };
    const created = Buffer.from('dbfail created\n');
    storeProposedContent(app, created, { privateDataDir });
    const operationId = randomUUID();
    app
      .prepare(
        `INSERT INTO operations (id, kind, run_id, project_id, status, intent_at)
         VALUES (?, 'file_apply', 1, ?, 'intent', '2026-01-01T00:00:00.000Z')`,
      )
      .run(operationId, projectRow.id);
    app
      .prepare(
        `INSERT INTO operation_paths (operation_id, rel_path, before_identity, after_identity, state) VALUES (?, 'new.txt', NULL, NULL, 'pending')`,
      )
      .run(operationId);
    recordApplyPlan(app, operationId, [
      {
        relPath: 'new.txt',
        operationType: 'create',
        orderIndex: 0,
        expectedPostimageDigest: sha256(created),
        expectedMode: 0o100644,
      },
    ]);

    const backend = new FixtureBackend();
    backend.onFirstWrite = (): void => {
      app.close();
    };
    expect(() =>
      applyOperation(app, operationId, { backend, contentOptions: { privateDataDir } }),
    ).toThrow();

    // Reopen: the journal must NOT claim completion; the real FS effect is
    // visible for F6-4 startup reconciliation to classify.
    app = openDatabase({ path: dbPath });
    runMigrations(app, allMigrations);
    app.exec('PRAGMA foreign_keys = OFF');
    const op = app.prepare('SELECT status FROM operations WHERE id = ?').get(operationId) as {
      status: string;
    };
    expect(op.status).not.toBe('completed');
    const row = app
      .prepare('SELECT state FROM operation_paths WHERE operation_id = ? AND rel_path = ?')
      .get(operationId, 'new.txt') as { state: string };
    expect(row.state).not.toBe('completed');
    expect(existsSync(join(workspaceRoot, 'new.txt'))).toBe(true);
    app.close();
  });
});
