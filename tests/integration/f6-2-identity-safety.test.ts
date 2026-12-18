/**
 * F6-2 review remediation (round 10; review e432841b) — identity-safety pins.
 *
 * Pins the four remediation findings:
 * F1 applied_identity gates rollback verification: a completed row without
 *    a usable applied identity (legacy) or with a diverged live identity
 *    refuses to roll back (uncertain) instead of trusting the digest alone;
 * F2 proposal-time records (before_identity) are re-validated against live
 *    state before any mutation: concurrent edits, appearances and kind
 *    changes refuse without mutation;
 * F3 the exact pre-mutation mode is journaled (preimage_mode) and rollback
 *    fails closed when it was never journaled;
 * F4 move-over is a real rename (pinned in f6-2-apply.test.ts).
 *
 * Real temporary filesystems; the journal is the real migrations stack.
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
  modeSignalIsPlatformExact,
  parseAppliedIdentity,
  rollbackOperation,
  type ApplyBackend,
  type MutationBoundaryHooks,
  type MutationIdentity,
} from '../../src/server/workspace/apply.js';
import { WorkspaceError } from '../../src/server/workspace/errors.js';

function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Minimal enforcing backend (mirrors the production F1 contract). */
class EnforcingBackend implements ApplyBackend {
  readonly id = 'enforcing-test-backend';
  readonly calls: string[] = [];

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
    input.hooks.beforeMutation?.({ relPath: input.relPath });
    assertMutationIdentity(input.expectedIdentity, this.abs(input.rootDir, input.relPath));
    writeFileSync(this.abs(input.rootDir, input.relPath), input.content);
    chmodSync(this.abs(input.rootDir, input.relPath), input.mode & 0o7777);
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
    assertMutationIdentity(input.expectedIdentity, this.abs(input.rootDir, input.relPath));
    rmSync(this.abs(input.rootDir, input.relPath));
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
    assertMutationIdentity(input.sourceIdentity, this.abs(input.rootDir, input.fromRelPath));
    assertMutationIdentity(input.destIdentity, this.abs(input.rootDir, input.toRelPath));
    renameSync(
      this.abs(input.rootDir, input.fromRelPath),
      this.abs(input.rootDir, input.toRelPath),
    );
    input.hooks.afterMutation?.({ relPath: input.toRelPath });
  }
}

/** Round-13 (review 4e8e7566 F1): a backend that simulates an in-place edit in
 *  the validation→capture→boundary window. It rewrites the target's bytes
 *  (same inode; dev/nlink/mode unchanged) BEFORE running the production F1
 *  identity check. Because the round-13 fix carries the ALREADY-VALIDATED
 *  digest into the boundary expectation (capture no longer re-reads the live
 *  file), the check must fail closed instead of overwriting the unapproved
 *  bytes with the planned postimage. */
class RacingBackend implements ApplyBackend {
  readonly id = 'racing-test-backend';
  readonly calls: string[] = [];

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
    writeFileSync(this.abs(input.rootDir, input.relPath), Buffer.from('RACE-TAMPER'));
    assertMutationIdentity(input.expectedIdentity, this.abs(input.rootDir, input.relPath));
    writeFileSync(this.abs(input.rootDir, input.relPath), input.content);
    chmodSync(this.abs(input.rootDir, input.relPath), input.mode & 0o7777);
  }

  removeFile(input: {
    rootDir: string;
    relPath: string;
    expectedIdentity: MutationIdentity;
    hooks: MutationBoundaryHooks;
  }): void {
    this.calls.push(`remove:${input.relPath}`);
    writeFileSync(this.abs(input.rootDir, input.relPath), Buffer.from('RACE-TAMPER'));
    assertMutationIdentity(input.expectedIdentity, this.abs(input.rootDir, input.relPath));
    rmSync(this.abs(input.rootDir, input.relPath));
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
    writeFileSync(this.abs(input.rootDir, input.fromRelPath), Buffer.from('RACE-TAMPER'));
    assertMutationIdentity(input.sourceIdentity, this.abs(input.rootDir, input.fromRelPath));
    if (input.destIdentity !== null) {
      assertMutationIdentity(input.destIdentity, this.abs(input.rootDir, input.toRelPath));
    }
    renameSync(
      this.abs(input.rootDir, input.fromRelPath),
      this.abs(input.rootDir, input.toRelPath),
    );
  }
}

describe('F6-2 identity safety (review round 10)', () => {
  let app: AppDatabase;
  let sandboxRoot: string;
  let workspaceRoot: string;
  let privateDataDir: string;
  let projectId: number;

  const contentOptions = (): ContentStoreOptions => ({ privateDataDir });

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
    beforeIdentity: string | null = null,
  ): void {
    app
      .prepare(
        `INSERT INTO operation_paths (operation_id, rel_path, before_identity, after_identity, state)
         VALUES (?, ?, ?, NULL, 'pending')`,
      )
      .run(operationId, relPath, beforeIdentity);
  }

  function pathRow(operationId: string, relPath: string): Record<string, unknown> {
    return app
      .prepare('SELECT * FROM operation_paths WHERE operation_id = ? AND rel_path = ?')
      .get(operationId, relPath) as Record<string, unknown>;
  }

  /** The live observed identity record of a workspace target (F1 shape). */
  function liveIdentity(relPath: string): string | null {
    try {
      const st = lstatSync(join(workspaceRoot, relPath));
      if (!st.isFile()) {
        return null;
      }
      return JSON.stringify({
        dev: st.dev,
        ino: st.ino,
        nlink: st.nlink,
        size: st.size,
        modeBits: st.mode & 0o7777,
        modeExact: false,
        platform: process.platform,
      });
    } catch {
      return null;
    }
  }

  /** Journal an apply-completed row directly (standalone rollback seeds). */
  function completeRow(
    operationId: string,
    relPath: string,
    appliedDigest: string | null,
    preimageDigest: string | null,
    preimageContentRef: string | null,
    preimageMode: number | null = 0o644,
    appliedIdentity: string | null = liveIdentity(relPath),
  ): void {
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

  beforeEach(() => {
    app = openDatabase({ path: ':memory:' });
    runMigrations(app, allMigrations);
    app.exec('PRAGMA foreign_keys = OFF');
    sandboxRoot = realpathSync(mkdtempSync(join(tmpdir(), 'f6-2-identity-')));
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

  // ── F1: applied_identity gates rollback verification ────────────────────

  it('rollback refuses a completed row without applied_identity (legacy) as uncertain', () => {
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
    completeRow(operationId, 'new.txt', sha256(expected), null, null, 0o644, null);

    const result = rollbackOperation(app, operationId, {
      backend: new EnforcingBackend(),
      contentOptions: contentOptions(),
    });
    expect(result.paths).toEqual([{ relPath: 'new.txt', rollbackState: 'uncertain' }]);
    expect(pathRow(operationId, 'new.txt').state).toBe('uncertain');
    // The target is untouched: a digest-only match is no longer trusted.
    expect(readFileSync(join(workspaceRoot, 'new.txt'))).toEqual(expected);
  });

  it('rollback refuses a tampered applied_identity (wrong ino) as uncertain', () => {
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
    // Windows ino values are large file-index floats where `ino + 1 === ino`,
    // so tamper with a DIFFERENT real file's ino — never with arithmetic.
    const decoy = join(workspaceRoot, 'decoy.txt');
    writeFileSync(decoy, 'decoy\n');
    const live = JSON.parse(liveIdentity('new.txt') ?? '{}') as Record<string, unknown>;
    const tampered = JSON.stringify({ ...live, ino: lstatSync(decoy).ino });
    completeRow(operationId, 'new.txt', sha256(expected), null, null, 0o644, tampered);

    const result = rollbackOperation(app, operationId, {
      backend: new EnforcingBackend(),
      contentOptions: contentOptions(),
    });
    expect(result.paths).toEqual([{ relPath: 'new.txt', rollbackState: 'uncertain' }]);
    expect(readFileSync(join(workspaceRoot, 'new.txt'))).toEqual(expected);
  });

  it('rollback refuses when the target gained a second link after apply (nlink divergence)', () => {
    const original = Buffer.from('original\n');
    const updated = Buffer.from('updated\n');
    storeProposedContent(app, updated, contentOptions());
    storeProposedContent(app, original, contentOptions());
    const operationId = seedOperation('recovery_required');
    writeFileSync(join(workspaceRoot, 'file.txt'), updated);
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
    completeRow(operationId, 'file.txt', sha256(updated), sha256(original), sha256(original));
    linkSync(join(workspaceRoot, 'file.txt'), join(workspaceRoot, 'file.link'));

    const result = rollbackOperation(app, operationId, {
      backend: new EnforcingBackend(),
      contentOptions: contentOptions(),
    });
    expect(result.paths).toEqual([{ relPath: 'file.txt', rollbackState: 'uncertain' }]);
    expect(readFileSync(join(workspaceRoot, 'file.txt'))).toEqual(updated);
    rmSync(join(workspaceRoot, 'file.link'));
  });

  it('rollback with the journaled applied_identity restores the exact bytes (positive control)', () => {
    const original = Buffer.from('original\n');
    const updated = Buffer.from('updated\n');
    storeProposedContent(app, updated, contentOptions());
    storeProposedContent(app, original, contentOptions());
    const operationId = seedOperation('recovery_required');
    writeFileSync(join(workspaceRoot, 'file.txt'), updated);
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
    completeRow(operationId, 'file.txt', sha256(updated), sha256(original), sha256(original));

    const result = rollbackOperation(app, operationId, {
      backend: new EnforcingBackend(),
      contentOptions: contentOptions(),
    });
    expect(result.paths).toEqual([{ relPath: 'file.txt', rollbackState: 'restored' }]);
    expect(readFileSync(join(workspaceRoot, 'file.txt'))).toEqual(original);
  });

  it('assertMutationIdentity enforces absence and identity (unit)', () => {
    const p = join(workspaceRoot, 'unit.txt');
    writeFileSync(p, 'x');
    const st = lstatSync(p);
    const identity: MutationIdentity = {
      dev: st.dev,
      ino: st.ino,
      nlink: st.nlink,
      digest: sha256('x'),
      modeBits: st.mode & 0o7777,
    };
    expect(() => assertMutationIdentity(identity, p)).not.toThrow();
    expect(() => assertMutationIdentity(null, p)).toThrow(/must be absent/);
    // A different file's captured identity must be refused (Windows ino is a
    // large float where `ino + 1 === ino` — never rely on arithmetic).
    const other = join(workspaceRoot, 'unit2.txt');
    writeFileSync(other, 'y');
    expect(() => assertMutationIdentity(identity, other)).toThrow(/dev\/ino\/nlink changed/);
    expect(() => assertMutationIdentity({ ...identity, nlink: st.nlink + 1 }, p)).toThrow(
      /nlink changed/,
    );
    expect(() => assertMutationIdentity(identity, join(workspaceRoot, 'missing.txt'))).toThrow(
      /is absent/,
    );
  });

  it('assertMutationIdentity refuses an in-place rewrite after capture (round-11 race)', () => {
    // Deterministic race (review 7ce2fbf1 F1): an in-place rewrite keeps
    // dev/ino/nlink but changes the bytes the boundary must still hold.
    const p = join(workspaceRoot, 'race-content.txt');
    writeFileSync(p, 'captured');
    const st = lstatSync(p);
    const identity: MutationIdentity = {
      dev: st.dev,
      ino: st.ino,
      nlink: st.nlink,
      digest: sha256('captured'),
      modeBits: st.mode & 0o7777,
    };
    writeFileSync(p, 'tampered!');
    expect(lstatSync(p).ino).toBe(st.ino); // same inode — the digest must catch it
    expect(() => assertMutationIdentity(identity, p)).toThrow(/content changed since capture/);
  });

  it('assertMutationIdentity refuses a chmod after capture (round-11 race)', () => {
    // Deterministic race (review 7ce2fbf1 F1): a chmod leaves dev/ino/nlink
    // and the content intact but changes the mode signal the boundary holds.
    // 0o444 removes every write bit on POSIX and flips win32 to read-only,
    // so the mode comparison refuses on both platforms.
    const p = join(workspaceRoot, 'race-mode.txt');
    writeFileSync(p, 'stable');
    const st = lstatSync(p);
    const identity: MutationIdentity = {
      dev: st.dev,
      ino: st.ino,
      nlink: st.nlink,
      digest: sha256('stable'),
      modeBits: st.mode & 0o7777,
    };
    chmodSync(p, 0o444);
    expect(() => assertMutationIdentity(identity, p)).toThrow(/mode changed since capture/);
  });

  it('parseAppliedIdentity round-trips the record shape and refuses garbage', () => {
    const good = JSON.stringify({
      dev: 1,
      ino: 2,
      nlink: 1,
      size: 3,
      modeBits: 0o644,
      modeExact: false,
      platform: 'linux',
    });
    const parsed = parseAppliedIdentity(good);
    expect(parsed).toMatchObject({ dev: 1, ino: 2, nlink: 1, size: 3, modeBits: 0o644 });
    expect(parseAppliedIdentity(null)).toBeNull();
    expect(parseAppliedIdentity('not-json')).toBeNull();
    expect(parseAppliedIdentity(JSON.stringify({ dev: 'x' }))).toBeNull();
  });

  // ── F2: proposal records re-validated against live state ────────────────

  it('delete refuses when the live target digest differs from the recorded preimage identity', () => {
    const original = Buffer.from('original\n');
    const concurrent = Buffer.from('concurrent edit\n');
    const operationId = seedOperation();
    writeFileSync(join(workspaceRoot, 'doomed.txt'), original);
    const st = lstatSync(join(workspaceRoot, 'doomed.txt'));
    seedPath(
      operationId,
      'doomed.txt',
      JSON.stringify({
        kind: 'file',
        digest: sha256(original),
        size: original.length,
        nlink: st.nlink,
        mode: st.mode,
        executable: false,
      }),
    );
    recordApplyPlan(app, operationId, [
      {
        relPath: 'doomed.txt',
        operationType: 'delete',
        orderIndex: 0,
        expectedPostimageDigest: sha256('absent-marker'),
      },
    ]);
    // Concurrent edit between proposal and apply.
    writeFileSync(join(workspaceRoot, 'doomed.txt'), concurrent);

    const backend = new EnforcingBackend();
    expect(() =>
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() }),
    ).toThrowError(/differs from the recorded preimage identity/);
    expect(backend.calls).toEqual([]);
    expect(readFileSync(join(workspaceRoot, 'doomed.txt'))).toEqual(concurrent);
  });

  it('edit refuses when only the recorded executable bit diverges (F6-1 format)', () => {
    // Review 7ce2fbf1 F2: the executable bit is part of the approved base.
    // Digest/size/nlink/mode all match; only the persisted executable flag
    // disagrees with the live mode signal, so the edit must refuse. Windows
    // cannot set execute bits, so the divergence is seeded in the record —
    // the comparison path is identical on every platform.
    const original = Buffer.from('original\n');
    const updated = Buffer.from('updated\n');
    storeProposedContent(app, updated, contentOptions());
    const operationId = seedOperation();
    writeFileSync(join(workspaceRoot, 'file.txt'), original);
    const st = lstatSync(join(workspaceRoot, 'file.txt'));
    seedPath(
      operationId,
      'file.txt',
      JSON.stringify({
        kind: 'file',
        digest: sha256(original),
        size: original.length,
        nlink: st.nlink,
        mode: st.mode,
        executable: true, // live file has no execute bit on any platform here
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
    const backend = new EnforcingBackend();
    expect(() =>
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() }),
    ).toThrowError(/differs from the recorded preimage identity/);
    expect(backend.calls).toEqual([]);
    expect(readFileSync(join(workspaceRoot, 'file.txt'))).toEqual(original);
  });

  it('delete refuses when only the recorded executable bit diverges (F6-1 format)', () => {
    const original = Buffer.from('original\n');
    const operationId = seedOperation();
    writeFileSync(join(workspaceRoot, 'doomed2.txt'), original);
    const st = lstatSync(join(workspaceRoot, 'doomed2.txt'));
    seedPath(
      operationId,
      'doomed2.txt',
      JSON.stringify({
        kind: 'file',
        digest: sha256(original),
        size: original.length,
        nlink: st.nlink,
        mode: st.mode,
        executable: true,
      }),
    );
    recordApplyPlan(app, operationId, [
      {
        relPath: 'doomed2.txt',
        operationType: 'delete',
        orderIndex: 0,
        expectedPostimageDigest: sha256('absent-marker'),
      },
    ]);
    const backend = new EnforcingBackend();
    expect(() =>
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() }),
    ).toThrowError(/differs from the recorded preimage identity/);
    expect(backend.calls).toEqual([]);
    expect(readFileSync(join(workspaceRoot, 'doomed2.txt'))).toEqual(original);
  });

  // ── Round-13 (review e2d0c922): minimal F6-1 base + intervening chmod ────
  // F6-1 preflight.ts:265-275 accepts a minimal {kind:file,digest,size} base
  // and interprets an omitted executable field as false. F6-2 must normalize
  // the omitted field the same way and re-check it, so a chmod that flips the
  // exec bit after the plan is recorded refuses instead of slipping past.
  // Windows cannot set execute bits (lstat mode never carries 0o111), so the
  // live-chmod regression is POSIX-only; the record-seeded comparison path is
  // covered cross-platform by the 'recorded executable bit diverges' tests.

  it.skipIf(process.platform === 'win32')(
    'edit refuses a minimal F6-1 base after an intervening chmod flips the exec bit (round-13)',
    () => {
      const original = Buffer.from('original\n');
      const updated = Buffer.from('updated\n');
      storeProposedContent(app, updated, contentOptions());
      const operationId = seedOperation();
      const target = join(workspaceRoot, 'chmod-edit.txt');
      writeFileSync(target, original);
      // Minimal F6-1-accepted base: digest + size only, executable omitted.
      seedPath(
        operationId,
        'chmod-edit.txt',
        JSON.stringify({ kind: 'file', digest: sha256(original), size: original.length }),
      );
      recordApplyPlan(app, operationId, [
        {
          relPath: 'chmod-edit.txt',
          operationType: 'edit',
          orderIndex: 0,
          expectedPostimageDigest: sha256(updated),
          expectedMode: 0o100644,
        },
      ]);
      // The intervening chmod that only flips the exec bit (digest/size unchanged).
      chmodSync(target, 0o755);
      const backend = new EnforcingBackend();
      expect(() =>
        applyOperation(app, operationId, { backend, contentOptions: contentOptions() }),
      ).toThrowError(/differs from the recorded preimage identity/);
      expect(backend.calls).toEqual([]);
      expect(readFileSync(target)).toEqual(original);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'delete refuses a minimal F6-1 base after an intervening chmod flips the exec bit (round-13)',
    () => {
      const original = Buffer.from('original\n');
      const operationId = seedOperation();
      const target = join(workspaceRoot, 'chmod-delete.txt');
      writeFileSync(target, original);
      seedPath(
        operationId,
        'chmod-delete.txt',
        JSON.stringify({ kind: 'file', digest: sha256(original), size: original.length }),
      );
      recordApplyPlan(app, operationId, [
        {
          relPath: 'chmod-delete.txt',
          operationType: 'delete',
          orderIndex: 0,
          expectedPostimageDigest: sha256('absent-marker'),
        },
      ]);
      chmodSync(target, 0o755);
      const backend = new EnforcingBackend();
      expect(() =>
        applyOperation(app, operationId, { backend, contentOptions: contentOptions() }),
      ).toThrowError(/differs from the recorded preimage identity/);
      expect(backend.calls).toEqual([]);
      expect(readFileSync(target)).toEqual(original);
    },
  );

  it('delete refuses when the recorded preimage is absent but the target appeared', () => {
    const operationId = seedOperation();
    writeFileSync(join(workspaceRoot, 'appeared.txt'), Buffer.from('x\n'));
    seedPath(operationId, 'appeared.txt', JSON.stringify({ kind: 'absent' }));
    recordApplyPlan(app, operationId, [
      {
        relPath: 'appeared.txt',
        operationType: 'delete',
        orderIndex: 0,
        expectedPostimageDigest: sha256('absent-marker'),
      },
    ]);

    const backend = new EnforcingBackend();
    expect(() =>
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() }),
    ).toThrowError(/appeared after the plan was recorded/);
    expect(backend.calls).toEqual([]);
    expect(existsSync(join(workspaceRoot, 'appeared.txt'))).toBe(true);
  });

  it('edit refuses when the recorded preimage digest no longer matches (concurrent edit)', () => {
    const original = Buffer.from('original\n');
    const concurrent = Buffer.from('concurrent\n');
    const updated = Buffer.from('updated\n');
    storeProposedContent(app, updated, contentOptions());
    const operationId = seedOperation();
    writeFileSync(join(workspaceRoot, 'file.txt'), original);
    const st = lstatSync(join(workspaceRoot, 'file.txt'));
    seedPath(
      operationId,
      'file.txt',
      JSON.stringify({
        kind: 'file',
        digest: sha256(original),
        size: original.length,
        nlink: st.nlink,
        mode: st.mode,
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
    writeFileSync(join(workspaceRoot, 'file.txt'), concurrent);

    const backend = new EnforcingBackend();
    expect(() =>
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() }),
    ).toThrowError(WorkspaceError);
    expect(backend.calls).toEqual([]);
    expect(readFileSync(join(workspaceRoot, 'file.txt'))).toEqual(concurrent);
  });

  it('move refuses when the recorded destination is absent but the destination appeared', () => {
    const expected = Buffer.from('moved\n');
    storeProposedContent(app, expected, contentOptions());
    const operationId = seedOperation();
    writeFileSync(join(workspaceRoot, 'src.txt'), expected);
    writeFileSync(join(workspaceRoot, 'dst.txt'), Buffer.from('occupied\n'));
    seedPath(operationId, 'dst.txt', JSON.stringify({ kind: 'absent', moveTo: 'src.txt' }));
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

    const backend = new EnforcingBackend();
    expect(() =>
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() }),
    ).toThrowError(/destination appeared after the plan was recorded/);
    expect(backend.calls).toEqual([]);
    expect(readFileSync(join(workspaceRoot, 'dst.txt'))).toEqual(Buffer.from('occupied\n'));
    expect(existsSync(join(workspaceRoot, 'src.txt'))).toBe(true);
  });

  it('move refuses when the recorded destination file cannot be verified (destination absent)', () => {
    const expected = Buffer.from('moved\n');
    storeProposedContent(app, expected, contentOptions());
    const operationId = seedOperation();
    writeFileSync(join(workspaceRoot, 'src.txt'), expected);
    seedPath(
      operationId,
      'dst.txt',
      JSON.stringify({
        kind: 'file',
        digest: sha256('ghost\n'),
        size: 6,
        nlink: 1,
        mode: 0o100644,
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

    const backend = new EnforcingBackend();
    expect(() =>
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() }),
    ).toThrowError(/destination is absent/);
    expect(backend.calls).toEqual([]);
    expect(readFileSync(join(workspaceRoot, 'src.txt'))).toEqual(expected);
  });

  it.skipIf(process.platform === 'win32')(
    'move refuses a minimal F6-1 destination base after an intervening chmod flips the exec bit (round-13)',
    () => {
      const expected = Buffer.from('moved\n');
      const dstOriginal = Buffer.from('occupied\n');
      storeProposedContent(app, expected, contentOptions());
      const operationId = seedOperation();
      writeFileSync(join(workspaceRoot, 'src.txt'), expected);
      const dst = join(workspaceRoot, 'chmod-dst.txt');
      writeFileSync(dst, dstOriginal);
      // Minimal F6-1-accepted destination base: digest + size only.
      seedPath(
        operationId,
        'chmod-dst.txt',
        JSON.stringify({ kind: 'file', digest: sha256(dstOriginal), size: dstOriginal.length }),
      );
      recordApplyPlan(app, operationId, [
        {
          relPath: 'chmod-dst.txt',
          operationType: 'move',
          orderIndex: 0,
          expectedPostimageDigest: sha256(expected),
          expectedMode: 0o100644,
          sourceRelPath: 'src.txt',
        },
      ]);
      chmodSync(dst, 0o755);
      const backend = new EnforcingBackend();
      expect(() =>
        applyOperation(app, operationId, { backend, contentOptions: contentOptions() }),
      ).toThrowError(/differs from the recorded preimage identity/);
      expect(backend.calls).toEqual([]);
      expect(readFileSync(dst)).toEqual(dstOriginal);
      expect(readFileSync(join(workspaceRoot, 'src.txt'))).toEqual(expected);
    },
  );

  // ── F3: exact preimage mode journaled; fail-closed without it ───────────

  it('edit rollback fails closed when the preimage mode was never journaled', () => {
    const original = Buffer.from('original\n');
    const updated = Buffer.from('updated\n');
    storeProposedContent(app, updated, contentOptions());
    storeProposedContent(app, original, contentOptions());
    const operationId = seedOperation('recovery_required');
    writeFileSync(join(workspaceRoot, 'file.txt'), updated);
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
    // Legacy completed row: preimage facts journaled, mode never journaled.
    completeRow(operationId, 'file.txt', sha256(updated), sha256(original), sha256(original), null);

    const result = rollbackOperation(app, operationId, {
      backend: new EnforcingBackend(),
      contentOptions: contentOptions(),
    });
    expect(result.paths).toEqual([{ relPath: 'file.txt', rollbackState: 'uncertain' }]);
    expect(readFileSync(join(workspaceRoot, 'file.txt'))).toEqual(updated);
  });

  it('delete rollback fails closed when the preimage mode was never journaled', () => {
    const original = Buffer.from('original\n');
    storeProposedContent(app, original, contentOptions());
    const operationId = seedOperation('recovery_required');
    seedPath(operationId, 'gone.txt');
    recordApplyPlan(app, operationId, [
      {
        relPath: 'gone.txt',
        operationType: 'delete',
        orderIndex: 0,
        expectedPostimageDigest: sha256('absent-marker'),
      },
    ]);
    // Completed delete row: target absent, preimage digest journaled, mode not.
    completeRow(operationId, 'gone.txt', null, sha256(original), sha256(original), null);

    const result = rollbackOperation(app, operationId, {
      backend: new EnforcingBackend(),
      contentOptions: contentOptions(),
    });
    expect(result.paths).toEqual([{ relPath: 'gone.txt', rollbackState: 'uncertain' }]);
    expect(existsSync(join(workspaceRoot, 'gone.txt'))).toBe(false);
  });

  it('edit rollback restores the exact journaled preimage mode', () => {
    const original = Buffer.from('original\n');
    const updated = Buffer.from('updated\n');
    storeProposedContent(app, updated, contentOptions());
    storeProposedContent(app, original, contentOptions());
    const operationId = seedOperation('recovery_required');
    writeFileSync(join(workspaceRoot, 'file.txt'), updated);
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
    completeRow(
      operationId,
      'file.txt',
      sha256(updated),
      sha256(original),
      sha256(original),
      0o755,
    );

    const result = rollbackOperation(app, operationId, {
      backend: new EnforcingBackend(),
      contentOptions: contentOptions(),
    });
    expect(result.paths).toEqual([{ relPath: 'file.txt', rollbackState: 'restored' }]);
    expect(readFileSync(join(workspaceRoot, 'file.txt'))).toEqual(original);
    const mode = lstatSync(join(workspaceRoot, 'file.txt')).mode & 0o7777;
    if (modeSignalIsPlatformExact()) {
      expect(mode).toBe(0o755);
    } else {
      // Windows stores only the writable signal; the journaled mode was applied.
      expect(mode & 0o222).not.toBe(0);
    }
  });

  it('delete rollback recreation uses the journaled preimage mode', () => {
    const original = Buffer.from('original\n');
    storeProposedContent(app, original, contentOptions());
    const operationId = seedOperation('recovery_required');
    seedPath(operationId, 'gone.txt');
    recordApplyPlan(app, operationId, [
      {
        relPath: 'gone.txt',
        operationType: 'delete',
        orderIndex: 0,
        expectedPostimageDigest: sha256('absent-marker'),
      },
    ]);
    completeRow(operationId, 'gone.txt', null, sha256(original), sha256(original), 0o755);

    const result = rollbackOperation(app, operationId, {
      backend: new EnforcingBackend(),
      contentOptions: contentOptions(),
    });
    expect(result.paths).toEqual([{ relPath: 'gone.txt', rollbackState: 'restored' }]);
    expect(readFileSync(join(workspaceRoot, 'gone.txt'))).toEqual(original);
    const mode = lstatSync(join(workspaceRoot, 'gone.txt')).mode & 0o7777;
    if (modeSignalIsPlatformExact()) {
      expect(mode).toBe(0o755);
    } else {
      expect(mode & 0o222).not.toBe(0);
    }
  });

  // ── Round-13 F1 (review 4e8e7566): the boundary expectation carries the
  //    VALIDATED digest, so an in-place rewrite at the boundary fails closed
  //    instead of overwriting/deleting unapproved bytes ──────────────────────

  it('edit fails closed when the target is rewritten in place at the boundary (round-13 race)', () => {
    const original = Buffer.from('original\n');
    const updated = Buffer.from('updated\n');
    storeProposedContent(app, updated, contentOptions());
    const operationId = seedOperation();
    writeFileSync(join(workspaceRoot, 'file.txt'), original);
    const st = lstatSync(join(workspaceRoot, 'file.txt'));
    seedPath(
      operationId,
      'file.txt',
      JSON.stringify({
        kind: 'file',
        digest: sha256(original),
        size: original.length,
        nlink: st.nlink,
        mode: st.mode,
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
    const backend = new RacingBackend();
    // The boundary rewrite diverges from the validated snapshot; the operation
    // must fail closed and NOT commit the approved content over the race.
    expect(() =>
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() }),
    ).toThrow();
    expect(readFileSync(join(workspaceRoot, 'file.txt')).toString()).not.toBe('updated\n');
  });

  it('delete fails closed when the target is rewritten in place at the boundary (round-13 race)', () => {
    const original = Buffer.from('original\n');
    const operationId = seedOperation();
    writeFileSync(join(workspaceRoot, 'doomed.txt'), original);
    const st = lstatSync(join(workspaceRoot, 'doomed.txt'));
    seedPath(
      operationId,
      'doomed.txt',
      JSON.stringify({
        kind: 'file',
        digest: sha256(original),
        size: original.length,
        nlink: st.nlink,
        mode: st.mode,
        executable: false,
      }),
    );
    recordApplyPlan(app, operationId, [
      {
        relPath: 'doomed.txt',
        operationType: 'delete',
        orderIndex: 0,
        expectedPostimageDigest: sha256('absent-marker'),
      },
    ]);
    const backend = new RacingBackend();
    expect(() =>
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() }),
    ).toThrow();
    // The delete must NOT have completed: the (raced) target is still present.
    expect(existsSync(join(workspaceRoot, 'doomed.txt'))).toBe(true);
  });

  it('move fails closed when the source is rewritten in place at the boundary (round-13 race)', () => {
    const expected = Buffer.from('moved\n');
    storeProposedContent(app, expected, contentOptions());
    const operationId = seedOperation();
    writeFileSync(join(workspaceRoot, 'src.txt'), expected);
    seedPath(operationId, 'dst.txt', JSON.stringify({ kind: 'absent' }));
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
    const backend = new RacingBackend();
    expect(() =>
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() }),
    ).toThrow();
    // The move must NOT have completed: source still present, dest absent.
    expect(existsSync(join(workspaceRoot, 'src.txt'))).toBe(true);
    expect(existsSync(join(workspaceRoot, 'dst.txt'))).toBe(false);
  });

  // ── Round-13 F2 (review 4e8e7566): the accepted F6-1 identity contract is
  //    digest+size; mode/nlink/executable are optional and only enforced when
  //    the approved base carries them ────────────────────────────────────────

  it('edit accepts the minimal F6-1 identity (digest+size) and applies (round-13 contract)', () => {
    const original = Buffer.from('original\n');
    const updated = Buffer.from('updated\n');
    storeProposedContent(app, updated, contentOptions());
    const operationId = seedOperation();
    writeFileSync(join(workspaceRoot, 'file.txt'), original);
    // The F6-1 preflight accepts a file base with digest+size alone; apply-intent
    // persists it unchanged, so F6-2 must accept it (not reject as malformed).
    seedPath(
      operationId,
      'file.txt',
      JSON.stringify({ kind: 'file', digest: sha256(original), size: original.length }),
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
    const backend = new EnforcingBackend();
    expect(() =>
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() }),
    ).not.toThrow();
    expect(readFileSync(join(workspaceRoot, 'file.txt'))).toEqual(updated);
  });

  it('delete accepts the minimal F6-1 identity (digest+size) and removes (round-13 contract)', () => {
    const original = Buffer.from('original\n');
    const operationId = seedOperation();
    writeFileSync(join(workspaceRoot, 'doomed.txt'), original);
    seedPath(
      operationId,
      'doomed.txt',
      JSON.stringify({ kind: 'file', digest: sha256(original), size: original.length }),
    );
    recordApplyPlan(app, operationId, [
      {
        relPath: 'doomed.txt',
        operationType: 'delete',
        orderIndex: 0,
        expectedPostimageDigest: sha256('absent-marker'),
      },
    ]);
    const backend = new EnforcingBackend();
    expect(() =>
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() }),
    ).not.toThrow();
    expect(existsSync(join(workspaceRoot, 'doomed.txt'))).toBe(false);
  });

  it('move accepts the minimal F6-1 destination identity (digest+size) (round-13 contract)', () => {
    const expected = Buffer.from('moved\n');
    const destOriginal = Buffer.from('old dest\n');
    storeProposedContent(app, expected, contentOptions());
    const operationId = seedOperation();
    writeFileSync(join(workspaceRoot, 'src.txt'), expected);
    writeFileSync(join(workspaceRoot, 'dst.txt'), destOriginal);
    seedPath(
      operationId,
      'dst.txt',
      JSON.stringify({ kind: 'file', digest: sha256(destOriginal), size: destOriginal.length }),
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
    const backend = new EnforcingBackend();
    expect(() =>
      applyOperation(app, operationId, { backend, contentOptions: contentOptions() }),
    ).not.toThrow();
    expect(readFileSync(join(workspaceRoot, 'dst.txt'))).toEqual(expected);
    expect(existsSync(join(workspaceRoot, 'src.txt'))).toBe(false);
  });
});
