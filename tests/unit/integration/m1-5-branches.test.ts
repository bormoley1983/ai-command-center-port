import { describe, expect, it } from 'vitest';
import { openDatabase } from '../../../src/server/db/database.js';
import { runMigrations } from '../../../src/server/db/migrations.js';
import { allMigrations } from '../../../src/server/db/migrations-baseline.js';
import {
  acceptAggregate,
  applyAggregate,
  applyJournalState,
  createResolution,
  freezeAggregate,
  getAggregate,
  integrateCandidates,
  mergeThreeWayText,
  recordReview,
  recordVerification,
  registerCandidate,
  hash,
  approveTeamPlan,
  registerDispatchReceipt,
} from '../../../src/server/integration/index.js';

function freshDb() {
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
const base = { 'a.txt': 'alpha\nbeta\ngamma\n', 'b.txt': 'one\ntwo\n' };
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

describe('branch coverage: validation and error paths', () => {
  it('registerCandidate rejects bad identity, plan revision, self-dependency and non-string content', () => {
    const db = freshDb();
    expect(() => registerCandidate(db, cand({ id: '' }))).toThrow(/candidate requires/);
    expect(() => registerCandidate(db, cand({ planRevision: -1 }))).toThrow(/candidate requires/);
    expect(() => registerCandidate(db, cand({ teamId: 1.5 }))).toThrow(/candidate requires/);
    expect(() => registerCandidate(db, cand({ dependsOn: ['cand-a'] }))).toThrow(
      /invalid dependency/,
    );
    expect(() => registerCandidate(db, cand({ files: { 'x.txt': 42 } }))).toThrow(/string or null/);
    db.close();
  });
  it('integrate rejects candidateIds with unknown ids and unknown base paths', () => {
    const db = freshDb();
    registerCandidate(db, cand());
    expect(() =>
      integrateCandidates(db, {
        sessionId: 's',
        teamId: 7,
        base,
        current: { ...base },
        parentRevision: 'p',
        candidateIds: ['nope'],
      }),
    ).toThrow(/unknown candidate/);
    expect(() =>
      integrateCandidates(db, {
        sessionId: 's',
        teamId: 7,
        base: { '../x': 'y' },
        current: { ...base },
        parentRevision: 'p',
      }),
    ).toThrow(/unsafe path/);
    expect(
      integrateCandidates(db, {
        sessionId: 's',
        teamId: 7,
        base,
        current: { ...base },
        parentRevision: 'p',
        candidateIds: ['cand-a'],
      }).status,
    ).toBe('ok');
    db.close();
  });
  it('merge handles identical, base-equal and disjoint cases', () => {
    expect(mergeThreeWayText('a\nb', 'a\nb', 'a\nB')).toBe('a\nB');
    expect(mergeThreeWayText('a\nb', 'A\nb', 'a\nb')).toBe('A\nb');
    expect(mergeThreeWayText('a\nb', 'A\nb', 'A\nb')).toBe('A\nb');
    expect(mergeThreeWayText('a\nb\nc\nd', 'A\nb\nc\nd', 'a\nb\nc\nD')).toBe('A\nb\nc\nD');
  });
  it('freeze, aggregate, verification and review reject unknown ids and stale digests', () => {
    const db = freshDb();
    registerCandidate(db, cand());
    expect(() => getAggregate(db, 'nope')).toThrow(/not found/);
    for (const pr of [1, 2, 3, 4, 5]) {
      approveTeamPlan(db, { teamId: 7, planRevision: pr, approvedBy: 'user-1' });
    }
    expect(() =>
      freezeAggregate(db, { sessionId: 's', checkpointRevision: 'nope', base, projectId: 1 }),
    ).toThrow(/checkpoint.*not found/);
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
      key: 'empty-checks',
      digest: agg.digest,
      actor: 'w',
      payloadHash: vReceipt('empty-checks', agg.digest, 'e', 'w', []).payloadHash,
    });
    expect(() =>
      recordVerification(db, agg.id, {
        digest: agg.digest,
        intentKey: 'empty-checks',
        executionId: 'e',
        verifiedBy: 'w',
        checks: [],
        receipt: vReceipt('empty-checks', agg.digest, 'e', 'w', []),
      }),
    ).toThrow(/at least one/);
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'review',
      key: 'intent-r-1',
      digest: 'stale',
      actor: 'r',
      payloadHash: rReceipt('intent-r-1', 'stale', 'rev-1', 'r', 'approved', []).payloadHash,
    });
    expect(() =>
      recordReview(db, agg.id, {
        readOnly: true,
        intentKey: 'intent-r-1',
        reviewId: 'rev-1',
        digest: 'stale',
        reviewer: 'r',
        outcome: 'approved',
        findings: [],
        receipt: rReceipt('intent-r-1', 'stale', 'rev-1', 'r', 'approved', []),
      }),
    ).toThrow(/digest/);
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: 'nope',
      namespace: 'review',
      key: 'intent-r-2',
      digest: agg.digest,
      actor: 'r',
      payloadHash: rReceipt('intent-r-2', agg.digest, 'rev-1', 'r', 'approved', []).payloadHash,
    });
    expect(() =>
      recordReview(db, 'nope', {
        readOnly: true,
        intentKey: 'intent-r-2',
        reviewId: 'rev-1',
        digest: agg.digest,
        reviewer: 'r',
        outcome: 'approved',
        findings: [],
        receipt: rReceipt('intent-r-2', agg.digest, 'rev-1', 'r', 'approved', []),
      }),
    ).toThrow(/not found/);
    expect(() =>
      acceptAggregate(db, agg.id, {
        acceptedBy: 'user-1',
        expectedRevision: 'bad',
        expectedDigest: agg.digest,
        idempotencyKey: 'k',
      }),
    ).toThrow(/revision/);
    expect(() =>
      acceptAggregate(db, agg.id, {
        acceptedBy: 'user-1',
        expectedRevision: agg.revision,
        expectedDigest: agg.digest,
        idempotencyKey: 'k',
      }),
    ).toThrow(/verification/);
    db.close();
  });
  it('resolution rejects re-resolving, wrong path and empty files', () => {
    const db = freshDb();
    registerCandidate(db, cand());
    registerCandidate(db, cand({ id: 'cand-b', files: { 'a.txt': 'x\nbeta\ngamma\n' } }));
    const out = integrateCandidates(db, {
      sessionId: 's',
      teamId: 7,
      base,
      current: { ...base },
      parentRevision: 'p',
    });
    if (out.status !== 'blocked') {
      throw new Error('expected blocked');
    }
    const c = out.conflicts[0]!;
    expect(() =>
      createResolution(db, {
        conflictId: c.id,
        sessionId: 's',
        files: {},
        approvedScope: ['a.txt'],
      }),
    ).toThrow(/at least one/);
    createResolution(db, {
      conflictId: c.id,
      sessionId: 's',
      files: { 'a.txt': 'R\nbeta\ngamma\n' },
      approvedScope: ['a.txt'],
    });
    expect(() =>
      createResolution(db, {
        conflictId: c.id,
        sessionId: 's',
        files: { 'a.txt': 'R2\nbeta\ngamma\n' },
        approvedScope: ['a.txt'],
      }),
    ).toThrow(/open/);
    db.close();
  });
  it('apply rejects wrong expected revision and non-accepted aggregate', () => {
    const db = freshDb();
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
    const agg = freezeAggregate(db, {
      sessionId: 's',
      checkpointRevision: integ.revision,
      base,
      projectId: 1,
    });
    const fs = {
      canonicalRoot: () => 'C:\\proj',
      read: (p: string) => (base as any)[p] ?? null,
      write: () => {},
      remove: () => {},
    };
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
    ).toThrow(/frozen/);
    db.close();
  });
  it('deletion candidates merge and freeze postimage null', () => {
    const db = freshDb();
    registerCandidate(db, cand({ files: { 'b.txt': null } }));
    const integ = integrateCandidates(db, {
      sessionId: 's',
      teamId: 7,
      base,
      current: { ...base },
      parentRevision: 'p',
    });
    expect((integ as any).tree['b.txt']).toBeUndefined();
    for (const pr of [1, 2, 3, 4, 5]) {
      approveTeamPlan(db, { teamId: 7, planRevision: pr, approvedBy: 'user-1' });
    }
    const agg = freezeAggregate(db, {
      sessionId: 's',
      checkpointRevision: integ.revision,
      base,
      projectId: 1,
    });
    expect(agg.postimages['b.txt']).toBeNull();
    db.close();
  });
});

describe('branch coverage: apply uncertainty and blocked retry', () => {
  function setup() {
    const db = freshDb();
    registerCandidate(db, cand());
    registerCandidate(
      db,
      cand({ id: 'cand-b', childId: 'child-b', files: { 'b.txt': 'one\nTWO\n' } }),
    );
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
      checks: [{ kind: 'combined', status: 'passed' }],
      verifiedBy: 'worker-1',
      intentKey: 'intent-v-1',
      executionId: 'exec-1',
      receipt: vReceipt('intent-v-1', agg.digest, 'exec-1', 'worker-1', [
        { kind: 'combined', status: 'passed' },
      ]),
    });
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'review',
      key: 'intent-r-3',
      digest: agg.digest,
      actor: 'r',
      payloadHash: rReceipt('intent-r-3', agg.digest, 'rev-1', 'r', 'approved', []).payloadHash,
    });
    recordReview(db, agg.id, {
      readOnly: true,
      intentKey: 'intent-r-3',
      reviewId: 'rev-1',
      digest: agg.digest,
      reviewer: 'r',
      outcome: 'approved',
      findings: [],
      receipt: rReceipt('intent-r-3', agg.digest, 'rev-1', 'r', 'approved', []),
    });
    acceptAggregate(db, agg.id, {
      acceptedBy: 'user-1',
      expectedRevision: agg.revision,
      expectedDigest: agg.digest,
      idempotencyKey: 'acc',
    });
    return { db, agg };
  }
  it('postimage verification failure marks path uncertain and rolls back verified writes', () => {
    const { db, agg } = setup();
    const files = new Map(Object.entries(base));
    let lied = false;
    const fs: any = {
      canonicalRoot: () => 'C:\\proj',
      read: (p: string) => (p === 'b.txt' && lied ? 'WRONG' : (files.get(p) ?? null)),
      write: (p: string, c: string) => {
        files.set(p, c);
        if (p === 'b.txt') {
          lied = true;
        }
      },
      remove: (p: string) => void files.delete(p),
    };
    db.statement(
      `INSERT OR IGNORE INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'm1-5', ?, 0, '2026-01-01')`,
    ).run('C:\\proj');
    expect(() =>
      applyAggregate(db, agg.id, {
        legacyOnly: true,
        fs,
        idempotencyKey: 'ap',
        expectedRevision: agg.revision,
        projectId: 1,
        workspaceRoot: 'C:\\proj',
        acquireHold: () => () => {},
      }),
    ).toThrow(/postimage verification/);
    expect(files.get('a.txt')).toBe(base['a.txt']);
    expect(Object.values(applyJournalState(db, agg.id))).toContain('uncertain');
    db.close();
  });
  it('blocked preimage retry succeeds once the original is restored', () => {
    const { db, agg } = setup();
    const files = new Map(Object.entries(base));
    const fs: any = {
      canonicalRoot: () => 'C:\\proj',
      read: (p: string) => files.get(p) ?? null,
      write: (p: string, c: string) => void files.set(p, c),
      remove: (p: string) => void files.delete(p),
    };
    files.set('a.txt', 'EXTERNAL');
    db.statement(
      `INSERT OR IGNORE INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'm1-5', ?, 0, '2026-01-01')`,
    ).run('C:\\proj');
    expect(() =>
      applyAggregate(db, agg.id, {
        legacyOnly: true,
        fs,
        idempotencyKey: 'ap1',
        expectedRevision: agg.revision,
        projectId: 1,
        workspaceRoot: 'C:\\proj',
        acquireHold: () => () => {},
      }),
    ).toThrow(/preimage/);
    files.set('a.txt', base['a.txt']);
    // Preimage mismatch invalidated the acceptance (evidence epoch bumped):
    // fresh verification + review are required before re-acceptance.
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
      checks: [{ kind: 'combined', status: 'passed' }],
      verifiedBy: 'worker-1',
      intentKey: 'intent-v-2',
      executionId: 'exec-1',
      receipt: vReceipt('intent-v-2', agg.digest, 'exec-1', 'worker-1', [
        { kind: 'combined', status: 'passed' },
      ]),
    });
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'review',
      key: 'intent-r-4',
      digest: agg.digest,
      actor: 'r',
      payloadHash: rReceipt('intent-r-4', agg.digest, 'rev-1', 'r', 'approved', []).payloadHash,
    });
    recordReview(db, agg.id, {
      readOnly: true,
      intentKey: 'intent-r-4',
      reviewId: 'rev-1',
      digest: agg.digest,
      reviewer: 'r',
      outcome: 'approved',
      findings: [],
      receipt: rReceipt('intent-r-4', agg.digest, 'rev-1', 'r', 'approved', []),
    });
    acceptAggregate(db, agg.id, {
      acceptedBy: 'user-1',
      expectedRevision: agg.revision,
      expectedDigest: agg.digest,
      idempotencyKey: 'acc2',
    });
    db.statement(
      `INSERT OR IGNORE INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'm1-5', ?, 0, '2026-01-01')`,
    ).run('C:\\proj');
    expect(
      applyAggregate(db, agg.id, {
        legacyOnly: true,
        fs,
        idempotencyKey: 'ap2',
        expectedRevision: agg.revision,
        projectId: 1,
        workspaceRoot: 'C:\\proj',
        acquireHold: () => () => {},
      }).status,
    ).toBe('applied');
    db.close();
  });
});

describe('branch coverage: deletion apply and rollback write fault', () => {
  it('applies a deletion (null postimage) and a rollback whose restore write faults', () => {
    const db = freshDb();
    registerCandidate(db, cand({ files: { 'b.txt': null } }));
    registerCandidate(
      db,
      cand({ id: 'cand-b', childId: 'child-b', files: { 'a.txt': 'ALPHA\nbeta\ngamma\n' } }),
    );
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
      checks: [{ kind: 'combined', status: 'passed' }],
      verifiedBy: 'worker-1',
      intentKey: 'intent-v-3',
      executionId: 'exec-1',
      receipt: vReceipt('intent-v-3', agg.digest, 'exec-1', 'worker-1', [
        { kind: 'combined', status: 'passed' },
      ]),
    });
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'review',
      key: 'intent-r-5',
      digest: agg.digest,
      actor: 'r',
      payloadHash: rReceipt('intent-r-5', agg.digest, 'rev-1', 'r', 'approved', []).payloadHash,
    });
    recordReview(db, agg.id, {
      readOnly: true,
      intentKey: 'intent-r-5',
      reviewId: 'rev-1',
      digest: agg.digest,
      reviewer: 'r',
      outcome: 'approved',
      findings: [],
      receipt: rReceipt('intent-r-5', agg.digest, 'rev-1', 'r', 'approved', []),
    });
    acceptAggregate(db, agg.id, {
      acceptedBy: 'user-1',
      expectedRevision: agg.revision,
      expectedDigest: agg.digest,
      idempotencyKey: 'acc',
    });
    const files = new Map(Object.entries(base));
    const fs: any = {
      canonicalRoot: () => 'C:\\proj',
      read: (p: string) => files.get(p) ?? null,
      write: (p: string, c: string) => void files.set(p, c),
      remove: (p: string) => void files.delete(p),
    };
    db.statement(
      `INSERT OR IGNORE INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'm1-5', ?, 0, '2026-01-01')`,
    ).run('C:\\proj');
    expect(
      applyAggregate(db, agg.id, {
        legacyOnly: true,
        fs,
        idempotencyKey: 'ap',
        expectedRevision: agg.revision,
        projectId: 1,
        workspaceRoot: 'C:\\proj',
        acquireHold: () => () => {},
      }).status,
    ).toBe('applied');
    expect(files.has('b.txt')).toBe(false);
    db.close();
    // Rollback restore fault: writes succeed for a.txt, throw on b.txt, then rollback write also throws once.
    const db2 = freshDb();
    registerCandidate(db2, cand());
    registerCandidate(
      db2,
      cand({ id: 'cand-b', childId: 'child-b', files: { 'b.txt': 'one\nTWO\n' } }),
    );
    const i2 = integrateCandidates(db2, {
      sessionId: 's',
      teamId: 7,
      base,
      current: { ...base },
      parentRevision: 'p',
    });
    for (const pr of [1, 2, 3, 4, 5]) {
      approveTeamPlan(db2, { teamId: 7, planRevision: pr, approvedBy: 'user-1' });
    }
    const a2 = freezeAggregate(db2, {
      sessionId: 's',
      checkpointRevision: i2.revision,
      base,
      projectId: 1,
    });
    registerDispatchReceipt(db2, {
      dispatchId: 'disp-1',
      aggregateId: a2.id,
      namespace: 'verification',
      key: 'intent-v-4',
      digest: a2.digest,
      actor: 'worker-1',
      payloadHash: vReceipt('intent-v-4', a2.digest, 'exec-1', 'worker-1', [
        { kind: 'combined', status: 'passed' },
      ]).payloadHash,
    });
    recordVerification(db2, a2.id, {
      digest: a2.digest,
      checks: [{ kind: 'combined', status: 'passed' }],
      verifiedBy: 'worker-1',
      intentKey: 'intent-v-4',
      executionId: 'exec-1',
      receipt: vReceipt('intent-v-4', a2.digest, 'exec-1', 'worker-1', [
        { kind: 'combined', status: 'passed' },
      ]),
    });
    registerDispatchReceipt(db2, {
      dispatchId: 'disp-1',
      aggregateId: a2.id,
      namespace: 'review',
      key: 'intent-r-6',
      digest: a2.digest,
      actor: 'r',
      payloadHash: rReceipt('intent-r-6', a2.digest, 'rev-1', 'r', 'approved', []).payloadHash,
    });
    recordReview(db2, a2.id, {
      readOnly: true,
      intentKey: 'intent-r-6',
      reviewId: 'rev-1',
      digest: a2.digest,
      reviewer: 'r',
      outcome: 'approved',
      findings: [],
      receipt: rReceipt('intent-r-6', a2.digest, 'rev-1', 'r', 'approved', []),
    });
    acceptAggregate(db2, a2.id, {
      acceptedBy: 'user-1',
      expectedRevision: a2.revision,
      expectedDigest: a2.digest,
      idempotencyKey: 'acc',
    });
    const f2 = new Map(Object.entries(base));
    let calls = 0;
    const faulty: any = {
      canonicalRoot: () => 'C:\\proj',
      read: (p: string) => f2.get(p) ?? null,
      write: (p: string, c: string) => {
        calls++;
        if (calls === 2 || calls === 3) {
          throw new Error('fault');
        }
        f2.set(p, c);
      },
      remove: (p: string) => void f2.delete(p),
    };
    db2
      .statement(
        `INSERT OR IGNORE INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'm1-5', ?, 0, '2026-01-01')`,
      )
      .run('C:\\proj');
    expect(() =>
      applyAggregate(db2, a2.id, {
        legacyOnly: true,
        fs: faulty,
        idempotencyKey: 'ap',
        expectedRevision: a2.revision,
        projectId: 1,
        workspaceRoot: 'C:\\proj',
        acquireHold: () => () => {},
      }),
    ).toThrow(/fault/);
    expect(Object.values(applyJournalState(db2, a2.id))).toContain('uncertain');
    db2.close();
  });
});

describe('branch coverage: apply idempotency and unresolved journal gate', () => {
  it('duplicate apply with same key returns prior; uncertain journal blocks re-apply', () => {
    const db = freshDb();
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
      key: 'intent-v-5',
      digest: agg.digest,
      actor: 'worker-1',
      payloadHash: vReceipt('intent-v-5', agg.digest, 'exec-1', 'worker-1', [
        { kind: 'combined', status: 'passed' },
      ]).payloadHash,
    });
    recordVerification(db, agg.id, {
      digest: agg.digest,
      checks: [{ kind: 'combined', status: 'passed' }],
      verifiedBy: 'worker-1',
      intentKey: 'intent-v-5',
      executionId: 'exec-1',
      receipt: vReceipt('intent-v-5', agg.digest, 'exec-1', 'worker-1', [
        { kind: 'combined', status: 'passed' },
      ]),
    });
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'review',
      key: 'intent-r-7',
      digest: agg.digest,
      actor: 'r',
      payloadHash: rReceipt('intent-r-7', agg.digest, 'rev-1', 'r', 'approved', []).payloadHash,
    });
    recordReview(db, agg.id, {
      readOnly: true,
      intentKey: 'intent-r-7',
      reviewId: 'rev-1',
      digest: agg.digest,
      reviewer: 'r',
      outcome: 'approved',
      findings: [],
      receipt: rReceipt('intent-r-7', agg.digest, 'rev-1', 'r', 'approved', []),
    });
    acceptAggregate(db, agg.id, {
      acceptedBy: 'user-1',
      expectedRevision: agg.revision,
      expectedDigest: agg.digest,
      idempotencyKey: 'acc',
    });
    const files = new Map(Object.entries(base));
    const fs: any = {
      canonicalRoot: () => 'C:\\proj',
      read: (p: string) => files.get(p) ?? null,
      write: (p: string, c: string) => void files.set(p, c),
      remove: (p: string) => void files.delete(p),
    };
    db.statement(
      `INSERT OR IGNORE INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'm1-5', ?, 0, '2026-01-01')`,
    ).run('C:\\proj');
    expect(
      applyAggregate(db, agg.id, {
        legacyOnly: true,
        fs,
        idempotencyKey: 'ap',
        expectedRevision: agg.revision,
        projectId: 1,
        workspaceRoot: 'C:\\proj',
        acquireHold: () => () => {},
      }).status,
    ).toBe('applied');
    db.statement(
      `INSERT OR IGNORE INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'm1-5', ?, 0, '2026-01-01')`,
    ).run('C:\\proj');
    expect(
      applyAggregate(db, agg.id, {
        legacyOnly: true,
        fs,
        idempotencyKey: 'ap',
        expectedRevision: agg.revision,
        projectId: 1,
        workspaceRoot: 'C:\\proj',
        acquireHold: () => () => {},
      }).status,
    ).toBe('applied');
    db.statement(
      `INSERT OR IGNORE INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'm1-5', ?, 0, '2026-01-01')`,
    ).run('C:\\proj');
    expect(() =>
      applyAggregate(db, agg.id, {
        legacyOnly: true,
        fs,
        idempotencyKey: 'other',
        expectedRevision: agg.revision,
        projectId: 1,
        workspaceRoot: 'C:\\proj',
        acquireHold: () => () => {},
      }),
    ).toThrow(/only an accepted/);
    db.close();
    const db2 = freshDb();
    registerCandidate(db2, cand());
    registerCandidate(
      db2,
      cand({ id: 'cand-b', childId: 'child-b', files: { 'b.txt': 'one\nTWO\n' } }),
    );
    const i2 = integrateCandidates(db2, {
      sessionId: 's',
      teamId: 7,
      base,
      current: { ...base },
      parentRevision: 'p',
    });
    for (const pr of [1, 2, 3, 4, 5]) {
      approveTeamPlan(db2, { teamId: 7, planRevision: pr, approvedBy: 'user-1' });
    }
    const a2 = freezeAggregate(db2, {
      sessionId: 's',
      checkpointRevision: i2.revision,
      base,
      projectId: 1,
    });
    registerDispatchReceipt(db2, {
      dispatchId: 'disp-1',
      aggregateId: a2.id,
      namespace: 'verification',
      key: 'intent-v-6',
      digest: a2.digest,
      actor: 'worker-1',
      payloadHash: vReceipt('intent-v-6', a2.digest, 'exec-1', 'worker-1', [
        { kind: 'combined', status: 'passed' },
      ]).payloadHash,
    });
    recordVerification(db2, a2.id, {
      digest: a2.digest,
      checks: [{ kind: 'combined', status: 'passed' }],
      verifiedBy: 'worker-1',
      intentKey: 'intent-v-6',
      executionId: 'exec-1',
      receipt: vReceipt('intent-v-6', a2.digest, 'exec-1', 'worker-1', [
        { kind: 'combined', status: 'passed' },
      ]),
    });
    registerDispatchReceipt(db2, {
      dispatchId: 'disp-1',
      aggregateId: a2.id,
      namespace: 'review',
      key: 'intent-r-8',
      digest: a2.digest,
      actor: 'r',
      payloadHash: rReceipt('intent-r-8', a2.digest, 'rev-1', 'r', 'approved', []).payloadHash,
    });
    recordReview(db2, a2.id, {
      readOnly: true,
      intentKey: 'intent-r-8',
      reviewId: 'rev-1',
      digest: a2.digest,
      reviewer: 'r',
      outcome: 'approved',
      findings: [],
      receipt: rReceipt('intent-r-8', a2.digest, 'rev-1', 'r', 'approved', []),
    });
    acceptAggregate(db2, a2.id, {
      acceptedBy: 'user-1',
      expectedRevision: a2.revision,
      expectedDigest: a2.digest,
      idempotencyKey: 'acc',
    });
    const f2 = new Map(Object.entries(base));
    let lied = false;
    const lying: any = {
      canonicalRoot: () => 'C:\\proj',
      read: (p: string) => (p === 'b.txt' && lied ? 'WRONG' : (f2.get(p) ?? null)),
      write: (p: string, c: string) => {
        f2.set(p, c);
        if (p === 'b.txt') {
          lied = true;
        }
      },
      remove: (p: string) => void f2.delete(p),
    };
    db2
      .statement(
        `INSERT OR IGNORE INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'm1-5', ?, 0, '2026-01-01')`,
      )
      .run('C:\\proj');
    expect(() =>
      applyAggregate(db2, a2.id, {
        legacyOnly: true,
        fs: lying,
        idempotencyKey: 'ap',
        expectedRevision: a2.revision,
        projectId: 1,
        workspaceRoot: 'C:\\proj',
        acquireHold: () => () => {},
      }),
    ).toThrow(/postimage/);
    db2
      .statement(
        `INSERT OR IGNORE INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'm1-5', ?, 0, '2026-01-01')`,
      )
      .run('C:\\proj');
    expect(() =>
      applyAggregate(db2, a2.id, {
        legacyOnly: true,
        fs: fs2(f2),
        idempotencyKey: 'ap2',
        expectedRevision: a2.revision,
        projectId: 1,
        workspaceRoot: 'C:\\proj',
        acquireHold: () => () => {},
      }),
    ).toThrow(/uncertain apply path/);
    db2.close();
    function fs2(m: Map<string, string>): any {
      return {
        canonicalRoot: () => 'C:\\proj',
        read: (p: string) => m.get(p) ?? null,
        write: (p: string, c: string) => void m.set(p, c),
        remove: (p: string) => void m.delete(p),
      };
    }
  });
});

describe('branch coverage: revision guard and pending journal', () => {
  it('apply rejects mismatched expectedRevision and a pending journal entry', () => {
    const db = freshDb();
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
      key: 'intent-v-7',
      digest: agg.digest,
      actor: 'worker-1',
      payloadHash: vReceipt('intent-v-7', agg.digest, 'exec-1', 'worker-1', [
        { kind: 'combined', status: 'passed' },
      ]).payloadHash,
    });
    recordVerification(db, agg.id, {
      digest: agg.digest,
      checks: [{ kind: 'combined', status: 'passed' }],
      verifiedBy: 'worker-1',
      intentKey: 'intent-v-7',
      executionId: 'exec-1',
      receipt: vReceipt('intent-v-7', agg.digest, 'exec-1', 'worker-1', [
        { kind: 'combined', status: 'passed' },
      ]),
    });
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'review',
      key: 'intent-r-9',
      digest: agg.digest,
      actor: 'r',
      payloadHash: rReceipt('intent-r-9', agg.digest, 'rev-1', 'r', 'approved', []).payloadHash,
    });
    recordReview(db, agg.id, {
      readOnly: true,
      intentKey: 'intent-r-9',
      reviewId: 'rev-1',
      digest: agg.digest,
      reviewer: 'r',
      outcome: 'approved',
      findings: [],
      receipt: rReceipt('intent-r-9', agg.digest, 'rev-1', 'r', 'approved', []),
    });
    acceptAggregate(db, agg.id, {
      acceptedBy: 'user-1',
      expectedRevision: agg.revision,
      expectedDigest: agg.digest,
      idempotencyKey: 'acc',
    });
    const fs: any = {
      canonicalRoot: () => 'C:\\proj',
      read: (p: string) => (base as any)[p] ?? null,
      write: () => {},
      remove: () => {},
    };
    db.statement(
      `INSERT OR IGNORE INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'm1-5', ?, 0, '2026-01-01')`,
    ).run('C:\\proj');
    expect(() =>
      applyAggregate(db, agg.id, {
        legacyOnly: true,
        fs,
        idempotencyKey: 'ap',
        expectedRevision: 'wrong',
        projectId: 1,
        workspaceRoot: 'C:\\proj',
        acquireHold: () => () => {},
      }),
    ).toThrow(/revision/);
    db.statement(
      `INSERT INTO integration_apply_journal (aggregate_id, rel_path, phase, preimage_json, postimage_json, state, created_at) VALUES (?, 'a.txt', 'intent', ?, ?, 'pending', ?)`,
    ).run(agg.id, JSON.stringify(base['a.txt']), JSON.stringify('X'), new Date().toISOString());
    db.statement(
      `INSERT OR IGNORE INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'm1-5', ?, 0, '2026-01-01')`,
    ).run('C:\\proj');
    expect(() =>
      applyAggregate(db, agg.id, {
        legacyOnly: true,
        fs,
        idempotencyKey: 'ap2',
        expectedRevision: agg.revision,
        projectId: 1,
        workspaceRoot: 'C:\\proj',
        acquireHold: () => () => {},
      }),
    ).toThrow(/unresolved apply journal/);
    db.close();
  });
});

describe('branch coverage: deletion rollback restore', () => {
  it('rolls back a deletion by restoring its preimage when a later write faults', () => {
    const db = freshDb();
    registerCandidate(db, cand({ files: { 'a.txt': null } }));
    registerCandidate(db, cand({ id: 'cand-z', childId: 'child-z', files: { 'z.txt': 'new\n' } }));
    const integ = integrateCandidates(db, {
      sessionId: 's',
      teamId: 7,
      base: { ...base, 'z.txt': 'old\n' },
      current: { ...base, 'z.txt': 'old\n' },
      parentRevision: 'p',
    });
    for (const pr of [1, 2, 3, 4, 5]) {
      approveTeamPlan(db, { teamId: 7, planRevision: pr, approvedBy: 'user-1' });
    }
    const agg = freezeAggregate(db, {
      sessionId: 's',
      checkpointRevision: integ.revision,
      base: { ...base, 'z.txt': 'old\n' },
      projectId: 1,
    });
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'verification',
      key: 'intent-v-8',
      digest: agg.digest,
      actor: 'worker-1',
      payloadHash: vReceipt('intent-v-8', agg.digest, 'exec-1', 'worker-1', [
        { kind: 'combined', status: 'passed' },
      ]).payloadHash,
    });
    recordVerification(db, agg.id, {
      digest: agg.digest,
      checks: [{ kind: 'combined', status: 'passed' }],
      verifiedBy: 'worker-1',
      intentKey: 'intent-v-8',
      executionId: 'exec-1',
      receipt: vReceipt('intent-v-8', agg.digest, 'exec-1', 'worker-1', [
        { kind: 'combined', status: 'passed' },
      ]),
    });
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'review',
      key: 'intent-r-10',
      digest: agg.digest,
      actor: 'r',
      payloadHash: rReceipt('intent-r-10', agg.digest, 'rev-1', 'r', 'approved', []).payloadHash,
    });
    recordReview(db, agg.id, {
      readOnly: true,
      intentKey: 'intent-r-10',
      reviewId: 'rev-1',
      digest: agg.digest,
      reviewer: 'r',
      outcome: 'approved',
      findings: [],
      receipt: rReceipt('intent-r-10', agg.digest, 'rev-1', 'r', 'approved', []),
    });
    acceptAggregate(db, agg.id, {
      acceptedBy: 'user-1',
      expectedRevision: agg.revision,
      expectedDigest: agg.digest,
      idempotencyKey: 'acc',
    });
    const files = new Map(Object.entries({ ...base, 'z.txt': 'old\n' }));
    const fs: any = {
      canonicalRoot: () => 'C:\\proj',
      read: (p: string) => files.get(p) ?? null,
      write: (p: string, c: string) => {
        if (p === 'z.txt') {
          throw new Error('z fault');
        }
        files.set(p, c);
      },
      remove: (p: string) => void files.delete(p),
    };
    db.statement(
      `INSERT OR IGNORE INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'm1-5', ?, 0, '2026-01-01')`,
    ).run('C:\\proj');
    expect(() =>
      applyAggregate(db, agg.id, {
        legacyOnly: true,
        fs,
        idempotencyKey: 'ap',
        expectedRevision: agg.revision,
        projectId: 1,
        workspaceRoot: 'C:\\proj',
        acquireHold: () => () => {},
      }),
    ).toThrow(/z fault/);
    expect(files.get('a.txt')).toBe(base['a.txt']);
    db.close();
  });
});
