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
    id: `cand-a${suffix}`,
    teamId: 7,
    childId: `child-a${suffix}`,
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
    key: `cv${suffix}`,
    digest: agg.digest,
    actor: 'w',
    payloadHash: vReceipt(`cv${suffix}`, agg.digest, `e${suffix}`, 'w', [
      { kind: 'combined', status: 'passed' },
    ]).payloadHash,
  });
  recordVerification(db, agg.id, {
    digest: agg.digest,
    intentKey: `cv${suffix}`,
    verifiedBy: 'w',
    executionId: `e${suffix}`,
    checks: [{ kind: 'combined', status: 'passed' }],
    receipt: vReceipt(`cv${suffix}`, agg.digest, `e${suffix}`, 'w', [
      { kind: 'combined', status: 'passed' },
    ]),
  });
  registerDispatchReceipt(db, {
    dispatchId: 'disp-1',
    aggregateId: agg.id,
    namespace: 'review',
    key: `cr${suffix}`,
    digest: agg.digest,
    actor: 'r',
    payloadHash: rReceipt(`cr${suffix}`, agg.digest, `r${suffix}`, 'r', 'approved', []).payloadHash,
  });
  recordReview(db, agg.id, {
    digest: agg.digest,
    intentKey: `cr${suffix}`,
    reviewer: 'r',
    outcome: 'approved',
    findings: [],
    readOnly: true,
    reviewId: `r${suffix}`,
    receipt: rReceipt(`cr${suffix}`, agg.digest, `r${suffix}`, 'r', 'approved', []),
  });
}

describe('attempt-14: intentLookup mismatch branches', () => {
  it('reusing an accept key against another aggregate, revision, or digest throws', () => {
    const db2 = freshDb();
    const agg = frozenAgg(db2);
    evidence(db2, agg);
    acceptAggregate(db2, agg.id, {
      acceptedBy: 'user-1',
      expectedRevision: agg.revision,
      expectedDigest: agg.digest,
      idempotencyKey: 'dup-key2',
    });
    expect(() =>
      acceptAggregate(db2, agg.id, {
        acceptedBy: 'user-1',
        expectedRevision: 'other',
        expectedDigest: agg.digest,
        idempotencyKey: 'dup-key2',
      }),
    ).toThrow(/different expected revision/);
    expect(() =>
      acceptAggregate(db2, agg.id, {
        acceptedBy: 'user-1',
        expectedRevision: agg.revision,
        expectedDigest: 'other',
        idempotencyKey: 'dup-key2',
      }),
    ).toThrow(/different expected digest/);
    db2.close();
  });
});

describe('attempt-14: override evidence branches', () => {
  it('override with no current-epoch evidence throws', () => {
    const db = freshDb();
    const agg = frozenAgg(db);
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'verification',
      key: 'oe1',
      digest: agg.digest,
      actor: 'w',
      payloadHash: vReceipt('oe1', agg.digest, 'e', 'w', [{ kind: 'combined', status: 'failed' }])
        .payloadHash,
    });
    recordVerification(db, agg.id, {
      digest: agg.digest,
      intentKey: 'oe1',
      checks: [{ kind: 'combined', status: 'failed' }],
      verifiedBy: 'w',
      executionId: 'e',
      receipt: vReceipt('oe1', agg.digest, 'e', 'w', [{ kind: 'combined', status: 'failed' }]),
    });
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'review',
      key: 'oe2',
      digest: agg.digest,
      actor: 'r',
      payloadHash: rReceipt('oe2', agg.digest, 'r1', 'r', 'approved', []).payloadHash,
    });
    recordReview(db, agg.id, {
      digest: agg.digest,
      intentKey: 'oe2',
      reviewer: 'r',
      outcome: 'approved',
      findings: [],
      readOnly: true,
      reviewId: 'r1',
      receipt: rReceipt('oe2', agg.digest, 'r1', 'r', 'approved', []),
    });
    db.statement('DELETE FROM integration_checks WHERE aggregate_id = ?').run(agg.id);
    db.statement('DELETE FROM integration_reviews WHERE aggregate_id = ?').run(agg.id);
    expect(() =>
      acceptAggregate(db, agg.id, {
        acceptedBy: 'user-1',
        expectedRevision: agg.revision,
        expectedDigest: agg.digest,
        idempotencyKey: 'oe-acc',
        override: { by: 'user-1', reason: 'r', acknowledged: ['x'] },
      }),
    ).toThrow(/no current-epoch evidence/);
    db.close();
  });

  it('an override accepted then applied refuses when checks were deleted', () => {
    const db = freshDb();
    const agg = frozenAgg(db);
    const badHash = hash({
      kind: 'combined',
      status: 'failed',
      detail: null,
      execution_id: 'e',
    }).slice(0, 16);
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'verification',
      key: 'oe3',
      digest: agg.digest,
      actor: 'w',
      payloadHash: vReceipt('oe3', agg.digest, 'e', 'w', [{ kind: 'combined', status: 'failed' }])
        .payloadHash,
    });
    recordVerification(db, agg.id, {
      digest: agg.digest,
      intentKey: 'oe3',
      checks: [{ kind: 'combined', status: 'failed' }],
      verifiedBy: 'w',
      executionId: 'e',
      receipt: vReceipt('oe3', agg.digest, 'e', 'w', [{ kind: 'combined', status: 'failed' }]),
    });
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'review',
      key: 'oe4',
      digest: agg.digest,
      actor: 'r',
      payloadHash: rReceipt('oe4', agg.digest, 'r1', 'r', 'approved', []).payloadHash,
    });
    recordReview(db, agg.id, {
      digest: agg.digest,
      intentKey: 'oe4',
      reviewer: 'r',
      outcome: 'approved',
      findings: [],
      readOnly: true,
      reviewId: 'r1',
      receipt: rReceipt('oe4', agg.digest, 'r1', 'r', 'approved', []),
    });
    acceptAggregate(db, agg.id, {
      acceptedBy: 'user-1',
      expectedRevision: agg.revision,
      expectedDigest: agg.digest,
      idempotencyKey: 'oe-acc2',
      override: { by: 'user-1', reason: 'r', acknowledged: [`combined:failed:${badHash}`] },
    });
    db.statement('DELETE FROM integration_checks WHERE aggregate_id = ?').run(agg.id);
    const fs: any = {
      read: (p: string) => base[p] ?? null,
      write: () => {},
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
        idempotencyKey: 'oe-apply',
        expectedRevision: agg.revision,
        projectId: 1,
        workspaceRoot: 'C:\\proj',
        acquireHold: () => () => {},
      }),
    ).toThrow(/override has no current-epoch evidence/);
    db.close();
  });
});

describe('attempt-14: reconciler skip branches', () => {
  function plant(db: any, key: string, root: string | null, state = 'in-progress') {
    const agg = frozenAgg(db, '-' + key);
    db.statement(
      `INSERT INTO integration_apply_operations (key, aggregate_id, session_id, expected_revision, expected_digest, state, workspace_root, created_at) VALUES (?, ?, 's', ?, ?, ?, ?, '2026-01-01')`,
    ).run(key, agg.id, agg.revision, agg.digest, state, root);
    return agg;
  }
  it('unclaimed in-progress operations are left alone', () => {
    const db = freshDb();
    plant(db, 'skip-unclaimed', 'C:\\proj');
    const fs: any = { read: (p: string) => base[p] ?? null, canonicalRoot: () => 'C:\\proj' };
    expect(reconcileInterruptedApplies(db, fs)).toEqual([]);
    db.close();
  });
  it('NULL workspace roots are never probed', () => {
    const db = freshDb();
    plant(db, 'skip-nullroot', null);
    const fs: any = { read: (p: string) => base[p] ?? null, canonicalRoot: () => 'C:\\proj' };
    expect(reconcileInterruptedApplies(db, fs, { abandonedKeys: ['skip-nullroot'] })).toEqual([]);
    db.close();
  });
  it('unknown canonical roots fail closed', () => {
    const db = freshDb();
    plant(db, 'skip-noroot', 'C:\\proj');
    const fs: any = { read: (p: string) => base[p] ?? null };
    expect(reconcileInterruptedApplies(db, fs, { abandonedKeys: ['skip-noroot'] })).toEqual([]);
    db.close();
  });
  it('operations for a different root are skipped', () => {
    const db = freshDb();
    plant(db, 'skip-otherroot', 'C:\\other');
    const fs: any = { read: (p: string) => base[p] ?? null, canonicalRoot: () => 'C:\\proj' };
    expect(reconcileInterruptedApplies(db, fs, { abandonedKeys: ['skip-otherroot'] })).toEqual([]);
    db.close();
  });
});
