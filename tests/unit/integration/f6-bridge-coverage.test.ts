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
  applyAggregateViaF6,
  applyPlannedAggregate,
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
  const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'f6cov-')));
  const workspaceRoot = join(sandbox, 'workspace');
  mkdirSync(workspaceRoot, { recursive: true });
  writeFileSync(join(workspaceRoot, 'a.txt'), 'alpha\nbeta\ngamma\n');
  writeFileSync(join(workspaceRoot, 'del.txt'), 'to delete\n');
  const db: any = openDatabase({ path: ':memory:' });
  runMigrations(db, allMigrations);
  db.statement(
    `INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES ('p', ?, 0, '2026-01-01', 1)`,
  ).run(workspaceRoot);
  const projectId = Number((db.statement('SELECT last_insert_rowid() AS id').get() as any).id);
  const cardId = Number(
    db
      .statement(
        `INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (?, 'default', 't', '', 'open', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
      )
      .run(projectId).lastInsertRowid,
  );
  const runId = Number(
    db
      .statement(
        `INSERT INTO runs (card_id, project_id, goal, state, created_at, updated_at) VALUES (?, ?, 't', 'active', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
      )
      .run(cardId, projectId).lastInsertRowid,
  );
  return { sandbox, workspaceRoot, db, projectId, runId };
}
function opts(s: ReturnType<typeof setup>) {
  return {
    runId: s.runId,
    projectId: s.projectId,
    contentOptions: { privateDataDir: join(s.sandbox, 'private') },
  };
}

function buildAccepted(
  db: any,
  projectId: number,
  runId: number,
  opts2: { includeDel?: boolean; includeNew?: boolean } = {},
) {
  const base: Record<string, string> = { 'a.txt': 'alpha\nbeta\ngamma\n' };
  if (opts2.includeDel) {
    base['del.txt'] = 'to delete\n';
  }
  const files: Record<string, string | null> = { 'a.txt': 'ALPHA\nbeta\ngamma\n' };
  if (opts2.includeDel) {
    files['del.txt'] = null as unknown as string;
  }
  if (opts2.includeNew) {
    files['new.txt'] = 'brand new\n';
  }
  registerCandidate(db, {
    id: 'cand-' + Math.random().toString(36).slice(2, 8),
    teamId: 7,
    childId: 'child-a',
    planRevision: 3,
    baseCheckpoint: 'ckpt',
    files: files as any,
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
    idempotencyKey: 'acc-' + Math.random().toString(36).slice(2, 6),
  });
  return agg;
}

describe('f6-bridge plan guards', () => {
  it('refuses projectId mismatch', () => {
    const s = setup();
    const agg = buildAccepted(s.db, s.projectId, s.runId);
    expect(() =>
      createAggregateF6Plan(s.db, agg.id, { ...opts(s), projectId: s.projectId + 1 }),
    ).toThrow(/bound to project/);
    s.db.close();
  });
  it('refuses missing decisionId (null out decision)', () => {
    const s = setup();
    const agg = buildAccepted(s.db, s.projectId, s.runId);
    s.db.statement('UPDATE integration_aggregates SET decision_id = NULL WHERE id = ?').run(agg.id);
    expect(() => createAggregateF6Plan(s.db, agg.id, opts(s))).toThrow(/no acceptance decision/);
    s.db.close();
  });
  it('refuses preimage-null but live file exists (create path)', () => {
    const s = setup();
    const agg = buildAccepted(s.db, s.projectId, s.runId, { includeNew: true });
    writeFileSync(join(s.workspaceRoot, 'new.txt'), 'surprise\n');
    expect(() => createAggregateF6Plan(s.db, agg.id, opts(s))).toThrow(
      /expected absent but a live file exists/,
    );
    s.db.close();
  });
  it('refuses preimage present but live file absent', () => {
    const s = setup();
    const agg = buildAccepted(s.db, s.projectId, s.runId);
    rmSync(join(s.workspaceRoot, 'a.txt'));
    expect(() => createAggregateF6Plan(s.db, agg.id, opts(s))).toThrow(
      /expected to contain the approved preimage but is absent/,
    );
    s.db.close();
  });
  it('refuses live digest mismatch', () => {
    const s = setup();
    const agg = buildAccepted(s.db, s.projectId, s.runId);
    writeFileSync(join(s.workspaceRoot, 'a.txt'), 'changed\n');
    expect(() => createAggregateF6Plan(s.db, agg.id, opts(s))).toThrow(
      /does not match the approved preimage/,
    );
    s.db.close();
  });
  it('plans and applies a create (new file) and delete (postimage null)', () => {
    const s = setup();
    const agg = buildAccepted(s.db, s.projectId, s.runId, { includeDel: true, includeNew: true });
    const opId = applyAggregateViaF6(s.db, agg.id, { ...opts(s), backend: new FsBackend() });
    expect(opId).toBeTruthy();
    expect(readFileSync(join(s.workspaceRoot, 'a.txt'), 'utf8')).toContain('ALPHA');
    expect(readFileSync(join(s.workspaceRoot, 'new.txt'), 'utf8')).toBe('brand new\n');
    expect(() => readFileSync(join(s.workspaceRoot, 'del.txt'), 'utf8')).toThrow();
    expect(getAggregate(s.db, agg.id).status).toBe('applied');
    s.db.close();
  });
  it('refuses planning when project row is missing (after binding check via direct row delete is unsafe; use unbound agg)', () => {
    const s = setup();
    const agg = buildAccepted(s.db, s.projectId, s.runId);
    // projectId null branch: unbind then plan (project lookup would also fail, but null check fires first)
    s.db.statement('UPDATE integration_aggregates SET project_id = NULL WHERE id = ?').run(agg.id);
    expect(() => createAggregateF6Plan(s.db, agg.id, opts(s))).toThrow(/no bound projectId/);
    s.db.close();
  });
});

describe('applyPlannedAggregate binding/refusal branches', () => {
  it('refuses unknown operation', () => {
    const s = setup();
    const agg = buildAccepted(s.db, s.projectId, s.runId);
    expect(() =>
      applyPlannedAggregate(s.db, agg.id, 'nope', { ...opts(s), backend: new FsBackend() }),
    ).toThrow(/operation nope not found/);
    s.db.close();
  });
  it('refuses foreign operation (plan for agg A, apply against agg B)', () => {
    const s = setup();
    const agg = buildAccepted(s.db, s.projectId, s.runId);
    const opId = createAggregateF6Plan(s.db, agg.id, opts(s));
    // Second accepted aggregate with different digest
    const agg2 = buildAccepted(s.db, s.projectId, s.runId);
    expect(() =>
      applyPlannedAggregate(s.db, agg2.id, opId, { ...opts(s), backend: new FsBackend() }),
    ).toThrow(/not bound to aggregate/);
    s.db.close();
  });
  it('refuses when live identity changed since planning, and compensates intent', () => {
    const s = setup();
    const agg = buildAccepted(s.db, s.projectId, s.runId);
    const opId = createAggregateF6Plan(s.db, agg.id, opts(s));
    writeFileSync(join(s.workspaceRoot, 'a.txt'), 'tampered\n');
    expect(() =>
      applyPlannedAggregate(s.db, agg.id, opId, { ...opts(s), backend: new FsBackend() }),
    ).toThrow(/changed since planning/);
    expect(
      s.db.statement('SELECT COUNT(*) AS n FROM operations WHERE id = ?').get(opId),
    ).toMatchObject({ n: 0 });
    s.db.close();
  });
  it('refuses second apply while hold exists (concurrent apply)', () => {
    const s = setup();
    const agg = buildAccepted(s.db, s.projectId, s.runId);
    const opId = createAggregateF6Plan(s.db, agg.id, opts(s));
    s.db
      .statement(
        'INSERT INTO integration_apply_holds (operation_id, project_id, acquired_at) VALUES (?, ?, ?)',
      )
      .run(opId, s.projectId, '2026-01-01');
    expect(() =>
      applyPlannedAggregate(s.db, agg.id, opId, { ...opts(s), backend: new FsBackend() }),
    ).toThrow(/already held/);
    s.db.close();
  });
  it('refuses when acceptance decision row is deleted', () => {
    const s = setup();
    const agg = buildAccepted(s.db, s.projectId, s.runId);
    const opId = createAggregateF6Plan(s.db, agg.id, opts(s));
    const aggNow = getAggregate(s.db, agg.id);
    s.db.exec('PRAGMA foreign_keys = OFF');
    s.db.statement('DELETE FROM run_decisions WHERE id = ?').run(aggNow.decisionId);
    expect(() =>
      applyPlannedAggregate(s.db, agg.id, opId, { ...opts(s), backend: new FsBackend() }),
    ).toThrow(/acceptance decision no longer exists/);
    s.db.close();
  });
});

describe('reconcileF6AppliedAggregates skip branches', () => {
  function insertCompleted(
    s: ReturnType<typeof setup>,
    id: string,
    preflight: string,
    digest: string | null,
    decision: string | null,
    projectId: number,
  ) {
    s.db.exec('PRAGMA foreign_keys = OFF');
    s.db
      .statement(
        `INSERT INTO operations (id, kind, run_id, project_id, status, intent_at, proposal_digest, decision_id, preflight_result) VALUES (?, 'file_apply', ?, ?, 'completed', '2026-01-01', ?, ?, ?)`,
      )
      .run(id, s.runId, projectId, digest, decision, preflight);
  }
  it('skips when digest mismatches', () => {
    const s = setup();
    const agg = buildAccepted(s.db, s.projectId, s.runId);
    insertCompleted(
      s,
      'op-digest',
      JSON.stringify({ kind: 'm1-5-aggregate-preflight', aggregateId: agg.id }),
      'wrong',
      getAggregate(s.db, agg.id).decisionId ?? null,
      s.projectId,
    );
    expect(reconcileF6AppliedAggregates(s.db)).toBe(0);
    expect(getAggregate(s.db, agg.id).status).toBe('accepted');
    s.db.close();
  });
  it('skips when decisionId mismatches or is null', () => {
    const s = setup();
    const agg = buildAccepted(s.db, s.projectId, s.runId);
    insertCompleted(
      s,
      'op-dec',
      JSON.stringify({ kind: 'm1-5-aggregate-preflight', aggregateId: agg.id }),
      agg.digest,
      'other-decision',
      s.projectId,
    );
    expect(reconcileF6AppliedAggregates(s.db)).toBe(0);
    s.db.close();
  });
  it('skips when kind mismatches but aggregateId present', () => {
    const s = setup();
    const agg = buildAccepted(s.db, s.projectId, s.runId);
    insertCompleted(
      s,
      'op-kind',
      JSON.stringify({ kind: 'other', aggregateId: agg.id }),
      agg.digest,
      getAggregate(s.db, agg.id).decisionId ?? null,
      s.projectId,
    );
    expect(reconcileF6AppliedAggregates(s.db)).toBe(0);
    s.db.close();
  });
  it('skips when aggregateId missing and when aggregate lookup throws', () => {
    const s = setup();
    insertCompleted(
      s,
      'op-noid',
      JSON.stringify({ kind: 'm1-5-aggregate-preflight' }),
      'x1',
      null,
      s.projectId,
    );
    insertCompleted(
      s,
      'op-ghost',
      JSON.stringify({ kind: 'm1-5-aggregate-preflight', aggregateId: 'ghost' }),
      'x2',
      null,
      s.projectId,
    );
    expect(reconcileF6AppliedAggregates(s.db)).toBe(0);
    s.db.close();
  });
  it('reconciles a matching completed operation to applied (count 1, then 0)', () => {
    const s = setup();
    const agg = buildAccepted(s.db, s.projectId, s.runId);
    insertCompleted(
      s,
      'op-ok',
      JSON.stringify({ kind: 'm1-5-aggregate-preflight', aggregateId: agg.id }),
      agg.digest,
      getAggregate(s.db, agg.id).decisionId ?? null,
      s.projectId,
    );
    expect(reconcileF6AppliedAggregates(s.db)).toBe(1);
    expect(getAggregate(s.db, agg.id).status).toBe('applied');
    expect(reconcileF6AppliedAggregates(s.db)).toBe(0);
    s.db.close();
  });
});
