import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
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
  applyPlannedAggregate,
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
  const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'm15-a23-')));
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
        `INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (?, 'default', 'a23', '', 'open', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
      )
      .run(projectId).lastInsertRowid,
  );
  const runId = Number(
    db
      .statement(
        `INSERT INTO runs (card_id, project_id, goal, state, created_at, updated_at) VALUES (?, ?, 'a23', 'active', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
      )
      .run(cardId, projectId).lastInsertRowid,
  );
  return { sandbox, workspaceRoot, db, projectId, runId };
}

function buildAccepted(
  db: any,
  projectId: number,
  runId: number,
  files: Record<string, string>,
  base: Record<string, string>,
) {
  registerCandidate(db, {
    id: 'cand-a',
    teamId: 7,
    childId: 'child-a',
    planRevision: 3,
    baseCheckpoint: 'ckpt',
    files,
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

describe('attempt-23: plan-then-apply split', () => {
  it('refuses applyPlannedAggregate when the live file changes after planning', () => {
    const { sandbox, workspaceRoot, db, projectId, runId } = setup();
    const agg = buildAccepted(
      db,
      projectId,
      runId,
      { 'a.txt': 'ALPHA\nbeta\ngamma\n' },
      { 'a.txt': 'alpha\nbeta\ngamma\n' },
    );
    const opId = createAggregateF6Plan(db, agg.id, {
      runId,
      projectId,
      contentOptions: { privateDataDir: join(sandbox, 'private') },
    });
    writeFileSync(join(workspaceRoot, 'a.txt'), 'changed\n');
    expect(() =>
      applyPlannedAggregate(db, agg.id, opId, {
        runId,
        projectId,
        backend: new FsBackend(),
        contentOptions: { privateDataDir: join(sandbox, 'private') },
      }),
    ).toThrow(/changed since planning/);
    expect(getAggregate(db, agg.id).status).toBe('accepted');
    db.close();
  });

  it('refuses applyPlannedAggregate when the acceptance decision row is gone', () => {
    const { sandbox, db, projectId, runId } = setup();
    const agg = buildAccepted(
      db,
      projectId,
      runId,
      { 'a.txt': 'ALPHA\nbeta\ngamma\n' },
      { 'a.txt': 'alpha\nbeta\ngamma\n' },
    );
    const opId = createAggregateF6Plan(db, agg.id, {
      runId,
      projectId,
      contentOptions: { privateDataDir: join(sandbox, 'private') },
    });
    db.exec('PRAGMA foreign_keys = OFF');
    db.statement('DELETE FROM run_decisions WHERE id = ?').run(
      getAggregate(db, agg.id).decisionId as string,
    );
    expect(() =>
      applyPlannedAggregate(db, agg.id, opId, {
        runId,
        projectId,
        backend: new FsBackend(),
        contentOptions: { privateDataDir: join(sandbox, 'private') },
      }),
    ).toThrow(/acceptance decision no longer exists/);
    db.close();
  });

  it('does not compensate an already-started operation on refusal', () => {
    const { sandbox, db, projectId, runId } = setup();
    const agg = buildAccepted(
      db,
      projectId,
      runId,
      { 'a.txt': 'ALPHA\nbeta\ngamma\n' },
      { 'a.txt': 'alpha\nbeta\ngamma\n' },
    );
    const opId = createAggregateF6Plan(db, agg.id, {
      runId,
      projectId,
      contentOptions: { privateDataDir: join(sandbox, 'private') },
    });
    db.statement("UPDATE operations SET status = 'in-progress' WHERE id = ?").run(opId);
    expect(() =>
      applyPlannedAggregate(db, agg.id, opId, {
        runId,
        projectId,
        backend: new FsBackend(),
        contentOptions: { privateDataDir: join(sandbox, 'private') },
      }),
    ).toThrow(/only an intent or started operation can apply/);
    const row = db.statement('SELECT status FROM operations WHERE id = ?').get(opId) as any;
    expect(row.status).toBe('in-progress');
    db.close();
  });

  it('refuses an unknown operationId', () => {
    const { sandbox, db, projectId, runId } = setup();
    const agg = buildAccepted(
      db,
      projectId,
      runId,
      { 'a.txt': 'ALPHA\nbeta\ngamma\n' },
      { 'a.txt': 'alpha\nbeta\ngamma\n' },
    );
    expect(() =>
      applyPlannedAggregate(db, agg.id, 'no-such-operation', {
        runId,
        projectId,
        backend: new FsBackend(),
        contentOptions: { privateDataDir: join(sandbox, 'private') },
      }),
    ).toThrow(/not found/);
    db.close();
  });

  it('does not delete a foreign planned operation on binding refusal', () => {
    const { sandbox, db, projectId, runId } = setup();
    const agg = buildAccepted(
      db,
      projectId,
      runId,
      { 'a.txt': 'ALPHA\nbeta\ngamma\n' },
      { 'a.txt': 'alpha\nbeta\ngamma\n' },
    );
    const opId = createAggregateF6Plan(db, agg.id, {
      runId,
      projectId,
      contentOptions: { privateDataDir: join(sandbox, 'private') },
    });
    expect(() =>
      applyPlannedAggregate(db, 'some-other-aggregate', opId, {
        runId,
        projectId,
        backend: new FsBackend(),
        contentOptions: { privateDataDir: join(sandbox, 'private') },
      }),
    ).toThrow(/not bound to aggregate/);
    const row = db.statement('SELECT status FROM operations WHERE id = ?').get(opId) as any;
    expect(row.status).toBe('intent');
    db.close();
  });

  it('refuses a foreign operationId and allows retry after a post-plan refusal', () => {
    const { sandbox, workspaceRoot, db, projectId, runId } = setup();
    const agg = buildAccepted(
      db,
      projectId,
      runId,
      { 'a.txt': 'ALPHA\nbeta\ngamma\n' },
      { 'a.txt': 'alpha\nbeta\ngamma\n' },
    );
    const opId = createAggregateF6Plan(db, agg.id, {
      runId,
      projectId,
      contentOptions: { privateDataDir: join(sandbox, 'private') },
    });
    expect(() =>
      applyPlannedAggregate(db, 'some-other-aggregate', opId, {
        runId,
        projectId,
        backend: new FsBackend(),
        contentOptions: { privateDataDir: join(sandbox, 'private') },
      }),
    ).toThrow(/not bound to aggregate/);
    writeFileSync(join(workspaceRoot, 'a.txt'), 'changed\n');
    expect(() =>
      applyPlannedAggregate(db, agg.id, opId, {
        runId,
        projectId,
        backend: new FsBackend(),
        contentOptions: { privateDataDir: join(sandbox, 'private') },
      }),
    ).toThrow(/changed since planning/);
    writeFileSync(join(workspaceRoot, 'a.txt'), 'alpha\nbeta\ngamma\n');
    const replanned = createAggregateF6Plan(db, agg.id, {
      runId,
      projectId,
      contentOptions: { privateDataDir: join(sandbox, 'private') },
    });
    const retryId = applyPlannedAggregate(db, agg.id, replanned, {
      runId,
      projectId,
      backend: new FsBackend(),
      contentOptions: { privateDataDir: join(sandbox, 'private') },
    });
    expect(retryId).toBeTruthy();
    expect(getAggregate(db, agg.id).status).toBe('applied');
    db.close();
  });

  it('applyPlannedAggregate completes a plan whose live identities are unchanged', () => {
    const { sandbox, workspaceRoot, db, projectId, runId } = setup();
    const agg = buildAccepted(
      db,
      projectId,
      runId,
      { 'a.txt': 'ALPHA\nbeta\ngamma\n' },
      { 'a.txt': 'alpha\nbeta\ngamma\n' },
    );
    const opId = createAggregateF6Plan(db, agg.id, {
      runId,
      projectId,
      contentOptions: { privateDataDir: join(sandbox, 'private') },
    });
    applyPlannedAggregate(db, agg.id, opId, {
      runId,
      projectId,
      backend: new FsBackend(),
      contentOptions: { privateDataDir: join(sandbox, 'private') },
    });
    expect(getAggregate(db, agg.id).status).toBe('applied');
    expect(readFileSync(join(workspaceRoot, 'a.txt'), 'utf8')).toBe('ALPHA\nbeta\ngamma\n');
    db.close();
  });
});
