/**
 * F6-2 S4 — rollback engine contract tests.
 *
 * Pins (docs/dev/f6-2-guarded-application-rollback.md scope item 5;
 * plan §F6-2; ADR 0015):
 * - on any failure mid-operation, reverse-order rollback runs for app-owned
 *   postimages (path rows in 'completed') whose identity AND content are
 *   still verified; divergent state is preserved, never clobbered;
 * - rollback records restored/uncertain per path; a clean full rollback of a
 *   started operation ends 'failed' (never 'completed' from a subset);
 * - uncertain effects or incomplete rollback hold the operation in
 *   'recovery_required' with reservation/content holds intact (ADR 0015);
 * - the standalone rollbackOperation entry point re-drives 'completed' and
 *   'restoring' rows and never releases holds by itself.
 *
 * Tests drive real temporary filesystems with an injected recording backend
 * (failure injection + intervening-edit simulation); the journal is the real
 * migrations stack.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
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
  rollbackOperation,
  type ApplyBackend,
  type MutationBoundaryHooks,
  type MutationIdentity,
} from '../../src/server/workspace/apply.js';
import { WorkspaceError } from '../../src/server/workspace/errors.js';

function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

class RecordingBackend implements ApplyBackend {
  readonly id = 'recording-test-backend';
  readonly calls: string[] = [];
  failAt: 'beforeMutation' | 'afterMutation' | 'write' | 'remove' | 'move' | null = null;
  garbageContent: Buffer | null = null;
  /** Write garbage bytes for THIS relPath only (per-path fault injection). */
  garbageRelPath: string | null = null;
  noOp = false;
  /** After writing this relPath, hard-link it next to itself (simulates the
   *  user attaching a second link to the app-owned postimage). */
  hardlinkAfterWriteRelPath: string | null = null;

  private abs(rootDir: string, relPath: string): string {
    return join(rootDir, relPath);
  }

  writeFile(input: {
    rootDir: string;
    relPath: string;
    content: Buffer;
    mode: number;
    expectedIdentity: MutationIdentity | null;
    hooks: MutationBoundaryHooks;
  }): void {
    this.calls.push(`write:${input.relPath}`);
    if (this.noOp) {
      return;
    }
    if (this.failAt === 'write') {
      throw new Error('injected write failure');
    }
    input.hooks.beforeMutation?.({ relPath: input.relPath });
    if (this.failAt === 'beforeMutation') {
      throw new Error('injected beforeMutation failure');
    }
    assertMutationIdentity(input.expectedIdentity, this.abs(input.rootDir, input.relPath));
    const bytes =
      this.garbageRelPath === input.relPath
        ? Buffer.from('garbage\n')
        : (this.garbageContent ?? input.content);
    writeFileSync(this.abs(input.rootDir, input.relPath), bytes);
    chmodSync(this.abs(input.rootDir, input.relPath), input.mode & 0o7777);
    input.hooks.afterMutation?.({ relPath: input.relPath });
    if (this.failAt === 'afterMutation') {
      throw new Error('injected afterMutation failure');
    }
    if (this.hardlinkAfterWriteRelPath === input.relPath) {
      const target = this.abs(input.rootDir, input.relPath);
      const extra = `${target}.userlink`;
      if (existsSync(extra)) {
        rmSync(extra);
      }
      linkSync(target, extra);
    }
  }

  removeFile(input: {
    rootDir: string;
    relPath: string;
    expectedIdentity: MutationIdentity;
    hooks: MutationBoundaryHooks;
  }): void {
    this.calls.push(`remove:${input.relPath}`);
    if (this.noOp) {
      return;
    }
    if (this.failAt === 'remove') {
      throw new Error('injected remove failure');
    }
    input.hooks.beforeMutation?.({ relPath: input.relPath });
    if (this.failAt === 'beforeMutation') {
      throw new Error('injected beforeMutation failure');
    }
    assertMutationIdentity(input.expectedIdentity, this.abs(input.rootDir, input.relPath));
    rmSync(this.abs(input.rootDir, input.relPath));
    input.hooks.afterMutation?.({ relPath: input.relPath });
    if (this.failAt === 'afterMutation') {
      throw new Error('injected afterMutation failure');
    }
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
    if (this.noOp) {
      return;
    }
    if (this.failAt === 'move') {
      throw new Error('injected move failure');
    }
    input.hooks.beforeMutation?.({ relPath: input.toRelPath });
    if (this.failAt === 'beforeMutation') {
      throw new Error('injected beforeMutation failure');
    }
    assertMutationIdentity(input.sourceIdentity, this.abs(input.rootDir, input.fromRelPath));
    assertMutationIdentity(input.destIdentity, this.abs(input.rootDir, input.toRelPath));
    renameSync(
      this.abs(input.rootDir, input.fromRelPath),
      this.abs(input.rootDir, input.toRelPath),
    );
    input.hooks.afterMutation?.({ relPath: input.toRelPath });
    if (this.failAt === 'afterMutation') {
      throw new Error('injected afterMutation failure');
    }
  }
}

describe('F6-2 S4 rollback engine', () => {
  let app: AppDatabase;
  let sandboxRoot: string;
  let workspaceRoot: string;
  let privateDataDir: string;
  let projectId: number;

  function seedProject(): void {
    app
      .prepare(
        `INSERT INTO projects (alias, root_path, git_detected, registered_at, revision)
         VALUES (?, ?, 0, '2026-01-01T00:00:00.000Z', 1)`,
      )
      .run('test-project', workspaceRoot);
    const row = app.prepare('SELECT last_insert_rowid() AS id').get() as { id: number };
    projectId = row.id;
  }

  function seedOperation(status = 'intent'): string {
    const id = randomUUID();
    app
      .prepare(
        `INSERT INTO operations (id, kind, run_id, project_id, status, intent_at)
         VALUES (?, 'file_apply', 1, ?, ?, '2026-01-01T00:00:00.000Z')`,
      )
      .run(id, projectId, status);
    return id;
  }

  function seedPath(
    operationId: string,
    relPath: string,
    beforeIdentity: string | null | undefined = undefined,
  ): void {
    // Round 11 (F2 strictness): bare seeds derive the recorded preimage from
    // live state so apply-time preconditions pass for tests that are not
    // themselves about precondition refusals; explicit values pass through.
    let identity = beforeIdentity;
    if (identity === undefined) {
      const abs = join(workspaceRoot, relPath);
      let st: ReturnType<typeof lstatSync> | null = null;
      try {
        st = lstatSync(abs);
      } catch {
        st = null;
      }
      identity = st?.isFile()
        ? JSON.stringify({
            kind: 'file',
            size: st.size,
            mode: st.mode,
            nlink: st.nlink,
            executable: (st.mode & 0o111) !== 0,
            digest: sha256(readFileSync(abs)),
          })
        : JSON.stringify({ kind: 'absent' });
    }
    app
      .prepare(
        `INSERT INTO operation_paths (operation_id, rel_path, before_identity, after_identity, state)
         VALUES (?, ?, ?, NULL, 'pending')`,
      )
      .run(operationId, relPath, identity);
  }

  function pathRow(operationId: string, relPath: string): Record<string, unknown> {
    return app
      .prepare('SELECT * FROM operation_paths WHERE operation_id = ? AND rel_path = ?')
      .get(operationId, relPath) as Record<string, unknown>;
  }

  function operationRow(operationId: string): Record<string, unknown> {
    return app.prepare('SELECT * FROM operations WHERE id = ?').get(operationId) as Record<
      string,
      unknown
    >;
  }

  beforeEach(() => {
    app = openDatabase({ path: ':memory:' });
    runMigrations(app, allMigrations);
    app.exec('PRAGMA foreign_keys = OFF');
    sandboxRoot = realpathSync(mkdtempSync(join(tmpdir(), 'f6-2-rollback-')));
    workspaceRoot = join(sandboxRoot, 'workspace');
    mkdirSync(workspaceRoot, { recursive: true });
    privateDataDir = join(sandboxRoot, 'private');
    mkdirSync(privateDataDir, { recursive: true });
    seedProject();
  });

  afterEach(() => {
    app.close();
    rmSync(sandboxRoot, { recursive: true, force: true });
  });

  const contentOptions = (): ContentStoreOptions => ({ privateDataDir });

  /** A create plan whose target already exists with different content: a
   *  deterministic precondition failure used as the mid-operation trigger. */
  function seedBlockingCreate(operationId: string, orderIndex = 1): void {
    writeFileSync(join(workspaceRoot, 'blocked.txt'), Buffer.from('blocked content\n'));
    seedPath(operationId, 'blocked.txt');
    recordApplyPlan(app, operationId, [
      {
        relPath: 'blocked.txt',
        operationType: 'create',
        orderIndex,
        expectedPostimageDigest: sha256('wanted\n'),
        expectedMode: 0o100644,
      },
    ]);
  }

  it('precondition failure after applied paths rolls back in reverse order and fails the operation', () => {
    const expected = Buffer.from('created\n');
    storeProposedContent(app, expected, contentOptions());
    const operationId = seedOperation();
    seedPath(operationId, 'new0.txt');
    seedPath(operationId, 'new1.txt');
    seedPath(operationId, 'new2.txt');
    recordApplyPlan(app, operationId, [
      {
        relPath: 'new0.txt',
        operationType: 'create',
        orderIndex: 0,
        expectedPostimageDigest: sha256(expected),
        expectedMode: 0o100644,
      },
      {
        relPath: 'new1.txt',
        operationType: 'create',
        orderIndex: 1,
        expectedPostimageDigest: sha256(expected),
        expectedMode: 0o100644,
      },
      {
        relPath: 'new2.txt',
        operationType: 'create',
        orderIndex: 2,
        expectedPostimageDigest: sha256(expected),
        expectedMode: 0o100644,
      },
    ]);
    // The blocking plan sorts last so the first three paths apply first.
    seedBlockingCreate(operationId, 3);

    const backend = new RecordingBackend();
    let threw: unknown = null;
    try {
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() });
    } catch (error) {
      threw = error;
    }
    expect(threw).toBeInstanceOf(WorkspaceError);
    expect((threw as WorkspaceError).message).toContain('precondition');
    // Reverse-order rollback of the three app-owned creates.
    const rollbackCalls = backend.calls.slice(3);
    expect(rollbackCalls).toEqual(['remove:new2.txt', 'remove:new1.txt', 'remove:new0.txt']);
    expect(pathRow(operationId, 'new0.txt').state).toBe('restored');
    expect(pathRow(operationId, 'new1.txt').state).toBe('restored');
    expect(pathRow(operationId, 'new2.txt').state).toBe('restored');
    expect(pathRow(operationId, 'blocked.txt').state).toBe('pending');
    expect(existsSync(join(workspaceRoot, 'new0.txt'))).toBe(false);
    expect(existsSync(join(workspaceRoot, 'new1.txt'))).toBe(false);
    expect(existsSync(join(workspaceRoot, 'new2.txt'))).toBe(false);
    expect(readFileSync(join(workspaceRoot, 'blocked.txt'), 'utf8')).toBe('blocked content\n');
    expect(operationRow(operationId).status).toBe('failed');
  });

  it('an uncertain path rolls back prior applied paths and enters recovery_required', () => {
    const expected = Buffer.from('created\n');
    const updated = Buffer.from('updated\n');
    storeProposedContent(app, expected, contentOptions());
    storeProposedContent(app, updated, contentOptions());
    const operationId = seedOperation();
    writeFileSync(join(workspaceRoot, 'file.txt'), Buffer.from('original\n'));
    seedPath(operationId, 'new.txt');
    seedPath(operationId, 'file.txt');
    recordApplyPlan(app, operationId, [
      {
        relPath: 'new.txt',
        operationType: 'create',
        orderIndex: 0,
        expectedPostimageDigest: sha256(expected),
        expectedMode: 0o100644,
      },
      {
        relPath: 'file.txt',
        operationType: 'edit',
        orderIndex: 1,
        expectedPostimageDigest: sha256(updated),
        expectedMode: 0o100644,
      },
    ]);

    const backend = new RecordingBackend();
    backend.garbageRelPath = 'file.txt';
    let threw: unknown = null;
    try {
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() });
    } catch (error) {
      threw = error;
    }
    expect(threw).toBeInstanceOf(WorkspaceError);
    expect((threw as WorkspaceError).message).toContain('requires operator recovery');
    expect(pathRow(operationId, 'new.txt').state).toBe('restored');
    expect(existsSync(join(workspaceRoot, 'new.txt'))).toBe(false);
    expect(pathRow(operationId, 'file.txt').state).toBe('uncertain');
    expect(operationRow(operationId).status).toBe('recovery_required');
  });

  it('M0-08 recovered-path report: fault-injection run emits a sanitized per-path report', () => {
    // Mirrors the uncertain-path scenario above and materializes the
    // recovered-path report as a data artifact (relative paths and
    // digests only — no absolute paths, contents or credentials).
    // When F6_08_REPORT_OUT is set, the report is also written there
    // (used once to generate the committed
    // docs/f6-6-m0-08-recovered-path-report.json at a recorded SHA).
    const expected = Buffer.from('created\n');
    const updated = Buffer.from('updated\n');
    storeProposedContent(app, expected, contentOptions());
    storeProposedContent(app, updated, contentOptions());
    const operationId = seedOperation();
    writeFileSync(join(workspaceRoot, 'file.txt'), Buffer.from('original\n'));
    seedPath(operationId, 'new.txt');
    seedPath(operationId, 'file.txt');
    recordApplyPlan(app, operationId, [
      {
        relPath: 'new.txt',
        operationType: 'create',
        orderIndex: 0,
        expectedPostimageDigest: sha256(expected),
        expectedMode: 0o100644,
      },
      {
        relPath: 'file.txt',
        operationType: 'edit',
        orderIndex: 1,
        expectedPostimageDigest: sha256(updated),
        expectedMode: 0o100644,
      },
    ]);
    const backend = new RecordingBackend();
    backend.garbageRelPath = 'file.txt';
    expect(() =>
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() }),
    ).toThrow(WorkspaceError);
    const report = {
      case: 'M0-08',
      fixture: 'synthetic non-Git fixture (temp workspace, injected recording backend)',
      faultInjection:
        'garbage content written for file.txt postimage (digest mismatch at verification)',
      testedRevision:
        process.env.F6_08_TESTED_REVISION ?? 'unrecorded (run with F6_08_TESTED_REVISION to pin)',
      generatedAt: new Date().toISOString(),
      operationStatus: operationRow(operationId).status,
      backendCalls: backend.calls,
      paths: [
        {
          relPath: 'new.txt',
          finalState: pathRow(operationId, 'new.txt').state,
          presentOnDisk: existsSync(join(workspaceRoot, 'new.txt')),
        },
        {
          relPath: 'file.txt',
          finalState: pathRow(operationId, 'file.txt').state,
          presentOnDisk: existsSync(join(workspaceRoot, 'file.txt')),
        },
      ],
    };
    expect(report.operationStatus).toBe('recovery_required');
    expect(report.paths).toEqual([
      { relPath: 'new.txt', finalState: 'restored', presentOnDisk: false },
      { relPath: 'file.txt', finalState: 'uncertain', presentOnDisk: true },
    ]);
    const out = process.env.F6_08_REPORT_OUT;
    if (out !== undefined && out !== '') {
      writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    }
  });

  it('rollback preserves an intervening edit: a diverged postimage is never clobbered', () => {
    const original = Buffer.from('original\n');
    const updated = Buffer.from('updated\n');
    storeProposedContent(app, updated, contentOptions());
    storeProposedContent(app, original, contentOptions());
    const operationId = seedOperation('started');
    writeFileSync(join(workspaceRoot, 'file0.txt'), updated);
    seedPath(operationId, 'file0.txt');
    recordApplyPlan(app, operationId, [
      {
        relPath: 'file0.txt',
        operationType: 'edit',
        orderIndex: 0,
        expectedPostimageDigest: sha256(updated),
        expectedMode: 0o100644,
      },
    ]);
    // Journal the apply as completed with the staged preimage, then simulate
    // the user editing the postimage before the rollback runs.
    app
      .prepare(
        `UPDATE operation_paths
            SET state = 'completed', applied_digest = ?, applied_mode = ?, applied_at = '2026-01-01T00:00:00.000Z',
                preimage_digest = ?, preimage_content_ref = ?
          WHERE operation_id = ? AND rel_path = ?`,
      )
      .run(sha256(updated), 0o644, sha256(original), sha256(original), operationId, 'file0.txt');
    writeFileSync(join(workspaceRoot, 'file0.txt'), Buffer.from('USER EDIT\n'));

    const backend = new RecordingBackend();
    const result = rollbackOperation(app, operationId, {
      backend,
      contentOptions: contentOptions(),
    });
    expect(result.paths).toEqual([{ relPath: 'file0.txt', rollbackState: 'uncertain' }]);
    // The diverged file was never touched: no backend call at all.
    expect(backend.calls).toEqual([]);
    expect(readFileSync(join(workspaceRoot, 'file0.txt'), 'utf8')).toBe('USER EDIT\n');
    expect(pathRow(operationId, 'file0.txt').state).toBe('uncertain');
    expect(operationRow(operationId).status).toBe('recovery_required');
  });

  it('rollback preserves a user-modified create postimage (uncertain, not deleted)', () => {
    const expected = Buffer.from('created\n');
    storeProposedContent(app, expected, contentOptions());
    const operationId = seedOperation('started');
    writeFileSync(join(workspaceRoot, 'new.txt'), expected);
    seedPath(operationId, 'new.txt');
    recordApplyPlan(app, operationId, [
      {
        relPath: 'new.txt',
        operationType: 'create',
        orderIndex: 0,
        expectedPostimageDigest: sha256(expected),
        expectedMode: 0o100644,
      },
    ]);
    app
      .prepare(
        `UPDATE operation_paths
            SET state = 'completed', applied_digest = ?, applied_at = '2026-01-01T00:00:00.000Z'
          WHERE operation_id = ? AND rel_path = ?`,
      )
      .run(sha256(expected), operationId, 'new.txt');
    writeFileSync(join(workspaceRoot, 'new.txt'), Buffer.from('USER EDIT\n'));

    const backend = new RecordingBackend();
    const result = rollbackOperation(app, operationId, {
      backend,
      contentOptions: contentOptions(),
    });
    expect(result.paths).toEqual([{ relPath: 'new.txt', rollbackState: 'uncertain' }]);
    expect(backend.calls).toEqual([]);
    expect(readFileSync(join(workspaceRoot, 'new.txt'), 'utf8')).toBe('USER EDIT\n');
    expect(pathRow(operationId, 'new.txt').state).toBe('uncertain');
    expect(operationRow(operationId).status).toBe('recovery_required');
  });

  it('delete rollback recreates the exact preimage bytes and mode signal', () => {
    const oldBytes = Buffer.from('old bytes\n');
    storeProposedContent(app, Buffer.from('wanted\n'), contentOptions());
    const operationId = seedOperation();
    writeFileSync(join(workspaceRoot, 'old.txt'), oldBytes);
    chmodSync(join(workspaceRoot, 'old.txt'), 0o755);
    const oldSt = lstatSync(join(workspaceRoot, 'old.txt'));
    seedPath(
      operationId,
      'old.txt',
      JSON.stringify({
        kind: 'file',
        digest: sha256(oldBytes),
        size: oldBytes.length,
        nlink: oldSt.nlink,
        mode: oldSt.mode,
        // The executable signal is derived from the platform-stored mode
        // (win32 does not persist execute bits through chmod).
        executable: (oldSt.mode & 0o111) !== 0,
      }),
    );
    recordApplyPlan(app, operationId, [
      {
        relPath: 'old.txt',
        operationType: 'delete',
        orderIndex: 0,
        expectedPostimageDigest: sha256('absent-marker'),
      },
    ]);
    seedBlockingCreate(operationId);

    const backend = new RecordingBackend();
    let threw: unknown = null;
    try {
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() });
    } catch (error) {
      threw = error;
    }
    expect(threw).toBeInstanceOf(WorkspaceError);
    expect((threw as WorkspaceError).message).toContain('precondition');
    expect(pathRow(operationId, 'old.txt').state).toBe('restored');
    expect(readFileSync(join(workspaceRoot, 'old.txt'))).toEqual(oldBytes);
    const actualMode = lstatSync(join(workspaceRoot, 'old.txt')).mode & 0o7777;
    if (process.platform === 'win32') {
      expect(actualMode & 0o222).not.toBe(0);
    } else {
      expect(actualMode & 0o111).not.toBe(0);
    }
    expect(operationRow(operationId).status).toBe('failed');
  });

  it('move rollback reverses the rename and verifies both sides', () => {
    const expected = Buffer.from('to move\n');
    storeProposedContent(app, expected, contentOptions());
    const operationId = seedOperation();
    writeFileSync(join(workspaceRoot, 'src.txt'), expected);
    seedPath(operationId, 'dst.txt');
    recordApplyPlan(app, operationId, [
      {
        relPath: 'dst.txt',
        operationType: 'move',
        orderIndex: 0,
        expectedPostimageDigest: sha256(expected),
        expectedMode: 0o100644,
        sourceRelPath: 'src.txt',
      },
    ]);
    seedBlockingCreate(operationId);

    const backend = new RecordingBackend();
    let threw: unknown = null;
    try {
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() });
    } catch (error) {
      threw = error;
    }
    expect(threw).toBeInstanceOf(WorkspaceError);
    expect((threw as WorkspaceError).message).toContain('precondition');
    expect(pathRow(operationId, 'dst.txt').state).toBe('restored');
    expect(readFileSync(join(workspaceRoot, 'src.txt'))).toEqual(expected);
    expect(existsSync(join(workspaceRoot, 'dst.txt'))).toBe(false);
    expect(operationRow(operationId).status).toBe('failed');
  });

  it('move rollback restores a destination preimage when one was captured', () => {
    const expected = Buffer.from('to move\n');
    const destOriginal = Buffer.from('dest original\n');
    storeProposedContent(app, expected, contentOptions());
    const operationId = seedOperation();
    writeFileSync(join(workspaceRoot, 'src.txt'), expected);
    writeFileSync(join(workspaceRoot, 'dst.txt'), destOriginal);
    const dstSt = lstatSync(join(workspaceRoot, 'dst.txt'));
    seedPath(
      operationId,
      'dst.txt',
      JSON.stringify({
        kind: 'file',
        digest: sha256(destOriginal),
        size: destOriginal.length,
        nlink: dstSt.nlink,
        mode: dstSt.mode,
        executable: false,
      }),
    );
    recordApplyPlan(app, operationId, [
      {
        relPath: 'dst.txt',
        operationType: 'move',
        orderIndex: 0,
        expectedPostimageDigest: sha256(expected),
        expectedMode: 0o100644,
        sourceRelPath: 'src.txt',
      },
    ]);
    seedBlockingCreate(operationId);

    const backend = new RecordingBackend();
    let threw: unknown = null;
    try {
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() });
    } catch (error) {
      threw = error;
    }
    expect(threw).toBeInstanceOf(WorkspaceError);
    expect(pathRow(operationId, 'dst.txt').state).toBe('restored');
    expect(readFileSync(join(workspaceRoot, 'src.txt'))).toEqual(expected);
    expect(readFileSync(join(workspaceRoot, 'dst.txt'))).toEqual(destOriginal);
    expect(operationRow(operationId).status).toBe('failed');
  });

  it('a rollback backend failure leaves the path uncertain and the operation recovery_required', () => {
    const expected = Buffer.from('created\n');
    storeProposedContent(app, expected, contentOptions());
    const operationId = seedOperation();
    seedPath(operationId, 'new.txt');
    recordApplyPlan(app, operationId, [
      {
        relPath: 'new.txt',
        operationType: 'create',
        orderIndex: 0,
        expectedPostimageDigest: sha256(expected),
        expectedMode: 0o100644,
      },
    ]);
    seedBlockingCreate(operationId);

    const backend = new RecordingBackend();
    backend.failAt = 'remove';
    let threw: unknown = null;
    try {
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() });
    } catch (error) {
      threw = error;
    }
    expect(threw).toBeInstanceOf(WorkspaceError);
    expect((threw as WorkspaceError).message).toContain('precondition');
    // The remove injection only hits the rollback remove (the apply create
    // succeeded): the postimage stays on disk and the path degrades to
    // uncertain; the operation holds in recovery_required.
    expect(existsSync(join(workspaceRoot, 'new.txt'))).toBe(true);
    expect(pathRow(operationId, 'new.txt').state).toBe('uncertain');
    expect(operationRow(operationId).status).toBe('recovery_required');
  });

  it('unchanged paths are not rolled back and the operation stays started when nothing was applied', () => {
    const expected = Buffer.from('already there\n');
    storeProposedContent(app, expected, contentOptions());
    const operationId = seedOperation();
    writeFileSync(join(workspaceRoot, 'file.txt'), expected);
    seedPath(operationId, 'file.txt');
    recordApplyPlan(app, operationId, [
      {
        relPath: 'file.txt',
        operationType: 'create',
        orderIndex: 0,
        expectedPostimageDigest: sha256(expected),
        expectedMode: 0o100644,
      },
    ]);
    seedBlockingCreate(operationId);

    const backend = new RecordingBackend();
    let threw: unknown = null;
    try {
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() });
    } catch (error) {
      threw = error;
    }
    expect(threw).toBeInstanceOf(WorkspaceError);
    expect((threw as WorkspaceError).message).toContain('precondition');
    expect(pathRow(operationId, 'file.txt').state).toBe('unchanged');
    expect(backend.calls.some((call) => call.startsWith('remove:'))).toBe(false);
    expect(operationRow(operationId).status).toBe('started');
  });

  it('rollback state persists across a database reopen', () => {
    const dbPath = join(sandboxRoot, 'rollback-reopen.db');
    app.close();
    app = openDatabase({ path: dbPath });
    runMigrations(app, allMigrations);
    app.exec('PRAGMA foreign_keys = OFF');
    seedProject();

    const expected = Buffer.from('created\n');
    storeProposedContent(app, expected, contentOptions());
    const operationId = seedOperation();
    seedPath(operationId, 'new.txt');
    recordApplyPlan(app, operationId, [
      {
        relPath: 'new.txt',
        operationType: 'create',
        orderIndex: 0,
        expectedPostimageDigest: sha256(expected),
        expectedMode: 0o100644,
      },
    ]);
    seedBlockingCreate(operationId);

    const backend = new RecordingBackend();
    expect(() =>
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() }),
    ).toThrowError(WorkspaceError);
    app.close();

    app = openDatabase({ path: dbPath });
    runMigrations(app, allMigrations);
    app.exec('PRAGMA foreign_keys = OFF');
    expect(pathRow(operationId, 'new.txt').state).toBe('restored');
    expect(operationRow(operationId).status).toBe('failed');
  }, 30_000);

  it('rollbackOperation re-drives completed paths of a recovery_required operation and holds it', () => {
    const expected = Buffer.from('created\n');
    storeProposedContent(app, expected, contentOptions());
    const operationId = seedOperation('recovery_required');
    writeFileSync(join(workspaceRoot, 'new.txt'), expected);
    seedPath(operationId, 'new.txt');
    recordApplyPlan(app, operationId, [
      {
        relPath: 'new.txt',
        operationType: 'create',
        orderIndex: 0,
        expectedPostimageDigest: sha256(expected),
        expectedMode: 0o100644,
      },
    ]);
    const st = lstatSync(join(workspaceRoot, 'new.txt'));
    app
      .prepare(
        `UPDATE operation_paths SET state = 'completed', applied_digest = ?, applied_at = '2026-01-01T00:00:00.000Z', applied_identity = ?
                WHERE operation_id = ? AND rel_path = ?`,
      )
      .run(
        sha256(expected),
        JSON.stringify({
          dev: st.dev,
          ino: st.ino,
          nlink: st.nlink,
          size: st.size,
          modeBits: st.mode & 0o7777,
          modeExact: false,
          platform: process.platform,
        }),
        operationId,
        'new.txt',
      );

    const backend = new RecordingBackend();
    const result = rollbackOperation(app, operationId, {
      backend,
      contentOptions: contentOptions(),
    });
    expect(result.paths).toEqual([{ relPath: 'new.txt', rollbackState: 'restored' }]);
    expect(result.status).toBe('recovery_required');
    expect(existsSync(join(workspaceRoot, 'new.txt'))).toBe(false);
    expect(operationRow(operationId).status).toBe('recovery_required');
  });

  /** Journal an apply-completed row directly (standalone rollback seeds). */
  function completeRow(
    operationId: string,
    relPath: string,
    appliedDigest: string | null,
    preimageDigest: string | null,
    preimageContentRef: string | null,
    preimageMode: number | null = 0o644,
  ): void {
    // F1: the applied identity gates rollback verification; journal the live
    // observed identity of the postimage (null when the target is absent).
    let appliedIdentity: string | null = null;
    try {
      const st = lstatSync(join(workspaceRoot, relPath));
      if (st.isFile()) {
        appliedIdentity = JSON.stringify({
          dev: st.dev,
          ino: st.ino,
          nlink: st.nlink,
          size: st.size,
          modeBits: st.mode & 0o7777,
          modeExact: false,
          platform: process.platform,
        });
      }
    } catch {
      // absent target: nothing to journal
    }
    app
      .prepare(
        `UPDATE operation_paths
            SET state = 'completed', applied_digest = ?, applied_mode = ?, applied_identity = ?,
                preimage_digest = ?, preimage_content_ref = ?, preimage_mode = ?
          WHERE operation_id = ? AND rel_path = ?`,
      )
      .run(
        appliedDigest,
        0o644,
        appliedIdentity,
        preimageDigest,
        preimageContentRef,
        preimageMode,
        operationId,
        relPath,
      );
  }

  it('edit rollback restores the exact preimage bytes (content-ref and digest-only staging)', () => {
    const original = Buffer.from('original\n');
    const updated = Buffer.from('updated\n');
    storeProposedContent(app, updated, contentOptions());
    storeProposedContent(app, original, contentOptions());
    const operationId = seedOperation('started');
    writeFileSync(join(workspaceRoot, 'file0.txt'), updated);
    writeFileSync(join(workspaceRoot, 'file1.txt'), updated);
    seedPath(operationId, 'file0.txt', 'not-json');
    seedPath(operationId, 'file1.txt');
    recordApplyPlan(app, operationId, [
      {
        relPath: 'file0.txt',
        operationType: 'edit',
        orderIndex: 0,
        expectedPostimageDigest: sha256(updated),
        expectedMode: 0o100644,
      },
      {
        relPath: 'file1.txt',
        operationType: 'edit',
        orderIndex: 1,
        expectedPostimageDigest: sha256(updated),
        expectedMode: 0o100644,
      },
    ]);
    completeRow(operationId, 'file0.txt', sha256(updated), sha256(original), sha256(original));
    completeRow(operationId, 'file1.txt', sha256(updated), sha256(original), null);

    const backend = new RecordingBackend();
    const result = rollbackOperation(app, operationId, {
      backend,
      contentOptions: contentOptions(),
      now: () => new Date('2026-06-01T12:34:56.000Z'),
    });
    // Reverse order: file1 (order 1) rolls back before file0 (order 0).
    expect(result.paths).toEqual([
      { relPath: 'file1.txt', rollbackState: 'restored' },
      { relPath: 'file0.txt', rollbackState: 'restored' },
    ]);
    expect(readFileSync(join(workspaceRoot, 'file0.txt'))).toEqual(original);
    expect(readFileSync(join(workspaceRoot, 'file1.txt'))).toEqual(original);
    for (const name of ['file0.txt', 'file1.txt']) {
      const actualMode = lstatSync(join(workspaceRoot, name)).mode & 0o7777;
      if (process.platform === 'win32') {
        expect(actualMode & 0o222).not.toBe(0);
      } else {
        expect(actualMode).toBe(0o644);
      }
      expect(pathRow(operationId, name).state).toBe('restored');
      expect(pathRow(operationId, name).applied_at).toBe('2026-06-01T12:34:56.000Z');
    }
    expect(operationRow(operationId).status).toBe('failed');
  });

  it('edit rollback verification failure marks uncertain (backend wrote garbage)', () => {
    const original = Buffer.from('original\n');
    const updated = Buffer.from('updated\n');
    storeProposedContent(app, updated, contentOptions());
    storeProposedContent(app, original, contentOptions());
    const operationId = seedOperation('started');
    writeFileSync(join(workspaceRoot, 'file0.txt'), updated);
    seedPath(operationId, 'file0.txt');
    recordApplyPlan(app, operationId, [
      {
        relPath: 'file0.txt',
        operationType: 'edit',
        orderIndex: 0,
        expectedPostimageDigest: sha256(updated),
        expectedMode: 0o100644,
      },
    ]);
    completeRow(operationId, 'file0.txt', sha256(updated), sha256(original), sha256(original));

    const backend = new RecordingBackend();
    backend.garbageRelPath = 'file0.txt';
    const result = rollbackOperation(app, operationId, {
      backend,
      contentOptions: contentOptions(),
    });
    expect(result.paths).toEqual([{ relPath: 'file0.txt', rollbackState: 'uncertain' }]);
    expect(readFileSync(join(workspaceRoot, 'file0.txt'), 'utf8')).toBe('garbage\n');
    expect(operationRow(operationId).status).toBe('recovery_required');
  });

  it('delete rollback: idempotent restore and missing-preimage refusal', () => {
    const oldBytes = Buffer.from('old bytes\n');
    const operationId = seedOperation('started');
    writeFileSync(join(workspaceRoot, 'restored.txt'), oldBytes);
    seedPath(operationId, 'restored.txt');
    seedPath(operationId, 'no-preimage.txt');
    recordApplyPlan(app, operationId, [
      {
        relPath: 'restored.txt',
        operationType: 'delete',
        orderIndex: 0,
        expectedPostimageDigest: sha256('absent-marker'),
      },
      {
        relPath: 'no-preimage.txt',
        operationType: 'delete',
        orderIndex: 1,
        expectedPostimageDigest: sha256('absent-marker'),
      },
    ]);
    // restored.txt already holds the preimage bytes (crash-orphan retry);
    // no-preimage.txt has no staged preimage and is absent.
    completeRow(operationId, 'restored.txt', null, sha256(oldBytes), sha256(oldBytes));
    completeRow(operationId, 'no-preimage.txt', null, null, null);

    const backend = new RecordingBackend();
    const result = rollbackOperation(app, operationId, {
      backend,
      contentOptions: contentOptions(),
    });
    expect(result.paths).toEqual([
      { relPath: 'no-preimage.txt', rollbackState: 'uncertain' },
      { relPath: 'restored.txt', rollbackState: 'restored' },
    ]);
    expect(backend.calls).toEqual([]);
    expect(readFileSync(join(workspaceRoot, 'restored.txt'))).toEqual(oldBytes);
    expect(operationRow(operationId).status).toBe('recovery_required');
  });

  it('delete rollback recreation failure marks uncertain', () => {
    const oldBytes = Buffer.from('old bytes\n');
    storeProposedContent(app, oldBytes, contentOptions());
    const operationId = seedOperation('started');
    seedPath(operationId, 'old.txt');
    recordApplyPlan(app, operationId, [
      {
        relPath: 'old.txt',
        operationType: 'delete',
        orderIndex: 0,
        expectedPostimageDigest: sha256('absent-marker'),
      },
    ]);
    completeRow(operationId, 'old.txt', null, sha256(oldBytes), sha256(oldBytes));

    const backend = new RecordingBackend();
    backend.garbageRelPath = 'old.txt';
    const result = rollbackOperation(app, operationId, {
      backend,
      contentOptions: contentOptions(),
    });
    expect(result.paths).toEqual([{ relPath: 'old.txt', rollbackState: 'uncertain' }]);
    expect(readFileSync(join(workspaceRoot, 'old.txt'), 'utf8')).toBe('garbage\n');
    expect(operationRow(operationId).status).toBe('recovery_required');
  });

  it('move rollback refusals: null source, guard-refused source, recreated source', () => {
    const expected = Buffer.from('to move\n');
    const operationId = seedOperation('started');
    writeFileSync(join(workspaceRoot, 'dst-null-src.txt'), expected);
    writeFileSync(join(workspaceRoot, 'dst-escape.txt'), expected);
    writeFileSync(join(workspaceRoot, 'dst-recreated.txt'), expected);
    writeFileSync(join(workspaceRoot, 'src-recreated.txt'), expected);
    seedPath(operationId, 'dst-null-src.txt');
    seedPath(operationId, 'dst-escape.txt');
    seedPath(operationId, 'dst-recreated.txt');
    recordApplyPlan(app, operationId, [
      {
        relPath: 'dst-null-src.txt',
        operationType: 'move',
        orderIndex: 0,
        expectedPostimageDigest: sha256(expected),
        sourceRelPath: null,
      },
      {
        relPath: 'dst-escape.txt',
        operationType: 'move',
        orderIndex: 1,
        expectedPostimageDigest: sha256(expected),
        sourceRelPath: '../escape.txt',
      },
      {
        relPath: 'dst-recreated.txt',
        operationType: 'move',
        orderIndex: 2,
        expectedPostimageDigest: sha256(expected),
        sourceRelPath: 'src-recreated.txt',
      },
    ]);
    completeRow(operationId, 'dst-null-src.txt', sha256(expected), null, null);
    completeRow(operationId, 'dst-escape.txt', sha256(expected), null, null);
    completeRow(operationId, 'dst-recreated.txt', sha256(expected), null, null);

    const backend = new RecordingBackend();
    const result = rollbackOperation(app, operationId, {
      backend,
      contentOptions: contentOptions(),
    });
    expect(result.paths.every((entry) => entry.rollbackState === 'uncertain')).toBe(true);
    // Nothing was touched: no backend call for any refusal.
    expect(backend.calls).toEqual([]);
    expect(operationRow(operationId).status).toBe('recovery_required');
  });

  it('move rollback without a verifiable expected digest marks uncertain after the inverse rename', () => {
    const expected = Buffer.from('to move\n');
    const operationId = seedOperation('started');
    writeFileSync(join(workspaceRoot, 'dst.txt'), expected);
    seedPath(operationId, 'dst.txt');
    recordApplyPlan(app, operationId, [
      {
        relPath: 'dst.txt',
        operationType: 'move',
        orderIndex: 0,
        expectedPostimageDigest: sha256(expected),
        sourceRelPath: 'src.txt',
      },
    ]);
    completeRow(operationId, 'dst.txt', sha256(expected), null, null);
    app
      .prepare(
        'UPDATE operation_paths SET expected_postimage_digest = NULL WHERE operation_id = ? AND rel_path = ?',
      )
      .run(operationId, 'dst.txt');

    const backend = new RecordingBackend();
    const result = rollbackOperation(app, operationId, {
      backend,
      contentOptions: contentOptions(),
    });
    expect(result.paths).toEqual([{ relPath: 'dst.txt', rollbackState: 'uncertain' }]);
    // The inverse rename ran (bytes are safe at the source) but the planned
    // digest is missing, so the restoration cannot be verified.
    expect(readFileSync(join(workspaceRoot, 'src.txt'))).toEqual(expected);
    expect(existsSync(join(workspaceRoot, 'dst.txt'))).toBe(false);
    expect(operationRow(operationId).status).toBe('recovery_required');
  });

  it('move rollback destination-preimage write failure marks uncertain', () => {
    const expected = Buffer.from('to move\n');
    const destOriginal = Buffer.from('dest original\n');
    storeProposedContent(app, expected, contentOptions());
    storeProposedContent(app, destOriginal, contentOptions());
    const operationId = seedOperation('started');
    // Postimage in place at the destination; the source is absent (already moved).
    writeFileSync(join(workspaceRoot, 'dst.txt'), expected);
    seedPath(operationId, 'dst.txt');
    recordApplyPlan(app, operationId, [
      {
        relPath: 'dst.txt',
        operationType: 'move',
        orderIndex: 0,
        expectedPostimageDigest: sha256(expected),
        sourceRelPath: 'src.txt',
      },
    ]);
    // Digest-only staging (content-ref NULL) plus a garbage write: both the
    // ?? fallback and the destination verification failure are exercised.
    completeRow(operationId, 'dst.txt', sha256(expected), sha256(destOriginal), null);

    const backend = new RecordingBackend();
    backend.garbageRelPath = 'dst.txt';
    const result = rollbackOperation(app, operationId, {
      backend,
      contentOptions: contentOptions(),
    });
    expect(result.paths).toEqual([{ relPath: 'dst.txt', rollbackState: 'uncertain' }]);
    expect(readFileSync(join(workspaceRoot, 'src.txt'))).toEqual(expected);
    expect(readFileSync(join(workspaceRoot, 'dst.txt'), 'utf8')).toBe('garbage\n');
    expect(operationRow(operationId).status).toBe('recovery_required');
  });

  it('create rollback: idempotent absence, silent-removal residual, null order index', () => {
    const expected = Buffer.from('created\n');
    const operationId = seedOperation('started');
    // Row 1: postimage already absent (crash-orphan retry) -> restored.
    // Row 2: no-op removal leaves the file behind -> uncertain.
    // Row 3: NULL order index still sorts (?? 0 fallback).
    seedPath(operationId, 'already-gone.txt');
    seedPath(operationId, 'residual.txt');
    seedPath(operationId, 'null-order.txt');
    recordApplyPlan(app, operationId, [
      {
        relPath: 'already-gone.txt',
        operationType: 'create',
        orderIndex: 0,
        expectedPostimageDigest: sha256(expected),
        expectedMode: 0o100644,
      },
      {
        relPath: 'residual.txt',
        operationType: 'create',
        orderIndex: 1,
        expectedPostimageDigest: sha256(expected),
        expectedMode: 0o100644,
      },
      {
        relPath: 'null-order.txt',
        operationType: 'create',
        orderIndex: 2,
        expectedPostimageDigest: sha256(expected),
        expectedMode: 0o100644,
      },
    ]);
    // The created files exist BEFORE journaling so the completed rows carry
    // the observed applied_identity (F1 gate). already-gone.txt stays absent
    // (crash-orphan retry: applied_identity NULL, restored via the absent path).
    writeFileSync(join(workspaceRoot, 'residual.txt'), expected);
    writeFileSync(join(workspaceRoot, 'null-order.txt'), expected);
    completeRow(operationId, 'already-gone.txt', sha256(expected), null, null);
    completeRow(operationId, 'residual.txt', sha256(expected), null, null);
    completeRow(operationId, 'null-order.txt', sha256(expected), null, null);
    app
      .prepare(
        'UPDATE operation_paths SET order_index = NULL WHERE operation_id = ? AND rel_path = ?',
      )
      .run(operationId, 'null-order.txt');

    const backend = new RecordingBackend();
    backend.noOp = true;
    const result = rollbackOperation(app, operationId, { backend });
    const byRelPath = new Map(result.paths.map((entry) => [entry.relPath, entry.rollbackState]));
    expect(byRelPath.get('already-gone.txt')).toBe('restored');
    expect(byRelPath.get('residual.txt')).toBe('uncertain');
    expect(byRelPath.get('null-order.txt')).toBe('uncertain');
    expect(backend.calls.some((call) => call.startsWith('remove:'))).toBe(true);
    expect(existsSync(join(workspaceRoot, 'already-gone.txt'))).toBe(false);
    expect(operationRow(operationId).status).toBe('recovery_required');
  });

  it('an unknown recorded operation type is refused by rollback (uncertain)', () => {
    const expected = Buffer.from('created\n');
    const operationId = seedOperation('started');
    writeFileSync(join(workspaceRoot, 'bogus.txt'), expected);
    seedPath(operationId, 'bogus.txt');
    recordApplyPlan(app, operationId, [
      {
        relPath: 'bogus.txt',
        operationType: 'create',
        orderIndex: 0,
        expectedPostimageDigest: sha256(expected),
        expectedMode: 0o100644,
      },
    ]);
    completeRow(operationId, 'bogus.txt', sha256(expected), null, null);
    app
      .prepare(
        "UPDATE operation_paths SET operation_type = 'bogus' WHERE operation_id = ? AND rel_path = ?",
      )
      .run(operationId, 'bogus.txt');

    const backend = new RecordingBackend();
    const result = rollbackOperation(app, operationId, {
      backend,
      contentOptions: contentOptions(),
    });
    expect(result.paths).toEqual([{ relPath: 'bogus.txt', rollbackState: 'uncertain' }]);
    expect(backend.calls).toEqual([]);
    expect(existsSync(join(workspaceRoot, 'bogus.txt'))).toBe(true);
    expect(operationRow(operationId).status).toBe('recovery_required');
  });

  it('rollbackOperation without a backend refuses with the typed production error', () => {
    const operationId = seedOperation('started');
    expect(() => rollbackOperation(app, operationId)).toThrowError(WorkspaceError);
    try {
      rollbackOperation(app, operationId);
      expect.unreachable('expected backend refusal');
    } catch (error) {
      expect((error as WorkspaceError).message).toContain('backend');
    }
  });

  it('rollbackOperation refuses a terminal operation and a missing project', () => {
    const completedOp = seedOperation('completed');
    const seededBackend = (): {
      backend: RecordingBackend;
      contentOptions: ContentStoreOptions;
    } => ({
      backend: new RecordingBackend(),
      contentOptions: contentOptions(),
    });
    expect(() => rollbackOperation(app, completedOp, seededBackend())).toThrowError(WorkspaceError);
    try {
      rollbackOperation(app, completedOp, seededBackend());
      expect.unreachable('expected terminal refusal');
    } catch (error) {
      expect((error as WorkspaceError).message).toContain('only a started or recovery_required');
    }
    const orphanOp = seedOperation('started');
    seedPath(orphanOp, 'file.txt');
    app.prepare('DELETE FROM projects WHERE id = ?').run(projectId);
    expect(() =>
      rollbackOperation(app, orphanOp, {
        backend: new RecordingBackend(),
        contentOptions: contentOptions(),
      }),
    ).toThrow(/missing project/);
  });

  it('a hardlinked postimage is not deleted by rollback (uncertain, links intact)', () => {
    const expected = Buffer.from('created\n');
    storeProposedContent(app, expected, contentOptions());
    const operationId = seedOperation();
    seedPath(operationId, 'new.txt');
    recordApplyPlan(app, operationId, [
      {
        relPath: 'new.txt',
        operationType: 'create',
        orderIndex: 0,
        expectedPostimageDigest: sha256(expected),
        expectedMode: 0o100644,
      },
    ]);
    seedBlockingCreate(operationId);

    const backend = new RecordingBackend();
    backend.hardlinkAfterWriteRelPath = 'new.txt';
    let threw: unknown = null;
    try {
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() });
    } catch (error) {
      threw = error;
    }
    expect(threw).toBeInstanceOf(WorkspaceError);
    expect(existsSync(join(workspaceRoot, 'new.txt'))).toBe(true);
    expect(existsSync(join(workspaceRoot, 'new.txt.userlink'))).toBe(true);
    expect(pathRow(operationId, 'new.txt').state).toBe('uncertain');
    expect(operationRow(operationId).status).toBe('recovery_required');
  });
});
