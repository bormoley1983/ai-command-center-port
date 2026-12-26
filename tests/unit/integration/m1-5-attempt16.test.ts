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
  approveTeamPlan,
  revokeTeamPlan,
  registerDispatchReceipt,
  renewOwnershipLease,
  acquireOwnershipLease,
  hash,
} from '../../../src/server/integration/index.js';

function freshDb(): any {
  const db = openDatabase({ path: ':memory:' });
  runMigrations(db, allMigrations);
  db.statement(
    `INSERT OR IGNORE INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'm1-5', 'C:\\\\proj', 0, '2026-01-01')`,
  ).run();
  return db;
}
const base = { 'a.txt': 'alpha\nbeta\ngamma\n' };
const cand = (over: Record<string, unknown> = {}) => ({
  id: 'cand-a',
  teamId: 7,
  childId: 'child-a',
  planRevision: 3,
  baseCheckpoint: 'ckpt',
  files: { 'a.txt': 'ALPHA\nbeta\ngamma\n' },
  checks: [{ kind: 'unit', status: 'passed' }],
  ...over,
});
function frozen(db: any) {
  registerCandidate(db, cand());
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
function memFs(initial: Record<string, string>) {
  const files = new Map(Object.entries(initial));
  return {
    files,
    read: (p: string) => files.get(p) ?? null,
    write: (p: string, c: string) => void files.set(p, c),
    remove: (p: string) => void files.delete(p),
    canonicalRoot: () => 'C:\\proj',
  };
}
function evidence(db: any, agg: any) {
  registerDispatchReceipt(db, {
    dispatchId: 'disp-1',
    aggregateId: agg.id,
    namespace: 'verification',
    key: 'iv',
    digest: agg.digest,
    actor: 'worker-1',
    payloadHash: hash({
      executionId: 'e',
      verifiedBy: 'worker-1',
      checks: [{ kind: 'combined', status: 'passed' }],
      digest: agg.digest,
    }),
  });
  recordVerification(db, agg.id, {
    digest: agg.digest,
    intentKey: 'iv',
    verifiedBy: 'worker-1',
    executionId: 'e',
    checks: [{ kind: 'combined', status: 'passed' }],
    receipt: {
      dispatchId: 'disp-1',
      payloadHash: hash({
        executionId: 'e',
        verifiedBy: 'worker-1',
        checks: [{ kind: 'combined', status: 'passed' }],
        digest: agg.digest,
      }),
    },
  });
  registerDispatchReceipt(db, {
    dispatchId: 'disp-1',
    aggregateId: agg.id,
    namespace: 'review',
    key: 'ir',
    digest: agg.digest,
    actor: 'rev-1',
    payloadHash: hash({
      reviewId: 'r1',
      reviewer: 'rev-1',
      outcome: 'approved',
      findings: [],
      digest: agg.digest,
    }),
  });
  recordReview(db, agg.id, {
    digest: agg.digest,
    intentKey: 'ir',
    reviewer: 'rev-1',
    outcome: 'approved',
    findings: [],
    readOnly: true,
    reviewId: 'r1',
    receipt: {
      dispatchId: 'disp-1',
      payloadHash: hash({
        reviewId: 'r1',
        reviewer: 'rev-1',
        outcome: 'approved',
        findings: [],
        digest: agg.digest,
      }),
    },
  });
}

describe('attempt-16: claim CAS and staleness format', () => {
  it('a terminal operation is never reclaimed to reclaiming', () => {
    const db = freshDb();
    const agg = frozen(db);
    evidence(db, agg);
    acceptAggregate(db, agg.id, {
      acceptedBy: 'user-1',
      expectedRevision: agg.revision,
      expectedDigest: agg.digest,
      idempotencyKey: 'acc',
    });
    db.statement(
      `INSERT INTO integration_apply_operations (key, aggregate_id, session_id, expected_revision, expected_digest, state, workspace_root, owner_token, attempt_no, generation, created_at)
      VALUES ('op-term', ?, 's', ?, ?, 'applied', 'C:\\proj', NULL, 1, 1, datetime('now'))`,
    ).run(agg.id, agg.revision, agg.digest);
    const fs = memFs(base);
    const out = reconcileInterruptedApplies(db, fs, { abandonedKeys: ['op-term'] });
    expect(out).not.toContain('op-term');
    expect(
      db.statement("SELECT state FROM integration_apply_operations WHERE key = 'op-term'").get()
        ?.state,
    ).toBe('applied');
    db.close();
  });

  it('a stale reclaiming claim (SQLite datetime format) becomes reclaimable', () => {
    const db = freshDb();
    const agg = frozen(db);
    evidence(db, agg);
    acceptAggregate(db, agg.id, {
      acceptedBy: 'user-1',
      expectedRevision: agg.revision,
      expectedDigest: agg.digest,
      idempotencyKey: 'acc',
    });
    db.statement(
      `INSERT INTO integration_apply_operations (key, aggregate_id, session_id, expected_revision, expected_digest, state, workspace_root, owner_token, attempt_no, generation, created_at)
      VALUES ('op-stale', ?, 's', ?, ?, 'reclaiming', 'C:\\proj', NULL, 1, 1, datetime('now'))`,
    ).run(agg.id, agg.revision, agg.digest);
    db.statement(
      `INSERT INTO integration_recovery_state (key, state, generation, owner_token, attempt_no, updated_at, claim_token) VALUES ('op-stale', 'reclaiming', 1, NULL, 1, datetime('now', '-120 seconds'), 'old-claim')`,
    ).run();
    const out = reconcileInterruptedApplies(db, memFs(base), { abandonedKeys: ['op-stale'] });
    expect(out).toContain('op-stale');
    db.close();
  });
});

describe('attempt-16: dispatch receipts are validated against durable F5 records', () => {
  it('recording evidence without a registered dispatch receipt throws', () => {
    const db = freshDb();
    const agg = frozen(db);
    expect(() =>
      recordVerification(db, agg.id, {
        digest: agg.digest,
        intentKey: 'iv',
        verifiedBy: 'worker-1',
        executionId: 'e',
        checks: [{ kind: 'combined', status: 'passed' }],
        receipt: {
          dispatchId: 'ghost',
          payloadHash: hash({
            executionId: 'e',
            verifiedBy: 'worker-1',
            checks: [{ kind: 'combined', status: 'passed' }],
            digest: agg.digest,
          }),
        },
      }),
    ).toThrow(/no durable F5 dispatch record/);
    db.close();
  });

  it('a registered receipt for a different actor does not authorize recording', () => {
    const db = freshDb();
    const agg = frozen(db);
    registerDispatchReceipt(db, {
      dispatchId: 'd-actor',
      aggregateId: agg.id,
      namespace: 'verification',
      key: 'iv',
      digest: agg.digest,
      actor: 'someone-else',
      payloadHash: hash({
        executionId: 'e',
        verifiedBy: 'worker-1',
        checks: [{ kind: 'combined', status: 'passed' }],
        digest: agg.digest,
      }),
    });
    expect(() =>
      recordVerification(db, agg.id, {
        digest: agg.digest,
        intentKey: 'iv',
        verifiedBy: 'worker-1',
        executionId: 'e',
        checks: [{ kind: 'combined', status: 'passed' }],
        receipt: {
          dispatchId: 'd-actor',
          payloadHash: hash({
            executionId: 'e',
            verifiedBy: 'worker-1',
            checks: [{ kind: 'combined', status: 'passed' }],
            digest: agg.digest,
          }),
        },
      }),
    ).toThrow(/does not match/);
    db.close();
  });
});

describe('attempt-16: approval generation binding', () => {
  it('re-approving a revoked plan after freeze blocks acceptance until re-freeze', () => {
    const db = freshDb();
    const agg = frozen(db);
    evidence(db, agg);
    revokeTeamPlan(db, { teamId: 7, planRevision: 3 });
    approveTeamPlan(db, { teamId: 7, planRevision: 3, approvedBy: 'user-2' }); // generation bump
    expect(() =>
      acceptAggregate(db, agg.id, {
        acceptedBy: 'user-1',
        expectedRevision: agg.revision,
        expectedDigest: agg.digest,
        idempotencyKey: 'acc-gen',
      }),
    ).toThrow(/approval generation/);
    db.close();
  });
});

describe('attempt-16: lease renewal fencing', () => {
  it('renewal by a non-owner returns false; the owner renews', () => {
    const db = freshDb();
    acquireOwnershipLease(db, 'owner-a', 'db-path', 111);
    expect(renewOwnershipLease(db, 'owner-b')).toBe(false);
    expect(renewOwnershipLease(db, 'owner-a')).toBe(true);
    db.close();
  });
});

describe('attempt-16: mandatory registered project ownership', () => {
  it('apply without a projectId throws', () => {
    const db = freshDb();
    const agg = frozen(db);
    evidence(db, agg);
    acceptAggregate(db, agg.id, {
      acceptedBy: 'user-1',
      expectedRevision: agg.revision,
      expectedDigest: agg.digest,
      idempotencyKey: 'acc',
    });
    expect(() =>
      applyAggregate(db, agg.id, {
        legacyOnly: true,
        fs: memFs(base),
        idempotencyKey: 'app',
        expectedRevision: agg.revision,
        workspaceRoot: 'C:\\proj',
        acquireHold: () => () => {},
        projectId: undefined as never,
      }),
    ).toThrow(/registered projectId/);
    db.close();
  });
});
