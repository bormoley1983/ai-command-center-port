/**
 * F6-2 S3 — guarded apply engine contract tests.
 *
 * Pins (docs/dev/f6-2-integration-recovery.md S3; ADR 0014):
 * - journal-driven application: plan rows (migration-35 columns) drive
 *   mutation; every path transitions pending → completed/unchanged/uncertain
 *   with preimage/applied facts journaled around the mutation;
 * - the production backend is typed-unavailable until platform proof
 *   exists: applyOperation without an injected backend refuses with a
 *   typed 409 before any journal or filesystem mutation;
 * - precondition mismatches (concurrent edit, absent move source,
 *   multi-link target, symlinked ancestor) refuse without mutation;
 * - post-mutation verification is truth: verified state completes even if
 *   a backend hook fails afterwards; unverifiable state marks the path
 *   uncertain and the operation recovery_required (blocking, no auto-retry);
 * - paths apply in order_index order; checkpoints survive reopen.
 *
 * Tests drive real temporary filesystems with an injected recording
 * backend (failure injection + hook boundaries); the journal is the real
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
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createHash } from 'node:crypto';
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
  MAX_TARGET_BYTES,
  modeSignalIsPlatformExact,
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
  /** When set, writeFile writes these bytes instead of the requested content. */
  garbageContent: Buffer | null = null;
  /** When true, mutation methods succeed silently without touching the filesystem. */
  noOp = false;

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
    writeFileSync(this.abs(input.rootDir, input.relPath), this.garbageContent ?? input.content);
    chmodSync(this.abs(input.rootDir, input.relPath), input.mode & 0o7777);
    input.hooks.afterMutation?.({ relPath: input.relPath });
    if (this.failAt === 'afterMutation') {
      throw new Error('injected afterMutation failure');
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

describe('F6-2 S3 guarded apply engine', () => {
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
    // Round 11 (F2 strictness): a missing/malformed before_identity now
    // refuses, so the default seed derives a complete F6-1 record from the
    // LIVE workspace state — the same shape tools.ts/preflight.ts persist.
    // Pass an explicit value to seed a specific (e.g. stale or partial)
    // record for refusal tests.
    let identity = beforeIdentity;
    if (identity === undefined) {
      const abs = join(workspaceRoot, relPath);
      let st: ReturnType<typeof lstatSync> | null = null;
      try {
        st = lstatSync(abs);
      } catch {
        st = null;
      }
      if (st?.isFile()) {
        const content = readFileSync(abs);
        identity = JSON.stringify({
          kind: 'file',
          size: st.size,
          mode: st.mode,
          nlink: st.nlink,
          executable: (st.mode & 0o111) !== 0,
          digest: sha256(content),
        });
      } else {
        identity = JSON.stringify({ kind: 'absent' });
      }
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
    // The engine tests seed projects/operations directly (no runs chain);
    // foreign keys stay off so run_id = 1 needs no runs row.
    app.exec('PRAGMA foreign_keys = OFF');
    sandboxRoot = realpathSync(mkdtempSync(join(tmpdir(), 'f6-2-apply-')));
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

  it('create: writes exact bytes and mode, journals applied facts, completes the operation', () => {
    const expected = Buffer.from('new file content\n');
    const expectedDigest = sha256(expected);
    storeProposedContent(app, expected, contentOptions());
    const operationId = seedOperation();
    seedPath(operationId, 'new.txt');
    recordApplyPlan(app, operationId, [
      {
        relPath: 'new.txt',
        operationType: 'create',
        orderIndex: 0,
        expectedPostimageDigest: expectedDigest,
        expectedMode: 0o100644,
      },
    ]);

    const backend = new RecordingBackend();
    const result = applyOperation(app, operationId, { backend, contentOptions: contentOptions() });

    expect(result.status).toBe('completed');
    expect(result.paths).toEqual([
      { relPath: 'new.txt', state: 'completed', appliedDigest: expectedDigest },
    ]);
    expect(readFileSync(join(workspaceRoot, 'new.txt'))).toEqual(expected);
    const actualMode = lstatSync(join(workspaceRoot, 'new.txt')).mode & 0o7777;
    if (process.platform === 'win32') {
      // Windows stores only the writable/read-only signal (0o100666 / 0o100444).
      expect(actualMode & 0o222).not.toBe(0);
    } else {
      expect(actualMode).toBe(0o644);
    }
    const row = pathRow(operationId, 'new.txt');
    expect(row.state).toBe('completed');
    expect(row.preimage_digest).toBeNull();
    expect(row.applied_digest).toBe(expectedDigest);
    expect(row.applied_at).not.toBeNull();
    expect(operationRow(operationId).status).toBe('completed');
  });

  it('edit: captures and stages the preimage before mutating, writes exact bytes, completes', () => {
    const original = Buffer.from('original\n');
    const updated = Buffer.from('updated\n');
    storeProposedContent(app, updated, contentOptions());
    const operationId = seedOperation();
    writeFileSync(join(workspaceRoot, 'file.txt'), original);
    seedPath(
      operationId,
      'file.txt',
      JSON.stringify({
        kind: 'file',
        digest: sha256(original),
        size: original.length,
        mode: 0o100644,
        nlink: 1,
        executable: false,
      }),
    );
    recordApplyPlan(app, operationId, [
      {
        relPath: 'file.txt',
        operationType: 'edit',
        orderIndex: 0,
        expectedPostimageDigest: sha256(updated),
        expectedMode: 0o100644,
      },
    ]);

    const backend = new RecordingBackend();
    const result = applyOperation(app, operationId, { backend, contentOptions: contentOptions() });

    expect(result.paths[0].state).toBe('completed');
    expect(readFileSync(join(workspaceRoot, 'file.txt'))).toEqual(updated);
    const row = pathRow(operationId, 'file.txt');
    expect(row.preimage_digest).toBe(sha256(original));
    expect(row.preimage_content_ref).toBe(sha256(original));
    expect(row.applied_digest).toBe(sha256(updated));
    expect(operationRow(operationId).status).toBe('completed');
  });

  it('edit: a concurrently modified target refuses without mutation (precondition)', () => {
    const original = Buffer.from('original\n');
    const concurrent = Buffer.from('someone else edited this\n');
    const updated = Buffer.from('updated\n');
    storeProposedContent(app, updated, contentOptions());
    const operationId = seedOperation();
    writeFileSync(join(workspaceRoot, 'file.txt'), concurrent);
    seedPath(
      operationId,
      'file.txt',
      JSON.stringify({
        kind: 'file',
        digest: sha256(original),
        size: original.length,
        mode: 0o100644,
        nlink: 1,
        executable: false,
      }),
    );
    recordApplyPlan(app, operationId, [
      {
        relPath: 'file.txt',
        operationType: 'edit',
        orderIndex: 0,
        expectedPostimageDigest: sha256(updated),
        expectedMode: 0o100644,
      },
    ]);

    const backend = new RecordingBackend();
    expect(() =>
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() }),
    ).toThrowError(WorkspaceError);
    try {
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() });
      expect.unreachable('expected precondition refusal');
    } catch (error) {
      expect(error).toBeInstanceOf(WorkspaceError);
      expect((error as WorkspaceError).statusCode).toBe(409);
      expect((error as WorkspaceError).message).toContain('precondition');
    }
    expect(readFileSync(join(workspaceRoot, 'file.txt'))).toEqual(concurrent);
    expect(backend.calls).toEqual([]);
    expect(pathRow(operationId, 'file.txt').state).toBe('pending');
    expect(operationRow(operationId).status).toBe('started');
  });

  it('create: a target already matching the expected postimage is unchanged, no backend call', () => {
    const expected = Buffer.from('already there\n');
    storeProposedContent(app, expected, contentOptions());
    writeFileSync(join(workspaceRoot, 'file.txt'), expected);
    chmodSync(join(workspaceRoot, 'file.txt'), 0o644);
    const operationId = seedOperation();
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

    const backend = new RecordingBackend();
    const result = applyOperation(app, operationId, { backend, contentOptions: contentOptions() });

    expect(result.paths[0].state).toBe('unchanged');
    expect(backend.calls).toEqual([]);
    expect(pathRow(operationId, 'file.txt').state).toBe('unchanged');
    expect(operationRow(operationId).status).toBe('completed');
  });

  it('delete: captures the preimage, removes, verifies absence, keeps the tombstone row', () => {
    const doomed = Buffer.from('to be removed\n');
    writeFileSync(join(workspaceRoot, 'doomed.txt'), doomed);
    const operationId = seedOperation();
    seedPath(operationId, 'doomed.txt');
    recordApplyPlan(app, operationId, [
      { relPath: 'doomed.txt', operationType: 'delete', orderIndex: 0 },
    ]);

    const backend = new RecordingBackend();
    const result = applyOperation(app, operationId, { backend, contentOptions: contentOptions() });

    expect(result.paths[0]).toEqual({
      relPath: 'doomed.txt',
      state: 'completed',
      appliedDigest: null,
    });
    expect(existsSync(join(workspaceRoot, 'doomed.txt'))).toBe(false);
    const row = pathRow(operationId, 'doomed.txt');
    expect(row.state).toBe('completed');
    expect(row.preimage_digest).toBe(sha256(doomed));
    expect(row.preimage_content_ref).toBe(sha256(doomed));
    expect(operationRow(operationId).status).toBe('completed');
  });

  it('delete: an already-absent target is unchanged and verified', () => {
    const operationId = seedOperation();
    seedPath(operationId, 'ghost.txt');
    recordApplyPlan(app, operationId, [
      { relPath: 'ghost.txt', operationType: 'delete', orderIndex: 0 },
    ]);

    const backend = new RecordingBackend();
    const result = applyOperation(app, operationId, { backend, contentOptions: contentOptions() });

    expect(result.paths[0].state).toBe('unchanged');
    expect(backend.calls).toEqual([]);
    expect(pathRow(operationId, 'ghost.txt').state).toBe('unchanged');
    expect(operationRow(operationId).status).toBe('completed');
  });

  it('delete: a multi-link (hardlinked) target refuses without unlinking', () => {
    const shared = Buffer.from('shared content\n');
    writeFileSync(join(workspaceRoot, 'first.txt'), shared);
    linkSync(join(workspaceRoot, 'first.txt'), join(workspaceRoot, 'second.txt'));
    const operationId = seedOperation();
    seedPath(operationId, 'second.txt');
    recordApplyPlan(app, operationId, [
      { relPath: 'second.txt', operationType: 'delete', orderIndex: 0 },
    ]);

    const backend = new RecordingBackend();
    expect(() =>
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() }),
    ).toThrowError(WorkspaceError);
    expect(backend.calls).toEqual([]);
    expect(existsSync(join(workspaceRoot, 'first.txt'))).toBe(true);
    expect(existsSync(join(workspaceRoot, 'second.txt'))).toBe(true);
    expect(pathRow(operationId, 'second.txt').state).toBe('pending');
  });

  it('move: moves exact bytes, verifies destination and source absence, completes', () => {
    const payload = Buffer.from('moved payload\n');
    writeFileSync(join(workspaceRoot, 'src.txt'), payload);
    const operationId = seedOperation();
    seedPath(operationId, 'dst.txt');
    recordApplyPlan(app, operationId, [
      {
        relPath: 'dst.txt',
        operationType: 'move',
        orderIndex: 0,
        expectedPostimageDigest: sha256(payload),
        expectedMode: 0o100644,
        sourceRelPath: 'src.txt',
      },
    ]);

    const backend = new RecordingBackend();
    const result = applyOperation(app, operationId, { backend, contentOptions: contentOptions() });

    expect(result.paths[0].state).toBe('completed');
    expect(readFileSync(join(workspaceRoot, 'dst.txt'))).toEqual(payload);
    expect(existsSync(join(workspaceRoot, 'src.txt'))).toBe(false);
    expect(pathRow(operationId, 'dst.txt').state).toBe('completed');
    expect(operationRow(operationId).status).toBe('completed');
  });

  it('move: an existing destination is captured as preimage before overwrite', () => {
    const payload = Buffer.from('new payload\n');
    const overwritten = Buffer.from('old destination\n');
    writeFileSync(join(workspaceRoot, 'src.txt'), payload);
    writeFileSync(join(workspaceRoot, 'dst.txt'), overwritten);
    const operationId = seedOperation();
    seedPath(operationId, 'dst.txt');
    recordApplyPlan(app, operationId, [
      {
        relPath: 'dst.txt',
        operationType: 'move',
        orderIndex: 0,
        expectedPostimageDigest: sha256(payload),
        expectedMode: 0o100644,
        sourceRelPath: 'src.txt',
      },
    ]);

    const backend = new RecordingBackend();
    const result = applyOperation(app, operationId, { backend, contentOptions: contentOptions() });

    expect(result.paths[0].state).toBe('completed');
    const row = pathRow(operationId, 'dst.txt');
    expect(row.preimage_digest).toBe(sha256(overwritten));
    expect(row.preimage_content_ref).toBe(sha256(overwritten));
    expect(readFileSync(join(workspaceRoot, 'dst.txt'))).toEqual(payload);
  });

  it('move: an absent source refuses without mutation', () => {
    const operationId = seedOperation();
    seedPath(operationId, 'dst.txt');
    recordApplyPlan(app, operationId, [
      {
        relPath: 'dst.txt',
        operationType: 'move',
        orderIndex: 0,
        expectedPostimageDigest: sha256('x'),
        expectedMode: 0o100644,
        sourceRelPath: 'ghost.txt',
      },
    ]);

    const backend = new RecordingBackend();
    expect(() =>
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() }),
    ).toThrowError(WorkspaceError);
    expect(backend.calls).toEqual([]);
    expect(pathRow(operationId, 'dst.txt').state).toBe('pending');
  });

  it('backend failure before mutation: no mutation, preimage checkpoint persists, operation stays started', () => {
    const original = Buffer.from('original\n');
    const updated = Buffer.from('updated\n');
    storeProposedContent(app, updated, contentOptions());
    const operationId = seedOperation();
    writeFileSync(join(workspaceRoot, 'file.txt'), original);
    seedPath(operationId, 'file.txt');
    recordApplyPlan(app, operationId, [
      {
        relPath: 'file.txt',
        operationType: 'edit',
        orderIndex: 0,
        expectedPostimageDigest: sha256(updated),
        expectedMode: 0o100644,
      },
    ]);

    const backend = new RecordingBackend();
    backend.failAt = 'beforeMutation';
    expect(() =>
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() }),
    ).toThrow();
    expect(readFileSync(join(workspaceRoot, 'file.txt'))).toEqual(original);
    const row = pathRow(operationId, 'file.txt');
    expect(row.state).toBe('pending');
    expect(row.preimage_digest).toBe(sha256(original));
    expect(operationRow(operationId).status).toBe('started');
  });

  it('backend writes wrong bytes: path uncertain, operation recovery_required, typed error', () => {
    const expected = Buffer.from('expected\n');
    storeProposedContent(app, expected, contentOptions());
    const operationId = seedOperation();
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

    const backend = new RecordingBackend();
    backend.garbageContent = Buffer.from('WRONG CONTENT\n');

    expect(() =>
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() }),
    ).toThrowError(WorkspaceError);
    try {
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() });
      expect.unreachable('expected recovery refusal');
    } catch (error) {
      expect((error as WorkspaceError).message).toContain('recovery');
    }
    const row = pathRow(operationId, 'file.txt');
    expect(row.state).toBe('uncertain');
    expect(row.applied_digest).toBe(sha256('WRONG CONTENT\n'));
    expect(operationRow(operationId).status).toBe('recovery_required');
  });

  it('backend hook fails after a verified mutation: completed (verification is truth)', () => {
    const expected = Buffer.from('verified\n');
    storeProposedContent(app, expected, contentOptions());
    const operationId = seedOperation();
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

    const backend = new RecordingBackend();
    backend.failAt = 'afterMutation';
    // The afterMutation failure here happens AFTER the write landed; the
    // engine must verify the postimage and complete.
    const result = applyOperation(app, operationId, { backend, contentOptions: contentOptions() });

    expect(result.paths[0].state).toBe('completed');
    expect(readFileSync(join(workspaceRoot, 'file.txt'))).toEqual(expected);
    expect(operationRow(operationId).status).toBe('completed');
  });

  it('no backend configured: typed refusal, nothing mutated, journal untouched', () => {
    const expected = Buffer.from('content\n');
    storeProposedContent(app, expected, contentOptions());
    const operationId = seedOperation();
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

    expect(() =>
      applyOperation(app, operationId, { contentOptions: contentOptions() }),
    ).toThrowError(WorkspaceError);
    try {
      applyOperation(app, operationId, { contentOptions: contentOptions() });
      expect.unreachable('expected backend refusal');
    } catch (error) {
      expect((error as WorkspaceError).statusCode).toBe(409);
      expect((error as WorkspaceError).message).toContain('backend');
    }
    expect(existsSync(join(workspaceRoot, 'file.txt'))).toBe(false);
    expect(operationRow(operationId).status).toBe('intent');
    expect(pathRow(operationId, 'file.txt').state).toBe('pending');
  });

  it('applies paths in order_index order', () => {
    const first = Buffer.from('first\n');
    const second = Buffer.from('second\n');
    storeProposedContent(app, first, contentOptions());
    storeProposedContent(app, second, contentOptions());
    const operationId = seedOperation();
    seedPath(operationId, 'a.txt');
    seedPath(operationId, 'b.txt');
    recordApplyPlan(app, operationId, [
      {
        relPath: 'b.txt',
        operationType: 'create',
        orderIndex: 1,
        expectedPostimageDigest: sha256(second),
        expectedMode: 0o100644,
      },
      {
        relPath: 'a.txt',
        operationType: 'create',
        orderIndex: 0,
        expectedPostimageDigest: sha256(first),
        expectedMode: 0o100644,
      },
    ]);

    const backend = new RecordingBackend();
    applyOperation(app, operationId, { backend, contentOptions: contentOptions() });

    expect(backend.calls).toEqual(['write:a.txt', 'write:b.txt']);
  });

  it('checkpoints persist across reopen (file-backed database)', () => {
    const dbPath = join(sandboxRoot, 'app.db');
    const fileApp = openDatabase({ path: dbPath });
    try {
      runMigrations(fileApp, allMigrations);
      fileApp.exec('PRAGMA foreign_keys = OFF');
      fileApp
        .prepare(
          `INSERT INTO projects (alias, root_path, git_detected, registered_at, revision)
           VALUES (?, ?, 0, '2026-01-01T00:00:00.000Z', 1)`,
        )
        .run('persist-project', workspaceRoot);
      const projectRow = fileApp.prepare('SELECT last_insert_rowid() AS id').get() as {
        id: number;
      };
      const operationId = randomUUID();
      fileApp
        .prepare(
          `INSERT INTO operations (id, kind, run_id, project_id, status, intent_at)
           VALUES (?, 'file_apply', 1, ?, 'intent', '2026-01-01T00:00:00.000Z')`,
        )
        .run(operationId, projectRow.id);
      fileApp
        .prepare(
          `INSERT INTO operation_paths (operation_id, rel_path, before_identity, after_identity, state)
           VALUES (?, 'file.txt', NULL, NULL, 'pending')`,
        )
        .run(operationId);
      const expected = Buffer.from('persisted\n');
      storeProposedContent(fileApp, expected, { privateDataDir });
      recordApplyPlan(fileApp, operationId, [
        {
          relPath: 'file.txt',
          operationType: 'create',
          orderIndex: 0,
          expectedPostimageDigest: sha256(expected),
          expectedMode: 0o100644,
        },
      ]);

      const backend = new RecordingBackend();
      applyOperation(fileApp, operationId, { backend, contentOptions: { privateDataDir } });
    } finally {
      fileApp.close();
    }

    const reopened = openDatabase({ path: dbPath });
    try {
      const persisted = reopened
        .prepare(
          `SELECT op.state AS state, op.applied_digest AS appliedDigest, o.status AS status
           FROM operation_paths op JOIN operations o ON o.id = op.operation_id
           WHERE op.rel_path = 'file.txt'`,
        )
        .get() as { state: string; appliedDigest: string; status: string };
      expect(persisted.state).toBe('completed');
      expect(persisted.appliedDigest).toBe(sha256('persisted\n'));
      expect(persisted.status).toBe('completed');
    } finally {
      reopened.close();
    }
  });

  // ---------------------------------------------------------------------
  // S3 coverage batch: guard refusals, deterministic no-effect failures,
  // silent no-op backends (uncertain/recovery), operation-state guards,
  // digest cap, and the platform-exact mode signal.
  // ---------------------------------------------------------------------

  it('create: a target that is a directory refuses without mutation (precondition)', () => {
    storeProposedContent(app, Buffer.from('x\n'), contentOptions());
    const operationId = seedOperation();
    mkdirSync(join(workspaceRoot, 'dir.txt'));
    seedPath(operationId, 'dir.txt');
    recordApplyPlan(app, operationId, [
      {
        relPath: 'dir.txt',
        operationType: 'create',
        orderIndex: 0,
        expectedPostimageDigest: sha256('x\n'),
        expectedMode: 0o100644,
      },
    ]);
    const backend = new RecordingBackend();
    expect(() =>
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() }),
    ).toThrowError(WorkspaceError);
    expect(backend.calls).toEqual([]);
    expect(pathRow(operationId, 'dir.txt').state).toBe('pending');
  });

  it('create: a null expected mode matches any observed mode', () => {
    const expected = Buffer.from('anymode\n');
    storeProposedContent(app, expected, contentOptions());
    const operationId = seedOperation();
    seedPath(operationId, 'file.txt');
    recordApplyPlan(app, operationId, [
      {
        relPath: 'file.txt',
        operationType: 'create',
        orderIndex: 0,
        expectedPostimageDigest: sha256(expected),
      },
    ]);
    const result = applyOperation(app, operationId, {
      backend: new RecordingBackend(),
      contentOptions: contentOptions(),
    });
    expect(result.paths).toEqual([
      { relPath: 'file.txt', state: 'completed', appliedDigest: sha256(expected) },
    ]);
    const row = pathRow(operationId, 'file.txt');
    expect(row.state).toBe('completed');
    // F1 (round 10): the journal pins the OBSERVED post-mutation mode, not
    // the planned value — null expectedMode journals what the platform gave.
    const st = lstatSync(join(workspaceRoot, 'file.txt'));
    expect(row.applied_mode).toBe(st.mode & 0o7777);
  });

  it('create: a backend failure with no effect propagates the original error', () => {
    const expected = Buffer.from('never written\n');
    storeProposedContent(app, expected, contentOptions());
    const operationId = seedOperation();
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
    const backend = new RecordingBackend();
    backend.failAt = 'beforeMutation';
    expect(() =>
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() }),
    ).toThrow('injected beforeMutation failure');
    expect(existsSync(join(workspaceRoot, 'file.txt'))).toBe(false);
    expect(pathRow(operationId, 'file.txt').state).toBe('pending');
    expect(operationRow(operationId).status).toBe('started');
  });

  it('create: a silent no-op backend marks the path uncertain (recovery required)', () => {
    const expected = Buffer.from('never written\n');
    storeProposedContent(app, expected, contentOptions());
    const operationId = seedOperation();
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
    const backend = new RecordingBackend();
    backend.noOp = true;
    expect(() =>
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() }),
    ).toThrowError(WorkspaceError);
    expect(existsSync(join(workspaceRoot, 'file.txt'))).toBe(false);
    expect(pathRow(operationId, 'file.txt').state).toBe('uncertain');
    expect(operationRow(operationId).status).toBe('recovery_required');
  });

  it('edit: an absent target refuses (precondition)', () => {
    storeProposedContent(app, Buffer.from('x\n'), contentOptions());
    const operationId = seedOperation();
    seedPath(operationId, 'ghost.txt');
    recordApplyPlan(app, operationId, [
      {
        relPath: 'ghost.txt',
        operationType: 'edit',
        orderIndex: 0,
        expectedPostimageDigest: sha256('x\n'),
        expectedMode: 0o100644,
      },
    ]);
    const backend = new RecordingBackend();
    expect(() =>
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() }),
    ).toThrowError(WorkspaceError);
    expect(backend.calls).toEqual([]);
    expect(pathRow(operationId, 'ghost.txt').state).toBe('pending');
  });

  it('edit: a directory target refuses (precondition)', () => {
    storeProposedContent(app, Buffer.from('x\n'), contentOptions());
    const operationId = seedOperation();
    mkdirSync(join(workspaceRoot, 'dir.txt'));
    seedPath(operationId, 'dir.txt');
    recordApplyPlan(app, operationId, [
      {
        relPath: 'dir.txt',
        operationType: 'edit',
        orderIndex: 0,
        expectedPostimageDigest: sha256('x\n'),
        expectedMode: 0o100644,
      },
    ]);
    const backend = new RecordingBackend();
    expect(() =>
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() }),
    ).toThrowError(WorkspaceError);
    expect(backend.calls).toEqual([]);
  });

  it('edit: malformed before_identity JSON refuses without mutation (precondition)', () => {
    const original = Buffer.from('original\n');
    const updated = Buffer.from('updated\n');
    storeProposedContent(app, updated, contentOptions());
    const operationId = seedOperation();
    writeFileSync(join(workspaceRoot, 'file.txt'), original);
    seedPath(operationId, 'file.txt', '{not json');
    recordApplyPlan(app, operationId, [
      {
        relPath: 'file.txt',
        operationType: 'edit',
        orderIndex: 0,
        expectedPostimageDigest: sha256(updated),
        expectedMode: 0o100644,
      },
    ]);
    const backend = new RecordingBackend();
    // Round 11 (F2 strictness): a malformed recorded preimage refuses —
    // the engine never falls back to live state for an edit.
    expect(() =>
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() }),
    ).toThrowError(/missing or malformed/);
    expect(backend.calls).toEqual([]);
    expect(readFileSync(join(workspaceRoot, 'file.txt'))).toEqual(original);
    expect(pathRow(operationId, 'file.txt').state).toBe('pending');
  });

  it('edit: backend wrong bytes mark the path uncertain (recovery required)', () => {
    const original = Buffer.from('original\n');
    const updated = Buffer.from('updated\n');
    storeProposedContent(app, updated, contentOptions());
    const operationId = seedOperation();
    writeFileSync(join(workspaceRoot, 'file.txt'), original);
    seedPath(
      operationId,
      'file.txt',
      JSON.stringify({
        kind: 'file',
        digest: sha256(original),
        size: original.length,
        mode: 0o100644,
        nlink: 1,
        executable: false,
      }),
    );
    recordApplyPlan(app, operationId, [
      {
        relPath: 'file.txt',
        operationType: 'edit',
        orderIndex: 0,
        expectedPostimageDigest: sha256(updated),
        expectedMode: 0o100644,
      },
    ]);
    const backend = new RecordingBackend();
    backend.garbageContent = Buffer.from('wrong bytes\n');
    expect(() =>
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() }),
    ).toThrowError(WorkspaceError);
    expect(readFileSync(join(workspaceRoot, 'file.txt'))).toEqual(
      backend.garbageContent ?? undefined,
    );
    expect(pathRow(operationId, 'file.txt').state).toBe('uncertain');
    expect(operationRow(operationId).status).toBe('recovery_required');
  });

  it('delete: a directory target refuses (precondition)', () => {
    const operationId = seedOperation();
    mkdirSync(join(workspaceRoot, 'dir.txt'));
    seedPath(operationId, 'dir.txt');
    recordApplyPlan(app, operationId, [
      { relPath: 'dir.txt', operationType: 'delete', orderIndex: 0 },
    ]);
    const backend = new RecordingBackend();
    expect(() =>
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() }),
    ).toThrowError(WorkspaceError);
    expect(backend.calls).toEqual([]);
    expect(existsSync(join(workspaceRoot, 'dir.txt'))).toBe(true);
  });

  it('delete: a backend remove failure propagates with the preimage journaled', () => {
    const original = Buffer.from('to delete\n');
    storeProposedContent(app, original, contentOptions());
    const operationId = seedOperation();
    writeFileSync(join(workspaceRoot, 'file.txt'), original);
    seedPath(
      operationId,
      'file.txt',
      JSON.stringify({
        kind: 'file',
        digest: sha256(original),
        size: original.length,
        mode: 0o100644,
        nlink: 1,
        executable: false,
      }),
    );
    recordApplyPlan(app, operationId, [
      { relPath: 'file.txt', operationType: 'delete', orderIndex: 0 },
    ]);
    const backend = new RecordingBackend();
    backend.failAt = 'remove';
    expect(() =>
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() }),
    ).toThrow('injected remove failure');
    expect(existsSync(join(workspaceRoot, 'file.txt'))).toBe(true);
    const row = pathRow(operationId, 'file.txt');
    expect(row.state).toBe('pending');
    expect(row.preimage_digest).toBe(sha256(original));
    expect(operationRow(operationId).status).toBe('started');
  });

  it('delete: a silent no-op backend marks the path uncertain (recovery required)', () => {
    const original = Buffer.from('to delete\n');
    storeProposedContent(app, original, contentOptions());
    const operationId = seedOperation();
    writeFileSync(join(workspaceRoot, 'file.txt'), original);
    seedPath(
      operationId,
      'file.txt',
      JSON.stringify({
        kind: 'file',
        digest: sha256(original),
        size: original.length,
        mode: 0o100644,
        nlink: 1,
        executable: false,
      }),
    );
    recordApplyPlan(app, operationId, [
      { relPath: 'file.txt', operationType: 'delete', orderIndex: 0 },
    ]);
    const backend = new RecordingBackend();
    backend.noOp = true;
    expect(() =>
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() }),
    ).toThrowError(WorkspaceError);
    expect(existsSync(join(workspaceRoot, 'file.txt'))).toBe(true);
    expect(pathRow(operationId, 'file.txt').state).toBe('uncertain');
    expect(operationRow(operationId).status).toBe('recovery_required');
  });

  it('move: a plan without source_rel_path is invalid', () => {
    const expected = Buffer.from('moved\n');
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
      },
    ]);
    const backend = new RecordingBackend();
    expect(() =>
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() }),
    ).toThrowError(WorkspaceError);
    expect(backend.calls).toEqual([]);
    expect(existsSync(join(workspaceRoot, 'src.txt'))).toBe(true);
  });

  it('move: a source refused by the path guard is invalid', () => {
    const expected = Buffer.from('moved\n');
    storeProposedContent(app, expected, contentOptions());
    const operationId = seedOperation();
    seedPath(operationId, 'dst.txt');
    recordApplyPlan(app, operationId, [
      {
        relPath: 'dst.txt',
        operationType: 'move',
        orderIndex: 0,
        expectedPostimageDigest: sha256(expected),
        expectedMode: 0o100644,
        sourceRelPath: '../escape.txt',
      },
    ]);
    const backend = new RecordingBackend();
    expect(() =>
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() }),
    ).toThrow(/refused by the path guard/);
    expect(backend.calls).toEqual([]);
  });

  it('move: an absent source refuses (precondition)', () => {
    const expected = Buffer.from('moved\n');
    storeProposedContent(app, expected, contentOptions());
    const operationId = seedOperation();
    seedPath(operationId, 'dst.txt');
    recordApplyPlan(app, operationId, [
      {
        relPath: 'dst.txt',
        operationType: 'move',
        orderIndex: 0,
        expectedPostimageDigest: sha256(expected),
        expectedMode: 0o100644,
        sourceRelPath: 'ghost.txt',
      },
    ]);
    const backend = new RecordingBackend();
    expect(() =>
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() }),
    ).toThrowError(WorkspaceError);
    expect(backend.calls).toEqual([]);
    expect(existsSync(join(workspaceRoot, 'dst.txt'))).toBe(false);
  });

  it('move: source content differing from the planned postimage refuses (precondition)', () => {
    const expected = Buffer.from('right\n');
    storeProposedContent(app, expected, contentOptions());
    const operationId = seedOperation();
    writeFileSync(join(workspaceRoot, 'src.txt'), Buffer.from('wrong\n'));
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
    const backend = new RecordingBackend();
    expect(() =>
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() }),
    ).toThrowError(WorkspaceError);
    expect(backend.calls).toEqual([]);
    expect(readFileSync(join(workspaceRoot, 'src.txt'))).toEqual(Buffer.from('wrong\n'));
  });

  it('move: a source whose mode drifted from the planned postimage refuses (precondition)', () => {
    // Review 7ce2fbf1 F3: the rename carries the source inode, so the source
    // mode must match the approved postimage mode before any mutation. The
    // plan expects 0o444 (no write bits); the source is a normal writable
    // file. Windows compares write bits and POSIX compares permission bits —
    // the precondition refuses on both platforms.
    const expected = Buffer.from('moved\n');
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
        expectedMode: 0o100444,
        sourceRelPath: 'src.txt',
      },
    ]);
    const backend = new RecordingBackend();
    expect(() =>
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() }),
    ).toThrowError(/move source mode differs from the planned postimage mode/);
    expect(backend.calls).toEqual([]);
    expect(readFileSync(join(workspaceRoot, 'src.txt'))).toEqual(expected);
    expect(existsSync(join(workspaceRoot, 'dst.txt'))).toBe(false);
  });

  it('move: a destination already holding a file is renamed over (a move is a move)', () => {
    const expected = Buffer.from('moved content\n');
    storeProposedContent(app, expected, contentOptions());
    const operationId = seedOperation();
    writeFileSync(join(workspaceRoot, 'src.txt'), expected);
    writeFileSync(join(workspaceRoot, 'dst.txt'), Buffer.from('pre-existing\n'));
    chmodSync(join(workspaceRoot, 'dst.txt'), 0o644);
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
    const backend = new RecordingBackend();
    const result = applyOperation(app, operationId, { backend, contentOptions: contentOptions() });
    // F4: no digest-only "unchanged" shortcut — the plan is a move, so the
    // rename-over happens and the destination preimage is journaled.
    expect(result.paths).toEqual([
      { relPath: 'dst.txt', state: 'completed', appliedDigest: sha256(expected) },
    ]);
    expect(backend.calls).toEqual(['move:src.txt->dst.txt']);
    expect(existsSync(join(workspaceRoot, 'src.txt'))).toBe(false);
    expect(readFileSync(join(workspaceRoot, 'dst.txt'))).toEqual(expected);
    expect(pathRow(operationId, 'dst.txt').state).toBe('completed');
  });

  it('move: a backend failure before the rename propagates with the source intact', () => {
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
    const backend = new RecordingBackend();
    backend.failAt = 'move';
    expect(() =>
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() }),
    ).toThrow('injected move failure');
    expect(existsSync(join(workspaceRoot, 'src.txt'))).toBe(true);
    expect(existsSync(join(workspaceRoot, 'dst.txt'))).toBe(false);
    expect(pathRow(operationId, 'dst.txt').state).toBe('pending');
    expect(operationRow(operationId).status).toBe('started');
  });

  it('move: a silent no-op backend marks the path uncertain (recovery required)', () => {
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
    const backend = new RecordingBackend();
    backend.noOp = true;
    expect(() =>
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() }),
    ).toThrowError(WorkspaceError);
    expect(existsSync(join(workspaceRoot, 'src.txt'))).toBe(true);
    expect(existsSync(join(workspaceRoot, 'dst.txt'))).toBe(false);
    expect(pathRow(operationId, 'dst.txt').state).toBe('uncertain');
    expect(operationRow(operationId).status).toBe('recovery_required');
  });

  it('apply: an operation referencing a missing project refuses', () => {
    const operationId = seedOperation();
    seedPath(operationId, 'file.txt');
    app.prepare('DELETE FROM projects WHERE id = ?').run(projectId);
    const backend = new RecordingBackend();
    expect(() =>
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() }),
    ).toThrow(/missing project/);
    expect(backend.calls).toEqual([]);
  });

  it('apply: an operation with no recorded paths refuses', () => {
    const operationId = seedOperation();
    const backend = new RecordingBackend();
    expect(() =>
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() }),
    ).toThrow(/no recorded paths/);
    expect(backend.calls).toEqual([]);
  });

  it('apply: a terminal-status operation refuses', () => {
    const operationId = seedOperation('completed');
    seedPath(operationId, 'file.txt');
    const backend = new RecordingBackend();
    expect(() =>
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() }),
    ).toThrow(/only an intent or started/);
    expect(backend.calls).toEqual([]);
  });

  it('apply: a recovery_required operation refuses for operator resolution', () => {
    const operationId = seedOperation('recovery_required');
    seedPath(operationId, 'file.txt');
    const backend = new RecordingBackend();
    expect(() =>
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() }),
    ).toThrowError(WorkspaceError);
    expect(backend.calls).toEqual([]);
  });

  it('apply: an invalid recorded operation type refuses', () => {
    const operationId = seedOperation();
    seedPath(operationId, 'file.txt');
    recordApplyPlan(app, operationId, [
      {
        relPath: 'file.txt',
        operationType: 'create',
        orderIndex: 0,
        expectedPostimageDigest: sha256('x\n'),
      },
    ]);
    app
      .prepare(
        'UPDATE operation_paths SET operation_type = ? WHERE operation_id = ? AND rel_path = ?',
      )
      .run('bogus', operationId, 'file.txt');
    const backend = new RecordingBackend();
    expect(() =>
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() }),
    ).toThrow(/no valid operation type/);
    expect(backend.calls).toEqual([]);
  });

  it('apply: a missing expected_postimage_digest refuses', () => {
    const operationId = seedOperation();
    writeFileSync(join(workspaceRoot, 'file.txt'), Buffer.from('original\n'));
    seedPath(operationId, 'file.txt');
    recordApplyPlan(app, operationId, [
      { relPath: 'file.txt', operationType: 'edit', orderIndex: 0 },
    ]);
    const backend = new RecordingBackend();
    expect(() =>
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() }),
    ).toThrow(/missing expected_postimage_digest/);
    expect(backend.calls).toEqual([]);
  });

  it('apply: a target exceeding the bounded-read cap refuses the digest', () => {
    storeProposedContent(app, Buffer.from('x\n'), contentOptions());
    const operationId = seedOperation();
    writeFileSync(join(workspaceRoot, 'big.txt'), Buffer.from('x\n'));
    truncateSync(join(workspaceRoot, 'big.txt'), MAX_TARGET_BYTES + 1);
    seedPath(operationId, 'big.txt');
    recordApplyPlan(app, operationId, [
      {
        relPath: 'big.txt',
        operationType: 'create',
        orderIndex: 0,
        expectedPostimageDigest: sha256('x\n'),
      },
    ]);
    const backend = new RecordingBackend();
    expect(() =>
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() }),
    ).toThrow(/bounded digest refused/);
    expect(backend.calls).toEqual([]);
  });

  it('modeSignalIsPlatformExact: reports the stored mode signal for the current platform', () => {
    expect(modeSignalIsPlatformExact()).toBe(process.platform !== 'win32');
  });

  it('create: POSIX platforms compare exact permission bits (mode mismatch marks uncertain)', () => {
    const expected = Buffer.from('posix-mode\n');
    storeProposedContent(app, expected, contentOptions());
    const operationId = seedOperation();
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
    const backend = new RecordingBackend();
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', {
      value: 'linux',
      configurable: true,
      writable: true,
    });
    let threw: unknown = null;
    try {
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() });
    } catch (error) {
      threw = error;
    } finally {
      Object.defineProperty(process, 'platform', {
        value: originalPlatform,
        configurable: true,
        writable: true,
      });
    }
    if (process.platform === 'win32') {
      // Windows stores 0o100666 for the written file; under the stubbed POSIX
      // signal the exact-bit comparison (0o666 !== 0o644) fails verification.
      expect(threw).toBeInstanceOf(WorkspaceError);
      expect(backend.calls).toEqual(['write:file.txt']);
      expect(pathRow(operationId, 'file.txt').state).toBe('uncertain');
      expect(operationRow(operationId).status).toBe('recovery_required');
    } else {
      expect(threw).toBe(null);
      expect(pathRow(operationId, 'file.txt').state).toBe('completed');
    }
  });

  // ---------------------------------------------------------------------
  // Coverage batch: ancestor walk, symlinked ancestor refusal, mode/cross-check
  // boundaries, no-effect failures, null-mode journaling, move-with-destination
  // failure, custom clock and default content options.
  // ---------------------------------------------------------------------

  it('create: a nested target walks the ancestor loop and applies', () => {
    const expected = Buffer.from('nested\n');
    storeProposedContent(app, expected, contentOptions());
    mkdirSync(join(workspaceRoot, 'sub'));
    const operationId = seedOperation();
    seedPath(operationId, 'sub/nested.txt');
    recordApplyPlan(app, operationId, [
      {
        relPath: 'sub/nested.txt',
        operationType: 'create',
        orderIndex: 0,
        expectedPostimageDigest: sha256(expected),
        expectedMode: 0o100644,
      },
    ]);
    const backend = new RecordingBackend();
    const result = applyOperation(app, operationId, { backend, contentOptions: contentOptions() });
    expect(result.paths[0].state).toBe('completed');
    expect(readFileSync(join(workspaceRoot, 'sub/nested.txt'))).toEqual(expected);
    expect(pathRow(operationId, 'sub/nested.txt').state).toBe('completed');
  });

  it('create: a dangling symlinked ancestor refuses without mutation (C3/C6)', () => {
    const expected = Buffer.from('through link\n');
    storeProposedContent(app, expected, contentOptions());
    // A dangling link ancestor: the guard's containment walk follows it and
    // finds a missing component, so the final candidate stays lexical under
    // the link; assertNoSymlinkedAncestors then refuses the mutation.
    symlinkSync(
      join(workspaceRoot, 'nonexistent-real'),
      join(workspaceRoot, 'dangling'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    const operationId = seedOperation();
    seedPath(operationId, 'dangling/file.txt');
    recordApplyPlan(app, operationId, [
      {
        relPath: 'dangling/file.txt',
        operationType: 'create',
        orderIndex: 0,
        expectedPostimageDigest: sha256(expected),
        expectedMode: 0o100644,
      },
    ]);
    const backend = new RecordingBackend();
    let message = '';
    try {
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() });
      expect.unreachable('expected symlinked-ancestor refusal');
    } catch (error) {
      expect(error).toBeInstanceOf(WorkspaceError);
      message = (error as WorkspaceError).message;
    }
    expect(message).toContain('ancestor directory is a symlink');
    expect(backend.calls).toEqual([]);
    expect(existsSync(join(workspaceRoot, 'nonexistent-real'))).toBe(false);
    expect(pathRow(operationId, 'dangling/file.txt').state).toBe('pending');
  });

  it('create: an in-root junction ancestor resolves to the canonical location and applies', () => {
    const expected = Buffer.from('resolved\n');
    storeProposedContent(app, expected, contentOptions());
    const realDir = join(workspaceRoot, 'realdir');
    mkdirSync(realDir);
    symlinkSync(
      realDir,
      join(workspaceRoot, 'linkdir'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    const operationId = seedOperation();
    seedPath(operationId, 'linkdir/file.txt');
    recordApplyPlan(app, operationId, [
      {
        relPath: 'linkdir/file.txt',
        operationType: 'create',
        orderIndex: 0,
        expectedPostimageDigest: sha256(expected),
        expectedMode: 0o100644,
      },
    ]);
    const backend = new RecordingBackend();
    const result = applyOperation(app, operationId, { backend, contentOptions: contentOptions() });
    // The guard realpath-resolves in-root ancestors; the write lands at the
    // canonical location that was validated, and verification reads that same
    // location (no unvalidated target is ever mutated).
    expect(result.paths[0].state).toBe('completed');
    expect(backend.calls).toEqual(['write:linkdir/file.txt']);
    expect(readFileSync(join(realDir, 'file.txt'))).toEqual(expected);
    expect(readFileSync(join(workspaceRoot, 'linkdir/file.txt'))).toEqual(expected);
    expect(pathRow(operationId, 'linkdir/file.txt').state).toBe('completed');
    expect(operationRow(operationId).status).toBe('completed');
  });

  it('edit: a target whose content matches but mode differs mutates to the planned mode', () => {
    const expected = Buffer.from('content\n');
    storeProposedContent(app, expected, contentOptions());
    const operationId = seedOperation();
    writeFileSync(join(workspaceRoot, 'file.txt'), expected);
    chmodSync(join(workspaceRoot, 'file.txt'), 0o644);
    seedPath(operationId, 'file.txt');
    recordApplyPlan(app, operationId, [
      {
        relPath: 'file.txt',
        operationType: 'edit',
        orderIndex: 0,
        expectedPostimageDigest: sha256(expected),
        expectedMode: 0o400,
      },
    ]);
    const backend = new RecordingBackend();
    const result = applyOperation(app, operationId, { backend, contentOptions: contentOptions() });
    expect(result.paths[0].state).toBe('completed');
    expect(backend.calls).toEqual(['write:file.txt']);
    expect(readFileSync(join(workspaceRoot, 'file.txt'))).toEqual(expected);
    const actualMode = lstatSync(join(workspaceRoot, 'file.txt')).mode & 0o7777;
    if (process.platform === 'win32') {
      // Windows stores only the writable/read-only signal for regular files.
      expect(actualMode & 0o222).toBe(0);
    } else {
      expect(actualMode).toBe(0o400);
    }
    chmodSync(join(workspaceRoot, 'file.txt'), 0o644);
  });

  it('edit: an empty before_identity refuses without mutation (precondition)', () => {
    const original = Buffer.from('original\n');
    const updated = Buffer.from('updated\n');
    storeProposedContent(app, updated, contentOptions());
    const operationId = seedOperation();
    writeFileSync(join(workspaceRoot, 'file.txt'), original);
    seedPath(operationId, 'file.txt', '');
    recordApplyPlan(app, operationId, [
      {
        relPath: 'file.txt',
        operationType: 'edit',
        orderIndex: 0,
        expectedPostimageDigest: sha256(updated),
        expectedMode: 0o100644,
      },
    ]);
    const backend = new RecordingBackend();
    // Round 11 (F2 strictness): an empty recorded preimage refuses — the
    // cross-check is mandatory, never skipped.
    expect(() =>
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() }),
    ).toThrowError(/missing or malformed/);
    expect(backend.calls).toEqual([]);
    expect(readFileSync(join(workspaceRoot, 'file.txt'))).toEqual(original);
    expect(pathRow(operationId, 'file.txt').state).toBe('pending');
  });

  it('edit: a backend failure with no effect propagates the original error (preimage intact)', () => {
    const original = Buffer.from('original\n');
    const updated = Buffer.from('updated\n');
    storeProposedContent(app, updated, contentOptions());
    const operationId = seedOperation();
    writeFileSync(join(workspaceRoot, 'file.txt'), original);
    seedPath(
      operationId,
      'file.txt',
      JSON.stringify({
        kind: 'file',
        digest: sha256(original),
        size: original.length,
        mode: 0o100644,
        nlink: 1,
        executable: false,
      }),
    );
    recordApplyPlan(app, operationId, [
      {
        relPath: 'file.txt',
        operationType: 'edit',
        orderIndex: 0,
        expectedPostimageDigest: sha256(updated),
        expectedMode: 0o100644,
      },
    ]);
    const backend = new RecordingBackend();
    backend.failAt = 'write';
    let threw: unknown = null;
    try {
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() });
    } catch (error) {
      threw = error;
    }
    expect(threw).toBeInstanceOf(Error);
    expect((threw as Error).message).toBe('injected write failure');
    expect(readFileSync(join(workspaceRoot, 'file.txt'))).toEqual(original);
    const row = pathRow(operationId, 'file.txt');
    expect(row.state).toBe('pending');
    expect(row.preimage_digest).toBe(sha256(original));
    expect(operationRow(operationId).status).toBe('started');
  });

  it('edit: a null expected mode completes and journals a null applied mode', () => {
    const original = Buffer.from('original\n');
    const updated = Buffer.from('updated\n');
    storeProposedContent(app, updated, contentOptions());
    const operationId = seedOperation();
    writeFileSync(join(workspaceRoot, 'file.txt'), original);
    seedPath(operationId, 'file.txt');
    recordApplyPlan(app, operationId, [
      {
        relPath: 'file.txt',
        operationType: 'edit',
        orderIndex: 0,
        expectedPostimageDigest: sha256(updated),
      },
    ]);
    const backend = new RecordingBackend();
    const result = applyOperation(app, operationId, { backend, contentOptions: contentOptions() });
    expect(result.paths[0].state).toBe('completed');
    expect(backend.calls).toEqual(['write:file.txt']);
    // F1 (round 10): journals the observed post-mutation mode.
    const st = lstatSync(join(workspaceRoot, 'file.txt'));
    expect(pathRow(operationId, 'file.txt').applied_mode).toBe(st.mode & 0o7777);
    expect(readFileSync(join(workspaceRoot, 'file.txt'))).toEqual(updated);
  });

  it('move: a backend failure before the rename with an existing destination propagates the original error', () => {
    const expected = Buffer.from('to move\n');
    const destOriginal = Buffer.from('dest original\n');
    storeProposedContent(app, expected, contentOptions());
    const operationId = seedOperation();
    writeFileSync(join(workspaceRoot, 'src.txt'), expected);
    writeFileSync(join(workspaceRoot, 'dst.txt'), destOriginal);
    seedPath(
      operationId,
      'dst.txt',
      JSON.stringify({
        kind: 'file',
        digest: sha256(destOriginal),
        size: destOriginal.length,
        mode: 0o100644,
        nlink: 1,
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
    const backend = new RecordingBackend();
    backend.failAt = 'move';
    let threw: unknown = null;
    try {
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() });
    } catch (error) {
      threw = error;
    }
    expect(threw).toBeInstanceOf(Error);
    expect((threw as Error).message).toBe('injected move failure');
    expect(readFileSync(join(workspaceRoot, 'src.txt'))).toEqual(expected);
    expect(readFileSync(join(workspaceRoot, 'dst.txt'))).toEqual(destOriginal);
    const row = pathRow(operationId, 'dst.txt');
    expect(row.state).toBe('pending');
    expect(row.preimage_digest).toBe(sha256(destOriginal));
    expect(operationRow(operationId).status).toBe('started');
  });

  it('edit: a target already matching the expected postimage is unchanged, no backend call', () => {
    const expected = Buffer.from('already updated\n');
    storeProposedContent(app, expected, contentOptions());
    const operationId = seedOperation();
    writeFileSync(join(workspaceRoot, 'file.txt'), expected);
    chmodSync(join(workspaceRoot, 'file.txt'), 0o644);
    seedPath(
      operationId,
      'file.txt',
      JSON.stringify({
        kind: 'file',
        digest: sha256(expected),
        size: expected.length,
        mode: 0o100644,
        nlink: 1,
        executable: false,
      }),
    );
    recordApplyPlan(app, operationId, [
      {
        relPath: 'file.txt',
        operationType: 'edit',
        orderIndex: 0,
        expectedPostimageDigest: sha256(expected),
        expectedMode: 0o100644,
      },
    ]);
    const backend = new RecordingBackend();
    const result = applyOperation(app, operationId, { backend, contentOptions: contentOptions() });
    expect(result.paths[0].state).toBe('unchanged');
    expect(result.paths[0].appliedDigest).toBe(sha256(expected));
    expect(backend.calls).toEqual([]);
    expect(pathRow(operationId, 'file.txt').state).toBe('unchanged');
    expect(operationRow(operationId).status).toBe('completed');
  });

  it('apply: a custom now clock stamps applied_at deterministically', () => {
    const expected = Buffer.from('clock\n');
    storeProposedContent(app, expected, contentOptions());
    const operationId = seedOperation();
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
    const backend = new RecordingBackend();
    const result = applyOperation(app, operationId, {
      backend,
      contentOptions: contentOptions(),
      now: () => new Date('2026-06-01T12:34:56.000Z'),
    });
    expect(result.paths[0].state).toBe('completed');
    expect(pathRow(operationId, 'file.txt').applied_at).toBe('2026-06-01T12:34:56.000Z');
  });

  it('apply: omitted content options default and the refusal still surfaces', () => {
    const operationId = seedOperation();
    seedPath(operationId, 'file.txt');
    app.prepare('DELETE FROM projects WHERE id = ?').run(projectId);
    const backend = new RecordingBackend();
    expect(() => applyOperation(app, operationId, { backend })).toThrow(/missing project/);
    expect(backend.calls).toEqual([]);
  });
});
