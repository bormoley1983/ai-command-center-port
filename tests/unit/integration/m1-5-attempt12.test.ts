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
  approveTeamPlan,
  revokeTeamPlan,
  reconcileInterruptedApplies,
  applyAggregate,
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

describe('attempt-12: plan approvals', () => {
  it('a revoked plan approval blocks acceptance', () => {
    const db = freshDb();
    const agg = frozenAgg(db);
    for (const pr of [1, 2, 3, 4, 5]) {
      approveTeamPlan(db, { teamId: 7, planRevision: pr, approvedBy: 'user-1' });
    }
    revokeTeamPlan(db, { teamId: 7, planRevision: 1 });
    evidence(db, agg);
    expect(() =>
      acceptAggregate(db, agg.id, {
        acceptedBy: 'user-1',
        expectedRevision: agg.revision,
        expectedDigest: agg.digest,
        idempotencyKey: 'acc-plan',
      }),
    ).toThrow(/revoked/);
    db.close();
  });

  it('an active plan approval allows acceptance', () => {
    const db = freshDb();
    const agg = frozenAgg(db);
    evidence(db, agg);
    expect(
      acceptAggregate(db, agg.id, {
        acceptedBy: 'user-1',
        expectedRevision: agg.revision,
        expectedDigest: agg.digest,
        idempotencyKey: 'acc-plan-ok',
      }).status,
    ).toBe('accepted');
    db.close();
  });
});

describe('attempt-12: intent-backed evidence', () => {
  it('acceptance without intent-backed evidence is refused', () => {
    const db = freshDb();
    const agg = frozenAgg(db);
    // Insert evidence rows directly, bypassing the intent ledger.
    db.statement(
      `INSERT INTO integration_checks (aggregate_id, digest, epoch, kind, status, execution_id, verified_by, created_at) VALUES (?, ?, 0, 'combined', 'passed', 'x', 'w', '2026-01-01')`,
    ).run(agg.id, agg.digest);
    db.statement(
      `INSERT INTO integration_reviews (aggregate_id, digest, epoch, review_id, reviewer, outcome, findings_json, created_at) VALUES (?, ?, 0, 'r', 'rev', 'approved', '[]', '2026-01-01')`,
    ).run(agg.id, agg.digest);
    expect(() =>
      acceptAggregate(db, agg.id, {
        acceptedBy: 'user-1',
        expectedRevision: agg.revision,
        expectedDigest: agg.digest,
        idempotencyKey: 'acc-no-intent',
      }),
    ).toThrow(/intent-backed/);
    db.close();
  });
});

describe('attempt-12: generation-keyed recovery', () => {
  it('an abandoned claim for an older generation does not settle a newer attempt', () => {
    const db = freshDb();
    const agg = frozenAgg(db);
    evidence(db, agg);
    acceptAggregate(db, agg.id, {
      acceptedBy: 'user-1',
      expectedRevision: agg.revision,
      expectedDigest: agg.digest,
      idempotencyKey: 'acc-gen',
    });
    db.statement(
      `INSERT INTO integration_apply_operations (key, aggregate_id, session_id, expected_revision, expected_digest, state, workspace_root, attempt_no, generation, owner_token, created_at) VALUES ('gen1', ?, 's', ?, ?, 'in-progress', 'C:\\proj', 2, 2, 'tok-new', '2026-01-01')`,
    ).run(agg.id, agg.revision, agg.digest);
    db.statement(
      `INSERT INTO integration_apply_journal (aggregate_id, rel_path, phase, preimage_json, postimage_json, state, op_key, attempt_no, generation, created_at) VALUES (?, 'a.txt', 'intent', ?, ?, 'pending', 'gen1', 2, 2, '2026-01-01')`,
    ).run(agg.id, JSON.stringify(base['a.txt']), JSON.stringify(agg.postimages['a.txt']));
    const fs: any = { read: (p: string) => base[p] ?? null, canonicalRoot: () => 'C:\\proj' };
    // Only generation 1 is declared abandoned; generation 2 is live.
    expect(reconcileInterruptedApplies(db, fs, { abandonedGenerations: ['gen1:1'] })).toEqual([]);
    expect(
      db.statement("SELECT state FROM integration_apply_operations WHERE key = 'gen1'").get()
        ?.state,
    ).toBe('in-progress');
    db.close();
  });

  it('an abandoned generation claim settles only its own journal rows', () => {
    const db = freshDb();
    const agg = frozenAgg(db);
    evidence(db, agg);
    acceptAggregate(db, agg.id, {
      acceptedBy: 'user-1',
      expectedRevision: agg.revision,
      expectedDigest: agg.digest,
      idempotencyKey: 'acc-gen2',
    });
    db.statement(
      `INSERT INTO integration_apply_operations (key, aggregate_id, session_id, expected_revision, expected_digest, state, workspace_root, attempt_no, generation, owner_token, created_at) VALUES ('gen2', ?, 's', ?, ?, 'in-progress', 'C:\\proj', 1, 1, 'tok-old', '2026-01-01')`,
    ).run(agg.id, agg.revision, agg.digest);
    db.statement(
      `INSERT INTO integration_apply_journal (aggregate_id, rel_path, phase, preimage_json, postimage_json, state, op_key, attempt_no, generation, created_at) VALUES (?, 'a.txt', 'intent', ?, ?, 'pending', 'gen2', 1, 1, '2026-01-01')`,
    ).run(agg.id, JSON.stringify(base['a.txt']), JSON.stringify(agg.postimages['a.txt']));
    const fs: any = { read: (p: string) => base[p] ?? null, canonicalRoot: () => 'C:\\proj' };
    expect(reconcileInterruptedApplies(db, fs, { abandonedGenerations: ['gen2:1'] })).toEqual([
      'gen2',
    ]);
    expect(
      db.statement("SELECT state FROM integration_apply_journal WHERE rel_path = 'a.txt'").get()
        ?.state,
    ).toBe('rolled_back');
    db.close();
  });
});

describe('attempt-12: approval guard branches', () => {
  it('rejects an approver-less plan approval and a revoke with no record', () => {
    const db = freshDb();
    expect(() => approveTeamPlan(db, { teamId: 7, planRevision: 1, approvedBy: '' })).toThrow(
      /approver identity/,
    );
    expect(() => revokeTeamPlan(db, { teamId: 7, planRevision: 99 })).toThrow(/no approval record/);
    db.close();
  });

  it('acceptance needs intent-backed review evidence too', () => {
    const db = freshDb();
    const agg = frozenAgg(db);
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'verification',
      key: 'iv-only',
      digest: agg.digest,
      actor: 'worker-1',
      payloadHash: vReceipt('iv-only', agg.digest, 'exec-1', 'worker-1', [
        { kind: 'combined', status: 'passed' },
      ]).payloadHash,
    });
    recordVerification(db, agg.id, {
      digest: agg.digest,
      intentKey: 'iv-only',
      verifiedBy: 'worker-1',
      executionId: 'exec-1',
      checks: [{ kind: 'combined', status: 'passed' }],
      receipt: vReceipt('iv-only', agg.digest, 'exec-1', 'worker-1', [
        { kind: 'combined', status: 'passed' },
      ]),
    });
    expect(() =>
      acceptAggregate(db, agg.id, {
        acceptedBy: 'user-1',
        expectedRevision: agg.revision,
        expectedDigest: agg.digest,
        idempotencyKey: 'acc-no-review-intent',
      }),
    ).toThrow(/intent-backed review/);
    db.close();
  });
});

describe('attempt-12: merge branch coverage', () => {
  it('merges same-gap insertions and insertions inside an edit', () => {
    const db = freshDb();
    // current inserts X at line 2; candidate edits line 1 only.
    registerCandidate(db, {
      id: 'c1',
      teamId: 7,
      childId: 'k1',
      planRevision: 1,
      baseCheckpoint: 'p',
      files: { 'f.txt': 'A\nb\nc\n' },
      checks: [],
    });
    const integ = integrateCandidates(db, {
      sessionId: 's',
      teamId: 7,
      base: { 'f.txt': 'a\nb\nc\n' },
      current: { 'f.txt': 'a\nX\nb\nc\n' },
      parentRevision: 'p',
    });
    expect(integ.tree['f.txt']).toBe('A\nX\nb\nc\n');
    db.close();
  });

  it('freeze accepts an fs for interrupted-apply reconciliation', () => {
    const db = freshDb();
    const agg = frozenAgg(db);
    const fs: any = { read: () => null, canonicalRoot: () => 'C:\\proj' };
    for (const pr of [1, 2, 3, 4, 5]) {
      approveTeamPlan(db, { teamId: 7, planRevision: pr, approvedBy: 'user-1' });
    }
    expect(() =>
      freezeAggregate(db, {
        sessionId: 's',
        checkpointRevision: agg.checkpointRevision,
        base,
        fs,
        projectId: 1,
      }),
    ).not.toThrow();
    db.close();
  });
});

describe('attempt-12: remaining guard branches', () => {
  it('rejects operations on unknown aggregates', () => {
    const db = freshDb();
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: 'missing',
      namespace: 'verification',
      key: 'iv-missing',
      digest: 'x',
      actor: 'w',
      payloadHash: vReceipt('iv-missing', 'x', 'e', 'w', [{ kind: 'combined', status: 'passed' }])
        .payloadHash,
    });
    expect(() =>
      recordVerification(db, 'missing', {
        digest: 'x',
        intentKey: 'iv-missing',
        verifiedBy: 'w',
        executionId: 'e',
        checks: [{ kind: 'combined', status: 'passed' }],
        receipt: vReceipt('iv-missing', 'x', 'e', 'w', [{ kind: 'combined', status: 'passed' }]),
      }),
    ).toThrow(/not found/);
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: 'missing',
      namespace: 'review',
      key: 'ir-missing',
      digest: 'x',
      actor: 'r',
      payloadHash: rReceipt('ir-missing', 'x', 'r1', 'r', 'approved', []).payloadHash,
    });
    expect(() =>
      recordReview(db, 'missing', {
        digest: 'x',
        intentKey: 'ir-missing',
        reviewer: 'r',
        outcome: 'approved',
        findings: [],
        readOnly: true,
        reviewId: 'r1',
        receipt: rReceipt('ir-missing', 'x', 'r1', 'r', 'approved', []),
      }),
    ).toThrow(/not found/);
    db.close();
  });
});

describe('attempt-12: apply rollback when writes never landed', () => {
  it('rolls back cleanly when every write fails before mutating', () => {
    const db = freshDb();
    const agg = frozenAgg(db);
    evidence(db, agg);
    acceptAggregate(db, agg.id, {
      acceptedBy: 'user-1',
      expectedRevision: agg.revision,
      expectedDigest: agg.digest,
      idempotencyKey: 'acc-rollback',
    });
    const files = new Map(Object.entries(base));
    const fs: any = {
      read: (p: string) => files.get(p) ?? null,
      write: () => {
        throw new Error('disk full');
      },
      remove: () => {
        throw new Error('disk full');
      },
      canonicalRoot: () => 'C:\\proj',
    };
    db.statement(
      `INSERT OR IGNORE INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'm1-5', ?, 0, '2026-01-01')`,
    ).run('C:\\proj');
    expect(() =>
      applyAggregate(db, agg.id, {
        legacyOnly: true,
        fs,
        idempotencyKey: 'apply-rollback',
        expectedRevision: agg.revision,
        projectId: 1,
        workspaceRoot: 'C:\\proj',
        acquireHold: () => () => {},
      }),
    ).toThrow(/disk full/);
    expect(
      db
        .statement("SELECT state FROM integration_apply_operations WHERE key = 'apply-rollback'")
        .get()?.state,
    ).toBe('rolled-back');
    expect(files.get('a.txt')).toBe(base['a.txt']);
    db.close();
  });
});

describe('attempt-12: apply rollback restores a landed write', () => {
  it('restores the preimage of a landed write when a later write fails', () => {
    const db = freshDb();
    registerCandidate(db, {
      id: 'cand-2',
      teamId: 7,
      childId: 'child-2',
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
    const agg2 = freezeAggregate(db, {
      sessionId: 's',
      checkpointRevision: integ.revision,
      base,
      projectId: 1,
    });
    evidence(db, agg2);
    acceptAggregate(db, agg2.id, {
      acceptedBy: 'user-1',
      expectedRevision: agg2.revision,
      expectedDigest: agg2.digest,
      idempotencyKey: 'acc-rollback-2',
    });
    const files = new Map(Object.entries(base));
    const fs: any = {
      read: (p: string) => files.get(p) ?? null,
      write: (p: string, c: string) => {
        if (p === 'b.txt' && c.startsWith('ONE')) {
          throw new Error('mid-apply fault');
        }
        files.set(p, c);
      },
      remove: (p: string) => {
        files.delete(p);
      },
      canonicalRoot: () => 'C:\\proj',
    };
    db.statement(
      `INSERT OR IGNORE INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'm1-5', ?, 0, '2026-01-01')`,
    ).run('C:\\proj');
    expect(() =>
      applyAggregate(db, agg2.id, {
        legacyOnly: true,
        fs,
        idempotencyKey: 'apply-rollback-2',
        expectedRevision: agg2.revision,
        projectId: 1,
        workspaceRoot: 'C:\\proj',
        acquireHold: () => () => {},
      }),
    ).toThrow(/mid-apply fault/);
    expect(files.get('a.txt')).toBe(base['a.txt']);
    expect(files.get('b.txt')).toBe(base['b.txt']);
    db.close();
  });
});

describe('attempt-12: apply rollback with a newly added file', () => {
  it('removes a landed new file when a later write fails', () => {
    const db = freshDb();
    registerCandidate(db, {
      id: 'cand-3',
      teamId: 7,
      childId: 'child-3',
      planRevision: 1,
      baseCheckpoint: 'p',
      files: { 'a.txt': 'ALPHA\nbeta\ngamma\n', 'new.txt': 'brand new\n' },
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
    const agg3 = freezeAggregate(db, {
      sessionId: 's',
      checkpointRevision: integ.revision,
      base,
      projectId: 1,
    });
    evidence(db, agg3);
    acceptAggregate(db, agg3.id, {
      acceptedBy: 'user-1',
      expectedRevision: agg3.revision,
      expectedDigest: agg3.digest,
      idempotencyKey: 'acc-rollback-3',
    });
    const files = new Map(Object.entries(base));
    const fs: any = {
      read: (p: string) => files.get(p) ?? null,
      write: (p: string, c: string) => {
        if (p === 'new.txt') {
          throw new Error('mid-apply fault');
        }
        files.set(p, c);
      },
      remove: (p: string) => {
        files.delete(p);
      },
      canonicalRoot: () => 'C:\\proj',
    };
    db.statement(
      `INSERT OR IGNORE INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'm1-5', ?, 0, '2026-01-01')`,
    ).run('C:\\proj');
    expect(() =>
      applyAggregate(db, agg3.id, {
        legacyOnly: true,
        fs,
        idempotencyKey: 'apply-rollback-3',
        expectedRevision: agg3.revision,
        projectId: 1,
        workspaceRoot: 'C:\\proj',
        acquireHold: () => () => {},
      }),
    ).toThrow(/mid-apply fault/);
    expect(files.get('a.txt')).toBe(base['a.txt']);
    expect(files.has('new.txt')).toBe(false);
    db.close();
  });
});
