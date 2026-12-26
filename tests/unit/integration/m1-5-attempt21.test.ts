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
  revokeTeamPlan,
  issueDispatch,
  mintDispatchReceipt,
  recordEvidenceFromDispatch,
  createAggregateF6Plan,
  applyAggregateViaF6,
  reconcileF6AppliedAggregates,
  applyAggregate,
  getAggregate,
  registerDispatchLifecycle,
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
  const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'm15-a21-')));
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
        `INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (?, 'default', 'a21', '', 'open', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
      )
      .run(projectId).lastInsertRowid,
  );
  const runId = Number(
    db
      .statement(
        `INSERT INTO runs (card_id, project_id, goal, state, created_at, updated_at) VALUES (?, ?, 'a21', 'active', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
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

describe('attempt-21: issueDispatch provenance', () => {
  it('mints only against server-issued dispatches with a matching actor', () => {
    const { db, projectId, runId } = setup();
    const agg = buildAccepted(db, projectId, runId);
    expect(() =>
      mintDispatchReceipt(db, {
        dispatchId: 'fabricated',
        aggregateId: agg.id,
        namespace: 'verification',
        key: 'iv-x',
        digest: agg.digest,
        actor: 'worker-1',
        payload: {},
      }),
    ).toThrow(/not issued through issueDispatch/);
    const d = issueDispatch(db, { actor: 'other' }).dispatchId;
    expect(() =>
      mintDispatchReceipt(db, {
        dispatchId: d,
        aggregateId: agg.id,
        namespace: 'verification',
        key: 'iv-y',
        digest: agg.digest,
        actor: 'worker-1',
        payload: {},
      }),
    ).toThrow(/issued actor/);
    const a = issueDispatch(db, { actor: 'worker-1' }).dispatchId;
    const b = issueDispatch(db, { actor: 'worker-1' }).dispatchId;
    expect(a).not.toBe(b);
    db.close();
  });
});

describe('attempt-21: apply-time authority revalidation', () => {
  it('refuses applyAggregateViaF6 when the plan approval is revoked after planning', () => {
    const { sandbox, db, projectId, runId } = setup();
    const agg = buildAccepted(db, projectId, runId);
    createAggregateF6Plan(db, agg.id, {
      runId,
      projectId,
      contentOptions: { privateDataDir: join(sandbox, 'private') },
    });
    revokeTeamPlan(db, { teamId: 7, planRevision: 3 });
    expect(() =>
      applyAggregateViaF6(db, agg.id, {
        runId,
        projectId,
        backend: new FsBackend(),
        contentOptions: { privateDataDir: join(sandbox, 'private') },
      }),
    ).toThrow();
    db.close();
  });

  it('refuses reconciliation when the completed operation digest differs from the aggregate', () => {
    const { sandbox, db, projectId, runId } = setup();
    const agg = buildAccepted(db, projectId, runId);
    applyAggregateViaF6(db, agg.id, {
      runId,
      projectId,
      backend: new FsBackend(),
      contentOptions: { privateDataDir: join(sandbox, 'private') },
    });
    db.statement("UPDATE integration_aggregates SET status = 'accepted' WHERE id = ?").run(agg.id);
    db.statement(
      "UPDATE operations SET proposal_digest = 'tampered' WHERE preflight_result LIKE '%m1-5-aggregate-preflight%'",
    ).run();
    expect(reconcileF6AppliedAggregates(db)).toBe(0);
    expect(getAggregate(db, agg.id).status).toBe('accepted');
    db.close();
  });
});

describe('attempt-21: bridge guards', () => {
  it('refuses planning for a project different from the aggregate binding', () => {
    const { sandbox, db, projectId, runId } = setup();
    const agg = buildAccepted(db, projectId, runId);
    expect(() =>
      createAggregateF6Plan(db, agg.id, {
        runId,
        projectId: projectId + 99,
        contentOptions: { privateDataDir: join(sandbox, 'private') },
      }),
    ).toThrow(/bound to project/);
    db.close();
  });
  it('registerDispatchLifecycle still guards empty ids', () => {
    const { db } = setup();
    expect(() => registerDispatchLifecycle(db, { dispatchId: '', actor: 'x' })).toThrow(
      /requires dispatchId and actor/,
    );
    db.close();
  });
});

describe('attempt-21: legacy apply gate', () => {
  it('refuses legacy applyAggregate without legacyOnly acknowledgement', () => {
    const { db, projectId, runId } = setup();
    const agg = buildAccepted(db, projectId, runId);
    const files = new Map<string, string>([['a.txt', 'alpha\nbeta\ngamma\n']]);
    const fs: any = {
      read: (p: string) => files.get(p) ?? null,
      write: (p: string, c: string) => void files.set(p, c),
      remove: (p: string) => void files.delete(p),
      canonicalRoot: () => 'C:\\proj',
    };
    expect(() =>
      applyAggregate(db, agg.id, {
        fs,
        idempotencyKey: 'k',
        expectedRevision: agg.revision,
        projectId,
        workspaceRoot: 'C:\\proj',
        acquireHold: () => () => {},
      }),
    ).toThrow(/test-only/);
    db.close();
  });
});
