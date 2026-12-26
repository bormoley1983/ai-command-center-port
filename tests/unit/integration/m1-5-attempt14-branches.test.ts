import { describe, it, expect } from 'vitest';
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
  rejectAggregate,
  applyAggregate,
  recoverAtStartup,
  acquireOwnershipLease,
  reconcileInterruptedApplies,
  mergeThreeWayText,
  createResolution,
  hash,
  approveTeamPlan,
  registerDispatchReceipt,
} from '../../../src/server/integration/index.js';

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
function freshDb(): any {
  const db: any = openDatabase({ path: ':memory:' });
  runMigrations(db, allMigrations);
  db.statement(
    `INSERT OR IGNORE INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'm1-5', 'C:\\proj', 0, '2026-01-01')`,
  ).run();
  return db;
}
function frozenAgg(db: any, suffix = '') {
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
    sessionId: 's',
    teamId: 7,
    base,
    current: { ...base },
    parentRevision: 'p',
  });
  for (const pr of [1, 2, 3, 4, 5]) {
    approveTeamPlan(db, { teamId: 7, planRevision: pr, approvedBy: 'user-1' });
  }
  return freezeAggregate(db, {
    sessionId: 's',
    checkpointRevision: integ.revision,
    base,
    projectId: 1,
  });
}

describe('attempt-14: freeze and accept guard branches', () => {
  it('freeze refuses while an apply operation is in flight', () => {
    const db = freshDb();
    const agg = frozenAgg(db);
    db.statement(
      `INSERT INTO integration_apply_operations (key, aggregate_id, session_id, expected_revision, expected_digest, state, created_at) VALUES ('flight', ?, 's', ?, ?, 'in-progress', '2026-01-01')`,
    ).run(agg.id, agg.revision, agg.digest);
    const integ2 = integrateCandidates(db, {
      sessionId: 's2',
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
        sessionId: 's2',
        checkpointRevision: integ2.revision,
        base,
        projectId: 1,
      }),
    ).toThrow(/in-flight/);
    db.close();
  });

  it('freeze rejects a base that does not match the checkpoint base identity', () => {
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
    expect(() =>
      freezeAggregate(db, {
        sessionId: 's',
        checkpointRevision: integ.revision,
        base: { 'a.txt': 'different\n' },
        projectId: 1,
      }),
    ).toThrow(/base does not match/);
    db.close();
  });

  it('freeze rejects when a new candidate was registered after integration', () => {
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
    registerCandidate(db, {
      id: 'cand-late',
      teamId: 7,
      childId: 'child-late',
      planRevision: 1,
      baseCheckpoint: 'p',
      files: { 'b.txt': 'ONE\ntwo\n' },
      checks: [],
    });
    for (const pr of [1, 2, 3, 4, 5]) {
      approveTeamPlan(db, { teamId: 7, planRevision: pr, approvedBy: 'user-1' });
    }
    expect(() =>
      freezeAggregate(db, {
        sessionId: 's',
        checkpointRevision: integ.revision,
        base,
        projectId: 1,
      }),
    ).toThrow(/required set does not match/);
    db.close();
  });

  it('accept rejects a non-frozen aggregate and shared execution/review ids', () => {
    const db = freshDb();
    const agg = frozenAgg(db);
    rejectAggregate(db, agg.id, { expectedRevision: agg.revision, idempotencyKey: 'rej-1' });
    expect(() =>
      acceptAggregate(db, agg.id, {
        acceptedBy: 'user-1',
        expectedRevision: agg.revision,
        expectedDigest: agg.digest,
        idempotencyKey: 'acc-after-reject',
      }),
    ).toThrow(/only a frozen aggregate/);
    const agg2 = frozenAgg(db, '-2');
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg2.id,
      namespace: 'verification',
      key: 'sh1',
      digest: agg2.digest,
      actor: 'w',
      payloadHash: vReceipt('sh1', agg2.digest, 'same-id', 'w', [
        { kind: 'combined', status: 'passed' },
      ]).payloadHash,
    });
    recordVerification(db, agg2.id, {
      digest: agg2.digest,
      intentKey: 'sh1',
      checks: [{ kind: 'combined', status: 'passed' }],
      verifiedBy: 'w',
      executionId: 'same-id',
      receipt: vReceipt('sh1', agg2.digest, 'same-id', 'w', [
        { kind: 'combined', status: 'passed' },
      ]),
    });
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg2.id,
      namespace: 'review',
      key: 'sh2',
      digest: agg2.digest,
      actor: 'r',
      payloadHash: rReceipt('sh2', agg2.digest, 'same-id', 'r', 'approved', []).payloadHash,
    });
    recordReview(db, agg2.id, {
      digest: agg2.digest,
      intentKey: 'sh2',
      reviewer: 'r',
      outcome: 'approved',
      findings: [],
      readOnly: true,
      reviewId: 'same-id',
      receipt: rReceipt('sh2', agg2.digest, 'same-id', 'r', 'approved', []),
    });
    expect(() =>
      acceptAggregate(db, agg2.id, {
        acceptedBy: 'user-1',
        expectedRevision: agg2.revision,
        expectedDigest: agg2.digest,
        idempotencyKey: 'acc-shared',
      }),
    ).toThrow(/share an execution id/);
    db.close();
  });

  it('override without acknowledgements and by an evidence actor throw', () => {
    const db = freshDb();
    const agg = frozenAgg(db);
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'verification',
      key: 'ov1',
      digest: agg.digest,
      actor: 'worker-1',
      payloadHash: vReceipt('ov1', agg.digest, 'e1', 'worker-1', [
        { kind: 'combined', status: 'failed' },
      ]).payloadHash,
    });
    recordVerification(db, agg.id, {
      digest: agg.digest,
      intentKey: 'ov1',
      checks: [{ kind: 'combined', status: 'failed' }],
      verifiedBy: 'worker-1',
      executionId: 'e1',
      receipt: vReceipt('ov1', agg.digest, 'e1', 'worker-1', [
        { kind: 'combined', status: 'failed' },
      ]),
    });
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'review',
      key: 'ov2',
      digest: agg.digest,
      actor: 'rev-1',
      payloadHash: rReceipt('ov2', agg.digest, 'r1', 'rev-1', 'approved', []).payloadHash,
    });
    recordReview(db, agg.id, {
      digest: agg.digest,
      intentKey: 'ov2',
      reviewer: 'rev-1',
      outcome: 'approved',
      findings: [],
      readOnly: true,
      reviewId: 'r1',
      receipt: rReceipt('ov2', agg.digest, 'r1', 'rev-1', 'approved', []),
    });
    expect(() =>
      acceptAggregate(db, agg.id, {
        acceptedBy: 'user-1',
        expectedRevision: agg.revision,
        expectedDigest: agg.digest,
        idempotencyKey: 'ov-noack',
        override: { by: 'user-1', reason: 'r' },
      }),
    ).toThrow(/acknowledge the specific adverse evidence/);
    expect(() =>
      acceptAggregate(db, agg.id, {
        acceptedBy: 'user-1',
        expectedRevision: agg.revision,
        expectedDigest: agg.digest,
        idempotencyKey: 'ov-actor',
        override: { by: 'worker-1', reason: 'r', acknowledged: ['combined:failed:whatever'] },
      }),
    ).toThrow(/acknowledge every adverse check/);
    db.close();
  });
});

describe('attempt-14: merge and resolution guards', () => {
  it('mergeThreeWayText conflicts on same-gap insertions and overlapping edits', () => {
    expect(mergeThreeWayText('a\nb', 'a\nX\nb', 'a\nY\nb')).toBeNull(); // same-gap insertions
    expect(mergeThreeWayText('a\nb\nc', 'a\nCUR\nc', 'a\nCAND\nc')).toBeNull(); // overlapping edits
    expect(mergeThreeWayText('a\nb\nc', 'a\nb\nc\nINS', 'a\nCAND\nb\nc')).toBe(
      'a\nCAND\nb\nc\nINS',
    ); // candidate first, disjoint
    expect(mergeThreeWayText('a\nb\nc', 'a\nCUR\nb\nc', 'a\nb\nc\nINS')).toBe('a\nCUR\nb\nc\nINS'); // current first, disjoint
    expect(mergeThreeWayText('a\nb\nc\nd', 'a\nCUR\nc\nd', 'a\nX\nb\nc\nd')).toBeNull(); // candidate insertion inside current edit
    expect(mergeThreeWayText('a\nb\nc\nd', 'a\nCUR\nc\nd', 'a\nb\nc\nX\nd')).toBe(
      'a\nCUR\nc\nX\nd',
    ); // disjoint insertion after edit
    expect(mergeThreeWayText('a\nb\nc\nd', 'a\nb\nc\nX\nd', 'a\nCUR\nc\nd')).toBe(
      'a\nCUR\nc\nX\nd',
    ); // current insertion, candidate edit disjoint
    expect(mergeThreeWayText('a\nb\nc', 'a\nX\nb\nc', 'a\nb\nY\nc')).toBe('a\nX\nb\nY\nc'); // insertions at different gaps
  });

  it('freeze refuses an open-conflict checkpoint and createResolution guards', () => {
    const db = freshDb();
    registerCandidate(db, {
      id: 'mc-a',
      teamId: 7,
      childId: 'ch-a',
      planRevision: 1,
      baseCheckpoint: 'p',
      files: { 'a.txt': 'ALPHA\nbeta\ngamma\n' },
      checks: [],
    });
    const integ = integrateCandidates(db, {
      sessionId: 's',
      teamId: 7,
      base,
      current: { ...base, 'a.txt': 'EXTERNAL\nbeta\ngamma\n' },
      parentRevision: 'p',
    });
    expect(integ.status).not.toBe('complete');
    for (const pr of [1, 2, 3, 4, 5]) {
      approveTeamPlan(db, { teamId: 7, planRevision: pr, approvedBy: 'user-1' });
    }
    expect(() =>
      freezeAggregate(db, {
        sessionId: 's',
        checkpointRevision: integ.revision,
        base,
        projectId: 1,
      }),
    ).toThrow(/not found|open conflict/);
    const conflict: any = db
      .statement("SELECT * FROM integration_conflicts WHERE session_id = 's'")
      .get();
    expect(conflict).toBeTruthy();
    expect(() =>
      createResolution(db, {
        conflictId: conflict.id,
        sessionId: 'other',
        files: { 'a.txt': 'RES\n' },
        approvedScope: ['a.txt'],
      }),
    ).toThrow(/not found/);
    expect(() =>
      createResolution(db, {
        conflictId: conflict.id,
        sessionId: 's',
        files: {},
        approvedScope: ['a.txt'],
      }),
    ).toThrow(/at least one file/);
    expect(() =>
      createResolution(db, {
        conflictId: conflict.id,
        sessionId: 's',
        files: { 'a.txt': 'RES\n' },
        approvedScope: ['other'],
      }),
    ).toThrow(/outside the approved scope/);
    const res = createResolution(db, {
      conflictId: conflict.id,
      sessionId: 's',
      files: { 'a.txt': 'RES\n' },
      approvedScope: ['a.txt'],
    });
    expect(res.version).toBe(1);
    expect(() =>
      createResolution(db, {
        conflictId: conflict.id,
        sessionId: 's',
        files: { 'a.txt': 'RES2\n' },
        approvedScope: ['a.txt'],
      }),
    ).toThrow(/only open conflicts/);
    db.close();
  });

  it('freeze refuses wrong-session and unknown checkpoints', () => {
    const db = freshDb();
    const agg = frozenAgg(db);
    for (const pr of [1, 2, 3, 4, 5]) {
      approveTeamPlan(db, { teamId: 7, planRevision: pr, approvedBy: 'user-1' });
    }
    expect(() =>
      freezeAggregate(db, {
        sessionId: 'nope',
        checkpointRevision: agg.checkpointRevision,
        base,
        projectId: 1,
      }),
    ).toThrow(/belongs to session/);
    for (const pr of [1, 2, 3, 4, 5]) {
      approveTeamPlan(db, { teamId: 7, planRevision: pr, approvedBy: 'user-1' });
    }
    expect(() =>
      freezeAggregate(db, { sessionId: 's', checkpointRevision: 'missing', base, projectId: 1 }),
    ).toThrow(/not found/);
    db.close();
  });
});

describe('attempt-14: receipt gate, frozen evidence, apply session guards', () => {
  it('bad verification receipt hash throws; accepted aggregates freeze evidence', () => {
    const db = freshDb();
    const agg = frozenAgg(db);
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'verification',
      key: 'br1',
      digest: agg.digest,
      actor: 'w',
      payloadHash: vReceipt('br1', agg.digest, 'e', 'w', [{ kind: 'combined', status: 'passed' }])
        .payloadHash,
    });
    expect(() =>
      recordVerification(db, agg.id, {
        digest: agg.digest,
        intentKey: 'br1',
        checks: [{ kind: 'combined', status: 'passed' }],
        verifiedBy: 'w',
        executionId: 'e',
        receipt: { dispatchId: 'disp-1', payloadHash: 'bad' },
      }),
    ).toThrow(/payload hash/);
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'verification',
      key: 'br2',
      digest: agg.digest,
      actor: 'w',
      payloadHash: vReceipt('br2', agg.digest, 'e', 'w', [{ kind: 'combined', status: 'passed' }])
        .payloadHash,
    });
    recordVerification(db, agg.id, {
      digest: agg.digest,
      intentKey: 'br2',
      checks: [{ kind: 'combined', status: 'passed' }],
      verifiedBy: 'w',
      executionId: 'e',
      receipt: vReceipt('br2', agg.digest, 'e', 'w', [{ kind: 'combined', status: 'passed' }]),
    });
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'review',
      key: 'br3',
      digest: agg.digest,
      actor: 'r',
      payloadHash: rReceipt('br3', agg.digest, 'r1', 'r', 'approved', []).payloadHash,
    });
    recordReview(db, agg.id, {
      digest: agg.digest,
      intentKey: 'br3',
      reviewer: 'r',
      outcome: 'approved',
      findings: [],
      readOnly: true,
      reviewId: 'r1',
      receipt: rReceipt('br3', agg.digest, 'r1', 'r', 'approved', []),
    });
    acceptAggregate(db, agg.id, {
      acceptedBy: 'user-1',
      expectedRevision: agg.revision,
      expectedDigest: agg.digest,
      idempotencyKey: 'br-acc',
    });
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'verification',
      key: 'br4',
      digest: agg.digest,
      actor: 'w2',
      payloadHash: vReceipt('br4', agg.digest, 'e2', 'w2', [{ kind: 'combined', status: 'passed' }])
        .payloadHash,
    });
    expect(() =>
      recordVerification(db, agg.id, {
        digest: agg.digest,
        intentKey: 'br4',
        checks: [{ kind: 'combined', status: 'passed' }],
        verifiedBy: 'w2',
        executionId: 'e2',
        receipt: vReceipt('br4', agg.digest, 'e2', 'w2', [{ kind: 'combined', status: 'passed' }]),
      }),
    ).toThrow(/frozen at acceptance/);
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'review',
      key: 'br5',
      digest: agg.digest,
      actor: 'r2',
      payloadHash: rReceipt('br5', agg.digest, 'r2', 'r2', 'approved', []).payloadHash,
    });
    expect(() =>
      recordReview(db, agg.id, {
        digest: agg.digest,
        intentKey: 'br5',
        reviewer: 'r2',
        outcome: 'approved',
        findings: [],
        readOnly: true,
        reviewId: 'r2',
        receipt: rReceipt('br5', agg.digest, 'r2', 'r2', 'approved', []),
      }),
    ).toThrow(/frozen at acceptance/);
    db.close();
  });

  it('a verification receipt without a review receipt blocks acceptance', () => {
    const db = freshDb();
    const agg = frozenAgg(db);
    const vHash = hash({
      executionId: 'e',
      verifiedBy: 'w',
      checks: [{ kind: 'combined', status: 'passed' }],
      digest: agg.digest,
    });
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'verification',
      key: 'rg1',
      digest: agg.digest,
      actor: 'w',
      payloadHash: vReceipt('rg1', agg.digest, 'e', 'w', [{ kind: 'combined', status: 'passed' }])
        .payloadHash,
    });
    recordVerification(db, agg.id, {
      digest: agg.digest,
      intentKey: 'rg1',
      checks: [{ kind: 'combined', status: 'passed' }],
      verifiedBy: 'w',
      executionId: 'e',
      receipt: { dispatchId: 'disp-1', payloadHash: vHash },
    });
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'review',
      key: 'rg2',
      digest: agg.digest,
      actor: 'r',
      payloadHash: rReceipt('rg2', agg.digest, 'r1', 'r', 'approved', []).payloadHash,
    });
    recordReview(db, agg.id, {
      digest: agg.digest,
      intentKey: 'rg2',
      reviewer: 'r',
      outcome: 'approved',
      findings: [],
      readOnly: true,
      reviewId: 'r1',
      receipt: rReceipt('rg2', agg.digest, 'r1', 'r', 'approved', []),
    });
    db.statement(
      "DELETE FROM integration_evidence_receipts WHERE namespace = 'review' AND aggregate_id = ?",
    ).run(agg.id);
    expect(() =>
      acceptAggregate(db, agg.id, {
        acceptedBy: 'user-1',
        expectedRevision: agg.revision,
        expectedDigest: agg.digest,
        idempotencyKey: 'rg-acc',
      }),
    ).toThrow(/no durable receipt for its current review/);
    db.close();
  });

  it('apply refuses when another operation is in flight or the session has uncertain paths', () => {
    const db = freshDb();
    const agg = frozenAgg(db);
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'verification',
      key: 'sg1',
      digest: agg.digest,
      actor: 'w',
      payloadHash: vReceipt('sg1', agg.digest, 'e', 'w', [{ kind: 'combined', status: 'passed' }])
        .payloadHash,
    });
    recordVerification(db, agg.id, {
      digest: agg.digest,
      intentKey: 'sg1',
      checks: [{ kind: 'combined', status: 'passed' }],
      verifiedBy: 'w',
      executionId: 'e',
      receipt: vReceipt('sg1', agg.digest, 'e', 'w', [{ kind: 'combined', status: 'passed' }]),
    });
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'review',
      key: 'sg2',
      digest: agg.digest,
      actor: 'r',
      payloadHash: rReceipt('sg2', agg.digest, 'r1', 'r', 'approved', []).payloadHash,
    });
    recordReview(db, agg.id, {
      digest: agg.digest,
      intentKey: 'sg2',
      reviewer: 'r',
      outcome: 'approved',
      findings: [],
      readOnly: true,
      reviewId: 'r1',
      receipt: rReceipt('sg2', agg.digest, 'r1', 'r', 'approved', []),
    });
    acceptAggregate(db, agg.id, {
      acceptedBy: 'user-1',
      expectedRevision: agg.revision,
      expectedDigest: agg.digest,
      idempotencyKey: 'sg-acc',
    });
    const fs: any = {
      read: (p: string) => base[p] ?? null,
      write: () => {},
      remove: () => {},
      canonicalRoot: () => 'C:\\proj',
    };
    db.statement(
      `INSERT INTO integration_apply_operations (key, aggregate_id, session_id, expected_revision, expected_digest, state, created_at) VALUES ('other-flight', ?, 's', ?, ?, 'in-progress', '2026-01-01')`,
    ).run(agg.id, agg.revision, agg.digest);
    db.statement(
      `INSERT OR IGNORE INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'm1-5', ?, 0, '2026-01-01')`,
    ).run('C:\\proj');
    expect(() =>
      applyAggregate(db, agg.id, {
        legacyOnly: true,
        fs,
        idempotencyKey: 'sg-apply',
        expectedRevision: agg.revision,
        projectId: 1,
        workspaceRoot: 'C:\\proj',
        acquireHold: () => () => {},
      }),
    ).toThrow(/another apply operation is in flight/);
    db.statement(
      "UPDATE integration_apply_operations SET state = 'applied' WHERE key = 'other-flight'",
    ).run();
    db.statement(
      `INSERT INTO integration_apply_journal (aggregate_id, rel_path, phase, state, created_at) VALUES (?, 'a.txt', 'intent', 'uncertain', '2026-01-01')`,
    ).run(agg.id);
    db.statement(
      `INSERT OR IGNORE INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'm1-5', ?, 0, '2026-01-01')`,
    ).run('C:\\proj');
    expect(() =>
      applyAggregate(db, agg.id, {
        legacyOnly: true,
        fs,
        idempotencyKey: 'sg-apply2',
        expectedRevision: agg.revision,
        projectId: 1,
        workspaceRoot: 'C:\\proj',
        acquireHold: () => () => {},
      }),
    ).toThrow(/uncertain apply path/);
    db.close();
  });
});

describe('attempt-14: intentLookup override-null branch', () => {
  it('reusing a plain acceptance key with an override throws', () => {
    const db = freshDb();
    const agg = frozenAgg(db);
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'verification',
      key: 'pn1',
      digest: agg.digest,
      actor: 'w',
      payloadHash: vReceipt('pn1', agg.digest, 'e', 'w', [{ kind: 'combined', status: 'passed' }])
        .payloadHash,
    });
    recordVerification(db, agg.id, {
      digest: agg.digest,
      intentKey: 'pn1',
      checks: [{ kind: 'combined', status: 'passed' }],
      verifiedBy: 'w',
      executionId: 'e',
      receipt: vReceipt('pn1', agg.digest, 'e', 'w', [{ kind: 'combined', status: 'passed' }]),
    });
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'review',
      key: 'pn2',
      digest: agg.digest,
      actor: 'r',
      payloadHash: rReceipt('pn2', agg.digest, 'r1', 'r', 'approved', []).payloadHash,
    });
    recordReview(db, agg.id, {
      digest: agg.digest,
      intentKey: 'pn2',
      reviewer: 'r',
      outcome: 'approved',
      findings: [],
      readOnly: true,
      reviewId: 'r1',
      receipt: rReceipt('pn2', agg.digest, 'r1', 'r', 'approved', []),
    });
    acceptAggregate(db, agg.id, {
      acceptedBy: 'user-1',
      expectedRevision: agg.revision,
      expectedDigest: agg.digest,
      idempotencyKey: 'pn-key',
    });
    expect(() =>
      acceptAggregate(db, agg.id, {
        acceptedBy: 'user-1',
        expectedRevision: agg.revision,
        expectedDigest: agg.digest,
        idempotencyKey: 'pn-key',
        override: { by: 'user-1', reason: 'r', acknowledged: [] },
      }),
    ).toThrow(/without an override decision/);
    db.close();
  });
});

describe('attempt-14: reject and recoverAtStartup branches', () => {
  it('rejectAggregate refuses a non-frozen aggregate', () => {
    const db = freshDb();
    const agg = frozenAgg(db);
    rejectAggregate(db, agg.id, { expectedRevision: agg.revision, idempotencyKey: 'rej-first' });
    expect(() =>
      rejectAggregate(db, agg.id, { expectedRevision: agg.revision, idempotencyKey: 'rej-second' }),
    ).toThrow(/only a frozen aggregate can be rejected/);
    db.close();
  });

  it('recoverAtStartup with only abandonedKeys reconciles without abandonAll', () => {
    const db = freshDb();
    const agg = frozenAgg(db);
    db.statement(
      `INSERT INTO integration_apply_operations (key, aggregate_id, session_id, expected_revision, expected_digest, state, workspace_root, created_at) VALUES ('rsa-1', ?, 's', ?, ?, 'in-progress', 'C:\\proj', '2026-01-01')`,
    ).run(agg.id, agg.revision, agg.digest);
    const fs: any = { read: (p: string) => base[p] ?? null, canonicalRoot: () => 'C:\\proj' };
    expect(recoverAtStartup(db, fs, { abandonedKeys: ['rsa-1'] })).toEqual(['rsa-1']);
    db.close();
  });
});

describe('attempt-14: bound resolution re-integration', () => {
  it('a bound resolution is applied on re-integration', () => {
    const db = freshDb();
    registerCandidate(db, {
      id: 'br-a',
      teamId: 7,
      childId: 'ch-a',
      planRevision: 1,
      baseCheckpoint: 'p',
      files: { 'a.txt': 'ALPHA\nbeta\ngamma\n' },
      checks: [],
    });
    const current = { ...base, 'a.txt': 'EXTERNAL\nbeta\ngamma\n' };
    const first = integrateCandidates(db, {
      sessionId: 's',
      teamId: 7,
      base,
      current,
      parentRevision: 'p',
    });
    expect(first.status).not.toBe('complete');
    const conflict: any = db
      .statement("SELECT * FROM integration_conflicts WHERE session_id = 's'")
      .get();
    createResolution(db, {
      conflictId: conflict.id,
      sessionId: 's',
      files: { 'a.txt': 'RESOLVED\nbeta\ngamma\n' },
      approvedScope: ['a.txt'],
    });
    const second = integrateCandidates(db, {
      sessionId: 's',
      teamId: 7,
      base,
      current,
      parentRevision: 'p',
    });
    expect(second.status).toBe('ok');
    expect(second.revision).toBeTruthy();
    db.close();
  });
});

describe('attempt-14: freeze/plan-set edge branches', () => {
  it('freeze refuses an empty checkpoint', () => {
    const db = freshDb();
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
    expect(() =>
      freezeAggregate(db, {
        sessionId: 's',
        checkpointRevision: integ.revision,
        base,
        projectId: 1,
      }),
    ).toThrow(/not found|empty checkpoint/);
    db.close();
  });

  it('accept refuses when candidate rows vanished from the plan set', () => {
    const db = freshDb();
    const agg = frozenAgg(db);
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'verification',
      key: 'vb1',
      digest: agg.digest,
      actor: 'w',
      payloadHash: vReceipt('vb1', agg.digest, 'e', 'w', [{ kind: 'combined', status: 'passed' }])
        .payloadHash,
    });
    recordVerification(db, agg.id, {
      digest: agg.digest,
      intentKey: 'vb1',
      checks: [{ kind: 'combined', status: 'passed' }],
      verifiedBy: 'w',
      executionId: 'e',
      receipt: vReceipt('vb1', agg.digest, 'e', 'w', [{ kind: 'combined', status: 'passed' }]),
    });
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'review',
      key: 'vb2',
      digest: agg.digest,
      actor: 'r',
      payloadHash: rReceipt('vb2', agg.digest, 'r1', 'r', 'approved', []).payloadHash,
    });
    recordReview(db, agg.id, {
      digest: agg.digest,
      intentKey: 'vb2',
      reviewer: 'r',
      outcome: 'approved',
      findings: [],
      readOnly: true,
      reviewId: 'r1',
      receipt: rReceipt('vb2', agg.digest, 'r1', 'r', 'approved', []),
    });
    db.statement('DELETE FROM integration_candidates').run();
    expect(() =>
      acceptAggregate(db, agg.id, {
        acceptedBy: 'user-1',
        expectedRevision: agg.revision,
        expectedDigest: agg.digest,
        idempotencyKey: 'vanished',
      }),
    ).toThrow(/exactly one team/);
    db.close();
  });
});

describe('attempt-14: mergeFile null handling', () => {
  it('a candidate deleting a file conflicts against a current edit', () => {
    const db = freshDb();
    registerCandidate(db, {
      id: 'del-a',
      teamId: 7,
      childId: 'ch-a',
      planRevision: 1,
      baseCheckpoint: 'p',
      files: { 'a.txt': null },
      checks: [],
    });
    const integ = integrateCandidates(db, {
      sessionId: 's',
      teamId: 7,
      base,
      current: { ...base, 'a.txt': 'EDITED\nbeta\ngamma\n' },
      parentRevision: 'p',
    });
    expect(integ.status).not.toBe('complete');
    db.close();
  });
});

describe('attempt-14: phase-2 classification branches', () => {
  function acceptedAgg(db: any) {
    registerCandidate(db, {
      id: 'p2-a',
      teamId: 7,
      childId: 'ch-a',
      planRevision: 1,
      baseCheckpoint: 'p',
      files: { 'a.txt': 'ALPHA\nbeta\ngamma\n' },
      checks: [],
    });
    registerCandidate(db, {
      id: 'p2-b',
      teamId: 7,
      childId: 'ch-b',
      planRevision: 1,
      baseCheckpoint: 'p',
      files: { 'b.txt': 'ONE\ntwo\n' },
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
      key: 'p2v',
      digest: agg.digest,
      actor: 'w',
      payloadHash: vReceipt('p2v', agg.digest, 'e', 'w', [{ kind: 'combined', status: 'passed' }])
        .payloadHash,
    });
    recordVerification(db, agg.id, {
      digest: agg.digest,
      intentKey: 'p2v',
      checks: [{ kind: 'combined', status: 'passed' }],
      verifiedBy: 'w',
      executionId: 'e',
      receipt: vReceipt('p2v', agg.digest, 'e', 'w', [{ kind: 'combined', status: 'passed' }]),
    });
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'review',
      key: 'p2r',
      digest: agg.digest,
      actor: 'r',
      payloadHash: rReceipt('p2r', agg.digest, 'r1', 'r', 'approved', []).payloadHash,
    });
    recordReview(db, agg.id, {
      digest: agg.digest,
      intentKey: 'p2r',
      reviewer: 'r',
      outcome: 'approved',
      findings: [],
      readOnly: true,
      reviewId: 'r1',
      receipt: rReceipt('p2r', agg.digest, 'r1', 'r', 'approved', []),
    });
    acceptAggregate(db, agg.id, {
      acceptedBy: 'user-1',
      expectedRevision: agg.revision,
      expectedDigest: agg.digest,
      idempotencyKey: 'p2-acc',
    });
    return agg;
  }
  function memFs(initial: Record<string, string>) {
    const files = new Map(Object.entries(initial));
    return {
      files,
      read: (p: string) => files.get(p) ?? null,
      write: (p: string, c: string) => files.set(p, c),
      remove: (p: string) => files.delete(p),
      canonicalRoot: () => 'C:\\proj',
    };
  }

  it('a preimage mismatch on the second file rolls back the first and blocks the operation', () => {
    const db = freshDb();
    const agg = acceptedAgg(db);
    const fs = memFs({ ...base, 'b.txt': 'EXTERNAL\n' });
    db.statement(
      `INSERT OR IGNORE INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'm1-5', ?, 0, '2026-01-01')`,
    ).run('C:\\proj');
    expect(() =>
      applyAggregate(db, agg.id, {
        legacyOnly: true,
        fs,
        idempotencyKey: 'p2-mismatch',
        expectedRevision: agg.revision,
        projectId: 1,
        workspaceRoot: 'C:\\proj',
        acquireHold: () => () => {},
      }),
    ).toThrow(/preimage mismatch/);
    expect(fs.files.get('b.txt')).toBe('EXTERNAL\n');
    expect(
      db.statement("SELECT state FROM integration_apply_operations WHERE key = 'p2-mismatch'").get()
        ?.state,
    ).toBe('blocked');
    expect(
      db.statement('SELECT status FROM integration_aggregates WHERE id = ?').get(agg.id)?.status,
    ).toBe('frozen');
    db.close();
  });

  it('a write fault with a failing rollback marks the path uncertain', () => {
    const db = freshDb();
    const agg = acceptedAgg(db);
    const fs = memFs({ ...base });
    fs.write = (p: string, c: string) => {
      if (p === 'b.txt' && c === agg.postimages['b.txt']) {
        throw new Error('disk full');
      }
      if (p === 'a.txt' && c === base['a.txt']) {
        throw new Error('rollback blocked');
      }
      fs.files.set(p, c);
      return fs.files;
    };
    db.statement(
      `INSERT OR IGNORE INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'm1-5', ?, 0, '2026-01-01')`,
    ).run('C:\\proj');
    expect(() =>
      applyAggregate(db, agg.id, {
        legacyOnly: true,
        fs,
        idempotencyKey: 'p2-uncertain',
        expectedRevision: agg.revision,
        projectId: 1,
        workspaceRoot: 'C:\\proj',
        acquireHold: () => () => {},
      }),
    ).toThrow(/disk full/);
    expect(
      db
        .statement("SELECT state FROM integration_apply_operations WHERE key = 'p2-uncertain'")
        .get()?.state,
    ).toBe('uncertain');
    db.close();
  });

  it('postimage verification failure marks the path uncertain', () => {
    const db = freshDb();
    const agg = acceptedAgg(db);
    const fs = memFs({ ...base });
    fs.write = (p: string, c: string) => {
      fs.files.set(p, c === agg.postimages['b.txt'] ? 'CORRUPT\n' : c);
      return fs.files;
    };
    db.statement(
      `INSERT OR IGNORE INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'm1-5', ?, 0, '2026-01-01')`,
    ).run('C:\\proj');
    expect(() =>
      applyAggregate(db, agg.id, {
        legacyOnly: true,
        fs,
        idempotencyKey: 'p2-verify',
        expectedRevision: agg.revision,
        projectId: 1,
        workspaceRoot: 'C:\\proj',
        acquireHold: () => () => {},
      }),
    ).toThrow(/postimage verification failed/);
    expect(
      db.statement("SELECT state FROM integration_apply_operations WHERE key = 'p2-verify'").get()
        ?.state,
    ).toBe('uncertain');
    db.close();
  });
});

describe('attempt-14: phase-2 rollback classification', () => {
  function acceptedAgg2(db: any) {
    registerCandidate(db, {
      id: 'rb-a',
      teamId: 7,
      childId: 'ch-a',
      planRevision: 1,
      baseCheckpoint: 'p',
      files: { 'a.txt': 'ALPHA\nbeta\ngamma\n', 'new.txt': 'CREATED\n' },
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
      key: 'rbv',
      digest: agg.digest,
      actor: 'w',
      payloadHash: vReceipt('rbv', agg.digest, 'e', 'w', [{ kind: 'combined', status: 'passed' }])
        .payloadHash,
    });
    recordVerification(db, agg.id, {
      digest: agg.digest,
      intentKey: 'rbv',
      checks: [{ kind: 'combined', status: 'passed' }],
      verifiedBy: 'w',
      executionId: 'e',
      receipt: vReceipt('rbv', agg.digest, 'e', 'w', [{ kind: 'combined', status: 'passed' }]),
    });
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'review',
      key: 'rbr',
      digest: agg.digest,
      actor: 'r',
      payloadHash: rReceipt('rbr', agg.digest, 'r1', 'r', 'approved', []).payloadHash,
    });
    recordReview(db, agg.id, {
      digest: agg.digest,
      intentKey: 'rbr',
      reviewer: 'r',
      outcome: 'approved',
      findings: [],
      readOnly: true,
      reviewId: 'r1',
      receipt: rReceipt('rbr', agg.digest, 'r1', 'r', 'approved', []),
    });
    acceptAggregate(db, agg.id, {
      acceptedBy: 'user-1',
      expectedRevision: agg.revision,
      expectedDigest: agg.digest,
      idempotencyKey: 'rb-acc',
    });
    return agg;
  }
  function memFs2(initial: Record<string, string>) {
    const files = new Map(Object.entries(initial));
    return {
      files,
      read: (p: string) => files.get(p) ?? null,
      write: (p: string, c: string) => files.set(p, c),
      remove: (p: string) => files.delete(p),
      canonicalRoot: () => 'C:\\proj',
    };
  }

  it('a fault before the mutation lands rolls the operation back cleanly', () => {
    const db = freshDb();
    const agg = acceptedAgg2(db);
    const fs = memFs2({ ...base });
    fs.write = (p: string, c: string) => {
      if (p === 'new.txt') {
        throw new Error('disk full');
      }
      fs.files.set(p, c);
      return fs.files;
    };
    db.statement(
      `INSERT OR IGNORE INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'm1-5', ?, 0, '2026-01-01')`,
    ).run('C:\\proj');
    expect(() =>
      applyAggregate(db, agg.id, {
        legacyOnly: true,
        fs,
        idempotencyKey: 'rb-noland',
        expectedRevision: agg.revision,
        projectId: 1,
        workspaceRoot: 'C:\\proj',
        acquireHold: () => () => {},
      }),
    ).toThrow(/disk full/);
    expect(
      db.statement("SELECT state FROM integration_apply_operations WHERE key = 'rb-noland'").get()
        ?.state,
    ).toBe('rolled-back');
    expect(fs.files.get('a.txt')).toBe(base['a.txt']);
    db.close();
  });

  it('an externally edited path after a write is preserved and marked uncertain', () => {
    const db = freshDb();
    const agg = acceptedAgg2(db);
    const fs = memFs2({ ...base });
    fs.write = (p: string, c: string) => {
      fs.files.set(p, p === 'a.txt' ? 'EXTERNAL\n' : c);
      return fs.files;
    };
    db.statement(
      `INSERT OR IGNORE INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'm1-5', ?, 0, '2026-01-01')`,
    ).run('C:\\proj');
    expect(() =>
      applyAggregate(db, agg.id, {
        legacyOnly: true,
        fs,
        idempotencyKey: 'rb-external',
        expectedRevision: agg.revision,
        projectId: 1,
        workspaceRoot: 'C:\\proj',
        acquireHold: () => () => {},
      }),
    ).toThrow(/postimage verification failed/);
    expect(fs.files.get('a.txt')).toBe('EXTERNAL\n');
    expect(
      db.statement("SELECT state FROM integration_apply_operations WHERE key = 'rb-external'").get()
        ?.state,
    ).toBe('uncertain');
    db.close();
  });

  it('rollback removes a newly created file', () => {
    const db = freshDb();
    const agg = acceptedAgg2(db);
    const fs = memFs2({ ...base });
    fs.write = (p: string, c: string) => {
      if (p === 'a.txt') {
        throw new Error('disk full');
      }
      fs.files.set(p, c);
      return fs.files;
    };
    db.statement(
      `INSERT OR IGNORE INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'm1-5', ?, 0, '2026-01-01')`,
    ).run('C:\\proj');
    expect(() =>
      applyAggregate(db, agg.id, {
        legacyOnly: true,
        fs,
        idempotencyKey: 'rb-remove',
        expectedRevision: agg.revision,
        projectId: 1,
        workspaceRoot: 'C:\\proj',
        acquireHold: () => () => {},
      }),
    ).toThrow(/disk full/);
    expect(fs.files.has('new.txt')).toBe(false);
    expect(
      db.statement("SELECT state FROM integration_apply_operations WHERE key = 'rb-remove'").get()
        ?.state,
    ).toBe('rolled-back');
    db.close();
  });
});

describe('attempt-14: reconciler classification branches', () => {
  function planted(
    db: any,
    key: string,
    state: string,
    rows: Array<[string, string | null, string | null, string]>,
  ) {
    const agg = frozenAgg(db, '-' + key);
    db.statement(
      `INSERT INTO integration_apply_operations (key, aggregate_id, session_id, expected_revision, expected_digest, state, workspace_root, created_at) VALUES (?, ?, 's', ?, ?, ?, 'C:\\proj', '2026-01-01')`,
    ).run(key, agg.id, agg.revision, agg.digest, state);
    for (const [path, pre, post, jstate] of rows) {
      db.statement(
        `INSERT INTO integration_apply_journal (aggregate_id, rel_path, phase, preimage_json, postimage_json, state, op_key, attempt_no, generation, created_at) VALUES (?, ?, 'intent', ?, ?, ?, ?, 1, 1, '2026-01-01')`,
      ).run(agg.id, path, JSON.stringify(pre), JSON.stringify(post), jstate, key);
    }
    return agg;
  }
  it('all postimages settle as applied', () => {
    const db = freshDb();
    planted(db, 'rec-applied', 'in-progress', [['a.txt', base['a.txt'], 'NEW\n', 'pending']]);
    const fs: any = { read: () => 'NEW\n', canonicalRoot: () => 'C:\\proj' };
    expect(reconcileInterruptedApplies(db, fs, { abandonedKeys: ['rec-applied'] })).toEqual([
      'rec-applied',
    ]);
    expect(
      db.statement("SELECT state FROM integration_apply_operations WHERE key = 'rec-applied'").get()
        ?.state,
    ).toBe('applied');
    db.close();
  });

  it('mixed bytes settle as uncertain', () => {
    const db = freshDb();
    planted(db, 'rec-mixed', 'in-progress', [
      ['a.txt', base['a.txt'], 'NEW\n', 'pending'],
      ['b.txt', base['b.txt'], 'NEWB\n', 'pending'],
    ]);
    const fs: any = {
      read: (p: string) =>
        (({ 'a.txt': 'NEW\n', 'b.txt': 'EXTERNAL\n' }) as Record<string, string>)[p] ?? null,
      canonicalRoot: () => 'C:\\proj',
    };
    expect(reconcileInterruptedApplies(db, fs, { abandonedKeys: ['rec-mixed'] })).toEqual([
      'rec-mixed',
    ]);
    expect(
      db.statement("SELECT state FROM integration_apply_operations WHERE key = 'rec-mixed'").get()
        ?.state,
    ).toBe('uncertain');
    db.close();
  });

  it('blocked rows settle per observed bytes', () => {
    const db = freshDb();
    planted(db, 'rec-blocked', 'blocked', [
      ['a.txt', base['a.txt'], 'NEW\n', 'pending'],
      ['b.txt', base['b.txt'], 'NEWB\n', 'blocked'],
    ]);
    const fs: any = { read: (p: string) => base[p] ?? null, canonicalRoot: () => 'C:\\proj' };
    expect(reconcileInterruptedApplies(db, fs, { abandonedKeys: ['rec-blocked'] })).toEqual([
      'rec-blocked',
    ]);
    db.close();
  });
});

describe('attempt-14: guard branches', () => {
  it('recordVerification rejects empty, non-combined, bad-status, and identity-less evidence', () => {
    const db = freshDb();
    const agg = frozenAgg(db);
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'verification',
      key: 'g1',
      digest: agg.digest,
      actor: 'w',
      payloadHash: vReceipt('g1', agg.digest, 'e', 'w', []).payloadHash,
    });
    expect(() =>
      recordVerification(db, agg.id, {
        digest: agg.digest,
        intentKey: 'g1',
        checks: [],
        verifiedBy: 'w',
        executionId: 'e',
        receipt: vReceipt('g1', agg.digest, 'e', 'w', []),
      }),
    ).toThrow(/at least one/);
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'verification',
      key: 'g2',
      digest: agg.digest,
      actor: 'w',
      payloadHash: vReceipt('g2', agg.digest, 'e', 'w', [{ kind: 'unit', status: 'passed' }])
        .payloadHash,
    });
    expect(() =>
      recordVerification(db, agg.id, {
        digest: agg.digest,
        intentKey: 'g2',
        checks: [{ kind: 'unit', status: 'passed' }],
        verifiedBy: 'w',
        executionId: 'e',
        receipt: vReceipt('g2', agg.digest, 'e', 'w', [{ kind: 'unit', status: 'passed' }]),
      }),
    ).toThrow(/combined check/);
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'verification',
      key: 'g3',
      digest: agg.digest,
      actor: 'w',
      payloadHash: vReceipt('g3', agg.digest, 'e', 'w', [
        { kind: 'combined', status: 'weird' as never },
      ]).payloadHash,
    });
    expect(() =>
      recordVerification(db, agg.id, {
        digest: agg.digest,
        intentKey: 'g3',
        checks: [{ kind: 'combined', status: 'weird' as never }],
        verifiedBy: 'w',
        executionId: 'e',
        receipt: vReceipt('g3', agg.digest, 'e', 'w', [
          { kind: 'combined', status: 'weird' as never },
        ]),
      }),
    ).toThrow(/invalid check status/);
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'verification',
      key: 'g4',
      digest: agg.digest,
      actor: 'w',
      payloadHash: vReceipt('g4', agg.digest, '', 'w', [{ kind: 'combined', status: 'passed' }])
        .payloadHash,
    });
    expect(() =>
      recordVerification(db, agg.id, {
        digest: agg.digest,
        intentKey: 'g4',
        checks: [{ kind: 'combined', status: 'passed' }],
        verifiedBy: 'w',
        executionId: '',
        receipt: vReceipt('g4', agg.digest, '', 'w', [{ kind: 'combined', status: 'passed' }]),
      }),
    ).toThrow(/execution id/);
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'verification',
      key: 'g5',
      digest: agg.digest,
      actor: null,
      payloadHash: vReceipt('g5', agg.digest, 'e', undefined, [
        { kind: 'combined', status: 'passed' },
      ]).payloadHash,
    });
    expect(() =>
      recordVerification(db, agg.id, {
        digest: agg.digest,
        intentKey: 'g5',
        checks: [{ kind: 'combined', status: 'passed' }],
        executionId: 'e',
        receipt: vReceipt('g5', agg.digest, 'e', undefined, [
          { kind: 'combined', status: 'passed' },
        ]),
      }),
    ).toThrow(/verified_by/);
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'verification',
      key: '',
      digest: agg.digest,
      actor: 'w',
      payloadHash: vReceipt('', agg.digest, 'e', 'w', [{ kind: 'combined', status: 'passed' }])
        .payloadHash,
    });
    expect(() =>
      recordVerification(db, agg.id, {
        digest: agg.digest,
        intentKey: '',
        checks: [{ kind: 'combined', status: 'passed' }],
        verifiedBy: 'w',
        executionId: 'e',
        receipt: vReceipt('', agg.digest, 'e', 'w', [{ kind: 'combined', status: 'passed' }]),
      }),
    ).toThrow(/intent key/);
    db.close();
  });

  it('recordVerification rejects a verifier identical to the prior reviewer', () => {
    const db = freshDb();
    const agg = frozenAgg(db);
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'review',
      key: 'gr1',
      digest: agg.digest,
      actor: 'w',
      payloadHash: rReceipt('gr1', agg.digest, 'r1', 'w', 'approved', []).payloadHash,
    });
    recordReview(db, agg.id, {
      digest: agg.digest,
      intentKey: 'gr1',
      reviewer: 'w',
      outcome: 'approved',
      findings: [],
      readOnly: true,
      reviewId: 'r1',
      receipt: rReceipt('gr1', agg.digest, 'r1', 'w', 'approved', []),
    });
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'verification',
      key: 'gr2',
      digest: agg.digest,
      actor: 'w',
      payloadHash: vReceipt('gr2', agg.digest, 'e', 'w', [{ kind: 'combined', status: 'passed' }])
        .payloadHash,
    });
    expect(() =>
      recordVerification(db, agg.id, {
        digest: agg.digest,
        intentKey: 'gr2',
        checks: [{ kind: 'combined', status: 'passed' }],
        verifiedBy: 'w',
        executionId: 'e',
        receipt: vReceipt('gr2', agg.digest, 'e', 'w', [{ kind: 'combined', status: 'passed' }]),
      }),
    ).toThrow(/independent/);
    db.close();
  });

  it('recordReview rejects missing reviewer/id/intent, non-read-only, and verifier-identical reviewers', () => {
    const db = freshDb();
    const agg = frozenAgg(db);
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'verification',
      key: 'gh1',
      digest: agg.digest,
      actor: 'w',
      payloadHash: vReceipt('gh1', agg.digest, 'e', 'w', [{ kind: 'combined', status: 'passed' }])
        .payloadHash,
    });
    recordVerification(db, agg.id, {
      digest: agg.digest,
      intentKey: 'gh1',
      checks: [{ kind: 'combined', status: 'passed' }],
      verifiedBy: 'w',
      executionId: 'e',
      receipt: vReceipt('gh1', agg.digest, 'e', 'w', [{ kind: 'combined', status: 'passed' }]),
    });
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'review',
      key: 'gh2',
      digest: agg.digest,
      actor: '',
      payloadHash: rReceipt('gh2', agg.digest, 'r', '', 'approved', []).payloadHash,
    });
    expect(() =>
      recordReview(db, agg.id, {
        digest: agg.digest,
        intentKey: 'gh2',
        reviewer: '',
        outcome: 'approved',
        findings: [],
        readOnly: true,
        reviewId: 'r',
        receipt: rReceipt('gh2', agg.digest, 'r', '', 'approved', []),
      }),
    ).toThrow(/reviewer identity/);
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'review',
      key: 'gh3',
      digest: agg.digest,
      actor: 'r2',
      payloadHash: rReceipt('gh3', agg.digest, '', 'r2', 'approved', []).payloadHash,
    });
    expect(() =>
      recordReview(db, agg.id, {
        digest: agg.digest,
        intentKey: 'gh3',
        reviewer: 'r2',
        outcome: 'approved',
        findings: [],
        readOnly: true,
        reviewId: '',
        receipt: rReceipt('gh3', agg.digest, '', 'r2', 'approved', []),
      }),
    ).toThrow(/review id/);
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'review',
      key: '',
      digest: agg.digest,
      actor: 'r2',
      payloadHash: rReceipt('', agg.digest, 'r', 'r2', 'approved', []).payloadHash,
    });
    expect(() =>
      recordReview(db, agg.id, {
        digest: agg.digest,
        intentKey: '',
        reviewer: 'r2',
        outcome: 'approved',
        findings: [],
        readOnly: true,
        reviewId: 'r',
        receipt: rReceipt('', agg.digest, 'r', 'r2', 'approved', []),
      }),
    ).toThrow(/intent key/);
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'review',
      key: 'gh4',
      digest: agg.digest,
      actor: 'r2',
      payloadHash: rReceipt('gh4', agg.digest, 'r', 'r2', 'approved', []).payloadHash,
    });
    expect(() =>
      recordReview(db, agg.id, {
        digest: agg.digest,
        intentKey: 'gh4',
        reviewer: 'r2',
        outcome: 'approved',
        findings: [],
        readOnly: false,
        reviewId: 'r',
        receipt: rReceipt('gh4', agg.digest, 'r', 'r2', 'approved', []),
      }),
    ).toThrow(/read-only/);
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'review',
      key: 'gh5',
      digest: agg.digest,
      actor: 'w',
      payloadHash: rReceipt('gh5', agg.digest, 'r', 'w', 'approved', []).payloadHash,
    });
    expect(() =>
      recordReview(db, agg.id, {
        digest: agg.digest,
        intentKey: 'gh5',
        reviewer: 'w',
        outcome: 'approved',
        findings: [],
        readOnly: true,
        reviewId: 'r',
        receipt: rReceipt('gh5', agg.digest, 'r', 'w', 'approved', []),
      }),
    ).toThrow(/independent/);
    db.close();
  });

  it('recoverAtStartup without proof and empty lease owner throw', () => {
    const db = freshDb();
    const fs: any = { read: () => null, canonicalRoot: () => 'C:\\proj' };
    expect(() => recoverAtStartup(db, fs, {})).toThrow(/explicit abandonment proof/);
    expect(() => acquireOwnershipLease(db, '', ':memory:', 1)).toThrow(/owner identity/);
    db.close();
  });

  it('applyAggregate requires a canonicalRoot probe', () => {
    const db = freshDb();
    const agg = frozenAgg(db);
    const fs: any = { read: (p: string) => base[p] ?? null, write: () => {}, remove: () => {} };
    db.statement(
      `INSERT OR IGNORE INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'm1-5', ?, 0, '2026-01-01')`,
    ).run('C:\\proj');
    expect(() =>
      applyAggregate(db, agg.id, {
        legacyOnly: true,
        fs,
        idempotencyKey: 'k',
        expectedRevision: agg.revision,
        projectId: 1,
        workspaceRoot: 'C:\\proj',
        acquireHold: () => () => {},
      }),
    ).toThrow(/canonicalRoot/);
    db.close();
  });

  it('acceptAggregate rejects wrong revision and wrong digest', () => {
    const db = freshDb();
    const agg = frozenAgg(db);
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'verification',
      key: 'gw1',
      digest: agg.digest,
      actor: 'w',
      payloadHash: vReceipt('gw1', agg.digest, 'e', 'w', [{ kind: 'combined', status: 'passed' }])
        .payloadHash,
    });
    recordVerification(db, agg.id, {
      digest: agg.digest,
      intentKey: 'gw1',
      checks: [{ kind: 'combined', status: 'passed' }],
      verifiedBy: 'w',
      executionId: 'e',
      receipt: vReceipt('gw1', agg.digest, 'e', 'w', [{ kind: 'combined', status: 'passed' }]),
    });
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'review',
      key: 'gw2',
      digest: agg.digest,
      actor: 'r',
      payloadHash: rReceipt('gw2', agg.digest, 'r1', 'r', 'approved', []).payloadHash,
    });
    recordReview(db, agg.id, {
      digest: agg.digest,
      intentKey: 'gw2',
      reviewer: 'r',
      outcome: 'approved',
      findings: [],
      readOnly: true,
      reviewId: 'r1',
      receipt: rReceipt('gw2', agg.digest, 'r1', 'r', 'approved', []),
    });
    expect(() =>
      acceptAggregate(db, agg.id, {
        acceptedBy: 'user-1',
        expectedRevision: 'nope',
        expectedDigest: agg.digest,
        idempotencyKey: 'gw-a',
      }),
    ).toThrow(/revision/);
    expect(() =>
      acceptAggregate(db, agg.id, {
        acceptedBy: 'user-1',
        expectedRevision: agg.revision,
        expectedDigest: 'nope',
        idempotencyKey: 'gw-b',
      }),
    ).toThrow(/digest/);
    db.close();
  });

  it('assertPlanSetCurrent rejects an advanced plan revision', () => {
    const db = freshDb();
    const agg = frozenAgg(db);
    registerCandidate(db, {
      id: 'cand-next',
      teamId: 7,
      childId: 'child-next',
      planRevision: 2,
      baseCheckpoint: 'p',
      files: { 'b.txt': 'ONE\ntwo\n' },
      checks: [],
    });
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'verification',
      key: 'ga1',
      digest: agg.digest,
      actor: 'w',
      payloadHash: vReceipt('ga1', agg.digest, 'e', 'w', [{ kind: 'combined', status: 'passed' }])
        .payloadHash,
    });
    recordVerification(db, agg.id, {
      digest: agg.digest,
      intentKey: 'ga1',
      checks: [{ kind: 'combined', status: 'passed' }],
      verifiedBy: 'w',
      executionId: 'e',
      receipt: vReceipt('ga1', agg.digest, 'e', 'w', [{ kind: 'combined', status: 'passed' }]),
    });
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'review',
      key: 'ga2',
      digest: agg.digest,
      actor: 'r',
      payloadHash: rReceipt('ga2', agg.digest, 'r1', 'r', 'approved', []).payloadHash,
    });
    recordReview(db, agg.id, {
      digest: agg.digest,
      intentKey: 'ga2',
      reviewer: 'r',
      outcome: 'approved',
      findings: [],
      readOnly: true,
      reviewId: 'r1',
      receipt: rReceipt('ga2', agg.digest, 'r1', 'r', 'approved', []),
    });
    expect(() =>
      acceptAggregate(db, agg.id, {
        acceptedBy: 'user-1',
        expectedRevision: agg.revision,
        expectedDigest: agg.digest,
        idempotencyKey: 'ga-a',
      }),
    ).toThrow(/stale|advanced/);
    db.close();
  });

  it('freeze rejects candidates spanning plan revisions', () => {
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
    registerCandidate(db, {
      id: 'c2',
      teamId: 7,
      childId: 'ch2',
      planRevision: 2,
      baseCheckpoint: 'p',
      files: { 'b.txt': 'ONE\ntwo\n' },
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
    expect(() =>
      freezeAggregate(db, {
        sessionId: 's',
        checkpointRevision: integ.revision,
        base,
        projectId: 1,
      }),
    ).toThrow(/exactly one plan revision/);
    db.close();
  });
});
