/**
 * F6-4 — Startup reconciliation and process ownership.
 *
 * Pins (docs/first-deliverable-pack/f6-development-plan.md F6-4; ADR 0014):
 * - CONSERVATIVE startup classification: each path of every in-flight
 *   operation is classified confirmed-preimage / confirmed-postimage /
 *   uncertain against the LIVE file state; a known file state alone does
 *   NOT establish completion of a multi-file operation.
 * - PROCESS OWNERSHIP: the recorded child is classified absent /
 *   live-owned / live-unowned-reused-pid / unknown. Ownership is proven
 *   ONLY by the in-memory handle registry; a live PID without a handle is
 *   NEVER owned and is NEVER terminated (PID reuse would kill an innocent
 *   process).
 * - CRASH-BOUNDARY fault matrix: kill before launch, after ownership
 *   recording, before/after each file mutation, before/after each
 *   checkpoint, during rollback, during startup reconciliation — each
 *   state is classified conservatively.
 * - IDEMPOTENCY: repeated restarts yield the SAME classification and
 *   never duplicate a file/model/command/external effect.
 * - PRESERVATION: uncertain work PAUSES (keeps reservation + evidence +
 *   pending approval); safe work is marked resumable exactly once; held
 *   reservations and pending approvals survive reconciliation untouched.
 *
 * Tests drive REAL temporary filesystems (the crash leaves real file
 * state) and REAL benign child processes for the ownership proofs; the
 * journal is the real migrations stack. Process liveness for the pure
 * classification logic is injected (deterministic); the real signal-0
 * probe is exercised against the live PID and a reaped child.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

import { plantSymlink } from '../fixtures/f6-workspace.js';
import type { AppDatabase } from '../../src/server/db/database.js';
import { openDatabase } from '../../src/server/db/database.js';
import {
  getActiveCommandApproval,
  listIncompleteRevisionCommands,
  freezePlanRevision,
  recordDecision,
  savePlanRevision,
} from '../../src/server/runs/store.js';
import { executeApprovedCommand, type CommandGateContext } from '../../src/server/commands/gate.js';
import { createPathGuard } from '../../src/server/workspace/path-guard.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import {
  classifyKillError,
  classifyPath,
  classifyProcessOwnership,
  parseChildIdentity,
  probeProcessOwnership,
  readLiveIdentity,
  reconcileStartupOperations,
  type OperationReconciliation,
  type OwnershipLiveness,
  type StartupReconciliationDeps,
} from '../../src/server/workspace/reconciliation.js';
import type {
  OperationPlanRecord,
  OperationPathState,
} from '../../src/server/workspace/operations.js';
import type { FileIdentity } from '../../src/server/workspace/snapshot.js';
import {
  clearOwnershipRegistry,
  getOwnership,
  registerOwnership,
  terminateCommand,
} from '../../src/server/commands/process.js';
import {
  blocksConflictingWork,
  hasUnresolvedEvidence,
} from '../../src/server/workspace/conflicts.js';
import { listHeldReservations } from '../../src/server/workspace/reservations.js';

function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Build a full OperationPlanRecord with sane defaults for classifyPath tests. */
function mkPlan(overrides: Partial<OperationPlanRecord> = {}): OperationPlanRecord {
  return {
    id: overrides.id ?? 1,
    operationId: overrides.operationId ?? 'op-1',
    relPath: overrides.relPath ?? 'target.txt',
    beforeIdentity: overrides.beforeIdentity ?? null,
    afterIdentity: overrides.afterIdentity ?? null,
    state: overrides.state ?? 'pending',
    operationType: overrides.operationType ?? 'edit',
    orderIndex: overrides.orderIndex ?? 0,
    expectedPostimageDigest: overrides.expectedPostimageDigest ?? null,
    expectedMode: overrides.expectedMode ?? null,
    sourceRelPath: overrides.sourceRelPath ?? null,
    preimageDigest: overrides.preimageDigest ?? null,
    preimageContentRef: overrides.preimageContentRef ?? null,
    appliedDigest: overrides.appliedDigest ?? null,
    appliedMode: overrides.appliedMode ?? null,
    appliedAt: overrides.appliedAt ?? null,
    appliedIdentity: overrides.appliedIdentity ?? null,
    preimageMode: overrides.preimageMode ?? null,
  };
}

const fileIdentity = (content: string): FileIdentity => ({
  kind: 'file',
  digest: sha256(content),
  size: Buffer.byteLength(content),
});
const absentIdentity = (): FileIdentity => ({ kind: 'absent' });

const same = 'IDENTICAL';

describe('F6-4 startup reconciliation and process ownership', () => {
  let app: AppDatabase;
  let sandboxRoot: string;
  let workspaceRoot: string;
  let projectId: number;
  const spawned: ChildProcess[] = [];

  /** Spawn a benign long-lived child (ownership / never-kill proofs). */
  function spawnBenign(): ChildProcess {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
    });
    spawned.push(child);
    return child;
  }

  function writeWorkspace(relPath: string, content: string): void {
    const abs = join(workspaceRoot, relPath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  const identityJson = (content: string): string =>
    JSON.stringify({ kind: 'file', digest: sha256(content), size: Buffer.byteLength(content) });
  const absentJson = (): string => JSON.stringify({ kind: 'absent' });

  function seedOperation(status = 'intent', ownerEvidence: string | null = null): string {
    const id = randomUUID();
    app
      .prepare(
        `INSERT INTO operations (id, kind, run_id, project_id, status, intent_at, owner_evidence)
         VALUES (?, 'file_apply', 1, ?, ?, '2026-01-01T00:00:00.000Z', ?)`,
      )
      .run(id, projectId, status, ownerEvidence);
    return id;
  }
  function seedPath(
    opId: string,
    relPath: string,
    before: string | null,
    after: string | null,
    state: OperationPathState = 'pending',
  ): void {
    app
      .prepare(
        `INSERT INTO operation_paths (operation_id, rel_path, before_identity, after_identity, state)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(opId, relPath, before, after, state);
  }
  function seedDigests(
    opId: string,
    relPath: string,
    d: { preimage?: string; expectedPost?: string; applied?: string },
  ): void {
    app
      .prepare(
        `UPDATE operation_paths
            SET preimage_digest = ?, expected_postimage_digest = ?, applied_digest = ?
          WHERE operation_id = ? AND rel_path = ?`,
      )
      .run(d.preimage ?? null, d.expectedPost ?? null, d.applied ?? null, opId, relPath);
  }
  function childEvidence(pid: number): string {
    return JSON.stringify({
      kind: 'service_instance',
      serviceInstance: 'svc-1',
      launchToken: 'tok-1',
      serverPid: process.pid,
      child: {
        pid,
        serviceInstance: 'svc-1',
        launchToken: 'tok-1',
        verifiedAt: '2026-01-01T00:00:00.000Z',
      },
    });
  }
  function seedReservation(opId: string): void {
    app
      .prepare(
        `INSERT INTO reservations (project_id, run_id, root_path, state, acquired_at)
         VALUES (?, 1, ?, 'held', '2026-01-01T00:00:00.000Z')`,
      )
      .run(projectId, workspaceRoot);
    void opId;
  }
  function seedPendingApproval(): void {
    app
      .prepare(
        `INSERT INTO command_approvals (run_id, command_id, status, display_json, requested_at)
         VALUES (1, ?, 'pending', '{}', '2026-01-01T00:00:00.000Z')`,
      )
      .run(`cmd-${randomUUID()}`);
  }
  function reconcile(
    deps?: StartupReconciliationDeps,
  ): ReturnType<typeof reconcileStartupOperations> {
    return reconcileStartupOperations(app, deps);
  }
  function classificationOf(
    result: ReturnType<typeof reconcile>,
    opId: string,
  ): OperationReconciliation {
    const op = result.operations.find((o) => o.operationId === opId);
    if (op === undefined) {
      throw new Error(`operation ${opId} not reconciled`);
    }
    return op;
  }

  beforeEach(() => {
    app = openDatabase({ path: ':memory:' });
    runMigrations(app, allMigrations);
    // Engine-style seeding: foreign keys off so run_id = 1 needs no runs row.
    app.exec('PRAGMA foreign_keys = OFF');
    sandboxRoot = realpathSync(mkdtempSync(join(tmpdir(), 'f6-4-recon-')));
    workspaceRoot = join(sandboxRoot, 'workspace');
    mkdirSync(workspaceRoot, { recursive: true });
    app
      .prepare(
        `INSERT INTO projects (alias, root_path, git_detected, registered_at, revision)
         VALUES ('test-project', ?, 0, '2026-01-01T00:00:00.000Z', 1)`,
      )
      .run(workspaceRoot);
    projectId = (app.prepare('SELECT last_insert_rowid() AS id').get() as { id: number }).id;
  });

  afterEach(async () => {
    clearOwnershipRegistry();
    for (const child of spawned) {
      try {
        child.kill('SIGKILL');
      } catch {
        // already gone
      }
    }
    spawned.length = 0;
    app.close();
    // Windows can report EPERM while an orphaned child still releases
    // its cwd / file handles after SIGKILL; retry briefly before failing.
    let lastError: unknown;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      try {
        rmSync(sandboxRoot, { recursive: true, force: true });
        lastError = undefined;
        break;
      } catch (err) {
        lastError = err;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }
    if (lastError !== undefined) {
      throw lastError;
    }
  });

  // -------------------------------------------------------------------------
  // classifyPath — pure per-path classification against live state
  // -------------------------------------------------------------------------
  describe('classifyPath', () => {
    const pre = 'PREIMAGE';
    const post = 'POSTIMAGE';

    it('confirms postimage when the live digest matches the recorded postimage', () => {
      const plan = mkPlan({
        beforeIdentity: identityJson(pre),
        afterIdentity: identityJson(post),
        expectedPostimageDigest: sha256(post),
      });
      const r = classifyPath(plan, fileIdentity(post));
      expect(r.classification).toBe('confirmed-postimage');
    });

    it('confirms preimage when the live digest matches the recorded preimage', () => {
      const plan = mkPlan({
        beforeIdentity: identityJson(pre),
        afterIdentity: identityJson(post),
        expectedPostimageDigest: sha256(post),
      });
      const r = classifyPath(plan, fileIdentity(pre));
      expect(r.classification).toBe('confirmed-preimage');
    });

    it('is uncertain when the live digest matches neither image (divergent)', () => {
      const plan = mkPlan({
        beforeIdentity: identityJson(pre),
        afterIdentity: identityJson(post),
        expectedPostimageDigest: sha256(post),
      });
      const r = classifyPath(plan, fileIdentity('DIVERGENT'));
      expect(r.classification).toBe('uncertain');
      expect(r.evidence).toContain('neither');
    });

    it('prefers the observed checkpoint digests over the intended identities', () => {
      // preimage_digest / applied_digest are the OBSERVED facts; a divergent
      // intended after_identity must not override the observed applied digest.
      const plan = mkPlan({
        beforeIdentity: identityJson(pre),
        afterIdentity: identityJson(post),
        preimageDigest: sha256(pre),
        appliedDigest: sha256(post),
      });
      expect(classifyPath(plan, fileIdentity(post)).classification).toBe('confirmed-postimage');
      expect(classifyPath(plan, fileIdentity(pre)).classification).toBe('confirmed-preimage');
    });

    it('confirms postimage for an absent path whose recorded postimage is absent (delete applied)', () => {
      const plan = mkPlan({
        beforeIdentity: identityJson(pre),
        afterIdentity: absentJson(),
        operationType: 'delete',
      });
      const r = classifyPath(plan, absentIdentity());
      expect(r.classification).toBe('confirmed-postimage');
    });

    it('confirms preimage for an absent path whose recorded preimage is absent (never created)', () => {
      const plan = mkPlan({
        beforeIdentity: absentJson(),
        afterIdentity: identityJson(post),
        operationType: 'create',
      });
      const r = classifyPath(plan, absentIdentity());
      expect(r.classification).toBe('confirmed-preimage');
    });

    it('is uncertain for an absent path with no absent marker (unexpected deletion)', () => {
      const plan = mkPlan({
        beforeIdentity: identityJson(pre),
        afterIdentity: identityJson(post),
      });
      const r = classifyPath(plan, absentIdentity());
      expect(r.classification).toBe('uncertain');
      expect(r.evidence).toContain('unexpected deletion');
    });

    it('is uncertain when no pre/post evidence is recorded', () => {
      const plan = mkPlan({ beforeIdentity: null, afterIdentity: null });
      const r = classifyPath(plan, fileIdentity(pre));
      expect(r.classification).toBe('uncertain');
      expect(r.evidence).toContain('no pre/post image evidence');
    });

    it('is uncertain for a non-file current state with no digest', () => {
      const plan = mkPlan({ beforeIdentity: identityJson(pre), afterIdentity: identityJson(post) });
      const r = classifyPath(plan, { kind: 'directory' });
      expect(r.classification).toBe('uncertain');
    });

    it('treats a no-op (preimage digest equals postimage digest) as safe preimage', () => {
      const plan = mkPlan({
        beforeIdentity: identityJson(same),
        afterIdentity: identityJson(same),
        expectedPostimageDigest: sha256(same),
      });
      const r = classifyPath(plan, fileIdentity(same));
      expect(r.classification).toBe('confirmed-preimage');
      expect(r.evidence).toContain('no-op');
    });

    it('is uncertain for a malformed identity document', () => {
      const plan = mkPlan({ beforeIdentity: '{not json', afterIdentity: null });
      const r = classifyPath(plan, fileIdentity(pre));
      expect(r.classification).toBe('uncertain');
    });

    it('ignores a kindless / non-object identity document and classifies from the valid one', () => {
      // A JSON string, an array, and a kindless object all parse to NO
      // evidence; the valid after_identity still carries the classification.
      const planStr = mkPlan({
        beforeIdentity: '"just-a-string"',
        afterIdentity: identityJson(post),
      });
      expect(classifyPath(planStr, fileIdentity(post)).classification).toBe('confirmed-postimage');
      const planArr = mkPlan({ beforeIdentity: '[]', afterIdentity: identityJson(post) });
      expect(classifyPath(planArr, fileIdentity(post)).classification).toBe('confirmed-postimage');
      const planNoKind = mkPlan({
        beforeIdentity: '{"digest":"abc"}',
        afterIdentity: identityJson(post),
        expectedPostimageDigest: sha256(post),
      });
      expect(classifyPath(planNoKind, fileIdentity(post)).classification).toBe(
        'confirmed-postimage',
      );
    });

    it('is uncertain when every identity document is malformed', () => {
      const plan = mkPlan({ beforeIdentity: '"str"', afterIdentity: '[]' });
      expect(classifyPath(plan, fileIdentity(pre)).classification).toBe('uncertain');
    });
  });

  // -------------------------------------------------------------------------
  // classifyKillError + probeProcessOwnership — the real liveness probe
  // -------------------------------------------------------------------------
  describe('process liveness probe', () => {
    it('classifyKillError maps ESRCH to absent', () => {
      expect(classifyKillError(Object.assign(new Error('x'), { code: 'ESRCH' }))).toBe('absent');
    });
    it('classifyKillError maps EPERM to alive-no-permission', () => {
      expect(classifyKillError(Object.assign(new Error('x'), { code: 'EPERM' }))).toBe(
        'alive-no-permission',
      );
    });
    it('classifyKillError maps any other failure to indeterminate', () => {
      expect(classifyKillError(Object.assign(new Error('x'), { code: 'EACCES' }))).toBe(
        'indeterminate',
      );
      expect(classifyKillError(new Error('no code'))).toBe('indeterminate');
      expect(classifyKillError(null)).toBe('indeterminate');
    });

    it('probeProcessOwnership reports the live PID as alive-signallable', () => {
      expect(probeProcessOwnership(process.pid)).toBe('alive-signallable');
    });

    it('probeProcessOwnership reports a reaped child as absent (ESRCH)', async () => {
      const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
      spawned.push(child);
      const pid = child.pid as number;
      await new Promise((resolve) => child.once('exit', resolve));
      // After Node reaps the child the PID is freed; signal-0 yields ESRCH.
      // (A reuse of the exact PID within this window is not asserted away —
      // the conservative classifier treats any live result as unowned.)
      const liveness = probeProcessOwnership(pid);
      expect(['absent', 'alive-signallable']).toContain(liveness);
      if (liveness === 'absent') {
        expect(child.exitCode).toBe(0);
      }
    });
  });

  // -------------------------------------------------------------------------
  // parseChildIdentity — durable owner_evidence parsing
  // -------------------------------------------------------------------------
  describe('parseChildIdentity', () => {
    it('returns null for missing or malformed evidence', () => {
      expect(parseChildIdentity(null)).toBeNull();
      expect(parseChildIdentity('')).toBeNull();
      expect(parseChildIdentity('not json')).toBeNull();
      expect(parseChildIdentity('[]')).toBeNull();
      expect(parseChildIdentity('{}')).toBeNull();
      expect(parseChildIdentity(JSON.stringify({ child: {} }))).toBeNull();
      expect(parseChildIdentity(JSON.stringify({ child: { pid: 'x' } }))).toBeNull();
      expect(parseChildIdentity(JSON.stringify({ child: { pid: 0 } }))).toBeNull();
    });

    it('extracts the child identity from a launch record', () => {
      const parsed = parseChildIdentity(childEvidence(4321));
      expect(parsed).not.toBeNull();
      expect(parsed?.pid).toBe(4321);
      expect(parsed?.serviceInstance).toBe('svc-1');
      expect(parsed?.launchToken).toBe('tok-1');
    });
  });

  // -------------------------------------------------------------------------
  // classifyProcessOwnership — injected liveness (deterministic)
  // -------------------------------------------------------------------------
  describe('classifyProcessOwnership (injected liveness)', () => {
    const probe = (liveness: OwnershipLiveness) => (): OwnershipLiveness => liveness;

    it('is unknown for a non-started operation', () => {
      const opId = seedOperation('intent', childEvidence(4242));
      expect(classifyProcessOwnership(app, opId, { probeOwnership: probe('absent') })).toBe(
        'unknown',
      );
    });

    it('is unknown when the owner evidence is missing or malformed', () => {
      const noEvidence = seedOperation('started', null);
      const badEvidence = seedOperation('started', '{broken');
      expect(classifyProcessOwnership(app, noEvidence)).toBe('unknown');
      expect(classifyProcessOwnership(app, badEvidence)).toBe('unknown');
    });

    it('is absent when no handle and the recorded PID is gone', () => {
      const opId = seedOperation('started', childEvidence(4242));
      expect(classifyProcessOwnership(app, opId, { probeOwnership: probe('absent') })).toBe(
        'absent',
      );
    });

    it('is live-unowned-reused-pid when no handle and the PID is alive (never terminate by raw PID)', () => {
      const opId = seedOperation('started', childEvidence(4242));
      expect(
        classifyProcessOwnership(app, opId, { probeOwnership: probe('alive-signallable') }),
      ).toBe('live-unowned-reused-pid');
      expect(
        classifyProcessOwnership(app, opId, { probeOwnership: probe('alive-no-permission') }),
      ).toBe('live-unowned-reused-pid');
    });

    it('is unknown when no handle and liveness is indeterminate', () => {
      const opId = seedOperation('started', childEvidence(4242));
      expect(classifyProcessOwnership(app, opId, { probeOwnership: probe('indeterminate') })).toBe(
        'unknown',
      );
    });

    it('is live-owned when a held handle matches the recorded PID', () => {
      const child = spawnBenign();
      const opId = seedOperation('started', childEvidence(child.pid as number));
      registerOwnership(opId, child, 'svc-1', '2026-01-01T00:00:00.000Z');
      // The handle is the ownership proof; liveness probe is irrelevant.
      expect(classifyProcessOwnership(app, opId, { probeOwnership: probe('absent') })).toBe(
        'live-owned',
      );
      expect(getOwnership(opId)?.pid).toBe(child.pid);
    });

    it('is unknown when a held handle PID contradicts the recorded evidence', () => {
      const child = spawnBenign();
      const opId = seedOperation('started', childEvidence(999999));
      registerOwnership(opId, child, 'svc-1', '2026-01-01T00:00:00.000Z');
      expect(classifyProcessOwnership(app, opId)).toBe('unknown');
    });
  });

  // -------------------------------------------------------------------------
  // reconcileStartupOperations — classification per crash state
  // -------------------------------------------------------------------------
  describe('reconcileStartupOperations classification', () => {
    it('classifies an intent-only operation (no paths) as intent-only and resumable', () => {
      const opId = seedOperation('intent');
      const result = reconcile();
      const op = classificationOf(result, opId);
      expect(op.classification).toBe('intent-only');
      expect(result.resumableOperationIds).toContain(opId);
      expect(result.pausedOperationIds).not.toContain(opId);
    });

    it('classifies a started operation with all paths at preimage as preimage-verified (resumable)', () => {
      writeWorkspace('a.txt', 'PRE');
      const opId = seedOperation('started');
      seedPath(opId, 'a.txt', identityJson('PRE'), identityJson('POST'));
      seedDigests(opId, 'a.txt', { preimage: sha256('PRE'), expectedPost: sha256('POST') });
      const result = reconcile();
      const op = classificationOf(result, opId);
      expect(op.classification).toBe('preimage-verified');
      expect(op.paths[0]?.classification).toBe('confirmed-preimage');
      expect(result.resumableOperationIds).toContain(opId);
    });

    it('classifies a started operation with all paths at postimage as postimage-verified (not auto-completed)', () => {
      writeWorkspace('a.txt', 'POST');
      const opId = seedOperation('started');
      seedPath(opId, 'a.txt', identityJson('PRE'), identityJson('POST'), 'completed');
      seedDigests(opId, 'a.txt', { preimage: sha256('PRE'), expectedPost: sha256('POST') });
      const result = reconcile();
      const op = classificationOf(result, opId);
      expect(op.classification).toBe('postimage-verified');
      expect(op.paths[0]?.classification).toBe('confirmed-postimage');
      // Neither auto-resumed nor auto-completed: operation status unchanged.
      expect(result.resumableOperationIds).not.toContain(opId);
      expect(result.pausedOperationIds).not.toContain(opId);
      const row = app.prepare('SELECT status FROM operations WHERE id = ?').get(opId) as {
        status: string;
      };
      expect(row.status).toBe('started');
    });

    it('PAUSES a partial-application operation (mixed preimage/postimage paths)', () => {
      writeWorkspace('a.txt', 'PRE');
      writeWorkspace('b.txt', 'POST2');
      const opId = seedOperation('started');
      seedPath(opId, 'a.txt', identityJson('PRE'), identityJson('POST'));
      seedDigests(opId, 'a.txt', { preimage: sha256('PRE'), expectedPost: sha256('POST') });
      seedPath(opId, 'b.txt', identityJson('PRE2'), identityJson('POST2'), 'completed');
      seedDigests(opId, 'b.txt', { preimage: sha256('PRE2'), expectedPost: sha256('POST2') });
      const result = reconcile();
      const op = classificationOf(result, opId);
      expect(op.classification).toBe('partial-application');
      expect(result.pausedOperationIds).toContain(opId);
      expect(op.safeNextSteps.join(' ')).toContain('PAUSE');
    });

    it('PAUSES an uncertain operation (divergent live state)', () => {
      writeWorkspace('a.txt', 'DIVERGENT');
      const opId = seedOperation('started');
      seedPath(opId, 'a.txt', identityJson('PRE'), identityJson('POST'));
      seedDigests(opId, 'a.txt', { preimage: sha256('PRE'), expectedPost: sha256('POST') });
      const result = reconcile();
      const op = classificationOf(result, opId);
      expect(op.classification).toBe('uncertain');
      expect(result.pausedOperationIds).toContain(opId);
    });

    it('PAUSES a started operation with no recorded paths (unverifiable)', () => {
      const opId = seedOperation('started');
      const result = reconcile();
      const op = classificationOf(result, opId);
      expect(op.classification).toBe('unverifiable');
      expect(result.pausedOperationIds).toContain(opId);
    });

    it('records the classification durably in operations.reconciliation_status', () => {
      writeWorkspace('a.txt', 'DIVERGENT');
      const opId = seedOperation('started');
      seedPath(opId, 'a.txt', identityJson('PRE'), identityJson('POST'));
      seedDigests(opId, 'a.txt', { preimage: sha256('PRE'), expectedPost: sha256('POST') });
      reconcile();
      const row = app
        .prepare('SELECT reconciliation_status FROM operations WHERE id = ?')
        .get(opId) as { reconciliation_status: string };
      expect(row.reconciliation_status).toBe('uncertain');
    });

    it('leaves terminal operations (completed/failed/reconciled) untouched', () => {
      const opId = seedOperation('completed');
      const result = reconcile();
      expect(result.operations.find((o) => o.operationId === opId)).toBeUndefined();
      const row = app
        .prepare('SELECT reconciliation_status FROM operations WHERE id = ?')
        .get(opId) as { reconciliation_status: string | null };
      expect(row.reconciliation_status).toBeNull();
    });

    it('reports held reservations and pending approvals without altering them', () => {
      seedReservation('op');
      seedPendingApproval();
      const opId = seedOperation('started');
      seedPath(opId, 'a.txt', identityJson('PRE'), identityJson('POST'));
      seedDigests(opId, 'a.txt', { preimage: sha256('PRE'), expectedPost: sha256('POST') });
      const before = listHeldReservations(app).length;
      const result = reconcile();
      expect(result.heldReservations).toBe(before);
      expect(result.pendingApprovals).toBe(1);
      // Preservation: hold still held, approval still pending.
      expect(listHeldReservations(app).length).toBe(before);
      const pending = app
        .prepare(`SELECT COUNT(*) AS c FROM command_approvals WHERE status = 'pending'`)
        .get() as { c: number };
      expect(Number(pending.c)).toBe(1);
    });
  });

  // -------------------------------------------------------------------------
  // Idempotency + no duplicate effect (the core F6-4 guarantee)
  // -------------------------------------------------------------------------
  describe('idempotency and no duplicate effect', () => {
    it('repeated restarts yield the SAME classification and stable evidence', () => {
      writeWorkspace('a.txt', 'DIVERGENT');
      const opId = seedOperation('started');
      seedPath(opId, 'a.txt', identityJson('PRE'), identityJson('POST'));
      seedDigests(opId, 'a.txt', { preimage: sha256('PRE'), expectedPost: sha256('POST') });

      const first = reconcile();
      const statusAfterFirst = app
        .prepare('SELECT reconciliation_status FROM operations WHERE id = ?')
        .get(opId) as { reconciliation_status: string };

      const second = reconcile();
      const third = reconcile();
      const statusAfterThird = app
        .prepare('SELECT reconciliation_status FROM operations WHERE id = ?')
        .get(opId) as { reconciliation_status: string };

      expect(second.reconciledCount).toBe(first.reconciledCount);
      expect(third.reconciledCount).toBe(first.reconciledCount);
      expect(classificationOf(third, opId).classification).toBe('uncertain');
      expect(statusAfterThird.reconciliation_status).toBe(statusAfterFirst.reconciliation_status);
    });

    it('never mutates files, operation status, path states, or releases holds', () => {
      writeWorkspace('a.txt', 'DIVERGENT');
      const opId = seedOperation('started');
      seedPath(opId, 'a.txt', identityJson('PRE'), identityJson('POST'));
      seedDigests(opId, 'a.txt', { preimage: sha256('PRE'), expectedPost: sha256('POST') });
      seedReservation(opId);

      const fileBefore = readFileSync(join(workspaceRoot, 'a.txt'), 'utf8');
      const holdsBefore = listHeldReservations(app).length;
      const pathStateBefore = (
        app.prepare('SELECT state FROM operation_paths WHERE operation_id = ?').get(opId) as {
          state: string;
        }
      ).state;

      reconcile();
      reconcile();

      expect(readFileSync(join(workspaceRoot, 'a.txt'), 'utf8')).toBe(fileBefore);
      expect(listHeldReservations(app).length).toBe(holdsBefore);
      const pathStateAfter = (
        app.prepare('SELECT state FROM operation_paths WHERE operation_id = ?').get(opId) as {
          state: string;
        }
      ).state;
      expect(pathStateAfter).toBe(pathStateBefore);
      const statusRow = app.prepare('SELECT status FROM operations WHERE id = ?').get(opId) as {
        status: string;
      };
      expect(statusRow.status).toBe('started');
    });

    it('does not create duplicate operations or duplicate path rows', () => {
      const opId = seedOperation('intent');
      seedPath(opId, 'a.txt', identityJson('PRE'), identityJson('POST'));
      const countBefore = (
        app.prepare('SELECT COUNT(*) AS c FROM operations').get() as { c: number }
      ).c;
      reconcile();
      reconcile();
      const countAfter = (
        app.prepare('SELECT COUNT(*) AS c FROM operations').get() as { c: number }
      ).c;
      expect(Number(countAfter)).toBe(Number(countBefore));
    });
  });

  // -------------------------------------------------------------------------
  // Process ownership at startup — never terminate an unowned/reused PID
  // -------------------------------------------------------------------------
  describe('process ownership at startup', () => {
    it('PAUSES a started operation whose child is a live orphan (no handle) and never kills it', () => {
      const child = spawnBenign();
      const pid = child.pid as number;
      const opId = seedOperation('started', childEvidence(pid));
      // No handle registered (simulates a restart: the in-memory registry is
      // empty, so the live PID is unowned — possibly reused).
      const result = reconcile();
      const op = classificationOf(result, opId);
      expect(op.processOwnership).toBe('live-unowned-reused-pid');
      expect(result.pausedOperationIds).toContain(opId);
      expect(op.safeNextSteps.join(' ')).toContain('Do NOT terminate');
      // The innocent/live process SURVIVES reconciliation (never killed).
      expect(child.killed).toBe(false);
      expect(child.exitCode).toBeNull();
      expect(getOwnership(opId)).toBeUndefined();
    });

    it('classifies a started operation whose recorded child is gone as absent', () => {
      const child = spawnBenign();
      const pid = child.pid as number;
      child.kill('SIGKILL');
      const opId = seedOperation('started', childEvidence(pid));
      // Inject a probe that reports the (now-dead) PID as absent.
      const result = reconcile({
        probeOwnership: (p) => (p === pid ? 'absent' : 'alive-signallable'),
      });
      const op = classificationOf(result, opId);
      expect(op.processOwnership).toBe('absent');
    });

    it('treats a live-owned child as the only safe-termination state (handle proof)', () => {
      const child = spawnBenign();
      const opId = seedOperation('started', childEvidence(child.pid as number));
      registerOwnership(opId, child, 'svc-1', '2026-01-01T00:00:00.000Z');
      const result = reconcile();
      const op = classificationOf(result, opId);
      expect(op.processOwnership).toBe('live-owned');
      expect(op.safeNextSteps.join(' ')).toContain('held handle');
      // Handle-based termination is the ONLY safe kill; it succeeds.
      expect(terminateCommand(opId)).toBe(true);
      expect(getOwnership(opId)).toBeUndefined();
    });
  });

  // -------------------------------------------------------------------------
  // Crash-boundary fault matrix
  // -------------------------------------------------------------------------
  describe('crash-boundary fault matrix', () => {
    it('kill BEFORE launch (intent, no effect): resumable, nothing applied', () => {
      const opId = seedOperation('intent');
      const result = reconcile();
      expect(classificationOf(result, opId).classification).toBe('intent-only');
      expect(result.resumableOperationIds).toContain(opId);
    });

    it('kill AFTER intent recorded but BEFORE ownership (started, preimage): resumable', () => {
      writeWorkspace('a.txt', 'PRE');
      const opId = seedOperation('started');
      seedPath(opId, 'a.txt', identityJson('PRE'), identityJson('POST'));
      seedDigests(opId, 'a.txt', { preimage: sha256('PRE'), expectedPost: sha256('POST') });
      const result = reconcile();
      expect(classificationOf(result, opId).classification).toBe('preimage-verified');
      expect(result.resumableOperationIds).toContain(opId);
    });

    it('kill AFTER ownership recording with a live child: ownership governs, never raw-PID kill', () => {
      const child = spawnBenign();
      const opId = seedOperation('started', childEvidence(child.pid as number));
      // No handle (restart) → live orphan → pause, survive.
      const result = reconcile();
      expect(classificationOf(result, opId).processOwnership).toBe('live-unowned-reused-pid');
      expect(result.pausedOperationIds).toContain(opId);
      expect(child.exitCode).toBeNull();
    });

    it('kill BEFORE the file mutation (postimage not written): preimage-verified', () => {
      writeWorkspace('a.txt', 'PRE');
      const opId = seedOperation('started');
      seedPath(opId, 'a.txt', identityJson('PRE'), identityJson('POST'));
      seedDigests(opId, 'a.txt', { preimage: sha256('PRE'), expectedPost: sha256('POST') });
      expect(classificationOf(reconcile(), opId).classification).toBe('preimage-verified');
    });

    it('kill AFTER the file mutation but BEFORE the checkpoint: postimage-verified (evidence from identity)', () => {
      writeWorkspace('a.txt', 'POST');
      const opId = seedOperation('started');
      // No checkpoint digests — only the intended identities (before/after).
      seedPath(opId, 'a.txt', identityJson('PRE'), identityJson('POST'));
      const op = classificationOf(reconcile(), opId);
      expect(op.classification).toBe('postimage-verified');
      expect(op.paths[0]?.classification).toBe('confirmed-postimage');
    });

    it('kill AFTER the checkpoint: postimage-verified (observed applied digest)', () => {
      writeWorkspace('a.txt', 'POST');
      const opId = seedOperation('started');
      seedPath(opId, 'a.txt', identityJson('PRE'), identityJson('POST'), 'completed');
      seedDigests(opId, 'a.txt', {
        preimage: sha256('PRE'),
        expectedPost: sha256('POST'),
        applied: sha256('POST'),
      });
      expect(classificationOf(reconcile(), opId).classification).toBe('postimage-verified');
    });

    it('kill DURING rollback (some paths restored, some not): PAUSE', () => {
      // a.txt rolled back to preimage, b.txt left at postimage → partial.
      writeWorkspace('a.txt', 'PRE');
      writeWorkspace('b.txt', 'POST2');
      const opId = seedOperation('started');
      seedPath(opId, 'a.txt', identityJson('PRE'), identityJson('POST'), 'restored');
      seedDigests(opId, 'a.txt', { preimage: sha256('PRE'), expectedPost: sha256('POST') });
      seedPath(opId, 'b.txt', identityJson('PRE2'), identityJson('POST2'), 'completed');
      seedDigests(opId, 'b.txt', { preimage: sha256('PRE2'), expectedPost: sha256('POST2') });
      const op = classificationOf(reconcile(), opId);
      expect(op.classification).toBe('partial-application');
      expect(op.safeNextSteps.join(' ')).toContain('PAUSE');
    });

    it('kill DURING startup reconciliation: a re-run completes idempotently', () => {
      writeWorkspace('a.txt', 'DIVERGENT');
      const opId = seedOperation('started');
      seedPath(opId, 'a.txt', identityJson('PRE'), identityJson('POST'));
      seedDigests(opId, 'a.txt', { preimage: sha256('PRE'), expectedPost: sha256('POST') });
      reconcile();
      // Simulate an interrupted first pass by re-running: the classification
      // is identical and the evidence is stable (no duplicate effect).
      const again = reconcile();
      expect(classificationOf(again, opId).classification).toBe('uncertain');
      const status = app
        .prepare('SELECT reconciliation_status FROM operations WHERE id = ?')
        .get(opId) as { reconciliation_status: string };
      expect(status.reconciliation_status).toBe('uncertain');
    });

    it('a multi-file operation with one uncertain path PAUSES even if other paths are verified', () => {
      writeWorkspace('ok.txt', 'POST_OK');
      writeWorkspace('bad.txt', 'DIVERGENT');
      const opId = seedOperation('started');
      seedPath(opId, 'ok.txt', identityJson('PRE_OK'), identityJson('POST_OK'), 'completed');
      seedDigests(opId, 'ok.txt', { preimage: sha256('PRE_OK'), expectedPost: sha256('POST_OK') });
      seedPath(opId, 'bad.txt', identityJson('PRE_BAD'), identityJson('POST_BAD'));
      seedDigests(opId, 'bad.txt', {
        preimage: sha256('PRE_BAD'),
        expectedPost: sha256('POST_BAD'),
      });
      const op = classificationOf(reconcile(), opId);
      // One uncertain path → the whole operation is uncertain (paused).
      expect(op.classification).toBe('uncertain');
      expect(op.paths.find((p) => p.relPath === 'ok.txt')?.classification).toBe(
        'confirmed-postimage',
      );
      expect(op.paths.find((p) => p.relPath === 'bad.txt')?.classification).toBe('uncertain');
    });
  });

  // -------------------------------------------------------------------------
  // Blocking predicate consistency (reconciliation records, does not replace)
  // -------------------------------------------------------------------------
  describe('blocking predicate consistency', () => {
    it('an uncertain operation keeps blocking conflicting work and unresolved evidence', () => {
      writeWorkspace('a.txt', 'DIVERGENT');
      const opId = seedOperation('started');
      seedPath(opId, 'a.txt', identityJson('PRE'), identityJson('POST'), 'uncertain');
      seedDigests(opId, 'a.txt', { preimage: sha256('PRE'), expectedPost: sha256('POST') });
      reconcile();
      expect(hasUnresolvedEvidence(app, opId)).toBe(true);
      expect(blocksConflictingWork(app, opId)).toBe(true);
    });

    it('a fully postimage operation with verified-released paths does not block', () => {
      writeWorkspace('a.txt', 'POST');
      const opId = seedOperation('started');
      seedPath(opId, 'a.txt', identityJson('PRE'), identityJson('POST'), 'completed');
      seedDigests(opId, 'a.txt', { preimage: sha256('PRE'), expectedPost: sha256('POST') });
      reconcile();
      expect(blocksConflictingWork(app, opId)).toBe(false);
    });

    it('a preimage-verified operation with a pending path still holds its claim', () => {
      writeWorkspace('a.txt', 'PRE');
      const opId = seedOperation('started');
      seedPath(opId, 'a.txt', identityJson('PRE'), identityJson('POST'), 'pending');
      seedDigests(opId, 'a.txt', { preimage: sha256('PRE'), expectedPost: sha256('POST') });
      reconcile();
      // pending is an active claim state → still blocks competing work.
      expect(blocksConflictingWork(app, opId)).toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  // readLiveIdentity — the default live-state reader
  // -------------------------------------------------------------------------
  // -------------------------------------------------------------------------
  // Real restart (the spec's "real restarts" requirement): a durable
  // file-backed store is closed and reopened on a fresh connection, proving
  // reconciliation works across an actual process/storage restart — not just
  // a re-run within one in-memory connection.
  // -------------------------------------------------------------------------
  describe('real restart (durable file-backed store reopen)', () => {
    it('reconciles durable state across an actual DB close/reopen, idempotently', () => {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), 'f6-4-restart-')));
      const wsRoot = join(dir, 'ws');
      mkdirSync(wsRoot, { recursive: true });
      const dbPath = join(dir, 'restart.db');
      const opId = randomUUID();
      try {
        // --- First server lifetime: seed durable in-flight state, then close.
        {
          const db1 = openDatabase({ path: dbPath });
          runMigrations(db1, allMigrations);
          db1.exec('PRAGMA foreign_keys = OFF');
          db1
            .prepare(
              `INSERT INTO projects (alias, root_path, git_detected, registered_at, revision)
               VALUES ('restart-project', ?, 0, '2026-01-01T00:00:00.000Z', 1)`,
            )
            .run(wsRoot);
          const pid1 = (db1.prepare('SELECT last_insert_rowid() AS id').get() as { id: number }).id;
          // The interrupted operation never mutated its target (live == preimage).
          writeFileSync(join(wsRoot, 'a.txt'), 'PRE');
          db1
            .prepare(
              `INSERT INTO operations (id, kind, run_id, project_id, status, intent_at)
               VALUES (?, 'file_apply', 1, ?, 'started', '2026-01-01T00:00:00.000Z')`,
            )
            .run(opId, pid1);
          db1
            .prepare(
              `INSERT INTO operation_paths (operation_id, rel_path, before_identity, after_identity, state, preimage_digest, expected_postimage_digest)
               VALUES (?, 'a.txt', ?, ?, 'pending', ?, ?)`,
            )
            .run(opId, identityJson('PRE'), identityJson('POST'), sha256('PRE'), sha256('POST'));
          db1
            .prepare(
              `INSERT INTO reservations (project_id, run_id, root_path, state, acquired_at, owner_pid)
               VALUES (?, 1, ?, 'held', '2026-01-01T00:00:00.000Z', ?)`,
            )
            .run(pid1, wsRoot, process.pid);
          db1
            .prepare(
              `INSERT INTO command_approvals (run_id, command_id, status, display_json, requested_at)
               VALUES (1, 'cmd-restart', 'pending', '{}', '2026-01-01T00:00:00.000Z')`,
            )
            .run();
          const first = reconcileStartupOperations(db1);
          expect(first.reconciledCount).toBe(1);
          expect(classificationOf(first, opId).classification).toBe('preimage-verified');
          db1.close();
        }

        // --- Second server lifetime: reopen the SAME durable file.
        const db2 = openDatabase({ path: dbPath });
        try {
          const after = reconcileStartupOperations(db2);
          const op = classificationOf(after, opId);
          // The durable classification survived the restart and is resumable.
          expect(op.classification).toBe('preimage-verified');
          expect(after.resumableOperationIds).toContain(opId);
          // Durable reservation + approval are still surfaced, unaltered.
          expect(after.heldReservations).toBe(1);
          expect(after.pendingApprovals).toBe(1);
          // Reconciliation did NOT mutate the file (no duplicate effect).
          expect(readFileSync(join(wsRoot, 'a.txt'), 'utf8')).toBe('PRE');
          // Idempotent across a second reconcile on the reopened store.
          const again = reconcileStartupOperations(db2);
          expect(classificationOf(again, opId).classification).toBe(op.classification);
          expect(again.heldReservations).toBe(1);
          expect(again.pendingApprovals).toBe(1);
        } finally {
          db2.close();
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 30_000);
  });

  describe('readLiveIdentity', () => {
    it('reads a regular file with its digest and size', () => {
      writeWorkspace('f.txt', 'hello');
      const id = readLiveIdentity(workspaceRoot, 'f.txt');
      expect(id.kind).toBe('file');
      expect(id.digest).toBe(sha256('hello'));
      expect(id.size).toBe(5);
    });

    it('reports an absent path', () => {
      const id = readLiveIdentity(workspaceRoot, 'nope.txt');
      expect(id.kind).toBe('absent');
    });

    it('refuses a directory (fail closed via the path guard)', () => {
      mkdirSync(join(workspaceRoot, 'dir'), { recursive: true });
      expect(() => readLiveIdentity(workspaceRoot, 'dir')).toThrow(/refused/);
    });

    it('refuses a symbolic link (never followed)', () => {
      writeWorkspace('real.txt', 'x');
      const linkPath = join(workspaceRoot, 'link.txt');
      const allowed = plantSymlink('real.txt', linkPath);
      if (!allowed) {
        return;
      }
      expect(() => readLiveIdentity(workspaceRoot, 'link.txt')).toThrow(/refused/);
    });

    it('a read failure during reconciliation is conservative uncertainty (not a crash)', () => {
      const opId = seedOperation('started');
      seedPath(opId, 'boom.txt', identityJson('PRE'), identityJson('POST'));
      seedDigests(opId, 'boom.txt', { preimage: sha256('PRE'), expectedPost: sha256('POST') });
      const result = reconcile({
        readCurrentIdentity: () => {
          throw new Error('injected read failure');
        },
      });
      const op = classificationOf(result, opId);
      expect(op.classification).toBe('uncertain');
      expect(op.paths[0]?.evidence).toContain('identity read failed');
    });

    it('an unresolvable project root yields conservative uncertainty', () => {
      const opId = seedOperation('started');
      seedPath(opId, 'a.txt', identityJson('PRE'), identityJson('POST'));
      seedDigests(opId, 'a.txt', { preimage: sha256('PRE'), expectedPost: sha256('POST') });
      const result = reconcile({ resolveProjectRoot: () => undefined });
      const op = classificationOf(result, opId);
      // No root → cannot read live state → uncertain (fail closed).
      expect(op.classification).toBe('uncertain');
    });
  });

  // -------------------------------------------------------------------------
  // Acceptance: safe work resumes once, uncertain work pauses, no duplicate
  // -------------------------------------------------------------------------
  describe('F6-4 acceptance', () => {
    it('safe (preimage) work is marked resumable exactly once and uncertain work pauses', () => {
      writeWorkspace('safe.txt', 'PRE');
      writeWorkspace('risky.txt', 'DIVERGENT');
      const safeOp = seedOperation('started');
      seedPath(safeOp, 'safe.txt', identityJson('PRE'), identityJson('POST'));
      seedDigests(safeOp, 'safe.txt', { preimage: sha256('PRE'), expectedPost: sha256('POST') });
      const riskyOp = seedOperation('started');
      seedPath(riskyOp, 'risky.txt', identityJson('PRE'), identityJson('POST'));
      seedDigests(riskyOp, 'risky.txt', { preimage: sha256('PRE'), expectedPost: sha256('POST') });

      const result = reconcile();
      expect(result.resumableOperationIds).toEqual([safeOp]);
      expect(result.pausedOperationIds).toEqual([riskyOp]);
      // A second restart is idempotent: the same split, no duplication.
      const again = reconcile();
      expect(again.resumableOperationIds).toEqual([safeOp]);
      expect(again.pausedOperationIds).toEqual([riskyOp]);
    });

    it('an ambiguous provider result (divergent state) is never replayed', () => {
      writeWorkspace('a.txt', 'DIVERGENT');
      const opId = seedOperation('started');
      seedPath(opId, 'a.txt', identityJson('PRE'), identityJson('POST'));
      seedDigests(opId, 'a.txt', { preimage: sha256('PRE'), expectedPost: sha256('POST') });
      const before = readFileSync(join(workspaceRoot, 'a.txt'), 'utf8');
      reconcile();
      reconcile();
      // The divergent file is untouched (no replay, no overwrite).
      expect(readFileSync(join(workspaceRoot, 'a.txt'), 'utf8')).toBe(before);
      expect(classificationOf(reconcile(), opId).classification).toBe('uncertain');
    });
  });

  // -------------------------------------------------------------------------
  // F6-4 review 50a13de5 remediation
  // -------------------------------------------------------------------------
  describe('remediation 50a13de5', () => {
    it('contradictory observed applied digest defeats intended-only postimage', () => {
      const plan = mkPlan({
        beforeIdentity: identityJson('PRE'),
        afterIdentity: identityJson('POST'),
        expectedPostimageDigest: sha256('POST'),
        appliedDigest: sha256('OTHER'),
      });
      expect(classifyPath(plan, fileIdentity('POST')).classification).toBe('uncertain');
      expect(classifyPath(plan, fileIdentity('OTHER')).classification).toBe('confirmed-postimage');
    });

    it('observed preimage digest takes precedence over intended before_identity', () => {
      const plan = mkPlan({
        beforeIdentity: identityJson('PRE'),
        afterIdentity: identityJson('POST'),
        preimageDigest: sha256('OBSERVED'),
      });
      expect(classifyPath(plan, fileIdentity('PRE')).classification).toBe('uncertain');
      expect(classifyPath(plan, fileIdentity('OBSERVED')).classification).toBe(
        'confirmed-preimage',
      );
    });

    it('executable-mode drift makes a digest match uncertain', () => {
      const plan = mkPlan({
        beforeIdentity: identityJson('PRE'),
        afterIdentity: identityJson('POST'),
        preimageMode: 0o644,
        appliedMode: 0o755,
      });
      const cur = fileIdentity('POST');
      expect(classifyPath(plan, { ...cur, executable: true }).classification).toBe(
        'confirmed-postimage',
      );
      expect(classifyPath(plan, { ...cur, executable: false }).classification).toBe('uncertain');
    });

    it('handle with mismatched serviceInstance is not live-owned', () => {
      const child = spawnBenign();
      const opId = seedOperation('started', childEvidence(child.pid ?? -1));
      registerOwnership(opId, child, 'svc-other', '2026-01-01T00:00:00.000Z');
      expect(classifyProcessOwnership(app, opId)).toBe('unknown');
    });

    it('recovery_required ownership is probed, not skipped', () => {
      const opId = seedOperation('recovery_required', childEvidence(999999));
      expect(classifyProcessOwnership(app, opId, { probeOwnership: () => 'absent' })).toBe(
        'absent',
      );
    });

    it('child-capable unknown ownership pauses; file_apply unknown does not', () => {
      const cmdOp = seedOperation('started', childEvidence(424242));
      app.prepare("UPDATE operations SET kind='command' WHERE id=?").run(cmdOp);
      const fileOp = seedOperation('started', null);
      writeWorkspace('a.txt', 'PRE');
      seedPath(fileOp, 'a.txt', identityJson('PRE'), identityJson('POST'));
      seedDigests(fileOp, 'a.txt', { preimage: sha256('PRE'), expectedPost: sha256('POST') });
      const result = reconcile({ probeOwnership: () => 'indeterminate' });
      expect(result.pausedOperationIds).toContain(cmdOp);
      expect(result.resumableOperationIds).toContain(fileOp);
    });

    it('real restart: file-backed DB reopen loses handle -> live-unowned, no termination', () => {
      const dbPath = join(sandboxRoot, 'restart.sqlite');
      const db1 = openDatabase({ path: dbPath });
      runMigrations(db1, allMigrations);
      db1.exec('PRAGMA foreign_keys = OFF');
      const proj = db1
        .prepare(
          `INSERT INTO projects (alias, root_path, git_detected, registered_at, revision)
           VALUES ('p', ?, 0, '2026-01-01T00:00:00.000Z', 1)`,
        )
        .run(workspaceRoot);
      const pid = (proj as unknown as { lastInsertRowid: number }).lastInsertRowid;
      const child = spawnBenign();
      const opId = randomUUID();
      db1
        .prepare(
          `INSERT INTO operations (id, kind, run_id, project_id, status, intent_at, owner_evidence)
           VALUES (?, 'command', 1, ?, 'started', '2026-01-01T00:00:00.000Z', ?)`,
        )
        .run(opId, pid, childEvidence(child.pid ?? -1));
      registerOwnership(opId, child, 'svc-1', '2026-01-01T00:00:00.000Z');
      db1.close();
      // Restart: fresh DB handle, ownership registry cleared (new process).
      clearOwnershipRegistry();
      const db2 = openDatabase({ path: dbPath });
      db2.exec('PRAGMA foreign_keys = OFF');
      const result = reconcileStartupOperations(db2);
      expect(classificationOf(result, opId).processOwnership).toBe('live-unowned-reused-pid');
      expect(result.pausedOperationIds).toContain(opId);
      expect(result.resumableOperationIds).not.toContain(opId);
      expect(child.exitCode).toBeNull();
      db2.close();
    });

    it('pending approvals survive reconciliation unchanged (no expiry/grant by startup)', () => {
      seedPendingApproval();
      const before = app.prepare('SELECT status FROM command_approvals').get() as {
        status: string;
      };
      reconcile();
      const after = app.prepare('SELECT status FROM command_approvals').get() as { status: string };
      expect(after.status).toBe(before.status);
      expect(reconcile().pendingApprovals).toBe(1);
    });
  });

  it('intended executable postimage without applied checkpoint is uncertain when bit missing', () => {
    const plan = mkPlan({
      beforeIdentity: identityJson('PRE'),
      afterIdentity: identityJson('POST'),
      expectedMode: 0o755,
    });
    const cur = fileIdentity('POST');
    expect(classifyPath(plan, { ...cur, executable: true }).classification).toBe(
      'confirmed-postimage',
    );
    expect(classifyPath(plan, { ...cur, executable: false }).classification).toBe('uncertain');
  });

  it('missing durable serviceInstance never yields live-owned', () => {
    const child = spawnBenign();
    const evidence = JSON.stringify({
      child: { pid: child.pid, launchToken: 'tok-1', verifiedAt: '2026-01-01T00:00:00.000Z' },
    });
    const opId = seedOperation('started', evidence);
    registerOwnership(opId, child, 'svc-1', '2026-01-01T00:00:00.000Z');
    expect(classifyProcessOwnership(app, opId)).toBe('unknown');
  });

  it('paused child-capable op is not told it is safe to resume', () => {
    const cmdOp = seedOperation('started', childEvidence(424242));
    app.prepare("UPDATE operations SET kind='command' WHERE id=?").run(cmdOp);
    const result = reconcile({ probeOwnership: () => 'indeterminate' });
    const op = classificationOf(result, cmdOp);
    expect(result.pausedOperationIds).toContain(cmdOp);
    expect(op.safeNextSteps.join(' ')).not.toContain('Safe to resume');
    expect(op.safeNextSteps.join(' ')).toContain('PAUSE');
  });

  it('paused postimage-verified op is not told to complete or release', () => {
    writeWorkspace('done.txt', 'POST');
    const opId = seedOperation('started', childEvidence(424242));
    app.prepare("UPDATE operations SET kind='command' WHERE id=?").run(opId);
    seedPath(opId, 'done.txt', identityJson('PRE'), identityJson('POST'));
    seedDigests(opId, 'done.txt', { preimage: sha256('PRE'), expectedPost: sha256('POST') });
    const result = reconcile({ probeOwnership: () => 'alive-signallable' });
    const op = classificationOf(result, opId);
    expect(op.classification).toBe('postimage-verified');
    expect(result.pausedOperationIds).toContain(opId);
    const joined = op.safeNextSteps.join(' ');
    expect(joined).toContain('PAUSE');
    expect(joined).not.toContain('complete the operation only after operation-level verification');
  });

  // -------------------------------------------------------------------------
  // P2 (c5c1d432): REAL multi-process server restart across a gated-child
  // crash boundary — a separate process owns + persists, crashes (SIGKILL),
  // and a fresh process reconciles. No same-process registry survives.
  // -------------------------------------------------------------------------
  describe('P2 real multi-process restart', () => {
    const tsxCli = join(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs');
    const launchFixture = join(process.cwd(), 'tests', 'fixtures', 'f6-4-restart-child.ts');
    const recoveryFixture = join(process.cwd(), 'tests', 'fixtures', 'f6-4-restart-recovery.ts');

    async function waitForMarker(
      marker: string,
      child: ChildProcess,
      stderr: string[],
      timeoutMs: number,
    ): Promise<Record<string, unknown> | null> {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        // Marker first: a fast successful boot writes it and exits.
        if (existsSync(marker)) {
          return JSON.parse(readFileSync(marker, 'utf8')) as Record<string, unknown>;
        }
        if (child.exitCode !== null || child.signalCode !== null) {
          throw new Error(
            `fixture process exited early (code=${child.exitCode}, signal=${child.signalCode}): ${stderr.join('')}`,
          );
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return null;
    }

    it('SIGKILLed server (production launch bookkeeping) leaves orphan gated child paused; fresh createServer restart reconciles and preserves approval binding', async () => {
      const dbPath = join(sandboxRoot, 'crash-restart.sqlite');
      const readyMarker = join(sandboxRoot, 'ready.json');
      const stderr: string[] = [];
      const server = spawn(
        process.execPath,
        [tsxCli, launchFixture, dbPath, workspaceRoot, readyMarker],
        {
          stdio: ['ignore', 'pipe', 'pipe'],
          cwd: process.cwd(),
        },
      );
      server.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk.toString()));
      interface ReadyInfo {
        operationId: string;
        childPid: number;
        runId: number;
        serverPid: number;
        revision: number;
        releaseEntered: boolean;
      }
      let ready: ReadyInfo | null = null;
      try {
        // 60s: tsx cold-start under parallel CI load exceeded 25s on
        // ubuntu/macOS runners; the timeout is a harness budget, not a
        // product guarantee.
        ready = (await waitForMarker(readyMarker, server, stderr, 60_000)) as ReadyInfo | null;
        if (ready === null) {
          throw new Error(
            `harness child did not write ready marker within 60s (server still running: ${server.exitCode === null && server.signalCode === null}); stderr: ${stderr.join('')}`,
          );
        }
        // CRASH: kill the ACTUAL owner process (the fixture's own PID,
        // as recorded in durable owner evidence) — tsx spawns a separate
        // Node child for the fixture, so killing the launcher is not
        // enough. Verify the owner really exits.
        process.kill(ready.serverPid, 'SIGKILL');
        const ownerDeadline = Date.now() + 10_000;
        while (Date.now() < ownerDeadline) {
          try {
            process.kill(ready.serverPid, 0);
          } catch {
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        expect(() => process.kill(ready!.serverPid, 0)).toThrow();
        server.kill('SIGKILL');

        // Fresh SERVER PROCESS: production createServer startup runs
        // reconcileStartupOperations. Boot twice for idempotency.
        let cleanupFailure: string | undefined;
        for (const suffix of ['first', 'second']) {
          const marker = join(sandboxRoot, `recovered-${suffix}.json`);
          // Spawn via `node --import tsx` so the child IS the fixture
          // process (no tsx launcher intermediary): killing
          // recovery.pid kills the fixture itself, unlike a `tsx`
          // launcher, whose Node child could survive a launcher kill.
          const recovery = spawn(
            process.execPath,
            ['--import', 'tsx', recoveryFixture, dbPath, marker],
            {
              stdio: ['ignore', 'pipe', 'pipe'],
              cwd: process.cwd(),
            },
          );
          const recErr: string[] = [];
          recovery.stderr?.on('data', (chunk: Buffer) => recErr.push(chunk.toString()));
          try {
            const recovered = await waitForMarker(marker, recovery, recErr, 60_000);
            expect(recovered, `recovery boot (${suffix}) did not complete`).not.toBeNull();
            if (recovery.exitCode === null && recovery.signalCode === null) {
              await new Promise<void>((resolve, reject) => {
                const timer = setTimeout(
                  () =>
                    reject(
                      new Error(
                        `recovery boot (${suffix}) did not exit; stderr: ${recErr.join('')}`,
                      ),
                    ),
                  15_000,
                );
                recovery.once('exit', () => {
                  clearTimeout(timer);
                  resolve();
                });
              });
            }
          } finally {
            // Never leak a recovery subprocess when a marker wait or
            // exit check times out: SIGKILL the fixture process and
            // wait (bounded) for it to actually exit before teardown.
            // Defer the failure: throwing in finally would mask a
            // primary assertion failure.
            if (recovery.exitCode === null && recovery.signalCode === null) {
              recovery.kill('SIGKILL');
              const exitDeadline = Date.now() + 10_000;
              while (recovery.exitCode === null && recovery.signalCode === null) {
                if (Date.now() >= exitDeadline) {
                  cleanupFailure ??= `recovery boot (${suffix}) did not exit after SIGKILL`;
                  break;
                }
                await new Promise((resolve) => setTimeout(resolve, 50));
              }
            }
          }
          if (cleanupFailure !== undefined) {
            throw new Error(cleanupFailure);
          }
        }

        const fresh = openDatabase({ path: dbPath });
        try {
          fresh.exec('PRAGMA foreign_keys = OFF');
          const op = fresh
            .prepare('SELECT status, reconciliation_status FROM operations WHERE id = ?')
            .get(ready.operationId) as { status: string; reconciliation_status: string };
          expect(op.status).toBe('started');
          // Durable evidence persisted by the production startup pass:
          // pathless started operation is unverifiable (never resumable).
          expect(op.reconciliation_status).toBe('unverifiable');
          // Ownership, classified conservatively from the persisted
          // owner evidence with no in-memory handle surviving the crash:
          expect(classifyProcessOwnership(fresh, ready.operationId)).toBe(
            'live-unowned-reused-pid',
          );
          // The orphaned gated child was never terminated by either restart,
          // and — because the owner crashed BEFORE release — it never
          // executed the target: no running marker exists.
          expect(() => process.kill(ready!.childPid, 0)).not.toThrow();
          expect(existsSync(`${readyMarker}.running`)).toBe(false);
          // Approval binding survives restart untouched (production read):
          // still pending, still bound to the frozen revision.
          const approval = getActiveCommandApproval(fresh, ready.runId);
          expect(approval?.status).toBe('pending');
          expect(approval?.targetPlanRevision).toBe(ready.revision);
          expect(approval?.commandId).toBe('cmd-restart-1');
          // Stale binding: a later revision does not treat this pending
          // approval as resolved, so a revised plan re-asks.
          expect(
            listIncompleteRevisionCommands(fresh, ready.runId, ready.revision + 1, [
              'cmd-restart-1',
            ]),
          ).toEqual(['cmd-restart-1']);

          if (ready === null) {
            throw new Error('restart fixture ready marker missing');
          }
          const readyInfo: ReadyInfo = ready;
          // Windows: the ready marker is written INSIDE the release
          // hook, so the crash boundary is durable identity persisted,
          // release() entered and blocked, gated child not yet
          // released. POSIX: the pipe barrier releases immediately
          // after the persist; the marker is written once the durable
          // identity exists, and the child is exec'd but still
          // polling for the release marker (no target effect yet).
          expect(readyInfo.releaseEntered).toBe(process.platform === 'win32');

          // POST-RESTART EXECUTION DECISIONS (fresh connection). The
          // crashed launch consumed the single-use grant claim, so the
          // crashed grant now refuses with the exact consumed-claim error
          // and creates NO second operation.
          const postDeps = {
            actor: 'tester',
            now: (): Date => new Date('2026-01-01T00:00:00.000Z'),
          };
          const postCtx: CommandGateContext = {
            app: fresh,
            root: workspaceRoot,
            guard: createPathGuard(workspaceRoot),
            runId: readyInfo.runId,
            actor: 'tester',
            now: postDeps.now,
            serviceInstance: 'svc-after-restart',
            capabilities: {
              platform: process.platform,
              arch: process.arch,
              probedAt: '2026-01-01T00:00:00.000Z',
              results: ['process.spawn', 'process.termination'].map((id) => ({
                id,
                category: 'process' as const,
                status: 'supported' as const,
                detail: 'test fake',
              })),
              isSupported: (id: string): boolean =>
                id === 'process.spawn' || id === 'process.termination',
            },
            suspendedStartAdapter: {
              id: 'test-fake-suspended',
              verified: true,
              description: 'test double (must never release in refusal paths)',
              launchSuspended: (req) => ({
                child: spawn(req.executable, [...req.args], {
                  cwd: req.cwd,
                  env: req.env,
                  windowsHide: true,
                }),
                release: (): void => {},
              }),
            },
          };
          const opCount = (): number =>
            (
              fresh
                .prepare('SELECT COUNT(*) AS n FROM operations WHERE run_id = ?')
                .get(readyInfo.runId) as { n: number }
            ).n;
          const grantGrant = (args: string[]): unknown =>
            recordDecision(
              fresh,
              {
                runId: readyInfo.runId,
                kind: 'command',
                decision: 'grant',
                expectedRunVersion: (
                  fresh
                    .prepare('SELECT state_version FROM runs WHERE id = ?')
                    .get(readyInfo.runId) as { state_version: number }
                ).state_version,
                reason: 'fresh explicit approval after restart',
                targetPlanRevision: readyInfo.revision,
                grant: {
                  commandId: 'cmd-restart-1',
                  executable: process.execPath,
                  arguments: args,
                  workingDirectory: workspaceRoot,
                  effectivePolicy: 'unrestricted',
                },
              },
              postDeps,
            );
          const gateInput = {
            commandId: 'cmd-restart-1',
            unrestricted: true,
            riskAcknowledgment: 'fixture acknowledges unrestricted risk',
          } as const;
          const revRow = fresh
            .prepare('SELECT commands_json FROM plan_revisions WHERE run_id = ? AND revision = ?')
            .get(readyInfo.runId, readyInfo.revision) as { commands_json: string };
          const rev1Args = (JSON.parse(revRow.commands_json) as Array<{ arguments: string[] }>)[0]!
            .arguments;
          expect(opCount()).toBe(1);

          // Case A (consumed claim): the crashed launch already consumed
          // the single-use grant; retry refuses with the exact
          // consumed-claim error and creates NO second operation.
          await expect(executeApprovedCommand(postCtx, gateInput)).rejects.toThrow(
            /already authorizes a launch/i,
          );
          expect(opCount()).toBe(1);

          // Case B (approval expiry/revocation): an independent, fresh
          // grant bound to the exact payload is recorded after restart; a
          // later exact-payload denial revokes it. There is no expiry
          // column on command_approvals, so expiry is represented as
          // revocation/supersession — the exact refusal reason is the
          // later-denial error.
          grantGrant(rev1Args);
          const runNow = fresh
            .prepare('SELECT state_version FROM runs WHERE id = ?')
            .get(readyInfo.runId) as { state_version: number };
          recordDecision(
            fresh,
            {
              runId: readyInfo.runId,
              kind: 'command',
              decision: 'deny',
              expectedRunVersion: runNow.state_version,
              reason: 'approval revoked after restart',
              targetPlanRevision: readyInfo.revision,
              grant: {
                commandId: 'cmd-restart-1',
                executable: process.execPath,
                arguments: rev1Args,
                workingDirectory: workspaceRoot,
                effectivePolicy: 'unrestricted',
              },
            },
            postDeps,
          );
          await expect(executeApprovedCommand(postCtx, gateInput)).rejects.toThrow(
            /invalidated by a later denial/i,
          );
          expect(opCount()).toBe(1);

          // Case C (stale binding): an INDEPENDENT fixture — a second run
          // with its own frozen revision and a grant bound to a DIFFERENT
          // payload — never authorizes the frozen command. This path is
          // isolated from the crashed run's consumed/denied grant.
          const staleRunId = (
            fresh
              .prepare(
                `INSERT INTO runs (card_id, project_id, goal, state, state_version, created_at, updated_at)
                 VALUES ((SELECT id FROM cards WHERE project_id = (SELECT id FROM projects WHERE alias = 'restart-project') LIMIT 1), (SELECT id FROM projects WHERE alias = 'restart-project'), 'stale fixture goal', 'draft', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
              )
              .run() as unknown as { lastInsertRowid: number }
          ).lastInsertRowid;
          const staleRevision = savePlanRevision(
            fresh,
            {
              runId: staleRunId,
              plan: {
                goal: 'stale fixture',
                steps: [],
                roleAssignments: { coordinator: 'local', worker: 'local', reviewer: 'local' },
                readScope: [],
                commands: [
                  {
                    id: 'cmd-stale-1',
                    executable: process.execPath,
                    arguments: ['-e', 'process.exit(0)'],
                    workingDirectory: '.',
                    purpose: 'stale fixture',
                  },
                ],
              } as never,
            },
            postDeps,
          );
          freezePlanRevision(fresh, staleRunId, staleRevision.revision, postDeps);
          recordDecision(
            fresh,
            {
              runId: staleRunId,
              kind: 'command',
              decision: 'grant',
              expectedRunVersion: 1,
              reason: 'stale binding fixture grant',
              targetPlanRevision: staleRevision.revision,
              grant: {
                commandId: 'cmd-stale-1',
                executable: process.execPath,
                arguments: ['-e', 'process.exit(1)'],
                workingDirectory: workspaceRoot,
                effectivePolicy: 'unrestricted',
              },
            },
            postDeps,
          );
          const staleCtx: CommandGateContext = { ...postCtx, runId: staleRunId };
          await expect(
            executeApprovedCommand(staleCtx, {
              commandId: 'cmd-stale-1',
              unrestricted: true,
              riskAcknowledgment: 'fixture acknowledges unrestricted risk',
            }),
          ).rejects.toThrow(/do not bind the exact resolved payload/i);

          // Case D (changed revision): a new frozen revision with changed
          // arguments never authorizes the old grant.
          const rev2 = savePlanRevision(
            fresh,
            {
              runId: readyInfo.runId,
              plan: {
                goal: 'restart fixture revised',
                steps: [
                  {
                    kind: 'files',
                    changes: [{ operation: 'create', path: 'src/new.txt' }],
                    dependencies: [],
                    checkResources: [],
                    checkFiles: [],
                    checks: '',
                    reason: 'test',
                  },
                ],
                roleAssignments: { coordinator: 'local', worker: 'local', reviewer: 'local' },
                readScope: ['src'],
                commands: [],
              } as never,
            },
            postDeps,
          );
          freezePlanRevision(fresh, readyInfo.runId, rev2.revision, postDeps);
          await expect(executeApprovedCommand(postCtx, gateInput)).rejects.toThrow(
            /not in the CURRENT approved \(frozen\) plan revision/i,
          );
          expect(opCount()).toBe(1);
        } finally {
          fresh.close();
        }
      } finally {
        if (ready !== null) {
          try {
            process.kill(ready.childPid, 'SIGKILL');
          } catch {
            /* already exited */
          }
          // Wait until the orphan is actually gone before teardown
          // removes the sandbox it holds its cwd in.
          const killDeadline = Date.now() + 10_000;
          while (Date.now() < killDeadline) {
            try {
              process.kill(ready.childPid, 0);
            } catch {
              break;
            }
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
        }
        if (server.exitCode === null && server.signalCode === null) {
          server.kill('SIGKILL');
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 10_000);
            server.once('exit', () => {
              clearTimeout(timer);
              resolve();
            });
          });
        }
      }
    }, 240_000);
    // Overall budget = 3 sequential 60s marker waits + 2×15s exit
    // checks + 10s owner-kill/exit allowances + margin; the previous
    // 120s could fire inside an allowed 60s phase wait.

    it('production gate refuses stale-revision and policy-mismatched grants after restart', async () => {
      const cardId = (
        app
          .prepare(
            `INSERT INTO cards (project_id, area, title, status, revision, created_at, updated_at)
             VALUES (?, 'default', 'gate fixture', 'open', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
          )
          .run(projectId) as unknown as { lastInsertRowid: number }
      ).lastInsertRowid;
      const runId = (
        app
          .prepare(
            `INSERT INTO runs (card_id, project_id, goal, state, state_version, created_at, updated_at)
             VALUES (?, ?, 'gate fixture goal', 'draft', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
          )
          .run(cardId, projectId) as unknown as { lastInsertRowid: number }
      ).lastInsertRowid;
      const deps: { actor: string; now: () => Date } = {
        actor: 'tester',
        now: (): Date => new Date('2026-01-01T00:00:00.000Z'),
      };
      const plan = (cmdId: string): never =>
        ({
          goal: 'feature',
          steps: [
            {
              kind: 'files',
              changes: [{ operation: 'create', path: 'src/new.txt' }],
              dependencies: [],
              checkResources: [],
              checkFiles: [],
              checks: '',
              reason: 'test',
            },
          ],
          roleAssignments: { coordinator: 'local', worker: 'local', reviewer: 'local' },
          readScope: ['src'],
          commands: [
            {
              id: cmdId,
              executable: process.execPath,
              arguments: ['-e', 'process.exit(0)'],
              workingDirectory: '.',
              purpose: 'test',
            },
          ],
        }) as never;
      const cmdId = randomUUID();
      const rev1 = savePlanRevision(app, { runId, plan: plan(cmdId) }, deps);
      freezePlanRevision(app, runId, rev1.revision, deps);
      recordDecision(
        app,
        {
          runId,
          kind: 'command',
          decision: 'grant',
          expectedRunVersion: 1,
          reason: 'explicit approval',
          targetPlanRevision: rev1.revision,
          grant: {
            commandId: cmdId,
            executable: process.execPath,
            arguments: ['-e', 'process.exit(0)'],
            workingDirectory: workspaceRoot,
            effectivePolicy: 'contained',
          },
        },
        deps,
      );
      // Supersede with a revised plan (revision 2): the revision-1 grant
      // must no longer authorize execution.
      const rev2 = savePlanRevision(app, { runId, plan: plan(cmdId) }, deps);
      freezePlanRevision(app, runId, rev2.revision, deps);
      const ctx: CommandGateContext = {
        app,
        root: workspaceRoot,
        guard: createPathGuard(workspaceRoot),
        runId,
        actor: 'tester',
        now: deps.now,
        serviceInstance: 'test-instance',
        capabilities: {
          platform: process.platform,
          arch: process.arch,
          probedAt: '2026-01-01T00:00:00.000Z',
          results: [],
          isSupported: () => true,
        },
        containmentAdapter: {
          id: 'test-fake',
          verified: true,
          description: 'test double',
          launch: (req) =>
            spawn(req.executable, [...req.args], { cwd: req.cwd, env: req.env, windowsHide: true }),
        },
        suspendedStartAdapter: {
          id: 'test-fake-suspended',
          verified: true,
          description: 'test double',
          launchSuspended: (req): { child: ChildProcess; release: () => void } => ({
            child: spawn(req.executable, [...req.args], {
              cwd: req.cwd,
              env: req.env,
              windowsHide: true,
            }),
            release: (): void => {},
          }),
        },
      };
      await expect(executeApprovedCommand(ctx, { commandId: cmdId })).rejects.toThrow(
        /approval|revision|payload|not in the CURRENT/i,
      );
    });

    it('production gate refuses a policy-mismatched grant on the current revision', async () => {
      app
        .prepare(
          `INSERT INTO cards (project_id, area, title, status, revision, created_at, updated_at)
           VALUES (?, 'default', 'gate policy fixture', 'open', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
        )
        .run(projectId);
      const cardId = (app.prepare('SELECT last_insert_rowid() AS id').get() as { id: number }).id;
      const runId: number = ((): number => {
        app
          .prepare(
            `INSERT INTO runs (card_id, project_id, goal, state, state_version, created_at, updated_at)
             VALUES (?, ?, 'gate policy goal', 'draft', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
          )
          .run(cardId, projectId);
        return (app.prepare('SELECT last_insert_rowid() AS id').get() as { id: number }).id;
      })();
      const deps: { actor: string; now: () => Date } = {
        actor: 'tester',
        now: (): Date => new Date('2026-01-01T00:00:00.000Z'),
      };
      const cmdId = randomUUID();
      const rev = savePlanRevision(
        app,
        {
          runId,
          plan: {
            goal: 'feature',
            steps: [
              {
                kind: 'files',
                changes: [{ operation: 'create', path: 'src/new.txt' }],
                dependencies: [],
                checkResources: [],
                checkFiles: [],
                checks: '',
                reason: 'test',
              },
            ],
            roleAssignments: { coordinator: 'local', worker: 'local', reviewer: 'local' },
            readScope: ['src'],
            commands: [
              {
                id: cmdId,
                executable: process.execPath,
                arguments: ['-e', 'process.exit(0)'],
                workingDirectory: '.',
                purpose: 'test',
              },
            ],
          } as never,
        },
        deps,
      );
      freezePlanRevision(app, runId, rev.revision, deps);
      recordDecision(
        app,
        {
          runId,
          kind: 'command',
          decision: 'grant',
          expectedRunVersion: 1,
          reason: 'explicit approval',
          targetPlanRevision: rev.revision,
          grant: {
            commandId: cmdId,
            executable: process.execPath,
            arguments: ['-e', 'process.exit(0)'],
            workingDirectory: workspaceRoot,
            effectivePolicy: 'contained',
          },
        },
        deps,
      );
      const ctx: CommandGateContext = {
        app,
        root: workspaceRoot,
        guard: createPathGuard(workspaceRoot),
        runId,
        actor: 'tester',
        now: deps.now,
        serviceInstance: 'test-instance',
        capabilities: {
          platform: process.platform,
          arch: process.arch,
          probedAt: '2026-01-01T00:00:00.000Z',
          results: [],
          isSupported: () => true,
        },
        containmentAdapter: {
          id: 'test-fake',
          verified: true,
          description: 'test double',
          launch: (req) =>
            spawn(req.executable, [...req.args], {
              cwd: req.cwd,
              env: req.env,
              windowsHide: true,
            }),
        },
        suspendedStartAdapter: {
          id: 'test-fake-suspended',
          verified: true,
          description: 'test double',
          launchSuspended: (req): { child: ChildProcess; release: () => void } => ({
            child: spawn(req.executable, [...req.args], {
              cwd: req.cwd,
              env: req.env,
              windowsHide: true,
            }),
            release: (): void => {},
          }),
        },
      };
      // Contained grant must not authorize an unrestricted launch.
      await expect(
        executeApprovedCommand(ctx, { commandId: cmdId, unrestricted: true }),
      ).rejects.toThrow(/payload|policy|approval/i);
    });
  });
});
