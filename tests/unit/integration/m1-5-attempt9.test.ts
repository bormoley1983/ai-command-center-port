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
  recoverAtStartup,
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
function memFs(initial: Record<string, string> = {}): any {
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
    canonicalRoot: () => 'C:\\proj',
  };
}
function acceptedAgg(db: any): any {
  registerCandidate(db, {
    id: 'cand-a',
    teamId: 7,
    childId: 'child-a',
    planRevision: 1,
    baseCheckpoint: 'p',
    files: { 'a.txt': 'ALPHA\nbeta\ngamma\n', 'b.txt': 'ONE\ntwo\n' },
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
    teamId: 7,
    projectId: 1,
  });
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

describe('attempt-9: finding 1 — live writer fencing', () => {
  it('an in-progress operation is never reclassified without abandonment proof', () => {
    const db = freshDb();
    const agg = acceptedAgg(db);
    db.statement(
      `INSERT INTO integration_apply_operations (key, aggregate_id, session_id, expected_revision, expected_digest, state, workspace_root, owner_token, created_at) VALUES ('live1', ?, 's', ?, ?, 'in-progress', 'C:\\proj', 'live1', '2026-01-01')`,
    ).run(agg.id, agg.revision, agg.digest);
    db.statement(
      `INSERT INTO integration_apply_journal (aggregate_id, rel_path, phase, preimage_json, postimage_json, state, op_key, attempt_no, created_at) VALUES (?, 'a.txt', 'intent', ?, ?, 'pending', 'live1', 1, '2026-01-01')`,
    ).run(agg.id, JSON.stringify(base['a.txt']), JSON.stringify(agg.postimages['a.txt']));
    expect(reconcileInterruptedApplies(db, memFs({ ...base }))).toEqual([]);
    expect(
      db.statement("SELECT state FROM integration_apply_operations WHERE key = 'live1'").get()
        ?.state,
    ).toBe('in-progress');
    expect(() => recoverAtStartup(db, memFs({ ...base }))).toThrow(/explicit abandonment proof/);
    expect(recoverAtStartup(db, memFs({ ...base }), { abandonAll: true })).toEqual(['live1']);
    expect(
      db.statement("SELECT state FROM integration_apply_operations WHERE key = 'live1'").get()
        ?.state,
    ).toBe('rolled-back');
    db.close();
  });
});

describe('attempt-9: finding 2 — blocked attempts never mark the aggregate applied', () => {
  it('a second-path mismatch keeps the aggregate frozen after recovery', () => {
    const db = freshDb();
    const agg = acceptedAgg(db);
    db.statement(
      `INSERT INTO integration_apply_operations (key, aggregate_id, session_id, expected_revision, expected_digest, state, workspace_root, created_at) VALUES ('blk2', ?, 's', ?, ?, 'blocked', 'C:\\proj', '2026-01-01')`,
    ).run(agg.id, agg.revision, agg.digest);
    db.statement(
      `INSERT INTO integration_apply_journal (aggregate_id, rel_path, phase, preimage_json, postimage_json, state, op_key, created_at) VALUES (?, 'a.txt', 'intent', ?, ?, 'pending', 'blk2', '2026-01-01'), (?, 'b.txt', 'intent', ?, ?, 'blocked', 'blk2', '2026-01-01')`,
    ).run(
      agg.id,
      JSON.stringify(base['a.txt']),
      JSON.stringify(agg.postimages['a.txt']),
      agg.id,
      JSON.stringify(base['b.txt']),
      JSON.stringify(agg.postimages['b.txt']),
    );
    const fs = memFs({ ...base, 'a.txt': agg.postimages['a.txt'], 'b.txt': 'EXTERNAL\n' });
    expect(reconcileInterruptedApplies(db, fs)).toEqual(['blk2']);
    expect(
      db.statement('SELECT status FROM integration_aggregates WHERE id = ?').get(agg.id)?.status,
    ).not.toBe('applied');
    expect(
      db
        .statement(
          "SELECT state FROM integration_apply_journal WHERE aggregate_id = ? AND rel_path = 'b.txt'",
        )
        .get(agg.id)?.state,
    ).toBe('blocked');
    db.close();
  });
});

describe('attempt-9: finding 3 — same-key retry reserves only a new attempt', () => {
  it('a clean fault, re-evidence and same-key retry apply once with one intent', () => {
    const db = freshDb();
    const agg = acceptedAgg(db);
    const fs = memFs({ ...base });
    const throwing: any = {
      ...fs,
      write: () => {
        throw new Error('fault before mutation');
      },
    };
    db.statement(
      `INSERT OR IGNORE INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'm1-5', ?, 0, '2026-01-01')`,
    ).run('C:\\proj');
    expect(() =>
      applyAggregate(db, agg.id, {
        legacyOnly: true,
        fs: throwing,
        idempotencyKey: 'retry9',
        expectedRevision: agg.revision,
        projectId: 1,
        workspaceRoot: 'C:\\proj',
        acquireHold: () => () => {},
      }),
    ).toThrow(/fault before mutation/);
    // Reconcile the terminal rolled-back attempt (blocked-state path is
    // not in play: a pre-mutation fault leaves the op rolled-back).
    expect(reconcileInterruptedApplies(db, fs)).toEqual([]);
    db.statement(
      `INSERT OR IGNORE INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'm1-5', ?, 0, '2026-01-01')`,
    ).run('C:\\proj');
    const applied = applyAggregate(db, agg.id, {
      legacyOnly: true,
      fs,
      idempotencyKey: 'retry9',
      expectedRevision: agg.revision,
      projectId: 1,
      workspaceRoot: 'C:\\proj',
      acquireHold: () => () => {},
    });
    expect(applied.status).toBe('applied');
    expect(
      db
        .statement(
          "SELECT COUNT(*) AS n FROM integration_intents WHERE namespace = 'apply' AND key = 'retry9'",
        )
        .get()?.n,
    ).toBe(1);
    expect(
      db
        .statement("SELECT COUNT(*) AS n FROM integration_apply_operations WHERE key = 'retry9'")
        .get()?.n,
    ).toBe(1);
    expect(
      db.statement("SELECT attempt_no FROM integration_apply_operations WHERE key = 'retry9'").get()
        ?.attempt_no,
    ).toBe(2);
    db.close();
  });
});

describe('attempt-9: finding 7 — required set is validated against live registrations', () => {
  it('freezing A after registering B fails even before recomposing', () => {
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
    ).toThrow(/required set|not the current head/);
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
    expect(
      freezeAggregate(db, {
        sessionId: 's',
        checkpointRevision: full.revision,
        base,
        teamId: 7,
        projectId: 1,
      }).candidateIds,
    ).toEqual(['cand-a', 'cand-b']);
    db.close();
  });
});

describe('attempt-9: override rules and reconciler journal branches', () => {
  function adverseAgg(db: any, suffix = ''): any {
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
      sessionId: 's' + suffix,
      teamId: 7,
      base,
      current: { ...base },
      parentRevision: 'p',
    });
    for (const pr of [1, 2, 3, 4, 5]) {
      approveTeamPlan(db, { teamId: 7, planRevision: pr, approvedBy: 'user-1' });
    }
    const agg = freezeAggregate(db, {
      sessionId: 's' + suffix,
      checkpointRevision: integ.revision,
      base,
      teamId: 7,
      projectId: 1,
    });
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'verification',
      key: 'intent-v-2',
      digest: agg.digest,
      actor: 'worker-x',
      payloadHash: vReceipt('intent-v-2', agg.digest, 'exec-x', 'worker-x', [
        { kind: 'combined', status: 'failed' },
      ]).payloadHash,
    });
    recordVerification(db, agg.id, {
      digest: agg.digest,
      intentKey: 'intent-v-2',
      executionId: 'exec-x',
      verifiedBy: 'worker-x',
      checks: [{ kind: 'combined', status: 'failed' }],
      receipt: vReceipt('intent-v-2', agg.digest, 'exec-x', 'worker-x', [
        { kind: 'combined', status: 'failed' },
      ]),
    });
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'review',
      key: 'intent-r-2',
      digest: agg.digest,
      actor: 'rev-x',
      payloadHash: rReceipt('intent-r-2', agg.digest, 'rev-x', 'rev-x', 'approved', []).payloadHash,
    });
    recordReview(db, agg.id, {
      digest: agg.digest,
      reviewer: 'rev-x',
      outcome: 'approved',
      findings: [],
      readOnly: true,
      intentKey: 'intent-r-2',
      reviewId: 'rev-x',
      receipt: rReceipt('intent-r-2', agg.digest, 'rev-x', 'rev-x', 'approved', []),
    });
    return agg;
  }

  it('override must acknowledge every adverse check and come from a distinct user', () => {
    const db = freshDb();
    const agg = adverseAgg(db);
    expect(() =>
      acceptAggregate(db, agg.id, {
        acceptedBy: 'user-1',
        expectedRevision: agg.revision,
        expectedDigest: agg.digest,
        idempotencyKey: 'ov1',
        override: { by: 'user-1', reason: 'r' },
      }),
    ).toThrow(/acknowledge/);
    expect(() =>
      acceptAggregate(db, agg.id, {
        acceptedBy: 'user-1',
        expectedRevision: agg.revision,
        expectedDigest: agg.digest,
        idempotencyKey: 'ov2',
        override: {
          by: 'worker-x',
          reason: 'r',
          acknowledged: ['combined:failed:a48fa8f473bbf908'],
        },
      }),
    ).toThrow(/distinct/);
    expect(
      acceptAggregate(db, agg.id, {
        acceptedBy: 'user-1',
        expectedRevision: agg.revision,
        expectedDigest: agg.digest,
        idempotencyKey: 'ov3',
        override: { by: 'user-1', reason: 'r', acknowledged: ['combined:failed:a48fa8f473bbf908'] },
      }).status,
    ).toBe('accepted');
    db.close();
  });

  it('reconcile rolls back pending journal rows still at their preimage', () => {
    const db = freshDb();
    const agg = acceptedAgg(db);
    db.statement(
      `INSERT INTO integration_apply_operations (key, aggregate_id, session_id, expected_revision, expected_digest, state, workspace_root, owner_token, created_at) VALUES ('jr1', ?, 's', ?, ?, 'in-progress', 'C:\\proj', 'jr1', '2026-01-01')`,
    ).run(agg.id, agg.revision, agg.digest);
    db.statement(
      `INSERT INTO integration_apply_journal (aggregate_id, rel_path, phase, preimage_json, postimage_json, state, op_key, attempt_no, created_at) VALUES (?, 'a.txt', 'intent', ?, ?, 'pending', 'jr1', 1, '2026-01-01')`,
    ).run(agg.id, JSON.stringify(base['a.txt']), JSON.stringify(agg.postimages['a.txt']));
    expect(reconcileInterruptedApplies(db, memFs({ ...base }), { abandonedKeys: ['jr1'] })).toEqual(
      ['jr1'],
    );
    expect(
      db
        .statement(
          "SELECT state FROM integration_apply_journal WHERE aggregate_id = ? AND rel_path = 'a.txt'",
        )
        .get(agg.id)?.state,
    ).toBe('rolled_back');
    db.close();
  });
});

describe('attempt-9: reconciler postimage branch', () => {
  it('a pending journal row already at its postimage is marked applied on recovery', () => {
    const db = freshDb();
    const agg = acceptedAgg(db);
    db.statement(
      `INSERT INTO integration_apply_operations (key, aggregate_id, session_id, expected_revision, expected_digest, state, workspace_root, owner_token, created_at) VALUES ('pm1', ?, 's', ?, ?, 'in-progress', 'C:\\proj', 'pm1', '2026-01-01')`,
    ).run(agg.id, agg.revision, agg.digest);
    db.statement(
      `INSERT INTO integration_apply_journal (aggregate_id, rel_path, phase, preimage_json, postimage_json, state, op_key, attempt_no, created_at) VALUES (?, 'a.txt', 'intent', ?, ?, 'pending', 'pm1', 1, '2026-01-01')`,
    ).run(agg.id, JSON.stringify(base['a.txt']), JSON.stringify(agg.postimages['a.txt']));
    expect(
      reconcileInterruptedApplies(db, memFs({ ...base, 'a.txt': agg.postimages['a.txt'] }), {
        abandonedKeys: ['pm1'],
      }),
    ).toEqual(['pm1']);
    expect(
      db
        .statement(
          "SELECT state FROM integration_apply_journal WHERE aggregate_id = ? AND rel_path = 'a.txt'",
        )
        .get(agg.id)?.state,
    ).toBe('applied');
    db.close();
  });
});
