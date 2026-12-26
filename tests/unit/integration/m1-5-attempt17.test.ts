import { describe, expect, it } from 'vitest';
import { openDatabase } from '../../../src/server/db/database.js';
import { runMigrations } from '../../../src/server/db/migrations.js';
import { allMigrations } from '../../../src/server/db/migrations-baseline.js';
import {
  registerCandidate,
  integrateCandidates,
  freezeAggregate,
  acceptAggregate,
  registerDispatchReceipt,
  recordEvidenceFromDispatch,
  hash,
  approveTeamPlan,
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
function frozen(db: any) {
  registerCandidate(db, {
    id: 'cand-a',
    teamId: 7,
    childId: 'child-a',
    planRevision: 3,
    baseCheckpoint: 'ckpt',
    files: { 'a.txt': 'ALPHA\nbeta\ngamma\n' },
    checks: [{ kind: 'unit', status: 'passed' }],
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

describe('attempt-17: legacy recovery timestamps normalized by v64', () => {
  it('an ISO-8601 reclaiming row written before v64 becomes reclaimable after migration', () => {
    const db = openDatabase({ path: ':memory:' });
    // Apply only migrations up to v63, then write a legacy row in ISO format.
    runMigrations(
      db,
      allMigrations.filter((m: any) => m.version <= 63),
    );
    db.statement(
      `INSERT INTO integration_apply_operations (key, aggregate_id, session_id, expected_revision, expected_digest, state, workspace_root, owner_token, attempt_no, generation, created_at)
      VALUES ('op-legacy', 'agg', 's', 'r', 'd', 'reclaiming', 'C:\\\\proj', NULL, 1, 1, '2026-01-01T00:00:00.000Z')`,
    ).run();
    db.statement(
      `INSERT INTO integration_recovery_state (key, state, generation, owner_token, attempt_no, updated_at, claim_token) VALUES ('op-legacy', 'reclaiming', 1, NULL, 1, '2026-01-01T00:00:00.000Z', 'legacy')`,
    ).run();
    runMigrations(db, allMigrations);
    const row = db
      .statement("SELECT updated_at FROM integration_recovery_state WHERE key = 'op-legacy'")
      .get() as any;
    expect(row.updated_at).toBe('2026-01-01 00:00:00.000');
    db.close();
  });
});

describe('attempt-17: NULL approval_generation fails closed', () => {
  it('a bound aggregate with no generation bound cannot be accepted', () => {
    const db = freshDb();
    const agg = frozen(db);
    db.statement('UPDATE integration_aggregates SET approval_generation = NULL WHERE id = ?').run(
      agg.id,
    );
    expect(() =>
      acceptAggregate(db, agg.id, {
        acceptedBy: 'user-1',
        expectedRevision: agg.revision,
        expectedDigest: agg.digest,
        idempotencyKey: 'acc-nullgen',
      }),
    ).toThrow(/no approval generation bound/);
    db.close();
  });
});

describe('attempt-17: production dispatch ingestion', () => {
  it('recordEvidenceFromDispatch records evidence for a registered dispatch and refuses unregistered ones', () => {
    const db = freshDb();
    const agg = frozen(db);
    const vChecks = [{ kind: 'combined', status: 'passed' }];
    registerDispatchReceipt(db, {
      dispatchId: 'disp-prod',
      aggregateId: agg.id,
      namespace: 'verification',
      key: 'iv-prod',
      digest: agg.digest,
      actor: 'worker-1',
      payloadHash: hash({
        executionId: 'exec-prod',
        verifiedBy: 'worker-1',
        checks: vChecks,
        digest: agg.digest,
      }),
    });
    expect(() =>
      recordEvidenceFromDispatch(db, agg.id, {
        namespace: 'verification',
        dispatchId: 'disp-unregistered',
        verifiedBy: 'worker-1',
        executionId: 'exec-prod',
        checks: vChecks,
        intentKey: 'iv-prod',
      }),
    ).toThrow(/no durable F5 dispatch record/);
    recordEvidenceFromDispatch(db, agg.id, {
      namespace: 'verification',
      dispatchId: 'disp-prod',
      verifiedBy: 'worker-1',
      executionId: 'exec-prod',
      checks: vChecks,
      intentKey: 'iv-prod',
    });
    const n = db
      .statement('SELECT COUNT(*) AS n FROM integration_checks WHERE aggregate_id = ?')
      .get(agg.id) as any;
    expect(n.n).toBe(1);
    db.close();
  });
});
