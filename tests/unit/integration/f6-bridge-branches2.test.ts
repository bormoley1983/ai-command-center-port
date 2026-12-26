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
  const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'f6b2-')));
  const workspaceRoot = join(sandbox, 'workspace');
  mkdirSync(workspaceRoot, { recursive: true });
  writeFileSync(join(workspaceRoot, 'a.txt'), 'alpha\nbeta\ngamma\n');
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
const opts = (s: ReturnType<typeof setup>) => ({
  runId: s.runId,
  projectId: s.projectId,
  contentOptions: { privateDataDir: join(s.sandbox, 'private') },
});
function buildAccepted(
  db: any,
  projectId: number,
  runId: number,
  extra: { includeNew?: boolean } = {},
  accept = true,
) {
  const base: Record<string, string> = { 'a.txt': 'alpha\nbeta\ngamma\n' };
  const files: Record<string, string> = { 'a.txt': 'ALPHA\nbeta\ngamma\n' };
  if (extra.includeNew) {
    files['new.txt'] = 'brand new\n';
  }
  registerCandidate(db, {
    id: 'cand-' + Math.random().toString(36).slice(2, 8),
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
  if (accept) {
    acceptAggregate(db, agg.id, {
      acceptedBy: 'user-1',
      runId,
      expectedRevision: agg.revision,
      expectedDigest: agg.digest,
      idempotencyKey: 'acc-' + Math.random().toString(36).slice(2, 6),
    });
  }
  return agg;
}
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

describe('f6-bridge branch gaps 2', () => {
  it('refuses planning a non-accepted (frozen) aggregate', () => {
    const s = setup();
    const agg = buildAccepted(s.db, s.projectId, s.runId, {}, false);
    expect(() => createAggregateF6Plan(s.db, agg.id, opts(s))).toThrow(/must be accepted/);
    s.db.close();
  });
  it('refuses projectId mismatch', () => {
    const s = setup();
    const agg = buildAccepted(s.db, s.projectId, s.runId);
    expect(() =>
      createAggregateF6Plan(s.db, agg.id, { ...opts(s), projectId: s.projectId + 9 }),
    ).toThrow(/bound to project/);
    s.db.close();
  });
  it('refuses when project row is missing after binding passes', () => {
    const s = setup();
    const agg = buildAccepted(s.db, s.projectId, s.runId);
    s.db.exec('PRAGMA foreign_keys = OFF');
    s.db.statement('DELETE FROM projects WHERE id = ?').run(s.projectId);
    expect(() => createAggregateF6Plan(s.db, agg.id, opts(s))).toThrow(/not found/);
    s.db.close();
  });
  it('treats a live directory as absent for preflight (non-file lstat branch)', () => {
    const s = setup();
    const agg = buildAccepted(s.db, s.projectId, s.runId);
    rmSync(join(s.workspaceRoot, 'a.txt'));
    mkdirSync(join(s.workspaceRoot, 'a.txt'));
    expect(() => createAggregateF6Plan(s.db, agg.id, opts(s))).toThrow(/expected to contain/);
    s.db.close();
  });
  it('plans a postimage-only path (preimage missing -> null) and applies it', () => {
    const s = setup();
    const agg = buildAccepted(s.db, s.projectId, s.runId, { includeNew: true });
    const opId = applyAggregateViaF6(s.db, agg.id, { ...opts(s), backend: new FsBackend() });
    expect(opId).toBeTruthy();
    expect(readFileSync(join(s.workspaceRoot, 'new.txt'), 'utf8')).toBe('brand new\n');
    s.db.close();
  });
  it('refuses apply when project row deleted after planning', () => {
    const s = setup();
    const agg = buildAccepted(s.db, s.projectId, s.runId);
    const opId = createAggregateF6Plan(s.db, agg.id, opts(s));
    s.db.exec('PRAGMA foreign_keys = OFF');
    s.db.statement('DELETE FROM projects WHERE id = ?').run(s.projectId);
    expect(() =>
      applyPlannedAggregate(s.db, agg.id, opId, { ...opts(s), backend: new FsBackend() }),
    ).toThrow(/project .* not found/);
    s.db.close();
  });
  it('compensation skips non-intent operations on refusal', () => {
    const s = setup();
    const agg = buildAccepted(s.db, s.projectId, s.runId);
    const opId = createAggregateF6Plan(s.db, agg.id, opts(s));
    s.db.statement("UPDATE operations SET status = 'running' WHERE id = ?").run(opId);
    writeFileSync(join(s.workspaceRoot, 'a.txt'), 'tampered\n');
    expect(() =>
      applyPlannedAggregate(s.db, agg.id, opId, { ...opts(s), backend: new FsBackend() }),
    ).toThrow(/changed since planning/);
    expect(
      (s.db.statement('SELECT status FROM operations WHERE id = ?').get(opId) as any).status,
    ).toBe('running');
    s.db.close();
  });
  it('reconcile skips when projectId differs from aggregate binding', () => {
    const s = setup();
    const agg = buildAccepted(s.db, s.projectId, s.runId);
    insertCompleted(
      s,
      'op-proj',
      JSON.stringify({ kind: 'm1-5-aggregate-preflight', aggregateId: agg.id }),
      agg.digest,
      getAggregate(s.db, agg.id).decisionId ?? null,
      s.projectId + 5,
    );
    expect(reconcileF6AppliedAggregates(s.db)).toBe(0);
    expect(getAggregate(s.db, agg.id).status).toBe('accepted');
    s.db.close();
  });
  it('reconcile does not recount an already-applied aggregate', () => {
    const s = setup();
    const agg = buildAccepted(s.db, s.projectId, s.runId);
    insertCompleted(
      s,
      'op-done',
      JSON.stringify({ kind: 'm1-5-aggregate-preflight', aggregateId: agg.id }),
      agg.digest,
      getAggregate(s.db, agg.id).decisionId ?? null,
      s.projectId,
    );
    expect(reconcileF6AppliedAggregates(s.db)).toBe(1);
    expect(reconcileF6AppliedAggregates(s.db)).toBe(0);
    s.db.close();
  });
  it('reconcile ignores malformed preflight JSON', () => {
    const s = setup();
    insertCompleted(s, 'op-badjson', '{not json', 'x', null, s.projectId);
    expect(reconcileF6AppliedAggregates(s.db)).toBe(0);
    s.db.close();
  });
});
