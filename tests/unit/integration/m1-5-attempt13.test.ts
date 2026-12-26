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

describe('attempt-13: recovery state machine', () => {
  it('apply writes a recovery_state row for its attempt and acceptance records accepted state', () => {
    const db = freshDb();
    const agg = frozenAgg(db);
    evidence(db, agg);
    acceptAggregate(db, agg.id, {
      acceptedBy: 'user-1',
      expectedRevision: agg.revision,
      expectedDigest: agg.digest,
      idempotencyKey: 'acc-rs',
    });
    expect(
      db.statement("SELECT state FROM integration_recovery_state WHERE key = 'accept:acc-rs'").get()
        ?.state,
    ).toBe('accepted');
    const files = new Map(Object.entries(base));
    const fs: any = {
      read: (p: string) => files.get(p) ?? null,
      write: (p: string, c: string) => files.set(p, c),
      remove: (p: string) => files.delete(p),
      canonicalRoot: () => 'C:\\proj',
    };
    db.statement(
      `INSERT OR IGNORE INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'm1-5', ?, 0, '2026-01-01')`,
    ).run('C:\\proj');
    applyAggregate(db, agg.id, {
      legacyOnly: true,
      fs,
      idempotencyKey: 'apply-rs',
      expectedRevision: agg.revision,
      projectId: 1,
      workspaceRoot: 'C:\\proj',
      acquireHold: () => () => {},
    });
    expect(
      db.statement("SELECT state FROM integration_recovery_state WHERE key = 'apply-rs'").get()
        ?.state,
    ).toBe('in-progress');
    db.close();
  });

  it('reconciling an abandoned in-progress operation moves recovery_state to rolled-back', () => {
    const db = freshDb();
    const agg = frozenAgg(db);
    evidence(db, agg);
    acceptAggregate(db, agg.id, {
      acceptedBy: 'user-1',
      expectedRevision: agg.revision,
      expectedDigest: agg.digest,
      idempotencyKey: 'acc-rs2',
    });
    db.statement(
      `INSERT INTO integration_apply_operations (key, aggregate_id, session_id, expected_revision, expected_digest, state, workspace_root, created_at) VALUES ('rs-op', ?, 's', ?, ?, 'in-progress', 'C:\\proj', '2026-01-01')`,
    ).run(agg.id, agg.revision, agg.digest);
    const fs: any = { read: (p: string) => base[p] ?? null, canonicalRoot: () => 'C:\\proj' };
    expect(reconcileInterruptedApplies(db, fs, { abandonedKeys: ['rs-op'] })).toEqual(['rs-op']);
    expect(
      db.statement("SELECT state FROM integration_recovery_state WHERE key = 'rs-op'").get()?.state,
    ).toBe('rolled-back');
    db.close();
  });
});

describe('attempt-13: assertStillAuthorized guards', () => {
  it('apply refuses when an override exists but current-epoch evidence is gone', () => {
    const db = freshDb();
    const agg = frozenAgg(db);
    evidence(db, agg);
    acceptAggregate(db, agg.id, {
      acceptedBy: 'user-1',
      expectedRevision: agg.revision,
      expectedDigest: agg.digest,
      idempotencyKey: 'acc-ov-e',
    });
    db.statement(
      `INSERT INTO integration_overrides (aggregate_id, digest, epoch, by, reason, acknowledged_json, created_at) VALUES (?, ?, 0, 'user-1', 'r', '[]', '2026-01-01')`,
    ).run(agg.id, agg.digest);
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
        idempotencyKey: 'apply-ov-e',
        expectedRevision: agg.revision,
        projectId: 1,
        workspaceRoot: 'C:\\proj',
        acquireHold: () => () => {},
      }),
    ).toThrow(/override has no current-epoch evidence/);
    db.close();
  });

  it('apply refuses when a current-epoch check has become adverse after acceptance', () => {
    const db = freshDb();
    const agg = frozenAgg(db);
    evidence(db, agg);
    acceptAggregate(db, agg.id, {
      acceptedBy: 'user-1',
      expectedRevision: agg.revision,
      expectedDigest: agg.digest,
      idempotencyKey: 'acc-adv-e',
    });
    db.statement(
      `INSERT INTO integration_checks (aggregate_id, digest, epoch, kind, status, execution_id, verified_by, created_at) VALUES (?, ?, 0, 'combined', 'failed', 'bad', 'w', '2026-01-01')`,
    ).run(agg.id, agg.digest);
    db.statement(
      `INSERT INTO integration_verification_epochs (verification_id, aggregate_id, epoch, created_at) VALUES ('bad', ?, 0, '2026-01-01')`,
    ).run(agg.id);
    db.statement(
      `INSERT INTO integration_evidence_intents (aggregate_id, namespace, key, digest, epoch, actor, created_at) VALUES (?, 'verification', 'bad-intent', ?, 0, 'w', '2026-01-01')`,
    ).run(agg.id, agg.digest);
    db.statement(
      `INSERT INTO integration_evidence_intent_epoch (aggregate_id, namespace, key, digest, epoch, actor, created_at) VALUES (?, 'verification', 'bad-intent', ?, 0, 'w', '2026-01-01')`,
    ).run(agg.id, agg.digest);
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
        idempotencyKey: 'apply-adv-e',
        expectedRevision: agg.revision,
        projectId: 1,
        workspaceRoot: 'C:\\proj',
        acquireHold: () => () => {},
      }),
    ).toThrow(/no longer has current passing combined verification/);
    db.close();
  });
});

describe('attempt-13: epoch advance between capture and authority check', () => {
  it('apply refuses when the evidence epoch advances during the phase-1 retry update', () => {
    const db = freshDb();
    const agg = frozenAgg(db);
    evidence(db, agg);
    db.statement(
      `CREATE TRIGGER epoch_bump AFTER INSERT ON integration_recovery_state WHEN NEW.key = 'adv-key' BEGIN INSERT OR IGNORE INTO integration_evidence_epoch (aggregate_id, epoch, created_at) VALUES ('${agg.id}', 1, '2026-01-01'); END`,
    ).run();
    acceptAggregate(db, agg.id, {
      acceptedBy: 'user-1',
      expectedRevision: agg.revision,
      expectedDigest: agg.digest,
      idempotencyKey: 'acc-eadv',
    });
    db.statement(
      `INSERT INTO integration_intents (namespace, key, aggregate_id, expected_revision, expected_digest, created_at) VALUES ('apply', 'adv-key', ?, ?, ?, '2026-01-01')`,
    ).run(agg.id, agg.revision, agg.digest);
    db.statement(
      `INSERT INTO integration_apply_operations (key, aggregate_id, session_id, expected_revision, expected_digest, state, workspace_root, created_at) VALUES ('adv-key', ?, 's', ?, ?, 'rolled-back', 'C:\\proj', '2026-01-01')`,
    ).run(agg.id, agg.revision, agg.digest);
    const files = new Map(Object.entries(base));
    const fs: any = {
      read: (p: string) => files.get(p) ?? null,
      write: (p: string, c: string) => files.set(p, c),
      remove: (p: string) => files.delete(p),
      canonicalRoot: () => 'C:\\proj',
    };
    db.statement(
      `INSERT OR IGNORE INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'm1-5', ?, 0, '2026-01-01')`,
    ).run('C:\\proj');
    expect(() =>
      applyAggregate(db, agg.id, {
        legacyOnly: true,
        fs,
        idempotencyKey: 'adv-key',
        expectedRevision: agg.revision,
        projectId: 1,
        workspaceRoot: 'C:\\proj',
        acquireHold: () => () => {},
      }),
    ).toThrow(/evidence epoch advanced/);
    db.close();
  });
});

describe('attempt-13: assertStillAuthorized check-shape branches', () => {
  it('apply refuses when current-epoch checks were deleted despite intent rows', () => {
    const db = freshDb();
    const agg = frozenAgg(db);
    evidence(db, agg);
    acceptAggregate(db, agg.id, {
      acceptedBy: 'user-1',
      expectedRevision: agg.revision,
      expectedDigest: agg.digest,
      idempotencyKey: 'acc-nochecks',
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
        idempotencyKey: 'apply-nochecks',
        expectedRevision: agg.revision,
        projectId: 1,
        workspaceRoot: 'C:\\proj',
        acquireHold: () => () => {},
      }),
    ).toThrow(/no longer has current passing combined verification/);
    db.close();
  });

  it('apply refuses when the only current-epoch check is a non-combined kind', () => {
    const db = freshDb();
    const agg = frozenAgg(db);
    evidence(db, agg);
    acceptAggregate(db, agg.id, {
      acceptedBy: 'user-1',
      expectedRevision: agg.revision,
      expectedDigest: agg.digest,
      idempotencyKey: 'acc-noncombined',
    });
    db.statement('DELETE FROM integration_checks WHERE aggregate_id = ?').run(agg.id);
    db.statement(
      `INSERT INTO integration_checks (aggregate_id, digest, epoch, kind, status, execution_id, verified_by, created_at) VALUES (?, ?, 0, 'unit', 'passed', 'unit-1', 'w', '2026-01-01')`,
    ).run(agg.id, agg.digest);
    db.statement(
      `INSERT INTO integration_verification_epochs (verification_id, aggregate_id, epoch, created_at) VALUES ('unit-1', ?, 0, '2026-01-01')`,
    ).run(agg.id);
    db.statement(
      `INSERT INTO integration_evidence_intents (aggregate_id, namespace, key, digest, epoch, actor, created_at) VALUES (?, 'verification', 'unit-intent', ?, 0, 'w', '2026-01-01')`,
    ).run(agg.id, agg.digest);
    db.statement(
      `INSERT INTO integration_evidence_intent_epoch (aggregate_id, namespace, key, digest, epoch, actor, created_at) VALUES (?, 'verification', 'unit-intent', ?, 0, 'w', '2026-01-01')`,
    ).run(agg.id, agg.digest);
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
        idempotencyKey: 'apply-noncombined',
        expectedRevision: agg.revision,
        projectId: 1,
        workspaceRoot: 'C:\\proj',
        acquireHold: () => () => {},
      }),
    ).toThrow(/no longer has current passing combined verification/);
    db.close();
  });
});

describe('attempt-13: assertStillAuthorized review-shape branches', () => {
  it('apply refuses when current-epoch review rows were deleted despite intent rows', () => {
    const db = freshDb();
    const agg = frozenAgg(db);
    evidence(db, agg);
    acceptAggregate(db, agg.id, {
      acceptedBy: 'user-1',
      expectedRevision: agg.revision,
      expectedDigest: agg.digest,
      idempotencyKey: 'acc-noreview',
    });
    db.statement('DELETE FROM integration_reviews WHERE aggregate_id = ?').run(agg.id);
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
        idempotencyKey: 'apply-noreview',
        expectedRevision: agg.revision,
        projectId: 1,
        workspaceRoot: 'C:\\proj',
        acquireHold: () => () => {},
      }),
    ).toThrow(/no longer has a latest approved review/);
    db.close();
  });
});

describe('attempt-13: epoch-pinned evidence', () => {
  it('directly inserted evidence rows without epoch pins do not authorize acceptance', () => {
    const db = freshDb();
    const agg = frozenAgg(db);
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
        idempotencyKey: 'acc-unpinned',
      }),
    ).toThrow(/intent-backed|not pinned/);
    db.close();
  });

  it('apply refuses when the current epoch has no intent-backed evidence', () => {
    const db = freshDb();
    const agg = frozenAgg(db);
    evidence(db, agg);
    acceptAggregate(db, agg.id, {
      acceptedBy: 'user-1',
      expectedRevision: agg.revision,
      expectedDigest: agg.digest,
      idempotencyKey: 'acc-epoch',
    });
    // Simulate a concurrent epoch bump (as a preimage-mismatch invalidation would do).
    db.statement(
      'INSERT OR IGNORE INTO integration_evidence_epoch (aggregate_id, epoch, created_at) VALUES (?, 1, ?)',
    ).run(agg.id, new Date().toISOString());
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
        idempotencyKey: 'apply-epoch',
        expectedRevision: agg.revision,
        projectId: 1,
        workspaceRoot: 'C:\\proj',
        acquireHold: () => () => {},
      }),
    ).toThrow(/intent-backed verification evidence/);
    db.close();
  });

  it('recorded evidence is pinned to the epoch at record time', () => {
    const db = freshDb();
    const agg = frozenAgg(db);
    evidence(db, agg);
    expect(
      db
        .statement('SELECT epoch FROM integration_verification_epochs WHERE aggregate_id = ?')
        .get(agg.id)?.epoch,
    ).toBe(0);
    expect(
      db.statement('SELECT epoch FROM integration_review_epochs WHERE aggregate_id = ?').get(agg.id)
        ?.epoch,
    ).toBe(0);
    expect(
      db
        .statement(
          'SELECT COUNT(*) AS n FROM integration_evidence_intent_epoch WHERE aggregate_id = ?',
        )
        .get(agg.id)?.n,
    ).toBe(2);
    db.close();
  });
});
