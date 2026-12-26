import { describe, expect, it } from 'vitest';
import { openDatabase } from '../../../src/server/db/database.js';
import { runMigrations } from '../../../src/server/db/migrations.js';
import { allMigrations } from '../../../src/server/db/migrations-baseline.js';
import {
  acceptAggregate,
  applyAggregate,
  applyJournalState,
  createResolution,
  DatabaseCheckpointComposer,
  rejectAggregate,
  freezeAggregate,
  getAggregate,
  integrateCandidates,
  recordReview,
  recordVerification,
  registerCandidate,
  setTeamContext,
  hash,
  approveTeamPlan,
  registerDispatchReceipt,
} from '../../../src/server/integration/index.js';
import { validateCheckpoint } from '../../../src/server/team/checkpoint.js';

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

function accepted(db: ReturnType<typeof freshDb>, files?: Record<string, string | null>) {
  registerCandidate(db, cand(files ? { files } : {}));
  const integ = integrateCandidates(db, {
    sessionId: 's',
    teamId: 7,
    base,
    current: { ...base },
    parentRevision: 'p',
  });
  if (integ.status !== 'ok') {
    throw new Error('expected ok');
  }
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
    key: 'intent-r-1',
    digest: agg.digest,
    actor: 'r',
    payloadHash: rReceipt('intent-r-1', agg.digest, 'rev-1', 'r', 'approved', []).payloadHash,
  });
  recordReview(db, agg.id, {
    digest: agg.digest,
    reviewer: 'r',
    outcome: 'approved',
    findings: [],
    readOnly: true,
    intentKey: 'intent-r-1',
    reviewId: 'rev-1',
    receipt: rReceipt('intent-r-1', agg.digest, 'rev-1', 'r', 'approved', []),
  });
  return acceptAggregate(db, agg.id, {
    acceptedBy: 'user-1',
    expectedRevision: agg.revision,
    expectedDigest: agg.digest,
    idempotencyKey: 'acc',
  });
}

describe('attempt-4 F1: attempted-path classification', () => {
  it('write-then-throw marks the path uncertain and blocks re-apply', () => {
    const db = freshDb();
    const agg = accepted(db);
    const files = new Map(Object.entries(base));
    const fs: any = {
      canonicalRoot: () => 'C:\\proj',
      read: (p: string) => files.get(p) ?? null,
      write: (p: string, c: string) => {
        files.set(p, c);
        throw new Error('write-then-throw');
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
    ).toThrow(/write-then-throw/);
    expect(applyJournalState(db, agg.id)['a.txt']).toBe('uncertain');
    const good: any = {
      canonicalRoot: () => 'C:\\proj',
      read: (p: string) => files.get(p) ?? null,
      write: (p: string, c: string) => void files.set(p, c),
      remove: (p: string) => void files.delete(p),
    };
    db.statement(
      `INSERT OR IGNORE INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'm1-5', ?, 0, '2026-01-01')`,
    ).run('C:\\proj');
    expect(() =>
      applyAggregate(db, agg.id, {
        legacyOnly: true,
        fs: good,
        idempotencyKey: 'ap2',
        expectedRevision: agg.revision,
        projectId: 1,
        workspaceRoot: 'C:\\proj',
        acquireHold: () => () => {},
      }),
    ).toThrow(/uncertain apply path/);
    db.close();
  });
  it('delete-then-throw: landed deletion is detected from observed bytes and rolled back', () => {
    const db = freshDb();
    const agg = accepted(db, { 'b.txt': null });
    const files = new Map(Object.entries(base));
    const fs: any = {
      canonicalRoot: () => 'C:\\proj',
      read: (p: string) => files.get(p) ?? null,
      write: (p: string, c: string) => void files.set(p, c),
      remove: (p: string) => {
        files.delete(p);
        throw new Error('delete-then-throw');
      },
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
    ).toThrow(/delete-then-throw/);
    expect(files.get('b.txt')).toBe(base['b.txt']);
    expect(applyJournalState(db, agg.id)['b.txt']).toBe('rolled_back');
    db.close();
  });
  it('intervening edit on an earlier path is preserved and held uncertain, not rolled back', () => {
    const db = freshDb();
    // register z in base/current via accepted() default base lacks z; rebuild manually
    db.close();
    const db2 = freshDb();
    registerCandidate(db2, cand({ files: { 'a.txt': 'ALPHA\nbeta\ngamma\n', 'z.txt': 'NEW\n' } }));
    const b2 = { ...base, 'z.txt': 'old\n' };
    const integ = integrateCandidates(db2, {
      sessionId: 's',
      teamId: 7,
      base: b2,
      current: { ...b2 },
      parentRevision: 'p',
    });
    for (const pr of [1, 2, 3, 4, 5]) {
      approveTeamPlan(db2, { teamId: 7, planRevision: pr, approvedBy: 'user-1' });
    }
    const agg2 = freezeAggregate(db2, {
      sessionId: 's',
      checkpointRevision: integ.revision,
      base: b2,
      projectId: 1,
    });
    registerDispatchReceipt(db2, {
      dispatchId: 'disp-1',
      aggregateId: agg2.id,
      namespace: 'verification',
      key: 'intent-v-2',
      digest: agg2.digest,
      actor: 'worker-1',
      payloadHash: vReceipt('intent-v-2', agg2.digest, 'exec-1', 'worker-1', [
        { kind: 'combined', status: 'passed' },
      ]).payloadHash,
    });
    recordVerification(db2, agg2.id, {
      digest: agg2.digest,
      checks: [{ kind: 'combined', status: 'passed' }],
      verifiedBy: 'worker-1',
      intentKey: 'intent-v-2',
      executionId: 'exec-1',
      receipt: vReceipt('intent-v-2', agg2.digest, 'exec-1', 'worker-1', [
        { kind: 'combined', status: 'passed' },
      ]),
    });
    registerDispatchReceipt(db2, {
      dispatchId: 'disp-1',
      aggregateId: agg2.id,
      namespace: 'review',
      key: 'intent-r-2',
      digest: agg2.digest,
      actor: 'r',
      payloadHash: rReceipt('intent-r-2', agg2.digest, 'rev-1', 'r', 'approved', []).payloadHash,
    });
    recordReview(db2, agg2.id, {
      digest: agg2.digest,
      reviewer: 'r',
      outcome: 'approved',
      findings: [],
      readOnly: true,
      intentKey: 'intent-r-2',
      reviewId: 'rev-1',
      receipt: rReceipt('intent-r-2', agg2.digest, 'rev-1', 'r', 'approved', []),
    });
    acceptAggregate(db2, agg2.id, {
      acceptedBy: 'user-1',
      expectedRevision: agg2.revision,
      expectedDigest: agg2.digest,
      idempotencyKey: 'acc',
    });
    const files = new Map(Object.entries(b2));
    const fs: any = {
      canonicalRoot: () => 'C:\\proj',
      read: (p: string) => files.get(p) ?? null,
      write: (p: string, c: string) => {
        if (p === 'z.txt') {
          files.set('a.txt', 'EXTERNAL\n');
          throw new Error('z fault');
        }
        files.set(p, c);
      },
      remove: (p: string) => void files.delete(p),
    };
    db2
      .statement(
        `INSERT OR IGNORE INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'm1-5', ?, 0, '2026-01-01')`,
      )
      .run('C:\\proj');
    expect(() =>
      applyAggregate(db2, agg2.id, {
        legacyOnly: true,
        fs,
        idempotencyKey: 'ap',
        expectedRevision: agg2.revision,
        projectId: 1,
        workspaceRoot: 'C:\\proj',
        acquireHold: () => () => {},
      }),
    ).toThrow(/z fault/);
    expect(files.get('a.txt')).toBe('EXTERNAL\n'); // external edit preserved
    expect(applyJournalState(db2, agg2.id)['a.txt']).toBe('uncertain');
    db2.close();
  });
});

describe('attempt-4 F2/F8: hold, canonical identity, immutable intents', () => {
  it('acquires and releases the project hold around apply and rejects a foreign canonical root', () => {
    const db = freshDb();
    const agg = accepted(db);
    const files = new Map(Object.entries(base));
    const fs: any = {
      canonicalRoot: () => 'C:\\proj',
      read: (p: string) => files.get(p) ?? null,
      write: (p: string, c: string) => void files.set(p, c),
      remove: (p: string) => void files.delete(p),
    };
    let held = false;
    db.statement(
      `INSERT OR IGNORE INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'm1-5', ?, 0, '2026-01-01')`,
    ).run('C:\\proj');
    const applied = applyAggregate(db, agg.id, {
      legacyOnly: true,
      fs,
      idempotencyKey: 'ap',
      expectedRevision: agg.revision,
      projectId: 1,
      workspaceRoot: 'C:\\proj',
      acquireHold: () => {
        held = true;
        return () => {
          held = false;
        };
      },
    });
    expect(applied.status).toBe('applied');
    expect(held).toBe(false);
    db.close();
    const db2 = freshDb();
    const agg2 = accepted(db2);
    const fs2: any = {
      read: () => null,
      write: () => {},
      remove: () => {},
      canonicalRoot: () => 'D:\\other',
    };
    db2
      .statement(
        `INSERT OR IGNORE INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'm1-5', ?, 0, '2026-01-01')`,
      )
      .run('C:\\proj');
    expect(() =>
      applyAggregate(db2, agg2.id, {
        legacyOnly: true,
        fs: fs2,
        idempotencyKey: 'ap',
        expectedRevision: agg2.revision,
        projectId: 1,
        workspaceRoot: 'C:\\proj',
        acquireHold: () => () => {},
      }),
    ).toThrow(/canonical project identity/);
    db2.close();
  });
  it('acceptance intent survives apply; replay with a different revision is refused', () => {
    const db = freshDb();
    const agg = accepted(db);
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
    applyAggregate(db, agg.id, {
      legacyOnly: true,
      fs,
      idempotencyKey: 'ap',
      expectedRevision: agg.revision,
      projectId: 1,
      workspaceRoot: 'C:\\proj',
      acquireHold: () => () => {},
    });
    expect(() =>
      acceptAggregate(db, agg.id, {
        acceptedBy: 'user-1',
        expectedRevision: 'wrong',
        expectedDigest: agg.digest,
        idempotencyKey: 'acc',
      }),
    ).toThrow(/different expected revision/);
    db.close();
  });
});

describe('attempt-4 F3/F4: resolution binding and input-digest journal', () => {
  it('a resolution for A/B does not substitute content for a later candidate C on the same path', () => {
    const db = freshDb();
    registerCandidate(db, cand());
    registerCandidate(
      db,
      cand({ id: 'cand-b', childId: 'child-b', files: { 'a.txt': 'alpha2\nbeta\ngamma\n' } }),
    );
    registerCandidate(
      db,
      cand({
        id: 'cand-c',
        childId: 'child-c',
        dependsOn: ['cand-b'],
        files: { 'a.txt': 'alpha\nbeta\nGAMMA\n' },
      }),
    );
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
    createResolution(db, {
      conflictId: out.conflicts[0]!.id,
      sessionId: 's',
      files: { 'a.txt': 'RES\nbeta\ngamma\n' },
      approvedScope: ['a.txt'],
    });
    const resolved = integrateCandidates(db, {
      sessionId: 's',
      teamId: 7,
      base,
      current: { ...base },
      parentRevision: 'p',
    });
    expect(resolved.status).toBe('ok');
    // cand-c's own edit (gamma) merges against the resolved tree, not the resolution replacing it
    expect((resolved as { tree: Record<string, string> }).tree['a.txt']).toBe('RES\nbeta\nGAMMA\n');
    db.close();
  });
  it('changing current on an unrelated path recomputes instead of replaying the old revision', () => {
    const db = freshDb();
    registerCandidate(db, cand());
    const first = integrateCandidates(db, {
      sessionId: 's',
      teamId: 7,
      base,
      current: { ...base },
      parentRevision: 'p',
    });
    const second = integrateCandidates(db, {
      sessionId: 's',
      teamId: 7,
      base,
      current: { ...base, 'b.txt': 'CHANGED\n' },
      parentRevision: 'p',
    });
    expect(second.revision).not.toBe(first.revision);
    db.close();
  });
});

describe('attempt-4 F5/F6/F7: composer, supersession, evidence authority', () => {
  it('DatabaseCheckpointComposer satisfies the scheduler CheckpointComposer contract', () => {
    const db = freshDb();
    registerCandidate(db, cand());
    registerCandidate(
      db,
      cand({ id: 'cand-b', childId: 'child-b', files: { 'b.txt': 'one\nTWO\n' } }),
    );
    setTeamContext(db, {
      teamId: 7,
      sessionId: 's',
      base,
      current: { ...base },
      parentRevision: 'ckpt',
      planRevision: 3,
    });
    const composer = new DatabaseCheckpointComposer(db);
    const input = { teamId: 7, eligibleCandidateIds: ['cand-a', 'cand-b'] };
    const outcome = composer.compose(input);
    expect(validateCheckpoint(outcome, input, input.eligibleCandidateIds)).toBe(true);
    expect(composer.compose({ teamId: 99, eligibleCandidateIds: ['cand-a'] })).toEqual(
      expect.objectContaining({ status: 'blocked' }),
    );
    db.close();
  });
  it('freezing a newer revision supersedes an earlier accepted aggregate', () => {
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
    const first = freezeAggregate(db, {
      sessionId: 's',
      checkpointRevision: integ.revision,
      base,
      projectId: 1,
    });
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: first.id,
      namespace: 'verification',
      key: 'intent-v-3',
      digest: first.digest,
      actor: 'worker-1',
      payloadHash: vReceipt('intent-v-3', first.digest, 'exec-1', 'worker-1', [
        { kind: 'combined', status: 'passed' },
      ]).payloadHash,
    });
    recordVerification(db, first.id, {
      digest: first.digest,
      checks: [{ kind: 'combined', status: 'passed' }],
      verifiedBy: 'worker-1',
      intentKey: 'intent-v-3',
      executionId: 'exec-1',
      receipt: vReceipt('intent-v-3', first.digest, 'exec-1', 'worker-1', [
        { kind: 'combined', status: 'passed' },
      ]),
    });
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: first.id,
      namespace: 'review',
      key: 'intent-r-3',
      digest: first.digest,
      actor: 'r',
      payloadHash: rReceipt('intent-r-3', first.digest, 'rev-1', 'r', 'approved', []).payloadHash,
    });
    recordReview(db, first.id, {
      digest: first.digest,
      reviewer: 'r',
      outcome: 'approved',
      findings: [],
      readOnly: true,
      intentKey: 'intent-r-3',
      reviewId: 'rev-1',
      receipt: rReceipt('intent-r-3', first.digest, 'rev-1', 'r', 'approved', []),
    });
    acceptAggregate(db, first.id, {
      acceptedBy: 'user-1',
      expectedRevision: first.revision,
      expectedDigest: first.digest,
      idempotencyKey: 'acc',
    });
    registerCandidate(
      db,
      cand({ id: 'cand-b', childId: 'child-b', files: { 'b.txt': 'one\nTWO\n' } }),
    );
    const integ2 = integrateCandidates(db, {
      sessionId: 's',
      teamId: 7,
      base,
      current: { ...base },
      parentRevision: 'p',
    });
    for (const pr of [1, 2, 3, 4, 5]) {
      approveTeamPlan(db, { teamId: 7, planRevision: pr, approvedBy: 'user-1' });
    }
    freezeAggregate(db, {
      sessionId: 's',
      checkpointRevision: integ2.revision,
      base,
      projectId: 1,
    });
    expect(getAggregate(db, first.id).status).toBe('superseded');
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
    expect(() =>
      applyAggregate(db, first.id, {
        legacyOnly: true,
        fs,
        idempotencyKey: 'ap',
        expectedRevision: first.revision,
        projectId: 1,
        workspaceRoot: 'C:\\proj',
        acquireHold: () => () => {},
      }),
    ).toThrow(/only an accepted/);
    db.close();
  });
  it('verification requires a combined check and reviews must be read-only', () => {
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
      key: 'intent-v-4',
      digest: agg.digest,
      actor: 'worker-1',
      payloadHash: vReceipt('intent-v-4', agg.digest, 'exec-1', 'worker-1', [
        { kind: 'unit', status: 'passed' },
      ]).payloadHash,
    });
    expect(() =>
      recordVerification(db, agg.id, {
        digest: agg.digest,
        checks: [{ kind: 'unit', status: 'passed' }],
        verifiedBy: 'worker-1',
        intentKey: 'intent-v-4',
        executionId: 'exec-1',
        receipt: vReceipt('intent-v-4', agg.digest, 'exec-1', 'worker-1', [
          { kind: 'unit', status: 'passed' },
        ]),
      }),
    ).toThrow(/combined check/);
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'review',
      key: 'intent-r-4',
      digest: agg.digest,
      actor: 'r',
      payloadHash: rReceipt('intent-r-4', agg.digest, 'r1', 'r', 'approved', []).payloadHash,
    });
    expect(() =>
      recordReview(db, agg.id, {
        digest: agg.digest,
        reviewer: 'r',
        outcome: 'approved',
        findings: [],
        intentKey: 'intent-r-4',
        readOnly: false,
        reviewId: 'r1',
        receipt: rReceipt('intent-r-4', agg.digest, 'r1', 'r', 'approved', []),
      }),
    ).toThrow(/read-only/);
    db.close();
  });
});

describe('attempt-4 branch coverage: composer blocked path', () => {
  it('composer returns blocked when eligible candidates conflict in combination', () => {
    const db = freshDb();
    registerCandidate(db, cand());
    registerCandidate(
      db,
      cand({ id: 'cand-b', childId: 'child-b', files: { 'a.txt': 'alpha2\nbeta\ngamma\n' } }),
    );
    setTeamContext(db, {
      teamId: 7,
      sessionId: 's',
      base,
      current: { ...base },
      parentRevision: 'ckpt',
      planRevision: 3,
    });
    const outcome = new DatabaseCheckpointComposer(db).compose({
      teamId: 7,
      eligibleCandidateIds: ['cand-a', 'cand-b'],
    });
    expect(outcome).toEqual(expect.objectContaining({ status: 'blocked' }));
    db.close();
  });
});

describe('attempt-4 branch coverage: context without plan revision', () => {
  it('composer works when the team context has no plan revision recorded', () => {
    const db = freshDb();
    registerCandidate(db, cand());
    setTeamContext(db, {
      teamId: 7,
      sessionId: 's',
      base,
      current: { ...base },
      parentRevision: 'ckpt',
    });
    const outcome = new DatabaseCheckpointComposer(db).compose({
      teamId: 7,
      eligibleCandidateIds: ['cand-a'],
    });
    expect(outcome).toEqual(
      expect.objectContaining({ teamId: 7, includes: ['cand-a'], immutable: true }),
    );
    db.close();
  });
});

describe('attempt-4 branch coverage: remaining guards', () => {
  it('rejects empty reviewer, invalid check status, and applies under hold with canonical identity', () => {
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
      namespace: 'review',
      key: 'intent-r-5',
      digest: agg.digest,
      actor: '',
      payloadHash: rReceipt('intent-r-5', agg.digest, 'rev-1', '', 'approved', []).payloadHash,
    });
    expect(() =>
      recordReview(db, agg.id, {
        digest: agg.digest,
        reviewer: '',
        outcome: 'approved',
        findings: [],
        readOnly: true,
        intentKey: 'intent-r-5',
        reviewId: 'rev-1',
        receipt: rReceipt('intent-r-5', agg.digest, 'rev-1', '', 'approved', []),
      }),
    ).toThrow(/reviewer/);
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'verification',
      key: 'intent-v-5',
      digest: agg.digest,
      actor: 'worker-1',
      payloadHash: vReceipt('intent-v-5', agg.digest, 'exec-1', 'worker-1', [
        { kind: 'combined', status: 'weird' },
      ]).payloadHash,
    });
    expect(() =>
      recordVerification(db, agg.id, {
        digest: agg.digest,
        checks: [{ kind: 'combined', status: 'weird' }],
        verifiedBy: 'worker-1',
        intentKey: 'intent-v-5',
        executionId: 'exec-1',
        receipt: vReceipt('intent-v-5', agg.digest, 'exec-1', 'worker-1', [
          { kind: 'combined', status: 'weird' },
        ]),
      }),
    ).toThrow(/invalid check status/);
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
      checks: [{ kind: 'combined', status: 'passed' }],
      verifiedBy: 'worker-1',
      intentKey: 'intent-v-6',
      executionId: 'exec-1',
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
      actor: 'r',
      payloadHash: rReceipt('intent-r-6', agg.digest, 'rev-1', 'r', 'approved', []).payloadHash,
    });
    recordReview(db, agg.id, {
      digest: agg.digest,
      reviewer: 'r',
      outcome: 'approved',
      findings: [],
      readOnly: true,
      intentKey: 'intent-r-6',
      reviewId: 'rev-1',
      receipt: rReceipt('intent-r-6', agg.digest, 'rev-1', 'r', 'approved', []),
    });
    const acceptedAgg = acceptAggregate(db, agg.id, {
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
      applyAggregate(db, acceptedAgg.id, {
        legacyOnly: true,
        fs,
        idempotencyKey: 'ap',
        expectedRevision: acceptedAgg.revision,
        projectId: 1,
        workspaceRoot: 'C:\\proj',
        acquireHold: () => () => {},
      }).status,
    ).toBe('applied');
    db.close();
  });
});

describe('attempt-4 branch coverage: intent replay and resolution state', () => {
  it('reject replay with a different revision is refused and a resolved conflict cannot be re-resolved', () => {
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
    const rejected = rejectAggregate(db, agg.id, {
      expectedRevision: agg.revision,
      idempotencyKey: 'rej',
    });
    expect(rejected.status).toBe('rejected');
    expect(() =>
      rejectAggregate(db, agg.id, { expectedRevision: 'other', idempotencyKey: 'rej' }),
    ).toThrow(/different expected revision/);
    db.close();
    const db2 = freshDb();
    registerCandidate(db2, cand());
    registerCandidate(
      db2,
      cand({ id: 'cand-b', childId: 'child-b', files: { 'a.txt': 'alpha2\nbeta\ngamma\n' } }),
    );
    const out = integrateCandidates(db2, {
      sessionId: 's',
      teamId: 7,
      base,
      current: { ...base },
      parentRevision: 'p',
    });
    if (out.status !== 'blocked') {
      throw new Error('expected blocked');
    }
    const res = createResolution(db2, {
      conflictId: out.conflicts[0]!.id,
      sessionId: 's',
      files: { 'a.txt': 'RES\nbeta\ngamma\n' },
      approvedScope: ['a.txt'],
    });
    expect(res.version).toBe(1);
    expect(() =>
      createResolution(db2, {
        conflictId: out.conflicts[0]!.id,
        sessionId: 's',
        files: { 'a.txt': 'X\n' },
        approvedScope: ['a.txt'],
      }),
    ).toThrow(/only open conflicts/);
    db2.close();
  });
});

describe('attempt-4 branch coverage: reconcilable blocked journal', () => {
  it('re-apply proceeds when every blocked entry reads back at its preimage', () => {
    const db = freshDb();
    const agg = accepted(db);
    const files = new Map(Object.entries(base));
    const fs: any = {
      canonicalRoot: () => 'C:\\proj',
      read: (p: string) => files.get(p) ?? null,
      write: (p: string, c: string) => void files.set(p, c),
      remove: (p: string) => void files.delete(p),
    };
    // Simulate a prior blocked attempt whose file still reads at the preimage.
    db.statement(
      `INSERT INTO integration_apply_journal (aggregate_id, rel_path, phase, preimage_json, postimage_json, state, created_at) VALUES (?, 'a.txt', 'intent', ?, ?, 'blocked', ?)`,
    ).run(
      agg.id,
      JSON.stringify(base['a.txt']),
      JSON.stringify('ALPHA\nbeta\ngamma\n'),
      new Date().toISOString(),
    );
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
    expect(files.get('a.txt')).toBe('ALPHA\nbeta\ngamma\n');
    db.close();
  });
});

describe('attempt-4 branch coverage: defensive fallbacks', () => {
  it('tolerates empty stored JSON columns', () => {
    const db = freshDb();
    db.statement(
      `INSERT INTO integration_candidates (id, team_id, child_id, plan_revision, base_checkpoint, digest, files_json, checks_json, depends_on_json, created_at) VALUES ('cand-empty', 7, 'child-e', 3, 'ckpt', 'd', '', '', '', ?)`,
    ).run(new Date().toISOString());
    expect(
      integrateCandidates(db, {
        sessionId: 's',
        teamId: 7,
        base,
        current: { ...base },
        parentRevision: 'p',
        candidateIds: ['cand-empty'],
      }).status,
    ).toBe('ok');
    db.close();
  });
});

describe('attempt-4 branch coverage: unknown conflict resolution', () => {
  it('createResolution refuses an unknown conflict id', () => {
    const db = freshDb();
    expect(() =>
      createResolution(db, {
        conflictId: 'nope',
        sessionId: 's',
        files: { 'a.txt': 'X\n' },
        approvedScope: ['a.txt'],
      }),
    ).toThrow(/not found/);
    db.close();
  });
});
