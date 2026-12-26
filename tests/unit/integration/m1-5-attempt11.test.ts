import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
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
const findingHash = (findings: string[]) =>
  createHash('sha256').update(JSON.stringify(findings)).digest('hex').slice(0, 16);

function frozenAgg(db: any, planRevision = 1): any {
  registerCandidate(db, {
    id: 'cand-a',
    teamId: 7,
    childId: 'child-a',
    planRevision,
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

describe('attempt-11: finding 6 — override acknowledgements are content-bound', () => {
  it('acknowledging review:findings:1 without the content hash does not satisfy an override', () => {
    const db = freshDb();
    const agg = frozenAgg(db);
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
        idempotencyKey: 'ov-1',
        override: {
          by: 'user-1',
          reason: 'r',
          acknowledged: ['review:rejected', 'review:findings:1'],
        },
      }),
    ).toThrow(/acknowledge every adverse/);
    expect(
      acceptAggregate(db, agg.id, {
        acceptedBy: 'user-1',
        expectedRevision: agg.revision,
        expectedDigest: agg.digest,
        idempotencyKey: 'ov-2',
        override: {
          by: 'user-1',
          reason: 'r',
          acknowledged: ['review:rejected', `review:findings:1:${findingHash(['bad digest'])}`],
        },
      }).status,
    ).toBe('accepted');
    expect(
      JSON.parse(
        db.statement('SELECT acknowledged_json FROM integration_overrides').get()
          ?.acknowledged_json,
      ),
    ).toEqual(['review:rejected', `review:findings:1:${findingHash(['bad digest'])}`]);
    db.close();
  });
});

describe('attempt-11: finding 7 — plan revision and required set revalidated at acceptance', () => {
  it('acceptance refuses after a new registration advances the plan generation', () => {
    const db = freshDb();
    const agg = frozenAgg(db);
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'verification',
      key: 'intent-v-2',
      digest: agg.digest,
      actor: 'worker-1',
      payloadHash: vReceipt('intent-v-2', agg.digest, 'exec-1', 'worker-1', [
        { kind: 'combined', status: 'passed' },
      ]).payloadHash,
    });
    recordVerification(db, agg.id, {
      digest: agg.digest,
      verifiedBy: 'worker-1',
      intentKey: 'intent-v-2',
      executionId: 'exec-1',
      checks: [{ kind: 'combined', status: 'passed' }],
      receipt: vReceipt('intent-v-2', agg.digest, 'exec-1', 'worker-1', [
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
    registerCandidate(db, {
      id: 'cand-b',
      teamId: 7,
      childId: 'child-b',
      planRevision: 2,
      baseCheckpoint: 'p',
      files: { 'b.txt': 'ONE\ntwo\n' },
      checks: [],
    });
    expect(() =>
      acceptAggregate(db, agg.id, {
        acceptedBy: 'user-1',
        expectedRevision: agg.revision,
        expectedDigest: agg.digest,
        idempotencyKey: 'acc-plan',
      }),
    ).toThrow(/plan revision|required set/);
    db.close();
  });
});

describe('attempt-11: finding 5 — review-first independence', () => {
  it('a verification recorded after the review by the reviewer is refused', () => {
    const db = freshDb();
    const agg = frozenAgg(db);
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'review',
      key: 'intent-r-3',
      digest: agg.digest,
      actor: 'dual-actor',
      payloadHash: rReceipt('intent-r-3', agg.digest, 'rev-1', 'dual-actor', 'approved', [])
        .payloadHash,
    });
    recordReview(db, agg.id, {
      digest: agg.digest,
      reviewer: 'dual-actor',
      outcome: 'approved',
      findings: [],
      readOnly: true,
      intentKey: 'intent-r-3',
      reviewId: 'rev-1',
      receipt: rReceipt('intent-r-3', agg.digest, 'rev-1', 'dual-actor', 'approved', []),
    });
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'verification',
      key: 'intent-v-3',
      digest: agg.digest,
      actor: 'dual-actor',
      payloadHash: vReceipt('intent-v-3', agg.digest, 'exec-1', 'dual-actor', [
        { kind: 'combined', status: 'passed' },
      ]).payloadHash,
    });
    expect(() =>
      recordVerification(db, agg.id, {
        digest: agg.digest,
        verifiedBy: 'dual-actor',
        intentKey: 'intent-v-3',
        executionId: 'exec-1',
        checks: [{ kind: 'combined', status: 'passed' }],
        receipt: vReceipt('intent-v-3', agg.digest, 'exec-1', 'dual-actor', [
          { kind: 'combined', status: 'passed' },
        ]),
      }),
    ).toThrow(/independent/);
    db.close();
  });
});

describe('attempt-11: remaining branch coverage', () => {
  it('reconcile marks a legacy NULL-attempt journal row at its preimage as rolled_back', () => {
    const db = freshDb();
    const agg = frozenAgg(db);
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'verification',
      key: 'intent-v-4',
      digest: agg.digest,
      actor: 'worker-1',
      payloadHash: vReceipt('intent-v-4', agg.digest, 'exec-1', 'worker-1', [
        { kind: 'combined', status: 'passed' },
      ]).payloadHash,
    });
    recordVerification(db, agg.id, {
      digest: agg.digest,
      verifiedBy: 'worker-1',
      intentKey: 'intent-v-4',
      executionId: 'exec-1',
      checks: [{ kind: 'combined', status: 'passed' }],
      receipt: vReceipt('intent-v-4', agg.digest, 'exec-1', 'worker-1', [
        { kind: 'combined', status: 'passed' },
      ]),
    });
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'review',
      key: 'intent-r-4',
      digest: agg.digest,
      actor: 'rev-1',
      payloadHash: rReceipt('intent-r-4', agg.digest, 'rev-1', 'rev-1', 'approved', []).payloadHash,
    });
    recordReview(db, agg.id, {
      digest: agg.digest,
      reviewer: 'rev-1',
      outcome: 'approved',
      findings: [],
      readOnly: true,
      intentKey: 'intent-r-4',
      reviewId: 'rev-1',
      receipt: rReceipt('intent-r-4', agg.digest, 'rev-1', 'rev-1', 'approved', []),
    });
    acceptAggregate(db, agg.id, {
      acceptedBy: 'user-1',
      expectedRevision: agg.revision,
      expectedDigest: agg.digest,
      idempotencyKey: 'acc-leg',
    });
    db.statement(
      `INSERT INTO integration_apply_operations (key, aggregate_id, session_id, expected_revision, expected_digest, state, workspace_root, created_at) VALUES ('leg1', ?, 's', ?, ?, 'in-progress', 'C:\\proj', '2026-01-01')`,
    ).run(agg.id, agg.revision, agg.digest);
    db.statement(
      `INSERT INTO integration_apply_journal (aggregate_id, rel_path, phase, preimage_json, postimage_json, state, created_at) VALUES (?, 'a.txt', 'intent', ?, ?, 'pending', '2026-01-01')`,
    ).run(agg.id, JSON.stringify(base['a.txt']), JSON.stringify(agg.postimages['a.txt']));
    expect(
      reconcileInterruptedApplies(db, memFs({ ...base }), { abandonedKeys: ['leg1'] }),
    ).toEqual(['leg1']);
    expect(
      db
        .statement(
          "SELECT state FROM integration_apply_journal WHERE aggregate_id = ? AND rel_path = 'a.txt'",
        )
        .get(agg.id)?.state,
    ).toBe('rolled_back');
    db.close();
  });

  it('recoverAtStartup forwards explicit abandoned tokens', async () => {
    const { recoverAtStartup } = await import('../../../src/server/integration/index.js');
    const db = freshDb();
    const agg = frozenAgg(db);
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'verification',
      key: 'intent-v-5',
      digest: agg.digest,
      actor: 'worker-1',
      payloadHash: vReceipt('intent-v-5', agg.digest, 'exec-1', 'worker-1', [
        { kind: 'combined', status: 'passed' },
      ]).payloadHash,
    });
    recordVerification(db, agg.id, {
      digest: agg.digest,
      verifiedBy: 'worker-1',
      intentKey: 'intent-v-5',
      executionId: 'exec-1',
      checks: [{ kind: 'combined', status: 'passed' }],
      receipt: vReceipt('intent-v-5', agg.digest, 'exec-1', 'worker-1', [
        { kind: 'combined', status: 'passed' },
      ]),
    });
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'review',
      key: 'intent-r-5',
      digest: agg.digest,
      actor: 'rev-1',
      payloadHash: rReceipt('intent-r-5', agg.digest, 'rev-1', 'rev-1', 'approved', []).payloadHash,
    });
    recordReview(db, agg.id, {
      digest: agg.digest,
      reviewer: 'rev-1',
      outcome: 'approved',
      findings: [],
      readOnly: true,
      intentKey: 'intent-r-5',
      reviewId: 'rev-1',
      receipt: rReceipt('intent-r-5', agg.digest, 'rev-1', 'rev-1', 'approved', []),
    });
    acceptAggregate(db, agg.id, {
      acceptedBy: 'user-1',
      expectedRevision: agg.revision,
      expectedDigest: agg.digest,
      idempotencyKey: 'acc-tok',
    });
    db.statement(
      `INSERT INTO integration_apply_operations (key, aggregate_id, session_id, expected_revision, expected_digest, state, workspace_root, owner_token, created_at) VALUES ('tok2', ?, 's', ?, ?, 'in-progress', 'C:\\proj', 'tok-2', '2026-01-01')`,
    ).run(agg.id, agg.revision, agg.digest);
    expect(recoverAtStartup(db, memFs({ ...base }), { abandonedTokens: ['tok-2'] })).toEqual([
      'tok2',
    ]);
    db.close();
  });
});

describe('attempt-11: blocked recovery settles pending rows', () => {
  it('a blocked attempt with a pending preimage row settles it as rolled_back', () => {
    const db = freshDb();
    const agg = frozenAgg(db);
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'verification',
      key: 'intent-v-6',
      digest: agg.digest,
      actor: 'worker-1',
      payloadHash: vReceipt('intent-v-6', agg.digest, 'exec-1', 'worker-1', [
        { kind: 'combined', status: 'passed' },
      ]).payloadHash,
    });
    recordVerification(db, agg.id, {
      digest: agg.digest,
      verifiedBy: 'worker-1',
      intentKey: 'intent-v-6',
      executionId: 'exec-1',
      checks: [{ kind: 'combined', status: 'passed' }],
      receipt: vReceipt('intent-v-6', agg.digest, 'exec-1', 'worker-1', [
        { kind: 'combined', status: 'passed' },
      ]),
    });
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'review',
      key: 'intent-r-6',
      digest: agg.digest,
      actor: 'rev-1',
      payloadHash: rReceipt('intent-r-6', agg.digest, 'rev-1', 'rev-1', 'approved', []).payloadHash,
    });
    recordReview(db, agg.id, {
      digest: agg.digest,
      reviewer: 'rev-1',
      outcome: 'approved',
      findings: [],
      readOnly: true,
      intentKey: 'intent-r-6',
      reviewId: 'rev-1',
      receipt: rReceipt('intent-r-6', agg.digest, 'rev-1', 'rev-1', 'approved', []),
    });
    acceptAggregate(db, agg.id, {
      acceptedBy: 'user-1',
      expectedRevision: agg.revision,
      expectedDigest: agg.digest,
      idempotencyKey: 'acc-blk',
    });
    db.statement(
      `INSERT INTO integration_apply_operations (key, aggregate_id, session_id, expected_revision, expected_digest, state, workspace_root, created_at) VALUES ('blk11', ?, 's', ?, ?, 'blocked', 'C:\\proj', '2026-01-01')`,
    ).run(agg.id, agg.revision, agg.digest);
    db.statement(
      `INSERT INTO integration_apply_journal (aggregate_id, rel_path, phase, preimage_json, postimage_json, state, created_at) VALUES (?, 'a.txt', 'intent', ?, ?, 'pending', '2026-01-01'), (?, 'b.txt', 'intent', ?, ?, 'blocked', '2026-01-01')`,
    ).run(
      agg.id,
      JSON.stringify(base['a.txt']),
      JSON.stringify(agg.postimages['a.txt']),
      agg.id,
      JSON.stringify(base['b.txt']),
      JSON.stringify(base['b.txt']),
    );
    expect(reconcileInterruptedApplies(db, memFs({ ...base }))).toEqual(['blk11']);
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
