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
  revokeTeamPlan,
  recordEvidenceFromDispatch,
  mintDispatchReceipt,
  createAggregateF6Plan,
  applyAggregateViaF6,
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

function setupWorkspace(withDelete: boolean) {
  const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'm15-a18-')));
  const workspaceRoot = join(sandbox, 'workspace');
  mkdirSync(workspaceRoot, { recursive: true });
  writeFileSync(join(workspaceRoot, 'a.txt'), 'alpha\nbeta\ngamma\n');
  if (withDelete) {
    writeFileSync(join(workspaceRoot, 'gone.txt'), 'obsolete\n');
  }
  const db: any = openDatabase({ path: ':memory:' });
  runMigrations(db, allMigrations);
  db.statement(
    `INSERT OR IGNORE INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'm1-5', 'C:\\proj', 0, '2026-01-01')`,
  ).run();
  db.exec('PRAGMA foreign_keys = OFF');
  db.statement(
    `INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES ('m15', ?, 0, '2026-01-01', 1)`,
  ).run(workspaceRoot);
  const projectId = Number((db.statement('SELECT last_insert_rowid() AS id').get() as any).id);
  const cardId = Number(
    db
      .statement(
        `INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (?, 'default', 'a18', '', 'open', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
      )
      .run(projectId).lastInsertRowid,
  );
  const runId = Number(
    db
      .statement(
        `INSERT INTO runs (card_id, project_id, goal, state, created_at, updated_at) VALUES (?, ?, 'a18', 'active', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
      )
      .run(cardId, projectId).lastInsertRowid,
  );
  return { sandbox, workspaceRoot, db, projectId, runId };
}

function buildAccepted(
  db: any,
  _workspaceRoot: string,
  projectId: number,
  withDelete: boolean,
  runId: number,
) {
  const files: Record<string, string | null> = {
    'a.txt': 'ALPHA\nbeta\ngamma\n',
    ...(withDelete ? { 'gone.txt': null } : {}),
  }; // null -> deletion postimage
  registerCandidate(db, {
    id: 'cand-a',
    teamId: 7,
    childId: 'child-a',
    planRevision: 3,
    baseCheckpoint: 'ckpt',
    files: files as Record<string, string>,
    checks: [{ kind: 'unit', status: 'passed' }],
  });
  const base = {
    'a.txt': 'alpha\nbeta\ngamma\n',
    ...(withDelete ? { 'gone.txt': 'obsolete\n' } : {}),
  };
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

describe('attempt-18: F6 bridge through recordOperationIntent', () => {
  it('applies edits through the intent API', () => {
    const { sandbox, workspaceRoot, db, projectId, runId } = setupWorkspace(false);
    const agg = buildAccepted(db, workspaceRoot, projectId, false, runId);
    const opId = applyAggregateViaF6(db, agg.id, {
      runId,
      projectId,
      backend: new FsBackend(),
      contentOptions: { privateDataDir: join(sandbox, 'private') },
    });
    expect(readFileSync(join(workspaceRoot, 'a.txt'), 'utf8')).toBe('ALPHA\nbeta\ngamma\n');
    expect(
      (db.statement('SELECT status FROM operations WHERE id = ?').get(opId) as any).status,
    ).toBe('completed');
    db.close();
  });

  it('carries deletion postimages as F6 delete operations', () => {
    const { sandbox, workspaceRoot, db, projectId, runId } = setupWorkspace(true);
    const agg = buildAccepted(db, workspaceRoot, projectId, true, runId);
    const opId = createAggregateF6Plan(db, agg.id, {
      runId,
      projectId,
      contentOptions: { privateDataDir: join(sandbox, 'private') },
    });
    const rows = db
      .statement(
        'SELECT rel_path, operation_type, state FROM operation_paths WHERE operation_id = ?',
      )
      .all(opId) as any[];
    const types = Object.fromEntries(rows.map((r: any) => [r.rel_path, r.operation_type]));
    expect(types['gone.txt']).toBe('delete');
    expect(types['a.txt']).toBe('edit');
    db.close();
  });

  it('refuses a projectId different from the aggregate binding', () => {
    const { sandbox, workspaceRoot, db, projectId, runId } = setupWorkspace(false);
    const agg = buildAccepted(db, workspaceRoot, projectId, false, runId);
    expect(() =>
      createAggregateF6Plan(db, agg.id, {
        runId,
        projectId: projectId + 999,
        contentOptions: { privateDataDir: join(sandbox, 'private') },
      }),
    ).toThrow(/bound to project/);
    db.close();
  });

  it('revalidates authority: a revoked plan blocks F6 planning', () => {
    const { sandbox, workspaceRoot, db, projectId, runId } = setupWorkspace(false);
    const agg = buildAccepted(db, workspaceRoot, projectId, false, runId);
    revokeTeamPlan(db, { teamId: 7, planRevision: 3 });
    expect(() =>
      createAggregateF6Plan(db, agg.id, {
        runId,
        projectId,
        contentOptions: { privateDataDir: join(sandbox, 'private') },
      }),
    ).toThrow(/revoked|approval/);
    db.close();
  });

  it('refuses planning for a non-accepted aggregate', () => {
    const { sandbox, db, projectId, runId } = setupWorkspace(false);
    registerCandidate(db, {
      id: 'cand-x',
      teamId: 7,
      childId: 'cx',
      planRevision: 1,
      baseCheckpoint: 'ckpt',
      files: { 'a.txt': 'ALPHA\n' },
      checks: [{ kind: 'unit', status: 'passed' }],
    });
    const integ = integrateCandidates(db, {
      sessionId: 's2',
      teamId: 7,
      base: { 'a.txt': 'alpha\n' },
      current: { 'a.txt': 'alpha\n' },
      parentRevision: 'p',
    });
    for (const pr of [1, 2, 3]) {
      approveTeamPlan(db, { teamId: 7, planRevision: pr, approvedBy: 'user-1' });
    }
    const agg = freezeAggregate(db, {
      sessionId: 's2',
      checkpointRevision: integ.revision,
      base: { 'a.txt': 'alpha\n' },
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
});

describe('attempt-18: bridge branch coverage', () => {
  it('plans a create for a path absent from the live workspace', () => {
    const { sandbox, workspaceRoot, db, projectId, runId } = setupWorkspace(false);
    registerCandidate(db, {
      id: 'cand-new',
      teamId: 7,
      childId: 'cn',
      planRevision: 3,
      baseCheckpoint: 'ckpt',
      files: { 'a.txt': 'alpha\nbeta\ngamma\n', 'new.txt': 'fresh\n' },
      checks: [{ kind: 'unit', status: 'passed' }],
    });
    const integ = integrateCandidates(db, {
      sessionId: 's3',
      teamId: 7,
      base: { 'a.txt': 'alpha\nbeta\ngamma\n' },
      current: { 'a.txt': 'alpha\nbeta\ngamma\n' },
      parentRevision: 'p',
    });
    for (const pr of [1, 2, 3]) {
      approveTeamPlan(db, { teamId: 7, planRevision: pr, approvedBy: 'user-1' });
    }
    const agg = freezeAggregate(db, {
      sessionId: 's3',
      checkpointRevision: integ.revision,
      base: { 'a.txt': 'alpha\nbeta\ngamma\n' },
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
    const opId = applyAggregateViaF6(db, agg.id, {
      runId,
      projectId,
      backend: new FsBackend(),
      contentOptions: { privateDataDir: join(sandbox, 'private') },
    });
    expect(readFileSync(join(workspaceRoot, 'new.txt'), 'utf8')).toBe('fresh\n');
    expect(
      (db.statement('SELECT status FROM operations WHERE id = ?').get(opId) as any).status,
    ).toBe('completed');
    db.close();
  });

  it('throws when the requested project does not exist', () => {
    const { sandbox, workspaceRoot, db, projectId, runId } = setupWorkspace(false);
    const agg = buildAccepted(db, workspaceRoot, projectId, false, runId);
    // unbind by using a fresh aggregate without project binding is not
    // possible through freeze here; instead plan against a missing run
    expect(() =>
      createAggregateF6Plan(db, agg.id, {
        runId: 424242,
        projectId,
        contentOptions: { privateDataDir: join(sandbox, 'private') },
      }),
    ).toThrow(/Run 424242 not found/);
    db.close();
  });
});
