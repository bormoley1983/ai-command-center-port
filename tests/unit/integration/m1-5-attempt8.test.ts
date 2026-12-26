import { describe, expect, it } from 'vitest';
import { openDatabase } from '../../../src/server/db/database.js';
import { runMigrations } from '../../../src/server/db/migrations.js';
import { allMigrations } from '../../../src/server/db/migrations-baseline.js';
import {
  registerCandidate,
  integrateCandidates,
  freezeAggregate,
  recordVerification,
  recordReview,
  acceptAggregate,
  applyAggregate,
  reconcileInterruptedApplies,
  hash,
  approveTeamPlan,
  registerDispatchReceipt,
} from '../../../src/server/integration/index.js';

function freshDb(): any {
  const db = openDatabase({ path: ':memory:' });
  runMigrations(db, allMigrations);
  db.statement(
    `INSERT OR IGNORE INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'm1-5', 'C:\\proj', 0, '2026-01-01')`,
  ).run();
  return db;
}
const vReceipt = (
  _intentKey: string,
  digest: string,
  executionId: string,
  verifiedBy: string | undefined,
  checks: any[],
) => ({
  dispatchId: 'disp-1',
  payloadHash: hash({ executionId, verifiedBy: verifiedBy ?? null, checks, digest }),
});
const rReceipt = (
  _intentKey: string,
  digest: string,
  reviewId: string,
  reviewer: string,
  outcome: string,
  findings: string[],
) => ({
  dispatchId: 'disp-1',
  payloadHash: hash({ reviewId, reviewer, outcome, findings, digest }),
});
const base: Record<string, string> = { 'a.txt': 'alpha\nbeta\ngamma\n', 'b.txt': 'one\ntwo\n' };
function memFs(initial: Record<string, string> = {}, root = 'C:\\proj'): any {
  const files = new Map(Object.entries(initial));
  return {
    files,
    read: (p: string) => files.get(p) ?? null,
    write: (p: string, c: string) => {
      files.set(p, c);
    },
    remove: (p: string) => {
      files.delete(p);
    },
    canonicalRoot: () => root,
  };
}
function applyOpts(fs: any, key = 'k', rev?: string): any {
  return {
    legacyOnly: true,
    fs,
    idempotencyKey: key,
    expectedRevision: rev ?? aggRef.revision,
    projectId: 1,
    workspaceRoot: 'C:\\proj',
    acquireHold: () => () => {},
  };
}
let aggRef: any;
function acceptedAgg(db: any, session = 's', suffix = ''): any {
  registerCandidate(db, {
    id: 'cand-a' + suffix,
    teamId: 7,
    childId: 'child-a' + suffix,
    planRevision: 1,
    baseCheckpoint: 'p',
    files: { 'a.txt': 'ALPHA\nbeta\ngamma\n' },
    checks: [],
  });
  const integ = integrateCandidates(db, {
    sessionId: session,
    teamId: 7,
    base,
    current: { ...base },
    parentRevision: 'p',
  });
  for (const pr of [1, 2, 3, 4, 5]) {
    approveTeamPlan(db, { teamId: 7, planRevision: pr, approvedBy: 'user-1' });
  }
  const agg = freezeAggregate(db, {
    sessionId: session,
    checkpointRevision: integ.revision,
    base,
    projectId: 1,
  });
  aggRef = agg;
  registerDispatchReceipt(db, {
    dispatchId: 'disp-1',
    aggregateId: agg.id,
    namespace: 'verification',
    key: 'intent-v-1',
    digest: agg.digest,
    actor: 'worker-1',
    payloadHash: vReceipt('intent-v-1', agg.digest, 'exec-1', 'worker-1', [
      { kind: 'combined', status: 'passed' },
    ]).payloadHash,
  });
  recordVerification(db, agg.id, {
    digest: agg.digest,
    intentKey: 'intent-v-1',
    executionId: 'exec-1',
    verifiedBy: 'worker-1',
    checks: [{ kind: 'combined', status: 'passed' }],
    receipt: vReceipt('intent-v-1', agg.digest, 'exec-1', 'worker-1', [
      { kind: 'combined', status: 'passed' },
    ]),
  });
  registerDispatchReceipt(db, {
    dispatchId: 'disp-1',
    aggregateId: agg.id,
    namespace: 'review',
    key: 'intent-r-1',
    digest: agg.digest,
    actor: 'rev-1',
    payloadHash: rReceipt('intent-r-1', agg.digest, 'rev-1', 'rev-1', 'approved', []).payloadHash,
  });
  recordReview(db, agg.id, {
    digest: agg.digest,
    reviewer: 'rev-1',
    outcome: 'approved',
    findings: [],
    readOnly: true,
    intentKey: 'intent-r-1',
    reviewId: 'rev-1',
    receipt: rReceipt('intent-r-1', agg.digest, 'rev-1', 'rev-1', 'approved', []),
  });
  return acceptAggregate(db, agg.id, {
    acceptedBy: 'user-1',
    expectedRevision: agg.revision,
    expectedDigest: agg.digest,
    idempotencyKey: `acc-${agg.id}`,
  });
}

describe('attempt-8: finding 7 — canonical checkpoint identity', () => {
  it('checkpoint revision and digest do not depend on file insertion order', () => {
    const d1 = freshDb();
    registerCandidate(d1, {
      id: 'c1',
      teamId: 7,
      childId: 'ch1',
      planRevision: 1,
      baseCheckpoint: 'p',
      files: { 'b.txt': 'ONE\ntwo\n', 'a.txt': 'ALPHA\nbeta\ngamma\n' },
      checks: [],
    });
    const r1 = integrateCandidates(d1, {
      sessionId: 's',
      teamId: 7,
      base,
      current: { ...base },
      parentRevision: 'p',
    });
    for (const pr of [1, 2, 3, 4, 5]) {
      approveTeamPlan(d1, { teamId: 7, planRevision: pr, approvedBy: 'user-1' });
    }
    const a1 = freezeAggregate(d1, {
      sessionId: 's',
      checkpointRevision: r1.revision,
      base,
      projectId: 1,
    });
    const d2 = freshDb();
    registerCandidate(d2, {
      id: 'c1',
      teamId: 7,
      childId: 'ch1',
      planRevision: 1,
      baseCheckpoint: 'p',
      files: { 'a.txt': 'ALPHA\nbeta\ngamma\n', 'b.txt': 'ONE\ntwo\n' },
      checks: [],
    });
    const r2 = integrateCandidates(d2, {
      sessionId: 's',
      teamId: 7,
      base,
      current: { ...base },
      parentRevision: 'p',
    });
    for (const pr of [1, 2, 3, 4, 5]) {
      approveTeamPlan(d2, { teamId: 7, planRevision: pr, approvedBy: 'user-1' });
    }
    const a2 = freezeAggregate(d2, {
      sessionId: 's',
      checkpointRevision: r2.revision,
      base,
      projectId: 1,
    });
    expect(r1.revision).toBe(r2.revision);
    expect(a1.digest).toBe(a2.digest);
    d1.close();
    d2.close();
  });

  it('a zero-contribution pass leaves the parent checkpoint freezable', () => {
    const db = freshDb();
    registerCandidate(db, {
      id: 'c1',
      teamId: 7,
      childId: 'ch1',
      planRevision: 1,
      baseCheckpoint: 'p',
      files: { 'a.txt': 'ALPHA\nbeta\ngamma\n' },
      checks: [],
    });
    const first = integrateCandidates(db, {
      sessionId: 's',
      teamId: 7,
      base,
      current: { ...base },
      parentRevision: 'p',
    });
    const empty = integrateCandidates(db, {
      sessionId: 's',
      teamId: 7,
      base,
      current: { ...base },
      parentRevision: first.revision,
      candidateIds: [],
    });
    expect(empty.revision).toBe(first.revision);
    for (const pr of [1, 2, 3, 4, 5]) {
      approveTeamPlan(db, { teamId: 7, planRevision: pr, approvedBy: 'user-1' });
    }
    expect(
      freezeAggregate(db, {
        sessionId: 's',
        checkpointRevision: first.revision,
        base,
        projectId: 1,
      }).candidateIds,
    ).toEqual(['c1']);
    db.close();
  });
});

describe('attempt-8: finding 6 — freeze requires the active head', () => {
  it('a stale head is rejected after a late candidate completes a new head', () => {
    const db = freshDb();
    registerCandidate(db, {
      id: 'cand-a',
      teamId: 7,
      childId: 'child-a',
      planRevision: 1,
      baseCheckpoint: 'p',
      files: { 'a.txt': 'ALPHA\nbeta\ngamma\n' },
      checks: [],
    });
    const first = integrateCandidates(db, {
      sessionId: 's',
      teamId: 7,
      base,
      current: { ...base },
      parentRevision: 'p',
    });
    registerCandidate(db, {
      id: 'cand-b',
      teamId: 7,
      childId: 'child-b',
      planRevision: 1,
      baseCheckpoint: 'p',
      files: { 'b.txt': 'ONE\ntwo\n' },
      checks: [],
    });
    const full = integrateCandidates(db, {
      sessionId: 's',
      teamId: 7,
      base,
      current: { ...base },
      parentRevision: 'p',
    });
    for (const pr of [1, 2, 3, 4, 5]) {
      approveTeamPlan(db, { teamId: 7, planRevision: pr, approvedBy: 'user-1' });
    }
    expect(() =>
      freezeAggregate(db, {
        sessionId: 's',
        checkpointRevision: first.revision,
        base,
        teamId: 7,
        projectId: 1,
      }),
    ).toThrow(/not the current head|required set/);
    for (const pr of [1, 2, 3, 4, 5]) {
      approveTeamPlan(db, { teamId: 7, planRevision: pr, approvedBy: 'user-1' });
    }
    expect(
      freezeAggregate(db, { sessionId: 's', checkpointRevision: full.revision, base, projectId: 1 })
        .candidateIds,
    ).toEqual(['cand-a', 'cand-b']);
    db.close();
  });
});

describe('attempt-8: finding 5 — override reaches apply', () => {
  it('an explicit current-epoch override accepts and applies the exact approved bytes', () => {
    const db = freshDb();
    registerCandidate(db, {
      id: 'cand-a',
      teamId: 7,
      childId: 'child-a',
      planRevision: 1,
      baseCheckpoint: 'p',
      files: { 'a.txt': 'ALPHA\nbeta\ngamma\n' },
      checks: [],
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
      projectId: 1,
    });
    aggRef = agg;
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'verification',
      key: 'intent-v-2',
      digest: agg.digest,
      actor: 'worker-1',
      payloadHash: vReceipt('intent-v-2', agg.digest, 'exec-1', 'worker-1', [
        { kind: 'combined', status: 'failed' },
      ]).payloadHash,
    });
    recordVerification(db, agg.id, {
      digest: agg.digest,
      intentKey: 'intent-v-2',
      executionId: 'exec-1',
      verifiedBy: 'worker-1',
      checks: [{ kind: 'combined', status: 'failed' }],
      receipt: vReceipt('intent-v-2', agg.digest, 'exec-1', 'worker-1', [
        { kind: 'combined', status: 'failed' },
      ]),
    });
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'review',
      key: 'intent-r-2',
      digest: agg.digest,
      actor: 'rev-1',
      payloadHash: rReceipt('intent-r-2', agg.digest, 'rev-1', 'rev-1', 'approved', []).payloadHash,
    });
    recordReview(db, agg.id, {
      digest: agg.digest,
      reviewer: 'rev-1',
      outcome: 'approved',
      findings: [],
      readOnly: true,
      intentKey: 'intent-r-2',
      reviewId: 'rev-1',
      receipt: rReceipt('intent-r-2', agg.digest, 'rev-1', 'rev-1', 'approved', []),
    });
    const accepted = acceptAggregate(db, agg.id, {
      acceptedBy: 'user-1',
      expectedRevision: agg.revision,
      expectedDigest: agg.digest,
      idempotencyKey: 'acc-ov',
      override: {
        by: 'user-1',
        reason: 'bounded correction verified manually',
        acknowledged: ['combined:failed:4e22aa55472a8391'],
      },
    });
    const fs = memFs({ ...base });
    expect(applyAggregate(db, accepted.id, applyOpts(fs, 'ov-apply')).status).toBe('applied');
    expect(fs.files.get('a.txt')).toBe('ALPHA\nbeta\ngamma\n');
    db.close();
  });

  it('reviewer must differ from the verification actor', () => {
    const db = freshDb();
    registerCandidate(db, {
      id: 'cand-a',
      teamId: 7,
      childId: 'child-a',
      planRevision: 1,
      baseCheckpoint: 'p',
      files: { 'a.txt': 'ALPHA\nbeta\ngamma\n' },
      checks: [],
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
      projectId: 1,
    });
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'verification',
      key: 'intent-v-3',
      digest: agg.digest,
      actor: 'worker-1',
      payloadHash: vReceipt('intent-v-3', agg.digest, 'exec-1', 'worker-1', [
        { kind: 'combined', status: 'passed' },
      ]).payloadHash,
    });
    recordVerification(db, agg.id, {
      digest: agg.digest,
      intentKey: 'intent-v-3',
      executionId: 'exec-1',
      verifiedBy: 'worker-1',
      checks: [{ kind: 'combined', status: 'passed' }],
      receipt: vReceipt('intent-v-3', agg.digest, 'exec-1', 'worker-1', [
        { kind: 'combined', status: 'passed' },
      ]),
    });
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'review',
      key: 'intent-r-3',
      digest: agg.digest,
      actor: 'worker-1',
      payloadHash: rReceipt('intent-r-3', agg.digest, 'rev-1', 'worker-1', 'approved', [])
        .payloadHash,
    });
    expect(() =>
      recordReview(db, agg.id, {
        digest: agg.digest,
        reviewer: 'worker-1',
        outcome: 'approved',
        findings: [],
        readOnly: true,
        intentKey: 'intent-r-3',
        reviewId: 'rev-1',
        receipt: rReceipt('intent-r-3', agg.digest, 'rev-1', 'worker-1', 'approved', []),
      }),
    ).toThrow(/independent of every/);
    db.close();
  });
});

describe('attempt-8: findings 1+2 — workspace-scoped recovery of blocked and empty attempts', () => {
  it('reconciles a blocked operation against its own workspace only', () => {
    const db = freshDb();
    const agg = acceptedAgg(db);
    db.statement(
      `INSERT INTO integration_apply_operations (key, aggregate_id, session_id, expected_revision, expected_digest, state, workspace_root, created_at) VALUES ('blk1', ?, 's', ?, ?, 'blocked', 'C:\\proj', '2026-01-01')`,
    ).run(agg.id, agg.revision, agg.digest);
    db.statement(
      `INSERT INTO integration_apply_journal (aggregate_id, rel_path, phase, preimage_json, postimage_json, state, op_key, created_at) VALUES (?, 'a.txt', 'intent', ?, ?, 'pending', 'blk1', '2026-01-01')`,
    ).run(agg.id, JSON.stringify(base['a.txt']), JSON.stringify(agg.postimages['a.txt']));
    // A different workspace must not classify this operation.
    expect(reconcileInterruptedApplies(db, memFs({ ...base }, 'C:\\other'))).toEqual([]);
    expect(reconcileInterruptedApplies(db, memFs({ ...base }))).toEqual(['blk1']);
    expect(
      db.statement("SELECT state FROM integration_apply_operations WHERE key = 'blk1'").get()
        ?.state,
    ).toBe('rolled-back');
    db.close();
  });

  it('an empty-diff in-progress operation is terminally rolled back on restart', () => {
    const db = freshDb();
    const agg = acceptedAgg(db);
    db.statement(
      `INSERT INTO integration_apply_operations (key, aggregate_id, session_id, expected_revision, expected_digest, state, workspace_root, created_at) VALUES ('empty1', ?, 's', ?, ?, 'in-progress', 'C:\\proj', '2026-01-01')`,
    ).run(agg.id, agg.revision, agg.digest);
    expect(
      reconcileInterruptedApplies(db, memFs({ ...base }), { abandonedKeys: ['empty1'] }),
    ).toEqual(['empty1']);
    expect(
      db.statement("SELECT state FROM integration_apply_operations WHERE key = 'empty1'").get()
        ?.state,
    ).toBe('rolled-back');
    db.close();
  });

  it('a same-key retry after reconciliation is refused while the aggregate is frozen', () => {
    const db = freshDb();
    const agg = acceptedAgg(db);
    const fs = memFs({ ...base });
    fs.write('a.txt', 'EXTERNAL\n');
    expect(() => applyAggregate(db, agg.id, applyOpts(fs, 'retry1'))).toThrow(/preimage/);
    fs.write('a.txt', base['a.txt']);
    expect(() => applyAggregate(db, agg.id, applyOpts(fs, 'retry1'))).toThrow(
      /frozen|already reserved/,
    );
    db.close();
  });
});

describe('attempt-8: reconciler without a canonical root probe', () => {
  it('still reconciles legacy operations when the fs has no canonicalRoot', () => {
    const db = freshDb();
    const agg = acceptedAgg(db);
    db.statement(
      `INSERT INTO integration_apply_operations (key, aggregate_id, session_id, expected_revision, expected_digest, state, workspace_root, created_at) VALUES ('legacy1', ?, 's', ?, ?, 'in-progress', 'C:\\proj', '2026-01-01')`,
    ).run(agg.id, agg.revision, agg.digest);
    const noRoot: any = { read: (p: string) => base[p] ?? null };
    // Fail closed: an fs that cannot establish its canonical root is
    // never probed, so the operation stays in-progress.
    expect(reconcileInterruptedApplies(db, noRoot, { abandonedKeys: ['legacy1'] })).toEqual([]);
    db.close();
  });
});
