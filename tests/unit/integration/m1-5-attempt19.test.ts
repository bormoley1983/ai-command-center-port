import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, writeFileSync, rmSync } from 'node:fs';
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
  recordEvidenceFromDispatch,
  mintDispatchReceipt,
  applyAggregateViaF6,
  getAggregate,
  createAggregateF6Plan,
  issueDispatch,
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
  const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'm15-a19-')));
  const workspaceRoot = join(sandbox, 'workspace');
  mkdirSync(workspaceRoot, { recursive: true });
  writeFileSync(join(workspaceRoot, 'a.txt'), 'alpha\nbeta\ngamma\n');
  const db: any = openDatabase({ path: ':memory:' });
  runMigrations(db, allMigrations);
  db.exec('PRAGMA foreign_keys = OFF');
  db.statement(
    `INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES ('m15', ?, 0, '2026-01-01', 1)`,
  ).run(workspaceRoot);
  const projectId = Number((db.statement('SELECT last_insert_rowid() AS id').get() as any).id);
  const cardId = Number(
    db
      .statement(
        `INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (?, 'default', 'a19', '', 'open', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
      )
      .run(projectId).lastInsertRowid,
  );
  const runId = Number(
    db
      .statement(
        `INSERT INTO runs (card_id, project_id, goal, state, created_at, updated_at) VALUES (?, ?, 'a19', 'active', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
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

describe('attempt-19: mandatory project binding and F6 completion', () => {
  it('freeze without a projectId throws', () => {
    const { db, projectId } = setup();
    const base = { 'a.txt': 'alpha\n' };
    registerCandidate(db, {
      id: 'c1',
      teamId: 7,
      childId: 'child-a',
      planRevision: 3,
      baseCheckpoint: 'ckpt',
      files: { 'a.txt': 'ALPHA\n' },
      checks: [],
    });
    const integ = integrateCandidates(db, {
      sessionId: 's',
      teamId: 7,
      base,
      current: { ...base },
      parentRevision: 'p',
    });
    for (const pr of [1, 2, 3]) {
      approveTeamPlan(db, { teamId: 7, planRevision: pr, approvedBy: 'user-1' });
    }
    expect(() =>
      freezeAggregate(db, {
        sessionId: 's',
        checkpointRevision: integ.revision,
        base,
        projectId: undefined as never,
      }),
    ).toThrow(/projectId/);
    expect(() =>
      freezeAggregate(db, {
        sessionId: 's',
        checkpointRevision: integ.revision,
        base,
        projectId: projectId + 999,
      }),
    ).toThrow(/not found/);
    db.close();
  });

  it('a completed F6 apply transitions the aggregate to applied and persists decision + preflight', () => {
    const { sandbox, workspaceRoot, db, projectId, runId } = setup();
    const agg = buildAccepted(db, projectId, runId);
    const opId = applyAggregateViaF6(db, agg.id, {
      runId,
      projectId,
      backend: new FsBackend(),
      contentOptions: { privateDataDir: join(sandbox, 'private') },
    });
    expect(readFileSync(join(workspaceRoot, 'a.txt'), 'utf8')).toBe('ALPHA\nbeta\ngamma\n');
    expect(getAggregate(db, agg.id).status).toBe('applied');
    const op = db
      .statement('SELECT decision_id, preflight_result FROM operations WHERE id = ?')
      .get(opId) as any;
    expect(op.decision_id).toBeTruthy();
    expect(
      (
        db
          .statement('SELECT target_digest FROM run_decisions WHERE id = ?')
          .get(op.decision_id) as any
      ).target_digest,
    ).toBe(agg.digest);
    const preflight = JSON.parse(op.preflight_result);
    expect(preflight.kind).toBe('m1-5-aggregate-preflight');
    expect(preflight.paths[0].relPath).toBe('a.txt');
    db.close();
  });

  it('planning requires the bound project and refuses a missing run', () => {
    const { sandbox, db, projectId, runId } = setup();
    const agg = buildAccepted(db, projectId, runId);
    expect(() =>
      createAggregateF6Plan(db, agg.id, {
        runId: runId + 999,
        projectId,
        contentOptions: { privateDataDir: join(sandbox, 'private') },
      }),
    ).toThrow();
    db.close();
  });
});

describe('attempt-19: bridge identity branches', () => {
  it('refuses planning when a directory replaces the approved preimage file', () => {
    const { sandbox, workspaceRoot, db, projectId, runId } = setup();
    const agg = buildAccepted(db, projectId, runId);
    rmSync(join(workspaceRoot, 'a.txt'));
    mkdirSync(join(workspaceRoot, 'a.txt'));
    expect(() =>
      createAggregateF6Plan(db, agg.id, {
        runId,
        projectId,
        contentOptions: { privateDataDir: join(sandbox, 'private') },
      }),
    ).toThrow(/preflight refused/);
    db.close();
  });
});
