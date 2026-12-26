import { describe, expect, it } from 'vitest';
import { openDatabase } from '../../../src/server/db/database.js';
import { runMigrations } from '../../../src/server/db/migrations.js';
import { allMigrations } from '../../../src/server/db/migrations-baseline.js';
import {
  applyAggregate,
  acceptAggregate,
  createResolution,
  freezeAggregate,
  integrateCandidates,
  recordReview,
  recordVerification,
  registerCandidate,
  rejectAggregate,
  hash,
  approveTeamPlan,
  registerDispatchReceipt,
} from '../../../src/server/integration/index.js';
import type { IntegrationFs } from '../../../src/server/integration/index.js';

function freshDb() {
  const db = openDatabase({ path: ':memory:' });
  runMigrations(db, allMigrations);
  db.statement(
    `INSERT OR IGNORE INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'm1-5', 'C:\\proj', 0, '2026-01-01')`,
  ).run();
  return db;
}

function memFs(initial: Record<string, string>): IntegrationFs & { files: Map<string, string> } {
  const files = new Map(Object.entries(initial));
  return {
    files,
    canonicalRoot() {
      return 'C:\\proj';
    },
    read(path: string) {
      return files.has(path) ? files.get(path)! : null;
    },
    write(path: string, content: string) {
      files.set(path, content);
    },
    remove(path: string) {
      files.delete(path);
    },
  };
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

function candidate(over: Record<string, unknown> = {}) {
  return {
    id: 'cand-a',
    teamId: 7,
    childId: 'child-a',
    planRevision: 3,
    baseCheckpoint: 'ckpt-base',
    files: { 'a.txt': 'ALPHA\nbeta\ngamma\n' },
    checks: [{ kind: 'unit', status: 'passed' }],
    ...over,
  };
}

describe('M1-5.1 deterministic composition and restart recovery', () => {
  it('repeating the same inputs yields the same ordered contributions and bytes', () => {
    const db = freshDb();
    registerCandidate(db, candidate());
    registerCandidate(
      db,
      candidate({ id: 'cand-b', childId: 'child-b', files: { 'b.txt': 'one\nTWO\n' } }),
    );
    const first = integrateCandidates(db, {
      sessionId: 's1',
      teamId: 7,
      base,
      current: { ...base },
      parentRevision: 'parent-1',
    });
    const second = integrateCandidates(db, {
      sessionId: 's1',
      teamId: 7,
      base,
      current: { ...base },
      parentRevision: 'parent-1',
    });
    const otherSession = integrateCandidates(db, {
      sessionId: 's2',
      teamId: 7,
      base,
      current: { ...base },
      parentRevision: 'parent-1',
    });
    expect(first).toEqual({
      status: 'ok',
      revision: second.revision,
      contributions: ['cand-a', 'cand-b'],
      tree: { 'a.txt': 'ALPHA\nbeta\ngamma\n', 'b.txt': 'one\nTWO\n' },
    });
    // Revisions are session-owned: the same inputs under another session
    // produce a distinct, separately freezable checkpoint.
    expect(otherSession.revision).not.toBe(first.revision);
    db.close();
  });

  it('restart mid-integration recovers without a duplicate contribution', () => {
    const db = freshDb();
    registerCandidate(db, candidate());
    registerCandidate(
      db,
      candidate({ id: 'cand-b', childId: 'child-b', files: { 'b.txt': 'one\nTWO\n' } }),
    );
    const partial = integrateCandidates(db, {
      sessionId: 's1',
      teamId: 7,
      base,
      current: { ...base },
      parentRevision: 'p1',
      stopAfter: 1,
    });
    expect(partial).toMatchObject({ status: 'ok', contributions: ['cand-a'] });
    // Re-deliver the same candidate set: processed cand-a is skipped.
    const resumed = integrateCandidates(db, {
      sessionId: 's1',
      teamId: 7,
      base,
      current: { ...base },
      parentRevision: 'p1',
    });
    expect(resumed).toMatchObject({ status: 'ok', contributions: ['cand-a', 'cand-b'] });
    expect((resumed as { tree: Record<string, string> }).tree['a.txt']).toBe(
      'ALPHA\nbeta\ngamma\n',
    );
    db.close();
  });

  it('rejects duplicate candidate registration and mutation', () => {
    const db = freshDb();
    registerCandidate(db, candidate());
    expect(() => registerCandidate(db, candidate())).toThrow(/immutable/);
    db.close();
  });
});

describe('M1-5.2 conflicts in combination', () => {
  it('persists base/current/candidate, blocks descendants, and requires a new revision after resolution', () => {
    const db = freshDb();
    registerCandidate(db, candidate({ id: 'cand-a', files: { 'a.txt': 'ALPHA\nbeta\ngamma\n' } }));
    registerCandidate(
      db,
      candidate({ id: 'cand-b', childId: 'child-b', files: { 'a.txt': 'alpha2\nbeta\ngamma\n' } }),
    );
    registerCandidate(
      db,
      candidate({
        id: 'cand-c',
        childId: 'child-c',
        dependsOn: ['cand-b'],
        files: { 'b.txt': 'one\nTWO\n' },
      }),
    );
    const out = integrateCandidates(db, {
      sessionId: 's1',
      teamId: 7,
      base,
      current: { ...base },
      parentRevision: 'p1',
    });
    expect(out.status).toBe('blocked');
    if (out.status !== 'blocked') {
      throw new Error('expected blocked');
    }
    expect(out).toMatchObject({ status: 'blocked', conflicts: [{ relPath: 'a.txt' }] });
    const conflict = out.conflicts[0]!;
    expect(conflict.blockedDescendants).toContain('cand-c');
    expect(conflict.base).toBe(base['a.txt']);
    expect(conflict.candidate).toContain('alpha2');
    // Resolution is a separately versioned proposal; then re-integrate.
    createResolution(db, {
      conflictId: conflict.id,
      sessionId: 's1',
      files: { 'a.txt': 'ALPHA\nbeta\nGAMMA\n' },
      approvedScope: ['a.txt'],
    });
    const resolved = integrateCandidates(db, {
      sessionId: 's1',
      teamId: 7,
      base,
      current: { ...base },
      parentRevision: 'p1',
    });
    expect(resolved.status).toBe('ok');
    expect((resolved as { tree: Record<string, string> }).tree['a.txt']).toBe(
      'ALPHA\nbeta\nGAMMA\n',
    );
    db.close();
  });

  it('refuses a resolution outside the approved scope', () => {
    const db = freshDb();
    registerCandidate(db, candidate({ id: 'cand-a', files: { 'a.txt': 'ALPHA\nbeta\ngamma\n' } }));
    registerCandidate(
      db,
      candidate({ id: 'cand-b', childId: 'child-b', files: { 'a.txt': 'alpha2\nbeta\ngamma\n' } }),
    );
    const out = integrateCandidates(db, {
      sessionId: 's1',
      teamId: 7,
      base,
      current: { ...base },
      parentRevision: 'p1',
    });
    if (out.status !== 'blocked') {
      throw new Error('expected blocked');
    }
    const conflict = out.conflicts[0]!;
    expect(() =>
      createResolution(db, {
        conflictId: conflict.id,
        sessionId: 's1',
        files: { 'secret.txt': 'x' },
        approvedScope: ['a.txt'],
      }),
    ).toThrow(/scope/);
    db.close();
  });
});

describe('M1-5.3 aggregate freeze, review, acceptance', () => {
  function frozen(db: ReturnType<typeof freshDb>) {
    registerCandidate(db, candidate());
    registerCandidate(
      db,
      candidate({ id: 'cand-b', childId: 'child-b', files: { 'b.txt': 'one\nTWO\n' } }),
    );
    const integ = integrateCandidates(db, {
      sessionId: 's1',
      teamId: 7,
      base,
      current: { ...base },
      parentRevision: 'p1',
    });
    for (const pr of [1, 2, 3, 4, 5]) {
      approveTeamPlan(db, { teamId: 7, planRevision: pr, approvedBy: 'user-1' });
    }
    const agg = freezeAggregate(db, {
      sessionId: 's1',
      checkpointRevision: integ.revision,
      base,
      projectId: 1,
    });
    return { integ, agg };
  }

  it('freezes preimages/postimages and a stable digest; verification and review bind to it', () => {
    const db = freshDb();
    const { agg } = frozen(db);
    expect(agg.preimages).toEqual({ 'a.txt': base['a.txt'], 'b.txt': base['b.txt'] });
    expect(agg.postimages['a.txt']).toBe('ALPHA\nbeta\ngamma\n');
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'verification',
      key: 'intent-v',
      digest: 'stale',
      actor: 'worker-1',
      payloadHash: vReceipt('intent-v', 'stale', 'exec-1', 'worker-1', [
        { kind: 'combined', status: 'passed' },
      ]).payloadHash,
    });
    expect(() =>
      recordVerification(db, agg.id, {
        digest: 'stale',
        checks: [{ kind: 'combined', status: 'passed' }],
        verifiedBy: 'worker-1',
        intentKey: 'intent-v',
        executionId: 'exec-1',
        receipt: vReceipt('intent-v', 'stale', 'exec-1', 'worker-1', [
          { kind: 'combined', status: 'passed' },
        ]),
      }),
    ).toThrow(/digest/);
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'verification',
      key: 'intent-v',
      digest: agg.digest,
      actor: 'worker-1',
      payloadHash: vReceipt('intent-v', agg.digest, 'exec-1', 'worker-1', [
        { kind: 'combined', status: 'passed' },
      ]).payloadHash,
    });
    recordVerification(db, agg.id, {
      digest: agg.digest,
      checks: [{ kind: 'combined', status: 'passed' }],
      verifiedBy: 'worker-1',
      intentKey: 'intent-v',
      executionId: 'exec-1',
      receipt: vReceipt('intent-v', agg.digest, 'exec-1', 'worker-1', [
        { kind: 'combined', status: 'passed' },
      ]),
    });
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'review',
      key: 'intent-r',
      digest: agg.digest,
      actor: 'reviewer-1',
      payloadHash: rReceipt('intent-r', agg.digest, 'rev-1', 'reviewer-1', 'approved', [])
        .payloadHash,
    });
    recordReview(db, agg.id, {
      readOnly: true,
      intentKey: 'intent-r',
      reviewId: 'rev-1',
      digest: agg.digest,
      reviewer: 'reviewer-1',
      outcome: 'approved',
      findings: [],
      receipt: rReceipt('intent-r', agg.digest, 'rev-1', 'reviewer-1', 'approved', []),
    });
    const accepted = acceptAggregate(db, agg.id, {
      acceptedBy: 'user-1',
      expectedRevision: agg.revision,
      expectedDigest: agg.digest,
      idempotencyKey: 'k1',
    });
    expect(accepted.status).toBe('accepted');
    db.close();
  });

  it('a stale-digest acceptance does not apply; rejection preserves originals', () => {
    const db = freshDb();
    const { agg } = frozen(db);
    expect(() =>
      acceptAggregate(db, agg.id, {
        acceptedBy: 'user-1',
        expectedRevision: agg.revision,
        expectedDigest: 'stale',
        idempotencyKey: 'k1',
      }),
    ).toThrow(/digest/);
    const fs = memFs({ ...base });
    rejectAggregate(db, agg.id, { expectedRevision: agg.revision, idempotencyKey: 'k2' });
    db.statement(
      `INSERT OR IGNORE INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'm1-5', ?, 0, '2026-01-01')`,
    ).run('C:\\proj');
    expect(() =>
      applyAggregate(db, agg.id, {
        legacyOnly: true,
        fs,
        idempotencyKey: 'k3',
        expectedRevision: agg.revision,
        projectId: 1,
        workspaceRoot: 'C:\\proj',
        acquireHold: () => () => {},
      }),
    ).toThrow(/rejected/);
    expect(fs.files.get('a.txt')).toBe(base['a.txt']);
    db.close();
  });

  it('duplicate acceptance with the same idempotency key is a no-op', () => {
    const db = freshDb();
    const { agg } = frozen(db);
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'verification',
      key: 'intent-v',
      digest: agg.digest,
      actor: 'worker-1',
      payloadHash: vReceipt('intent-v', agg.digest, 'exec-1', 'worker-1', [
        { kind: 'combined', status: 'passed' },
      ]).payloadHash,
    });
    recordVerification(db, agg.id, {
      digest: agg.digest,
      checks: [{ kind: 'combined', status: 'passed' }],
      verifiedBy: 'worker-1',
      intentKey: 'intent-v',
      executionId: 'exec-1',
      receipt: vReceipt('intent-v', agg.digest, 'exec-1', 'worker-1', [
        { kind: 'combined', status: 'passed' },
      ]),
    });
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'review',
      key: 'intent-r',
      digest: agg.digest,
      actor: 'r',
      payloadHash: rReceipt('intent-r', agg.digest, 'rev-1', 'r', 'approved', []).payloadHash,
    });
    recordReview(db, agg.id, {
      readOnly: true,
      intentKey: 'intent-r',
      reviewId: 'rev-1',
      digest: agg.digest,
      reviewer: 'r',
      outcome: 'approved',
      findings: [],
      receipt: rReceipt('intent-r', agg.digest, 'rev-1', 'r', 'approved', []),
    });
    acceptAggregate(db, agg.id, {
      acceptedBy: 'user-1',
      expectedRevision: agg.revision,
      expectedDigest: agg.digest,
      idempotencyKey: 'dup',
    });
    expect(
      acceptAggregate(db, agg.id, {
        acceptedBy: 'user-1',
        expectedRevision: agg.revision,
        expectedDigest: agg.digest,
        idempotencyKey: 'dup',
      }).status,
    ).toBe('accepted');
    db.close();
  });
});

describe('M1-5.4 guarded apply with external edit and mid-apply fault', () => {
  it('external edits stage a conflict instead of overwriting; mid-apply fault rolls back verified postimages', () => {
    const db = freshDb();
    registerCandidate(db, candidate());
    registerCandidate(
      db,
      candidate({ id: 'cand-b', childId: 'child-b', files: { 'b.txt': 'one\nTWO\n' } }),
    );
    const integ = integrateCandidates(db, {
      sessionId: 's1',
      teamId: 7,
      base,
      current: { ...base },
      parentRevision: 'p1',
    });
    for (const pr of [1, 2, 3, 4, 5]) {
      approveTeamPlan(db, { teamId: 7, planRevision: pr, approvedBy: 'user-1' });
    }
    const agg = freezeAggregate(db, {
      sessionId: 's1',
      checkpointRevision: integ.revision,
      base,
      projectId: 1,
    });
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'verification',
      key: 'intent-v',
      digest: agg.digest,
      actor: 'worker-1',
      payloadHash: vReceipt('intent-v', agg.digest, 'exec-1', 'worker-1', [
        { kind: 'combined', status: 'passed' },
      ]).payloadHash,
    });
    recordVerification(db, agg.id, {
      digest: agg.digest,
      checks: [{ kind: 'combined', status: 'passed' }],
      verifiedBy: 'worker-1',
      intentKey: 'intent-v',
      executionId: 'exec-1',
      receipt: vReceipt('intent-v', agg.digest, 'exec-1', 'worker-1', [
        { kind: 'combined', status: 'passed' },
      ]),
    });
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'review',
      key: 'intent-r',
      digest: agg.digest,
      actor: 'r',
      payloadHash: rReceipt('intent-r', agg.digest, 'rev-1', 'r', 'approved', []).payloadHash,
    });
    recordReview(db, agg.id, {
      readOnly: true,
      intentKey: 'intent-r',
      reviewId: 'rev-1',
      digest: agg.digest,
      reviewer: 'r',
      outcome: 'approved',
      findings: [],
      receipt: rReceipt('intent-r', agg.digest, 'rev-1', 'r', 'approved', []),
    });
    acceptAggregate(db, agg.id, {
      acceptedBy: 'user-1',
      expectedRevision: agg.revision,
      expectedDigest: agg.digest,
      idempotencyKey: 'k1',
    });
    const fs = memFs({ ...base });
    // External edit to a.txt after review: apply must refuse, preserving it.
    fs.write('a.txt', 'EXTERNAL\n');
    db.statement(
      `INSERT OR IGNORE INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'm1-5', ?, 0, '2026-01-01')`,
    ).run('C:\\proj');
    expect(() =>
      applyAggregate(db, agg.id, {
        legacyOnly: true,
        fs,
        idempotencyKey: 'k2',
        expectedRevision: agg.revision,
        projectId: 1,
        workspaceRoot: 'C:\\proj',
        acquireHold: () => () => {},
      }),
    ).toThrow(/preimage/);
    expect(fs.files.get('a.txt')).toBe('EXTERNAL\n');
    fs.write('a.txt', base['a.txt']);
    // The preimage mismatch invalidated the acceptance (evidence epoch bumped):
    // fresh verification + review are required before re-acceptance.
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'verification',
      key: 'intent-v2',
      digest: agg.digest,
      actor: 'worker-1',
      payloadHash: vReceipt('intent-v2', agg.digest, 'exec-1b', 'worker-1', [
        { kind: 'combined', status: 'passed' },
      ]).payloadHash,
    });
    recordVerification(db, agg.id, {
      digest: agg.digest,
      checks: [{ kind: 'combined', status: 'passed' }],
      verifiedBy: 'worker-1',
      intentKey: 'intent-v2',
      executionId: 'exec-1b',
      receipt: vReceipt('intent-v2', agg.digest, 'exec-1b', 'worker-1', [
        { kind: 'combined', status: 'passed' },
      ]),
    });
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'review',
      key: 'intent-r2',
      digest: agg.digest,
      actor: 'r',
      payloadHash: rReceipt('intent-r2', agg.digest, 'rev-1b', 'r', 'approved', []).payloadHash,
    });
    recordReview(db, agg.id, {
      readOnly: true,
      intentKey: 'intent-r2',
      reviewId: 'rev-1b',
      digest: agg.digest,
      reviewer: 'r',
      outcome: 'approved',
      findings: [],
      receipt: rReceipt('intent-r2', agg.digest, 'rev-1b', 'r', 'approved', []),
    });
    acceptAggregate(db, agg.id, {
      acceptedBy: 'user-1',
      expectedRevision: agg.revision,
      expectedDigest: agg.digest,
      idempotencyKey: 'k1b',
    });
    // Fault after first file write: rollback restores verified preimage.
    let writes = 0;
    const faulty: IntegrationFs = {
      canonicalRoot: () => 'C:\\proj',
      read: (p) => fs.read(p),
      write: (p, c) => {
        writes += 1;
        if (writes === 2) {
          throw new Error('simulated fault');
        }
        fs.write(p, c);
      },
      remove: (p) => fs.remove(p),
    };
    db.statement(
      `INSERT OR IGNORE INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'm1-5', ?, 0, '2026-01-01')`,
    ).run('C:\\proj');
    expect(() =>
      applyAggregate(db, agg.id, {
        legacyOnly: true,
        fs: faulty,
        idempotencyKey: 'k3',
        expectedRevision: agg.revision,
        projectId: 1,
        workspaceRoot: 'C:\\proj',
        acquireHold: () => () => {},
      }),
    ).toThrow(/simulated fault/);
    expect(fs.files.get('a.txt')).toBe(base['a.txt']);
    db.close();
  });

  it('a clean apply writes the exact postimages', () => {
    const db = freshDb();
    registerCandidate(db, candidate());
    const integ = integrateCandidates(db, {
      sessionId: 's1',
      teamId: 7,
      base,
      current: { ...base },
      parentRevision: 'p1',
    });
    for (const pr of [1, 2, 3, 4, 5]) {
      approveTeamPlan(db, { teamId: 7, planRevision: pr, approvedBy: 'user-1' });
    }
    const agg = freezeAggregate(db, {
      sessionId: 's1',
      checkpointRevision: integ.revision,
      base,
      projectId: 1,
    });
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'verification',
      key: 'intent-v',
      digest: agg.digest,
      actor: 'worker-1',
      payloadHash: vReceipt('intent-v', agg.digest, 'exec-1', 'worker-1', [
        { kind: 'combined', status: 'passed' },
      ]).payloadHash,
    });
    recordVerification(db, agg.id, {
      digest: agg.digest,
      checks: [{ kind: 'combined', status: 'passed' }],
      verifiedBy: 'worker-1',
      intentKey: 'intent-v',
      executionId: 'exec-1',
      receipt: vReceipt('intent-v', agg.digest, 'exec-1', 'worker-1', [
        { kind: 'combined', status: 'passed' },
      ]),
    });
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'review',
      key: 'intent-r',
      digest: agg.digest,
      actor: 'r',
      payloadHash: rReceipt('intent-r', agg.digest, 'rev-1', 'r', 'approved', []).payloadHash,
    });
    recordReview(db, agg.id, {
      readOnly: true,
      intentKey: 'intent-r',
      reviewId: 'rev-1',
      digest: agg.digest,
      reviewer: 'r',
      outcome: 'approved',
      findings: [],
      receipt: rReceipt('intent-r', agg.digest, 'rev-1', 'r', 'approved', []),
    });
    acceptAggregate(db, agg.id, {
      acceptedBy: 'user-1',
      expectedRevision: agg.revision,
      expectedDigest: agg.digest,
      idempotencyKey: 'k1',
    });
    const fs = memFs({ ...base });
    db.statement(
      `INSERT OR IGNORE INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'm1-5', ?, 0, '2026-01-01')`,
    ).run('C:\\proj');
    applyAggregate(db, agg.id, {
      legacyOnly: true,
      fs,
      idempotencyKey: 'k2',
      expectedRevision: agg.revision,
      projectId: 1,
      workspaceRoot: 'C:\\proj',
      acquireHold: () => () => {},
    });
    expect(fs.files.get('a.txt')).toBe('ALPHA\nbeta\ngamma\n');
    db.close();
  });
});
