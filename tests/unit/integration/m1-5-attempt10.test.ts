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

describe('attempt-10: finding 6 — review outcome is adverse evidence', () => {
  it('a passed check with a rejected review requires acknowledging the review tokens', () => {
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
      key: 'intent-v-1',
      digest: agg.digest,
      actor: 'worker-1',
      payloadHash: vReceipt('intent-v-1', agg.digest, 'exec-1', 'worker-1', [
        { kind: 'combined', status: 'passed' },
      ]).payloadHash,
    });
    recordVerification(db, agg.id, {
      digest: agg.digest,
      verifiedBy: 'worker-1',
      intentKey: 'intent-v-1',
      executionId: 'exec-1',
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
      payloadHash: rReceipt('intent-r-1', agg.digest, 'rev-1', 'rev-1', 'rejected', ['bad digest'])
        .payloadHash,
    });
    recordReview(db, agg.id, {
      digest: agg.digest,
      reviewer: 'rev-1',
      outcome: 'rejected',
      findings: ['bad digest'],
      readOnly: true,
      intentKey: 'intent-r-1',
      reviewId: 'rev-1',
      receipt: rReceipt('intent-r-1', agg.digest, 'rev-1', 'rev-1', 'rejected', ['bad digest']),
    });
    expect(() =>
      acceptAggregate(db, agg.id, {
        acceptedBy: 'user-1',
        expectedRevision: agg.revision,
        expectedDigest: agg.digest,
        idempotencyKey: 'ov-a',
        override: { by: 'user-1', reason: 'r', acknowledged: ['unrelated'] },
      }),
    ).toThrow(/acknowledge every adverse/);
    expect(
      acceptAggregate(db, agg.id, {
        acceptedBy: 'user-1',
        expectedRevision: agg.revision,
        expectedDigest: agg.digest,
        idempotencyKey: 'ov-b',
        override: {
          by: 'user-1',
          reason: 'r',
          acknowledged: ['review:rejected', 'review:findings:1:9a3af587cf5996ec'],
        },
      }).status,
    ).toBe('accepted');
    db.close();
  });

  it('verification requires a verified_by actor', () => {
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
      key: 'intent-v-2',
      digest: agg.digest,
      actor: null,
      payloadHash: vReceipt('intent-v-2', agg.digest, 'exec-1', undefined, [
        { kind: 'combined', status: 'passed' },
      ]).payloadHash,
    });
    expect(() =>
      recordVerification(db, agg.id, {
        digest: agg.digest,
        intentKey: 'intent-v-2',
        executionId: 'exec-1',
        checks: [{ kind: 'combined', status: 'passed' }],
        receipt: vReceipt('intent-v-2', agg.digest, 'exec-1', undefined, [
          { kind: 'combined', status: 'passed' },
        ]),
      }),
    ).toThrow(/verified_by/);
    db.close();
  });
});

describe('attempt-10: finding 7 — freeze derives the team from the checkpoint', () => {
  it('freezing A without a caller teamId after registering B still refuses', () => {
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
        projectId: 1,
      }),
    ).toThrow(/required set/);
    db.close();
  });
});

describe('attempt-10: finding 1 — abandonment proof via owner token', () => {
  it('an in-progress op with a random owner token is reclassified only by key or token proof', () => {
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
      verifiedBy: 'worker-1',
      intentKey: 'intent-v-3',
      executionId: 'exec-1',
      checks: [{ kind: 'combined', status: 'passed' }],
      receipt: vReceipt('intent-v-3', agg.digest, 'exec-1', 'worker-1', [
        { kind: 'combined', status: 'passed' },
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
      idempotencyKey: 'acc-1',
    });
    expect(accepted.status).toBe('accepted');
    db.statement(
      `INSERT INTO integration_apply_operations (key, aggregate_id, session_id, expected_revision, expected_digest, state, workspace_root, owner_token, created_at) VALUES ('tok1', ?, 's', ?, ?, 'in-progress', 'C:\\proj', 'secret-token', '2026-01-01')`,
    ).run(agg.id, agg.revision, agg.digest);
    expect(
      reconcileInterruptedApplies(db, memFs({ ...base }), { abandonedTokens: ['wrong'] }),
    ).toEqual([]);
    expect(
      reconcileInterruptedApplies(db, memFs({ ...base }), { abandonedTokens: ['secret-token'] }),
    ).toEqual(['tok1']);
    db.close();
  });
});
