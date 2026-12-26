import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../../../src/server/db/database.js';
import { runMigrations } from '../../../src/server/db/migrations.js';
import { allMigrations } from '../../../src/server/db/migrations-baseline.js';
import {
  registerCandidate,
  integrateCandidates,
  freezeAggregate,
  acceptAggregate,
  approveTeamPlan,
  issueDispatch,
  mintDispatchReceipt,
  recordEvidenceFromDispatch,
  createAggregateF6Plan,
  applyAggregateViaF6,
  reconcileF6AppliedAggregates,
  getAggregate,
} from '../../../src/server/integration/index.js';
import type { ApplyBackend, MutationBoundaryHooks } from '../../../src/server/workspace/apply.js';

class FsBackend implements ApplyBackend {
  readonly id = 'test-fs-backend';
  writeFile(input: {
    rootDir: string;
    relPath: string;
    content: Buffer;
    hooks: MutationBoundaryHooks;
  }): void {
    writeFileSync(join(input.rootDir, input.relPath), input.content);
  }
  removeFile(input: { rootDir: string; relPath: string }): void {
    rmSync(join(input.rootDir, input.relPath), { force: true });
  }
  moveFile(): void {
    throw new Error('not used');
  }
}

function setup() {
  const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'm15-a20-')));
  const workspaceRoot = join(sandbox, 'workspace');
  mkdirSync(workspaceRoot, { recursive: true });
  writeFileSync(join(workspaceRoot, 'a.txt'), 'alpha\nbeta\ngamma\n');
  const db: any = openDatabase({ path: ':memory:' });
  runMigrations(db, allMigrations);
  db.statement(
    `INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES ('m15', ?, 0, '2026-01-01', 1)`,
  ).run(workspaceRoot);
  const projectId = Number((db.statement('SELECT last_insert_rowid() AS id').get() as any).id);
  const cardId = Number(
    db
      .statement(
        `INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (?, 'default', 'a20', '', 'open', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
      )
      .run(projectId).lastInsertRowid,
  );
  const runId = Number(
    db
      .statement(
        `INSERT INTO runs (card_id, project_id, goal, state, created_at, updated_at) VALUES (?, ?, 'a20', 'active', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
      )
      .run(cardId, projectId).lastInsertRowid,
  );
  return { sandbox, workspaceRoot, db, projectId, runId };
}

function buildAccepted(db: any, projectId: number, runId: number) {
  const base = { 'a.txt': 'alpha\nbeta\ngamma\n' };
  registerCandidate(db, {
    id: 'cand-a',
    teamId: 7,
    childId: 'child-a',
    planRevision: 3,
    baseCheckpoint: 'ckpt',
    files: { 'a.txt': 'ALPHA\nbeta\ngamma\n' },
    checks: [{ kind: 'unit', status: 'passed' }],
  });
  const integ = integrateCandidates(db, {
    sessionId: 's',
    teamId: 7,
    base,
    current: { ...base },
    parentRevision: 'p',
  });
  for (const pr of [1, 2, 3, 4, 5]) {
    approveTeamPlan(db, { teamId: 7, planRevision: pr, approvedBy: 'user-1' });
  }
  const agg = freezeAggregate(db, {
    sessionId: 's',
    checkpointRevision: integ.revision,
    base,
    projectId,
  });
  const vChecks = [{ kind: 'combined', status: 'passed' }];
  const d1 = issueDispatch(db, { actor: 'worker-1' }).dispatchId;
  mintDispatchReceipt(db, {
    dispatchId: d1,
    aggregateId: agg.id,
    namespace: 'verification',
    key: 'iv',
    digest: agg.digest,
    actor: 'worker-1',
    payload: { executionId: 'e', verifiedBy: 'worker-1', checks: vChecks, digest: agg.digest },
  });
  recordEvidenceFromDispatch(db, agg.id, {
    namespace: 'verification',
    dispatchId: d1,
    verifiedBy: 'worker-1',
    executionId: 'e',
    checks: vChecks,
    intentKey: 'iv',
  });
  const d2 = issueDispatch(db, { actor: 'rev-1' }).dispatchId;
  mintDispatchReceipt(db, {
    dispatchId: d2,
    aggregateId: agg.id,
    namespace: 'review',
    key: 'ir',
    digest: agg.digest,
    actor: 'rev-1',
    payload: {
      reviewId: 'r1',
      reviewer: 'rev-1',
      outcome: 'approved',
      findings: [],
      digest: agg.digest,
    },
  });
  recordEvidenceFromDispatch(db, agg.id, {
    namespace: 'review',
    dispatchId: d2,
    reviewer: 'rev-1',
    outcome: 'approved',
    findings: [],
    reviewId: 'r1',
    intentKey: 'ir',
  });
  acceptAggregate(db, agg.id, {
    acceptedBy: 'user-1',
    runId,
    expectedRevision: agg.revision,
    expectedDigest: agg.digest,
    idempotencyKey: 'acc',
  });
  return agg;
}

describe('attempt-20: preflight enforcement, FK, lifecycle, crash reconciliation', () => {
  it('refuses planning when the live file no longer matches the approved preimage', () => {
    const { sandbox, workspaceRoot, db, projectId, runId } = setup();
    const agg = buildAccepted(db, projectId, runId);
    writeFileSync(join(workspaceRoot, 'a.txt'), 'TAMPERED\n');
    expect(() =>
      createAggregateF6Plan(db, agg.id, {
        runId,
        projectId,
        contentOptions: { privateDataDir: join(sandbox, 'private') },
      }),
    ).toThrow(/does not match the approved preimage/);
    db.close();
  });

  it('mints receipts only against a dispatched lifecycle record for the same actor', () => {
    const { db, projectId, runId } = setup();
    const agg = buildAccepted(db, projectId, runId);
    expect(() =>
      mintDispatchReceipt(db, {
        dispatchId: 'ghost',
        aggregateId: agg.id,
        namespace: 'verification',
        key: 'iv-ghost',
        digest: agg.digest,
        actor: 'worker-1',
        payload: { executionId: 'e' },
      }),
    ).toThrow(/not issued through issueDispatch/);
    const dX = issueDispatch(db, { actor: 'other' }).dispatchId;
    expect(() =>
      mintDispatchReceipt(db, {
        dispatchId: dX,
        aggregateId: agg.id,
        namespace: 'verification',
        key: 'iv-x',
        digest: agg.digest,
        actor: 'worker-1',
        payload: { executionId: 'e' },
      }),
    ).toThrow(/issued actor/);
    db.close();
  });

  it('reconciles a completed F6 operation whose aggregate transition was lost', () => {
    const { sandbox, db, projectId, runId } = setup();
    const agg = buildAccepted(db, projectId, runId);
    applyAggregateViaF6(db, agg.id, {
      runId,
      projectId,
      backend: new FsBackend(),
      contentOptions: { privateDataDir: join(sandbox, 'private') },
    });
    expect(getAggregate(db, agg.id).status).toBe('applied');
    // Simulate a crash between F6 completion and the aggregate transition:
    db.statement("UPDATE integration_aggregates SET status = 'accepted' WHERE id = ?").run(agg.id);
    expect(reconcileF6AppliedAggregates(db)).toBe(1);
    expect(getAggregate(db, agg.id).status).toBe('applied');
    db.close();
  });

  it('records a real run_decisions row for the F6 operation', () => {
    const { sandbox, db, projectId, runId } = setup();
    const agg = buildAccepted(db, projectId, runId);
    const opId = applyAggregateViaF6(db, agg.id, {
      runId,
      projectId,
      backend: new FsBackend(),
      contentOptions: { privateDataDir: join(sandbox, 'private') },
    });
    const op = db.statement('SELECT decision_id FROM operations WHERE id = ?').get(opId) as any;
    expect(op.decision_id).toBeTruthy();
    const decision = db
      .statement('SELECT kind, decision, target_digest FROM run_decisions WHERE id = ?')
      .get(op.decision_id) as any;
    expect(decision.kind).toBe('integration_aggregate_acceptance');
    expect(decision.decision).toBe('accept');
    expect(decision.target_digest).toBe(agg.digest);
    db.close();
  });
});
