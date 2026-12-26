import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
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
  const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'm15-a22-')));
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
        `INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (?, 'default', 'a22', '', 'open', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
      )
      .run(projectId).lastInsertRowid,
  );
  const runId = Number(
    db
      .statement(
        `INSERT INTO runs (card_id, project_id, goal, state, created_at, updated_at) VALUES (?, ?, 'a22', 'active', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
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

describe('attempt-22: run/project binding', () => {
  it('refuses acceptance when the run belongs to a different project than the aggregate binding', () => {
    const { db, projectId, runId } = setup();
    // A second project and its own run.
    const otherId = Number(
      db
        .statement(
          `INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES ('other', 'C:\\other', 0, '2026-01-01', 1)`,
        )
        .run().lastInsertRowid,
    );
    const otherCard = Number(
      db
        .statement(
          `INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (?, 'default', 'other', '', 'open', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
        )
        .run(otherId).lastInsertRowid,
    );
    const otherRun = Number(
      db
        .statement(
          `INSERT INTO runs (card_id, project_id, goal, state, created_at, updated_at) VALUES (?, ?, 'other', 'active', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
        )
        .run(otherCard, otherId).lastInsertRowid,
    );
    const agg = buildAccepted(db, projectId, runId);
    expect(() =>
      acceptAggregate(db, agg.id, {
        acceptedBy: 'user-1',
        runId: otherRun,
        expectedRevision: agg.revision,
        expectedDigest: agg.digest,
        idempotencyKey: 'acc-wrong',
      }),
    ).toThrow(/bound project/);
    db.close();
  });
});

describe('attempt-22: bridge guard branches', () => {
  it('refuses planning before acceptance', () => {
    const { sandbox, db, projectId, runId } = setup();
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
    expect(() =>
      createAggregateF6Plan(db, agg.id, {
        runId,
        projectId,
        contentOptions: { privateDataDir: join(sandbox, 'private') },
      }),
    ).toThrow(/must be accepted/);
    db.close();
  });

  it('refuses planning when a directory replaces the approved file (non-file live identity)', () => {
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

  it('refuses apply when the aggregate is no longer accepted', () => {
    const { sandbox, db, projectId, runId } = setup();
    const agg = buildAccepted(db, projectId, runId);
    createAggregateF6Plan(db, agg.id, {
      runId,
      projectId,
      contentOptions: { privateDataDir: join(sandbox, 'private') },
    });
    db.statement("UPDATE integration_aggregates SET status = 'applied' WHERE id = ?").run(agg.id);
    expect(() =>
      applyAggregateViaF6(db, agg.id, {
        runId,
        projectId,
        backend: new FsBackend(),
        contentOptions: { privateDataDir: join(sandbox, 'private') },
      }),
    ).toThrow(/must be accepted before F6 planning/);
    db.close();
  });

  it('refuses reconciliation when the operation project does not match the aggregate', () => {
    const { sandbox, db, projectId, runId } = setup();
    const agg = buildAccepted(db, projectId, runId);
    applyAggregateViaF6(db, agg.id, {
      runId,
      projectId,
      backend: new FsBackend(),
      contentOptions: { privateDataDir: join(sandbox, 'private') },
    });
    db.statement("UPDATE integration_aggregates SET status = 'accepted' WHERE id = ?").run(agg.id);
    db.exec('PRAGMA foreign_keys = OFF');
    db.statement(
      "UPDATE operations SET project_id = project_id + 99 WHERE preflight_result LIKE '%m1-5-aggregate-preflight%'",
    ).run();
    expect(reconcileF6AppliedAggregates(db)).toBe(0);
    expect(getAggregate(db, agg.id).status).toBe('accepted');
    db.close();
  });

  it('skips completed operations whose preflight marker is not an aggregate preflight', () => {
    const { db } = setup();
    db.statement(
      `INSERT INTO operations (id, kind, run_id, project_id, status, intent_at, proposal_digest, preflight_result) VALUES ('op-other', 'file_apply', 1, 1, 'completed', '2026-01-01', 'x', '{"kind":"other"}')`,
    ).run();
    expect(reconcileF6AppliedAggregates(db)).toBe(0);
    db.close();
  });

  it('skips malformed preflight evidence during reconciliation', () => {
    const { db } = setup();
    db.statement(
      `INSERT INTO operations (id, kind, run_id, project_id, status, intent_at, proposal_digest, preflight_result) VALUES ('op-bad', 'file_apply', 1, 1, 'completed', '2026-01-01', 'x', 'not-json')`,
    ).run();
    expect(reconcileF6AppliedAggregates(db)).toBe(0);
    db.close();
  });
});
