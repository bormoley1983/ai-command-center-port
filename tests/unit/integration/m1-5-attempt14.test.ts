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
  applyAggregate,
  reconcileInterruptedApplies,
  recoverAtStartup,
  acquireOwnershipLease,
  releaseOwnershipLease,
  approveTeamPlan,
  revokeTeamPlan,
  hash,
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
function frozenAgg(db: any) {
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
  return freezeAggregate(db, {
    sessionId: 's',
    checkpointRevision: integ.revision,
    base,
    projectId: 1,
  });
}
function evidence(db: any, agg: any, suffix = '') {
  registerDispatchReceipt(db, {
    dispatchId: 'disp-1',
    aggregateId: agg.id,
    namespace: 'verification',
    key: `iv${suffix}`,
    digest: agg.digest,
    actor: 'worker-1',
    payloadHash: vReceipt(`iv${suffix}`, agg.digest, `exec-1${suffix}`, 'worker-1', [
      { kind: 'combined', status: 'passed' },
    ]).payloadHash,
  });
  recordVerification(db, agg.id, {
    digest: agg.digest,
    intentKey: `iv${suffix}`,
    verifiedBy: 'worker-1',
    executionId: `exec-1${suffix}`,
    checks: [{ kind: 'combined', status: 'passed' }],
    receipt: vReceipt(`iv${suffix}`, agg.digest, `exec-1${suffix}`, 'worker-1', [
      { kind: 'combined', status: 'passed' },
    ]),
  });
  registerDispatchReceipt(db, {
    dispatchId: 'disp-1',
    aggregateId: agg.id,
    namespace: 'review',
    key: `ir${suffix}`,
    digest: agg.digest,
    actor: 'rev-1',
    payloadHash: rReceipt(`ir${suffix}`, agg.digest, `rev-1${suffix}`, 'rev-1', 'approved', [])
      .payloadHash,
  });
  recordReview(db, agg.id, {
    digest: agg.digest,
    intentKey: `ir${suffix}`,
    reviewer: 'rev-1',
    outcome: 'approved',
    findings: [],
    readOnly: true,
    reviewId: `rev-1${suffix}`,
    receipt: rReceipt(`ir${suffix}`, agg.digest, `rev-1${suffix}`, 'rev-1', 'approved', []),
  });
}

describe('attempt-14: ownership lease (finding 1)', () => {
  it('abandonAll is refused while a fresh lease is held by another owner', () => {
    const db = freshDb();
    acquireOwnershipLease(db, 'server:111', ':memory:', 111);
    const fs: any = { read: (p: string) => base[p] ?? null, canonicalRoot: () => 'C:\\proj' };
    expect(() => recoverAtStartup(db, fs, { abandonAll: true })).toThrow(/ownership lease/);
    releaseOwnershipLease(db, 'server:111');
    expect(recoverAtStartup(db, fs, { abandonAll: true })).toEqual([]);
    db.close();
  });

  it('a second owner cannot take a fresh lease', () => {
    const db = freshDb();
    acquireOwnershipLease(db, 'server:111', ':memory:', 111);
    expect(() => acquireOwnershipLease(db, 'server:222', ':memory:', 222)).toThrow(
      /held by server:111/,
    );
    db.close();
  });
});

describe('attempt-14: fail-closed canonical root (finding 2)', () => {
  it('an fs whose canonicalRoot throws never reconciles', () => {
    const db = freshDb();
    const agg = frozenAgg(db);
    evidence(db, agg);
    acceptAggregate(db, agg.id, {
      acceptedBy: 'user-1',
      expectedRevision: agg.revision,
      expectedDigest: agg.digest,
      idempotencyKey: 'acc-fc',
    });
    db.statement(
      `INSERT INTO integration_apply_operations (key, aggregate_id, session_id, expected_revision, expected_digest, state, workspace_root, created_at) VALUES ('fc1', ?, 's', ?, ?, 'in-progress', 'C:\\proj', '2026-01-01')`,
    ).run(agg.id, agg.revision, agg.digest);
    const fs: any = {
      read: (p: string) => base[p] ?? null,
      canonicalRoot: () => {
        throw new Error('no root');
      },
    };
    expect(reconcileInterruptedApplies(db, fs, { abandonedKeys: ['fc1'] })).toEqual([]);
    expect(
      db.statement("SELECT state FROM integration_apply_operations WHERE key = 'fc1'").get()?.state,
    ).toBe('in-progress');
    db.close();
  });
});

describe('attempt-14: reclaiming stays visible (finding 3)', () => {
  it('a reclaiming operation is reclaimed by the next scan', () => {
    const db = freshDb();
    const agg = frozenAgg(db);
    evidence(db, agg);
    acceptAggregate(db, agg.id, {
      acceptedBy: 'user-1',
      expectedRevision: agg.revision,
      expectedDigest: agg.digest,
      idempotencyKey: 'acc-rc',
    });
    db.statement(
      `INSERT INTO integration_apply_operations (key, aggregate_id, session_id, expected_revision, expected_digest, state, workspace_root, created_at) VALUES ('rc1', ?, 's', ?, ?, 'reclaiming', 'C:\\proj', '2026-01-01')`,
    ).run(agg.id, agg.revision, agg.digest);
    const fs: any = { read: (p: string) => base[p] ?? null, canonicalRoot: () => 'C:\\proj' };
    expect(reconcileInterruptedApplies(db, fs)).toEqual(['rc1']);
    expect(
      db.statement("SELECT state FROM integration_apply_operations WHERE key = 'rc1'").get()?.state,
    ).toBe('rolled-back');
    db.close();
  });
});

describe('attempt-14: override hash enforced on replay (finding 7)', () => {
  it('reusing an acceptance key with an override without the override throws', () => {
    const db = freshDb();
    const agg = frozenAgg(db);
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'verification',
      key: 'iv7',
      digest: agg.digest,
      actor: 'worker-1',
      payloadHash: vReceipt('iv7', agg.digest, 'exec-7', 'worker-1', [
        { kind: 'combined', status: 'failed' },
      ]).payloadHash,
    });
    recordVerification(db, agg.id, {
      digest: agg.digest,
      intentKey: 'iv7',
      verifiedBy: 'worker-1',
      executionId: 'exec-7',
      checks: [{ kind: 'combined', status: 'failed' }],
      receipt: vReceipt('iv7', agg.digest, 'exec-7', 'worker-1', [
        { kind: 'combined', status: 'failed' },
      ]),
    });
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'review',
      key: 'ir7',
      digest: agg.digest,
      actor: 'rev-1',
      payloadHash: rReceipt('ir7', agg.digest, 'rev-1', 'rev-1', 'approved', []).payloadHash,
    });
    recordReview(db, agg.id, {
      digest: agg.digest,
      intentKey: 'ir7',
      reviewer: 'rev-1',
      outcome: 'approved',
      findings: [],
      readOnly: true,
      reviewId: 'rev-1',
      receipt: rReceipt('ir7', agg.digest, 'rev-1', 'rev-1', 'approved', []),
    });
    const failedHash = hash({
      kind: 'combined',
      status: 'failed',
      detail: null,
      execution_id: 'exec-7',
    }).slice(0, 16);
    const accepted = acceptAggregate(db, agg.id, {
      acceptedBy: 'user-1',
      expectedRevision: agg.revision,
      expectedDigest: agg.digest,
      idempotencyKey: 'acc-ov7',
      override: { by: 'user-1', reason: 'r', acknowledged: [`combined:failed:${failedHash}`] },
    });
    expect(accepted.status).toBe('accepted');
    // Replay without the override decision must not silently return.
    expect(() =>
      acceptAggregate(db, agg.id, {
        acceptedBy: 'user-1',
        expectedRevision: agg.revision,
        expectedDigest: agg.digest,
        idempotencyKey: 'acc-ov7',
      }),
    ).toThrow(/different override decision/);
    db.close();
  });
});

describe('attempt-14: plan approval (finding 8)', () => {
  it('revocation after freeze blocks acceptance even though freeze materialized the approval', () => {
    const db = freshDb();
    const agg = frozenAgg(db);
    revokeTeamPlan(db, { teamId: 7, planRevision: 1 });
    evidence(db, agg);
    expect(() =>
      acceptAggregate(db, agg.id, {
        acceptedBy: 'user-1',
        expectedRevision: agg.revision,
        expectedDigest: agg.digest,
        idempotencyKey: 'acc-revoked',
      }),
    ).toThrow(/revoked/);
    db.close();
  });

  it('re-approval after revocation bumps the approval generation', () => {
    const db = freshDb();
    frozenAgg(db);
    revokeTeamPlan(db, { teamId: 7, planRevision: 1 });
    approveTeamPlan(db, { teamId: 7, planRevision: 1, approvedBy: 'user-2' });
    expect(
      db
        .statement(
          'SELECT generation, state FROM integration_plan_approvals WHERE team_id = 7 AND plan_revision = 1',
        )
        .get(),
    ).toEqual({ generation: 2, state: 'active' });
    db.close();
  });
});

describe('attempt-14: durable evidence receipts (finding 6)', () => {
  it('receipt payload hashes are verified and persisted', () => {
    const db = freshDb();
    const agg = frozenAgg(db);
    const checks = [{ kind: 'combined', status: 'passed' }];
    const good = hash({
      executionId: 'exec-r',
      verifiedBy: 'worker-1',
      checks,
      digest: agg.digest,
    });
    expect(() =>
      recordVerification(db, agg.id, {
        digest: agg.digest,
        intentKey: 'iv-r',
        verifiedBy: 'worker-1',
        executionId: 'exec-r',
        checks,
        receipt: { dispatchId: 'd-1', payloadHash: 'wrong' },
      }),
    ).toThrow(/payload hash/);
    registerDispatchReceipt(db, {
      dispatchId: 'd-1',
      aggregateId: agg.id,
      namespace: 'verification',
      key: 'iv-r',
      digest: agg.digest,
      actor: 'worker-1',
      payloadHash: good,
    });
    recordVerification(db, agg.id, {
      digest: agg.digest,
      intentKey: 'iv-r',
      verifiedBy: 'worker-1',
      executionId: 'exec-r',
      checks,
      receipt: { dispatchId: 'd-1', payloadHash: good },
    });
    expect(
      db
        .statement(
          "SELECT dispatch_id FROM integration_evidence_receipts WHERE namespace = 'verification'",
        )
        .get()?.dispatch_id,
    ).toBe('d-1');
    db.close();
  });

  it('acceptance requires durable receipts for the current epoch', () => {
    const db = freshDb();
    const agg = frozenAgg(db);
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'verification',
      key: 'iv-rcpt',
      digest: agg.digest,
      actor: 'worker-1',
      payloadHash: vReceipt('iv-rcpt', agg.digest, 'exec-rcpt', 'worker-1', [
        { kind: 'combined', status: 'passed' },
      ]).payloadHash,
    });
    recordVerification(db, agg.id, {
      digest: agg.digest,
      intentKey: 'iv-rcpt',
      verifiedBy: 'worker-1',
      executionId: 'exec-rcpt',
      checks: [{ kind: 'combined', status: 'passed' }],
      receipt: vReceipt('iv-rcpt', agg.digest, 'exec-rcpt', 'worker-1', [
        { kind: 'combined', status: 'passed' },
      ]),
    });
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'review',
      key: 'ir-rcpt',
      digest: agg.digest,
      actor: 'rev-1',
      payloadHash: rReceipt('ir-rcpt', agg.digest, 'rev-1', 'rev-1', 'approved', []).payloadHash,
    });
    recordReview(db, agg.id, {
      digest: agg.digest,
      intentKey: 'ir-rcpt',
      reviewer: 'rev-1',
      outcome: 'approved',
      findings: [],
      readOnly: true,
      reviewId: 'rev-1',
      receipt: rReceipt('ir-rcpt', agg.digest, 'rev-1', 'rev-1', 'approved', []),
    });
    expect(
      acceptAggregate(db, agg.id, {
        acceptedBy: 'user-1',
        expectedRevision: agg.revision,
        expectedDigest: agg.digest,
        idempotencyKey: 'acc-rcpt',
      }).status,
    ).toBe('accepted');
    db.close();
    const db2 = freshDb();
    const agg2 = frozenAgg(db2);
    registerDispatchReceipt(db2, {
      dispatchId: 'disp-1',
      aggregateId: agg2.id,
      namespace: 'verification',
      key: 'iv-rcpt2',
      digest: agg2.digest,
      actor: 'worker-1',
      payloadHash: vReceipt('iv-rcpt2', agg2.digest, 'exec-rcpt2', 'worker-1', [
        { kind: 'combined', status: 'passed' },
      ]).payloadHash,
    });
    recordVerification(db2, agg2.id, {
      digest: agg2.digest,
      intentKey: 'iv-rcpt2',
      verifiedBy: 'worker-1',
      executionId: 'exec-rcpt2',
      checks: [{ kind: 'combined', status: 'passed' }],
      receipt: vReceipt('iv-rcpt2', agg2.digest, 'exec-rcpt2', 'worker-1', [
        { kind: 'combined', status: 'passed' },
      ]),
    });
    registerDispatchReceipt(db2, {
      dispatchId: 'disp-1',
      aggregateId: agg2.id,
      namespace: 'review',
      key: 'ir-rcpt2',
      digest: agg2.digest,
      actor: 'rev-1',
      payloadHash: rReceipt('ir-rcpt2', agg2.digest, 'rev-1', 'rev-1', 'approved', []).payloadHash,
    });
    recordReview(db2, agg2.id, {
      digest: agg2.digest,
      intentKey: 'ir-rcpt2',
      reviewer: 'rev-1',
      outcome: 'approved',
      findings: [],
      readOnly: true,
      reviewId: 'rev-1',
      receipt: rReceipt('ir-rcpt2', agg2.digest, 'rev-1', 'rev-1', 'approved', []),
    });
    db2.statement('DELETE FROM integration_evidence_receipts WHERE aggregate_id = ?').run(agg2.id);
    expect(() =>
      acceptAggregate(db2, agg2.id, {
        acceptedBy: 'user-1',
        expectedRevision: agg2.revision,
        expectedDigest: agg2.digest,
        idempotencyKey: 'acc-rcpt2',
      }),
    ).toThrow(/durable receipt/);
    db2.close();
  });
});

describe('attempt-14: review receipts and stale leases', () => {
  it('a bad review receipt hash throws and a good one persists', () => {
    const db = freshDb();
    const agg = frozenAgg(db);
    evidence(db, agg, '-pre');
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'review',
      key: 'ir-bad',
      digest: agg.digest,
      actor: 'rev-2',
      payloadHash: rReceipt('ir-bad', agg.digest, 'rev-2', 'rev-2', 'approved', []).payloadHash,
    });
    expect(() =>
      recordReview(db, agg.id, {
        digest: agg.digest,
        intentKey: 'ir-bad',
        reviewer: 'rev-2',
        outcome: 'approved',
        findings: [],
        readOnly: true,
        reviewId: 'rev-2',
        receipt: { dispatchId: 'disp-1', payloadHash: 'wrong' },
      }),
    ).toThrow(/payload hash/);
    const good = hash({
      reviewId: 'rev-2',
      reviewer: 'rev-2',
      outcome: 'approved',
      findings: [],
      digest: agg.digest,
    });
    registerDispatchReceipt(db, {
      dispatchId: 'd-9',
      aggregateId: agg.id,
      namespace: 'review',
      key: 'ir-good',
      digest: agg.digest,
      actor: 'rev-2',
      payloadHash: rReceipt('ir-good', agg.digest, 'rev-2', 'rev-2', 'approved', []).payloadHash,
    });
    recordReview(db, agg.id, {
      digest: agg.digest,
      intentKey: 'ir-good',
      reviewer: 'rev-2',
      outcome: 'approved',
      findings: [],
      readOnly: true,
      reviewId: 'rev-2',
      receipt: { dispatchId: 'd-9', payloadHash: good },
    });
    expect(
      db
        .statement(
          "SELECT review_id FROM integration_evidence_receipts WHERE namespace = 'review' AND key = 'ir-good'",
        )
        .get()?.review_id,
    ).toBe('rev-2');
    db.close();
  });

  it("abandonAll passes when the only fresh lease is the caller's own", () => {
    const db = freshDb();
    acquireOwnershipLease(db, 'server:111', ':memory:', 111);
    const fs: any = { read: (p: string) => base[p] ?? null, canonicalRoot: () => 'C:\\proj' };
    expect(recoverAtStartup(db, fs, { abandonAll: true, leaseOwnerId: 'server:111' })).toEqual([]);
    db.close();
  });

  it('a stale lease may be taken over', () => {
    const db = freshDb();
    acquireOwnershipLease(db, 'server:111', ':memory:', 111);
    db.statement(
      "UPDATE integration_ownership_leases SET heartbeat_at = datetime('now', '-120 seconds') WHERE owner_id = 'server:111'",
    ).run();
    acquireOwnershipLease(db, 'server:222', ':memory:', 222);
    expect(
      db
        .statement('SELECT owner_id FROM integration_ownership_leases WHERE released_at IS NULL')
        .get()?.owner_id,
    ).toBe('server:222');
    db.close();
  });
});

describe('attempt-14: scoped phase-2 settlement (finding 4)', () => {
  it('a failed apply settles only its own generation journal rows', () => {
    const db = freshDb();
    const agg = frozenAgg(db);
    evidence(db, agg);
    acceptAggregate(db, agg.id, {
      acceptedBy: 'user-1',
      expectedRevision: agg.revision,
      expectedDigest: agg.digest,
      idempotencyKey: 'acc-scoped',
    });
    // Plant a prior-generation pending row for the same aggregate.
    db.statement(
      `INSERT INTO integration_apply_journal (aggregate_id, rel_path, phase, preimage_json, postimage_json, state, op_key, attempt_no, generation, created_at) VALUES (?, 'a.txt', 'intent', ?, ?, 'blocked', 'old-key', 1, 99, '2026-01-01')`,
    ).run(agg.id, JSON.stringify(base['a.txt']), JSON.stringify(agg.postimages['a.txt']));
    const files = new Map(Object.entries(base));
    const fs: any = {
      read: (p: string) => files.get(p) ?? null,
      write: () => {
        throw new Error('disk full');
      },
      remove: () => {},
      canonicalRoot: () => 'C:\\proj',
    };
    db.statement(
      `INSERT OR IGNORE INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'm1-5', ?, 0, '2026-01-01')`,
    ).run('C:\\proj');
    expect(() =>
      applyAggregate(db, agg.id, {
        legacyOnly: true,
        fs,
        idempotencyKey: 'apply-scoped',
        expectedRevision: agg.revision,
        projectId: 1,
        workspaceRoot: 'C:\\proj',
        acquireHold: () => () => {},
      }),
    ).toThrow(/disk full/);
    expect(
      db.statement("SELECT state FROM integration_apply_journal WHERE op_key = 'old-key'").get()
        ?.state,
    ).toBe('blocked');
    expect(
      db
        .statement("SELECT state FROM integration_apply_journal WHERE op_key = 'apply-scoped'")
        .get()?.state,
    ).toBe('rolled_back');
    db.close();
  });
});
