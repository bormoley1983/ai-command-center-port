import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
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
  reconcileF6AppliedAggregates,
  getAggregate,
} from '../../../src/server/integration/index.js';

function setup() {
  const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'f6b2-')));
  const workspaceRoot = join(sandbox, 'workspace');
  mkdirSync(workspaceRoot, { recursive: true });
  writeFileSync(join(workspaceRoot, 'a.txt'), 'alpha\nbeta\ngamma\n');
  const db: any = openDatabase({ path: join(sandbox, 'app.db') });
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

describe('f6-bridge branch gaps 3', () => {
  it('plans without contentOptions (?? {} fallbacks at lines 81/98)', () => {
    const s = setup();
    const agg = buildAccepted(s.db, s.projectId, s.runId, { includeNew: true });
    const opId = createAggregateF6Plan(s.db, agg.id, { runId: s.runId, projectId: s.projectId });
    expect(opId).toBeTruthy();
    s.db.close();
  });
  it('refuses planning when acceptance decisionId is cleared (line 164)', () => {
    const s = setup();
    const agg = buildAccepted(s.db, s.projectId, s.runId);
    s.db.statement('UPDATE integration_aggregates SET decision_id = NULL WHERE id = ?').run(agg.id);
    expect(() => createAggregateF6Plan(s.db, agg.id, opts(s))).toThrow(/no acceptance decision/);
    s.db.close();
  });
  it('reconcile skips when decisionId is non-null but mismatches row (line 189 loc1)', () => {
    const s = setup();
    const agg = buildAccepted(s.db, s.projectId, s.runId);
    insertCompleted(
      s,
      'op-wrong-decision',
      JSON.stringify({ kind: 'm1-5-aggregate-preflight', aggregateId: agg.id }),
      agg.digest,
      'some-other-decision',
      s.projectId,
    );
    expect(reconcileF6AppliedAggregates(s.db)).toBe(0);
    expect(getAggregate(s.db, agg.id).status).toBe('accepted');
    s.db.close();
  });
  it('treats a directory at a postimage-only path as absent and plans a create', () => {
    const s = setup();
    const agg = buildAccepted(s.db, s.projectId, s.runId, { includeNew: true });
    mkdirSync(join(s.workspaceRoot, 'new.txt'));
    const opId = createAggregateF6Plan(s.db, agg.id, opts(s));
    expect(opId).toBeTruthy();
    s.db.close();
  });
});
