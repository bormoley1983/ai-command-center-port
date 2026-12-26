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
  approveTeamPlan,
  revokeTeamPlan,
  acquireOwnershipLease,
  renewOwnershipLease,
  releaseOwnershipLease,
  reconcileInterruptedApplies,
  hash,
  registerDispatchReceipt,
} from '../../../src/server/integration/index.js';
import type { IntegrationFs } from '../../../src/server/integration/index.js';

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
function frozenAgg(db: any, approve = true) {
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
  if (approve) {
    approveTeamPlan(db, { teamId: 7, planRevision: 1, approvedBy: 'user-1' });
  }
  return freezeAggregate(db, {
    sessionId: 's',
    checkpointRevision: integ.revision,
    base,
    projectId: 1,
  });
}
function evidence(db: any, agg: any) {
  registerDispatchReceipt(db, {
    dispatchId: 'disp-15',
    aggregateId: agg.id,
    namespace: 'verification',
    key: 'iv-15',
    digest: agg.digest,
    actor: 'worker-1',
    payloadHash: vReceipt('iv-15', agg.digest, 'exec-15', 'worker-1', [
      { kind: 'combined', status: 'passed' },
    ]).payloadHash,
  });
  recordVerification(db, agg.id, {
    digest: agg.digest,
    intentKey: 'iv-15',
    verifiedBy: 'worker-1',
    executionId: 'exec-15',
    checks: [{ kind: 'combined', status: 'passed' }],
    receipt: {
      dispatchId: 'disp-15',
      payloadHash: hash({
        executionId: 'exec-15',
        verifiedBy: 'worker-1',
        checks: [{ kind: 'combined', status: 'passed' }],
        digest: agg.digest,
      }),
    },
  });
  registerDispatchReceipt(db, {
    dispatchId: 'disp-15',
    aggregateId: agg.id,
    namespace: 'review',
    key: 'ir-15',
    digest: agg.digest,
    actor: 'rev-1',
    payloadHash: rReceipt('ir-15', agg.digest, 'rev-15', 'rev-1', 'approved', []).payloadHash,
  });
  recordReview(db, agg.id, {
    digest: agg.digest,
    intentKey: 'ir-15',
    reviewer: 'rev-1',
    outcome: 'approved',
    findings: [],
    readOnly: true,
    reviewId: 'rev-15',
    receipt: {
      dispatchId: 'disp-15',
      payloadHash: hash({
        reviewId: 'rev-15',
        reviewer: 'rev-1',
        outcome: 'approved',
        findings: [],
        digest: agg.digest,
      }),
    },
  });
}

describe('attempt-15: lease heartbeat renewal is fenced', () => {
  it('owner renewal refreshes heartbeat; non-owner and released renewal are refused', () => {
    const db = freshDb();
    acquireOwnershipLease(db, 'owner-a', 'db', 111);
    db.statement('UPDATE integration_ownership_leases SET heartbeat_at = ?').run(
      '2000-01-01 00:00:00',
    );
    expect(renewOwnershipLease(db, 'owner-a')).toBe(true);
    expect(
      db
        .statement('SELECT heartbeat_at AS h FROM integration_ownership_leases WHERE owner_id = ?')
        .get('owner-a')!.h,
    ).not.toBe('2000-01-01 00:00:00');
    expect(renewOwnershipLease(db, 'intruder')).toBe(false);
    releaseOwnershipLease(db, 'owner-a');
    expect(renewOwnershipLease(db, 'owner-a')).toBe(false);
    db.close();
  });
  it('renewal requires an owner identity', () => {
    expect(() => renewOwnershipLease(freshDb(), '')).toThrow(/owner identity/);
  });
});

describe('attempt-15: freeze requires an independently created approval', () => {
  it('freeze without any plan approval throws instead of manufacturing one', () => {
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
    expect(() =>
      freezeAggregate(db, {
        sessionId: 's',
        checkpointRevision: integ.revision,
        base,
        projectId: 1,
      }),
    ).toThrow(/active plan approval/);
    expect(db.statement('SELECT COUNT(*) AS n FROM integration_plan_approvals').get()!.n).toBe(0);
    approveTeamPlan(db, { teamId: 7, planRevision: 1, approvedBy: 'user-1' });
    expect(
      freezeAggregate(db, {
        sessionId: 's',
        checkpointRevision: integ.revision,
        base,
        projectId: 1,
      }).status,
    ).toBe('frozen');
    db.close();
  });
  it('a revoked approval blocks freeze', () => {
    const db = freshDb();
    approveTeamPlan(db, { teamId: 7, planRevision: 1, approvedBy: 'user-1' });
    revokeTeamPlan(db, { teamId: 7, planRevision: 1 });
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
    expect(() =>
      freezeAggregate(db, {
        sessionId: 's',
        checkpointRevision: integ.revision,
        base,
        projectId: 1,
      }),
    ).toThrow(/active plan approval/);
    db.close();
  });
});

describe('attempt-15: evidence receipts are required at record time', () => {
  it('recordVerification and recordReview without a receipt throw', () => {
    const db = freshDb();
    const agg = frozenAgg(db);
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'verification',
      key: 'iv-nr',
      digest: agg.digest,
      actor: 'w',
      payloadHash: vReceipt('iv-nr', agg.digest, 'e', 'w', [{ kind: 'combined', status: 'passed' }])
        .payloadHash,
    });
    expect(() =>
      recordVerification(db, agg.id, {
        digest: agg.digest,
        intentKey: 'iv-nr',
        verifiedBy: 'w',
        executionId: 'e',
        checks: [{ kind: 'combined', status: 'passed' }],
      } as never),
    ).toThrow(/durable dispatch receipt/);
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'review',
      key: 'ir-nr',
      digest: agg.digest,
      actor: 'r',
      payloadHash: rReceipt('ir-nr', agg.digest, 'r1', 'r', 'approved', []).payloadHash,
    });
    expect(() =>
      recordReview(db, agg.id, {
        digest: agg.digest,
        intentKey: 'ir-nr',
        reviewer: 'r',
        outcome: 'approved',
        findings: [],
        readOnly: true,
        reviewId: 'r1',
      } as never),
    ).toThrow(/durable dispatch receipt/);
    db.close();
  });
});

describe('attempt-15: reconciler distinguishes ENOENT from other read errors', () => {
  function acceptedAgg(db: any) {
    const agg = frozenAgg(db);
    evidence(db, agg);
    acceptAggregate(db, agg.id, {
      acceptedBy: 'user-1',
      expectedRevision: agg.revision,
      expectedDigest: agg.digest,
      idempotencyKey: 'acc-15',
    });
    return agg;
  }
  it('a new file that is absent (ENOENT) matches a null preimage and settles rolled-back', () => {
    const db = freshDb();
    const store = new Map<string, string>(Object.entries(base));
    const fs: IntegrationFs = {
      read: (p) => store.get(p) ?? null,
      write: (p, c) => {
        store.set(p, c);
      },
      remove: (p) => {
        store.delete(p);
      },
      canonicalRoot: () => 'C:\\proj',
    };
    const agg = acceptedAgg(db);
    db.statement(
      `INSERT OR IGNORE INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'm1-5', ?, 0, '2026-01-01')`,
    ).run('C:\\proj');
    applyAggregate(db, agg.id, {
      legacyOnly: true,
      fs,
      projectId: 1,
      workspaceRoot: 'C:\\proj',
      idempotencyKey: 'apply-15',
      expectedRevision: agg.revision,
      acquireHold: () => () => {},
    });
    expect(store.get('a.txt')).toBe('ALPHA\nbeta\ngamma\n');
    // Crash simulation: abandon the op, delete the file, and make reads throw ENOENT.
    db.statement(
      "UPDATE integration_apply_operations SET state = 'in-progress' WHERE aggregate_id = ?",
    ).run(agg.id);
    store.delete('a.txt');
    const enoentFs: IntegrationFs = {
      read: () => {
        const e = new Error('gone') as NodeJS.ErrnoException;
        e.code = 'ENOENT';
        throw e;
      },
      write: fs.write,
      remove: fs.remove,
      canonicalRoot: fs.canonicalRoot,
    };
    const opKey = db
      .statement('SELECT key FROM integration_apply_operations WHERE aggregate_id = ?')
      .get(agg.id)!.key;
    const reconciled = reconcileInterruptedApplies(db, enoentFs, { abandonedKeys: [opKey] });
    expect(reconciled).toContain(opKey);
    db.close();
  });
  it('a non-ENOENT read error leaves the operation uncertain', () => {
    const db = freshDb();
    const store = new Map<string, string>(Object.entries(base));
    const fs: IntegrationFs = {
      read: (p) => store.get(p) ?? null,
      write: (p, c) => {
        store.set(p, c);
      },
      remove: (p) => {
        store.delete(p);
      },
      canonicalRoot: () => 'C:\\proj',
    };
    const agg = acceptedAgg(db);
    db.statement(
      `INSERT OR IGNORE INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'm1-5', ?, 0, '2026-01-01')`,
    ).run('C:\\proj');
    applyAggregate(db, agg.id, {
      legacyOnly: true,
      fs,
      projectId: 1,
      workspaceRoot: 'C:\\proj',
      idempotencyKey: 'apply-15',
      expectedRevision: agg.revision,
      acquireHold: () => () => {},
    });
    db.statement(
      "UPDATE integration_apply_operations SET state = 'in-progress' WHERE aggregate_id = ?",
    ).run(agg.id);
    db.statement(
      "UPDATE integration_apply_journal SET state = 'pending' WHERE aggregate_id = ?",
    ).run(agg.id);
    const brokenFs: IntegrationFs = {
      read: () => {
        const e = new Error('io') as NodeJS.ErrnoException;
        e.code = 'EIO';
        throw e;
      },
      write: fs.write,
      remove: fs.remove,
      canonicalRoot: fs.canonicalRoot,
    };
    const opKey = db
      .statement('SELECT key FROM integration_apply_operations WHERE aggregate_id = ?')
      .get(agg.id)!.key;
    reconcileInterruptedApplies(db, brokenFs, { abandonedKeys: [opKey] });
    expect(
      db.statement('SELECT state FROM integration_apply_operations WHERE key = ?').get(opKey)!
        .state,
    ).toBe('uncertain');
    db.close();
  });
});

describe('attempt-15: claim exclusivity via claim_token', () => {
  it('a second reconcile while a claim is fresh does not settle the operation', () => {
    const db = freshDb();
    db.statement(
      `INSERT INTO integration_aggregates (id, digest, base_digest, session_id, checkpoint_revision, candidate_ids_json, resolution_ids_json, preimages_json, postimages_json, status, revision, created_at, updated_at)
      VALUES ('agg-15', 'd15', 'base15', 's', 'r1', '[]', '[]', '{}', '{}', 'frozen', 'r1', '2026-01-01', '2026-01-01')`,
    ).run();
    db.statement(
      `INSERT INTO integration_apply_operations (key, aggregate_id, session_id, expected_revision, expected_digest, state, owner_token, attempt_no, generation, workspace_root, created_at)
      VALUES ('op-15', 'agg-15', 's', 'r1', 'd15', 'reclaiming', NULL, 1, 1, 'C:\\proj', '2026-01-01')`,
    ).run();
    db.statement(
      `INSERT INTO integration_recovery_state (key, state, generation, owner_token, attempt_no, updated_at, claim_token)
      VALUES ('op-15', 'reclaiming', 1, NULL, 1, datetime('now'), 'claim-other')`,
    ).run();
    const fs: IntegrationFs = {
      read: () => null,
      write: () => {},
      remove: () => {},
      canonicalRoot: () => 'C:\\proj',
    };
    const reconciled = reconcileInterruptedApplies(db, fs);
    expect(reconciled).not.toContain('op-15');
    expect(
      db.statement("SELECT state FROM integration_recovery_state WHERE key = 'op-15'").get()!.state,
    ).toBe('reclaiming');
    db.close();
  });
});
