/**
 * F6-5 — recovery view builder (read-only).
 *
 * The view must surface in-flight/reconciled operations with per-path
 * recorded states, held reservations and pending approvals, without
 * mutating anything and without leaking raw owner evidence.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { buildRecoveryView } from '../../src/server/workspace/recovery-view.js';

let app: AppDatabase;
let projectId: number;
let runId: number;

beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  projectId = Number(
    app
      .statement(
        "INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES ('fixture', '/tmp/fixture', 0, '2026-12-06T00:00:00.000Z', 1)",
      )
      .run().lastInsertRowid,
  );
  const cardId = Number(
    app
      .statement(
        "INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (?, 'default', 'feature', '', 'open', 1, '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')",
      )
      .run(projectId).lastInsertRowid,
  );
  runId = Number(
    app
      .statement(
        "INSERT INTO runs (card_id, project_id, goal, state, created_at, updated_at) VALUES (?, ?, 'goal', 'running', '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')",
      )
      .run(cardId, projectId).lastInsertRowid,
  );
});

afterEach(() => {
  app.close();
});

function insertOperation(id: string, status: string, reconciliationStatus: string | null): void {
  app
    .statement(
      'INSERT INTO operations (id, kind, run_id, project_id, status, intent_at, owner_evidence, reconciliation_status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    )
    .run(
      id,
      'file_apply',
      runId,
      projectId,
      status,
      '2026-12-06T00:00:00.000Z',
      'SECRET-EVIDENCE',
      reconciliationStatus,
    );
}

describe('buildRecoveryView', () => {
  it('returns an empty view for a clean database', () => {
    expect(buildRecoveryView(app)).toEqual({
      operations: [],
      heldReservations: 0,
      pendingApprovals: 0,
      generatedAt: expect.any(String),
    });
  });

  it('surfaces in-flight operations with per-path states and hides raw owner evidence', () => {
    insertOperation('op-1', 'started', 'uncertain');
    app
      .statement(
        "INSERT INTO operation_paths (operation_id, rel_path, state) VALUES ('op-1', 'src/a.ts', 'pending'), ('op-1', 'src/b.ts', 'applied')",
      )
      .run();
    const view = buildRecoveryView(app);
    expect(view.operations).toHaveLength(1);
    expect(view.operations[0]).toMatchObject({
      operationId: 'op-1',
      kind: 'file_apply',
      runId,
      projectId,
      status: 'started',
      reconciliationStatus: 'uncertain',
    });
    expect(view.operations[0]?.paths.map((p) => p.relPath)).toEqual(['src/a.ts', 'src/b.ts']);
    expect(view.operations[0]?.paths.map((p) => p.recordedState)).toEqual(['pending', 'applied']);
    expect(view.operations[0]).toMatchObject({
      classification: 'uncertain',
      disposition: 'paused',
      processOwnership: 'unknown',
      blocksConflictingWork: true,
    });
    expect(view.operations[0]?.safeNextSteps.length).toBeGreaterThan(0);
    expect(
      view.operations[0]?.paths.every(
        (p) => p.classification !== undefined && p.evidence.length > 0,
      ),
    ).toBe(true);
    expect(JSON.stringify(view)).not.toContain('SECRET-EVIDENCE');
  });

  it('includes reconciled terminal operations and excludes plain completed ones', () => {
    insertOperation('op-done-reconciled', 'completed', 'preimage-verified');
    insertOperation('op-done-plain', 'completed', null);
    insertOperation('op-intent', 'intent', null);
    expect(buildRecoveryView(app).operations.map((o) => o.operationId)).toEqual([
      'op-done-reconciled',
      'op-intent',
    ]);
  });

  it('surfaces failed operations with unresolved path evidence but not fully verified ones', () => {
    insertOperation('op-failed-unresolved', 'failed', null);
    app
      .statement(
        "INSERT INTO operation_paths (operation_id, rel_path, state) VALUES ('op-failed-unresolved', 'src/a.ts', 'pending')",
      )
      .run();
    insertOperation('op-failed-verified', 'failed', null);
    app
      .statement(
        "INSERT INTO operation_paths (operation_id, rel_path, state) VALUES ('op-failed-verified', 'src/a.ts', 'completed')",
      )
      .run();
    insertOperation('op-reconciled-unresolved', 'reconciled', null);
    app
      .statement(
        "INSERT INTO operation_paths (operation_id, rel_path, state) VALUES ('op-reconciled-unresolved', 'src/a.ts', 'uncertain')",
      )
      .run();
    const ids = buildRecoveryView(app).operations.map((o) => o.operationId);
    expect(ids).toContain('op-failed-unresolved');
    expect(ids).not.toContain('op-failed-verified');
    expect(ids).toContain('op-reconciled-unresolved');
  });

  it('marks paths uncertain when the identity read fails (oversized file)', () => {
    const rootDir = fileURLToPath(new URL('./recovery-view-root-fixture', import.meta.url));
    mkdirSync(rootDir, { recursive: true });
    const bigFile = join(rootDir, 'src/a.ts');
    mkdirSync(join(rootDir, 'src'), { recursive: true });
    writeFileSync(bigFile, Buffer.alloc(8 * 1024 * 1024 + 1));
    app.statement('UPDATE projects SET root_path = ? WHERE id = ?').run(rootDir, projectId);
    try {
      insertOperation('op-no-root', 'started', null);
      app
        .statement(
          "INSERT INTO operation_paths (operation_id, rel_path, state) VALUES ('op-no-root', 'src/a.ts', 'pending')",
        )
        .run();
      const op = buildRecoveryView(app).operations.find((o) => o.operationId === 'op-no-root');
      expect(op?.paths).toEqual([
        {
          relPath: 'src/a.ts',
          recordedState: 'pending',
          classification: 'uncertain',
          evidence: 'identity read failed; state unverifiable',
        },
      ]);
      expect(op?.classification).toBe('uncertain');
      expect(op?.disposition).toBe('paused');
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('classifies a path confirmed-preimage when live content matches the recorded preimage', () => {
    const rootDir = fileURLToPath(new URL('./recovery-view-preimage-fixture', import.meta.url));
    mkdirSync(join(rootDir, 'src'), { recursive: true });
    writeFileSync(join(rootDir, 'src/a.ts'), 'hello');
    app.statement('UPDATE projects SET root_path = ? WHERE id = ?').run(rootDir, projectId);
    try {
      insertOperation('op-preimage', 'started', null);
      const preimageDigest = createHash('sha256').update('hello').digest('hex');
      app
        .statement(
          "INSERT INTO operation_paths (operation_id, rel_path, state, preimage_digest) VALUES ('op-preimage', 'src/a.ts', 'pending', ?)",
        )
        .run(preimageDigest);
      const op = buildRecoveryView(app).operations.find((o) => o.operationId === 'op-preimage');
      expect(op?.paths[0]?.classification).toBe('confirmed-preimage');
      expect(op?.classification).toBe('preimage-verified');
      expect(op?.disposition).toBe('resumable');
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('never marks a terminal operation resumable from a live preimage alone', () => {
    const rootDir = fileURLToPath(new URL('./recovery-view-terminal-fixture', import.meta.url));
    mkdirSync(join(rootDir, 'src'), { recursive: true });
    writeFileSync(join(rootDir, 'src/a.ts'), 'hello');
    app.statement('UPDATE projects SET root_path = ? WHERE id = ?').run(rootDir, projectId);
    try {
      insertOperation('op-failed-preimage', 'failed', 'preimage-verified');
      const preimageDigest = createHash('sha256').update('hello').digest('hex');
      app
        .statement(
          "INSERT INTO operation_paths (operation_id, rel_path, state, preimage_digest) VALUES ('op-failed-preimage', 'src/a.ts', 'pending', ?)",
        )
        .run(preimageDigest);
      const op = buildRecoveryView(app).operations.find(
        (o) => o.operationId === 'op-failed-preimage',
      );
      expect(op?.classification).toBe('preimage-verified');
      expect(op?.disposition).toBe('paused');
      expect(op?.safeNextSteps.join(' ')).not.toMatch(/Safe to resume/);
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('marks an in-flight fully-applied operation applied-verify (not resumable)', () => {
    const rootDir = fileURLToPath(new URL('./recovery-view-postimage-fixture', import.meta.url));
    mkdirSync(join(rootDir, 'src'), { recursive: true });
    writeFileSync(join(rootDir, 'src/a.ts'), 'hello');
    app.statement('UPDATE projects SET root_path = ? WHERE id = ?').run(rootDir, projectId);
    try {
      insertOperation('op-postimage', 'started', null);
      const postimageDigest = createHash('sha256').update('hello').digest('hex');
      app
        .statement(
          "INSERT INTO operation_paths (operation_id, rel_path, state, applied_digest) VALUES ('op-postimage', 'src/a.ts', 'applied', ?)",
        )
        .run(postimageDigest);
      const op = buildRecoveryView(app).operations.find((o) => o.operationId === 'op-postimage');
      expect(op?.classification).toBe('postimage-verified');
      expect(op?.disposition).toBe('applied-verify');
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('pauses a recovery_required operation even when all live paths match the preimage', () => {
    const rootDir = fileURLToPath(
      new URL('./recovery-view-recovery-required-fixture', import.meta.url),
    );
    mkdirSync(join(rootDir, 'src'), { recursive: true });
    writeFileSync(join(rootDir, 'src/a.ts'), 'hello');
    app.statement('UPDATE projects SET root_path = ? WHERE id = ?').run(rootDir, projectId);
    try {
      insertOperation('op-recovery-required', 'recovery_required', 'preimage-verified');
      const preimageDigest = createHash('sha256').update('hello').digest('hex');
      app
        .statement(
          "INSERT INTO operation_paths (operation_id, rel_path, state, preimage_digest) VALUES ('op-recovery-required', 'src/a.ts', 'pending', ?)",
        )
        .run(preimageDigest);
      const op = buildRecoveryView(app).operations.find(
        (o) => o.operationId === 'op-recovery-required',
      );
      expect(op?.classification).toBe('preimage-verified');
      expect(op?.hasUnresolvedEvidence).toBe(true);
      expect(op?.disposition).toBe('paused');
      expect(op?.safeNextSteps.join(' ')).not.toMatch(/Safe to resume/);
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('guides an unresolved-evidence pause by the evidence, not by absent ownership', () => {
    const rootDir = fileURLToPath(
      new URL('./recovery-view-unresolved-ownership-fixture', import.meta.url),
    );
    mkdirSync(join(rootDir, 'src'), { recursive: true });
    writeFileSync(join(rootDir, 'src/a.ts'), 'hello');
    app.statement('UPDATE projects SET root_path = ? WHERE id = ?').run(rootDir, projectId);
    try {
      insertOperation('op-unresolved-ownership', 'started', 'reconciliation_required');
      const preimageDigest = createHash('sha256').update('hello').digest('hex');
      app
        .statement(
          "INSERT INTO operation_paths (operation_id, rel_path, state, preimage_digest) VALUES ('op-unresolved-ownership', 'src/a.ts', 'uncertain', ?)",
        )
        .run(preimageDigest);
      const op = buildRecoveryView(app).operations.find(
        (o) => o.operationId === 'op-unresolved-ownership',
      );
      expect(op?.hasUnresolvedEvidence).toBe(true);
      expect(op?.disposition).toBe('paused');
      expect(op?.safeNextSteps.join(' ')).toMatch(/durable unresolved evidence/);
      expect(op?.safeNextSteps.join(' ')).not.toMatch(/ownership is indeterminate/);
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('counts held reservations and pending approvals, filtered by project', () => {
    app
      .statement(
        "INSERT INTO reservations (project_id, run_id, root_path, state, acquired_at) VALUES (?, ?, '/tmp/fixture', 'held', '2026-12-06T00:00:00.000Z'), (?, ?, '/tmp/fixture', 'released', '2026-12-06T00:00:00.000Z')",
      )
      .run(projectId, runId, projectId, runId);
    app
      .statement(
        "INSERT INTO command_approvals (run_id, command_id, status, display_json, requested_at) VALUES (?, 'c1', 'pending', '{}', '2026-12-06T00:00:00.000Z'), (?, 'c2', 'granted', '{}', '2026-12-06T00:00:00.000Z')",
      )
      .run(runId, runId);
    expect(buildRecoveryView(app)).toMatchObject({ heldReservations: 1, pendingApprovals: 1 });
    expect(buildRecoveryView(app, { projectId: 999 })).toMatchObject({
      operations: [],
      heldReservations: 0,
      pendingApprovals: 0,
    });
  });

  it('honours an injected clock for generatedAt', () => {
    const view = buildRecoveryView(app, { now: () => new Date('2026-12-19T20:00:00.000Z') });
    expect(view.generatedAt).toBe('2026-12-19T20:00:00.000Z');
  });

  it('is read-only: repeated calls do not change reconciliation_status or counts', () => {
    insertOperation('op-1', 'started', null);
    buildRecoveryView(app);
    buildRecoveryView(app);
    const row = app
      .statement<{ reconciliation_status: string | null }>(
        "SELECT reconciliation_status FROM operations WHERE id = 'op-1'",
      )
      .get();
    expect(row?.reconciliation_status).toBeNull();
  });
});
