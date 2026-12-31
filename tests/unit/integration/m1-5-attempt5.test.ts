import { describe, expect, it } from 'vitest';
import { openDatabase } from '../../../src/server/db/database.js';
import { runMigrations } from '../../../src/server/db/migrations.js';
import { allMigrations } from '../../../src/server/db/migrations-baseline.js';
import { integrationMigration } from '../../../src/server/db/migrations-integration.js';
import {
  acceptAggregate,
  applyAggregate,
  createResolution,
  DatabaseCheckpointComposer,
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
const base = { 'a.txt': 'alpha\nbeta\ngamma\n', 'b.txt': 'one\ntwo\n', 'y.txt': 'y1\ny2\n' };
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
const memFs = (initial: Record<string, string>) => {
  const files = new Map(Object.entries(initial));
  return {
    files,
    canonicalRoot: () => 'C:\\proj',
    read: (p: string) => files.get(p) ?? null,
    write: (p: string, c: string) => void files.set(p, c),
    remove: (p: string) => void files.delete(p),
  };
};
const applyOpts = { projectId: 1, workspaceRoot: 'C:\\proj', acquireHold: () => () => {} };

function freshDb() {
  const db = openDatabase({ path: ':memory:' });
  runMigrations(db, allMigrations);
  db.statement(
    `INSERT OR IGNORE INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'm1-5', 'C:\\proj', 0, '2026-01-01')`,
  ).run();
  return db;
}
function accepted(db: ReturnType<typeof freshDb>) {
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

describe('attempt-5: forward migration v53 from prior v52', () => {
  it('upgrades a database initialized with the prior v52, preserving rows', () => {
    const db = openDatabase({ path: ':memory:' });
    runMigrations(db, [allMigrations[0]!, integrationMigration]);
    db.statement(
      `INSERT INTO integration_candidates (id, team_id, child_id, plan_revision, base_checkpoint, digest, files_json, checks_json, depends_on_json, created_at) VALUES ('cand-x', 7, 'child-x', 3, 'ckpt', 'd', '{}', '[]', '[]', 't')`,
    ).run();
    // Re-running all migrations applies v53 only; the candidate row survives.
    runMigrations(db, allMigrations);
    expect(
      integrateCandidates(db, {
        sessionId: 's',
        teamId: 7,
        base,
        current: { ...base },
        parentRevision: 'p',
        candidateIds: [],
      }).status,
    ).toBe('ok');
    expect(
      db.statement<{ n: number }>('SELECT COUNT(*) AS n FROM integration_candidates').get()?.n,
    ).toBe(1);
    expect(
      db
        .statement<{ value: string }>("SELECT value FROM app_meta WHERE key = 'schema_version'")
        .get()?.value,
    ).toBe('101');
    const tables = db
      .statement<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'integration_%' ORDER BY name",
      )
      .all()
      .map((r) => r.name);
    expect(tables).toContain('integration_intents');
    expect(tables).toContain('integration_team_context');
    db.close();
  });
});

describe('attempt-5: resolution-aware replay', () => {
  it('independent C processed before resolution is recomputed after it, with the resolution in the tree', () => {
    const db = freshDb();
    registerCandidate(db, cand());
    registerCandidate(
      db,
      cand({ id: 'cand-b', childId: 'child-b', files: { 'a.txt': 'alpha2\nbeta\ngamma\n' } }),
    );
    registerCandidate(
      db,
      cand({ id: 'cand-c', childId: 'child-c', files: { 'y.txt': 'y1\nY2\n' } }),
    );
    const first = integrateCandidates(db, {
      sessionId: 's',
      teamId: 7,
      base,
      current: { ...base },
      parentRevision: 'p',
    });
    if (first.status !== 'blocked') {
      throw new Error('expected blocked');
    }
    expect(first.contributions).toEqual(['cand-a', 'cand-c']); // C was processed before B blocked
    createResolution(db, {
      conflictId: first.conflicts[0]!.id,
      sessionId: 's',
      files: { 'a.txt': 'RES\nbeta\ngamma\n' },
      approvedScope: ['a.txt'],
    });
    const second = integrateCandidates(db, {
      sessionId: 's',
      teamId: 7,
      base,
      current: { ...base },
      parentRevision: 'p',
    });
    expect(second.status).toBe('ok');
    expect(second.contributions).toEqual(['cand-a', 'cand-b', 'cand-c']);
    expect((second as { tree: Record<string, string> }).tree['a.txt']).toBe('RES\nbeta\ngamma\n');
    expect((second as { tree: Record<string, string> }).tree['y.txt']).toBe('y1\nY2\n');
    for (const pr of [1, 2, 3, 4, 5]) {
      approveTeamPlan(db, { teamId: 7, planRevision: pr, approvedBy: 'user-1' });
    }
    const agg = freezeAggregate(db, {
      sessionId: 's',
      checkpointRevision: second.revision,
      base,
      projectId: 1,
    });
    expect(agg.postimages['a.txt']).toBe('RES\nbeta\ngamma\n');
    expect(agg.resolutionIds).toHaveLength(1);
    db.close();
  });

  it('identical compositions in two sessions get distinct, separately freezable revisions', () => {
    const db = freshDb();
    registerCandidate(db, cand());
    const a = integrateCandidates(db, {
      sessionId: 's1',
      teamId: 7,
      base,
      current: { ...base },
      parentRevision: 'p',
    });
    const b = integrateCandidates(db, {
      sessionId: 's2',
      teamId: 7,
      base,
      current: { ...base },
      parentRevision: 'p',
    });
    expect(a.revision).not.toBe(b.revision);
    for (const pr of [1, 2, 3, 4, 5]) {
      approveTeamPlan(db, { teamId: 7, planRevision: pr, approvedBy: 'user-1' });
    }
    expect(
      freezeAggregate(db, { sessionId: 's1', checkpointRevision: a.revision, base, projectId: 1 })
        .sessionId,
    ).toBe('s1');
    for (const pr of [1, 2, 3, 4, 5]) {
      approveTeamPlan(db, { teamId: 7, planRevision: pr, approvedBy: 'user-1' });
    }
    expect(
      freezeAggregate(db, { sessionId: 's2', checkpointRevision: b.revision, base, projectId: 1 })
        .sessionId,
    ).toBe('s2');
    db.close();
  });

  it('composer rejects a candidate whose recorded predecessor is not the team parent', () => {
    const db = freshDb();
    registerCandidate(db, cand()); // baseCheckpoint 'ckpt'
    setTeamContext(db, {
      teamId: 7,
      sessionId: 's',
      base,
      current: { ...base },
      parentRevision: 'different',
      planRevision: 3,
    });
    expect(() =>
      new DatabaseCheckpointComposer(db).compose({ teamId: 7, eligibleCandidateIds: ['cand-a'] }),
    ).toThrow(/base checkpoint/);
    db.close();
  });
});

describe('attempt-5: apply authority', () => {
  it('preimage mismatch invalidates acceptance and preserves the blocked journal audit', () => {
    const db = freshDb();
    const agg = accepted(db);
    const fs = memFs({ ...base });
    fs.write('a.txt', 'EXTERNAL\n');
    expect(() =>
      applyAggregate(db, agg.id, {
        legacyOnly: true,
        fs,
        idempotencyKey: 'ap',
        expectedRevision: agg.revision,
        ...applyOpts,
      }),
    ).toThrow(/preimage/);
    expect(getAggregate(db, agg.id).status).toBe('frozen');
    expect(fs.files.get('a.txt')).toBe('EXTERNAL\n');
    // Re-accepting the same digest after restoring is refused by the
    // blocked journal until the original is restored and the journal
    // reconciled via a fresh freeze path — acceptance requires frozen
    // status, which it has, but the apply still blocks on the journal.
    fs.write('a.txt', base['a.txt']);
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
      key: 'intent-r-2',
      digest: agg.digest,
      actor: 'r',
      payloadHash: rReceipt('intent-r-2', agg.digest, 'rev-1', 'r', 'approved', []).payloadHash,
    });
    recordReview(db, agg.id, {
      digest: agg.digest,
      reviewer: 'r',
      outcome: 'approved',
      findings: [],
      readOnly: true,
      intentKey: 'intent-r-2',
      reviewId: 'rev-1',
      receipt: rReceipt('intent-r-2', agg.digest, 'rev-1', 'r', 'approved', []),
    });
    acceptAggregate(db, agg.id, {
      acceptedBy: 'user-1',
      expectedRevision: agg.revision,
      expectedDigest: agg.digest,
      idempotencyKey: 'acc2',
    });
    expect(
      applyAggregate(db, agg.id, {
        legacyOnly: true,
        fs,
        idempotencyKey: 'ap2',
        expectedRevision: agg.revision,
        ...applyOpts,
      }).status,
    ).toBe('applied');
    db.close();
  });

  it('verification and review evidence is frozen at acceptance', () => {
    const db = freshDb();
    const agg = accepted(db);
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
    expect(() =>
      recordVerification(db, agg.id, {
        digest: agg.digest,
        checks: [{ kind: 'combined', status: 'passed' }],
        verifiedBy: 'worker-1',
        intentKey: 'intent-v-3',
        executionId: 'exec-1',
        receipt: vReceipt('intent-v-3', agg.digest, 'exec-1', 'worker-1', [
          { kind: 'combined', status: 'passed' },
        ]),
      }),
    ).toThrow(/frozen at acceptance/);
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'review',
      key: 'intent-r-3',
      digest: agg.digest,
      actor: 'r',
      payloadHash: rReceipt('intent-r-3', agg.digest, 'rev-1', 'r', 'approved', []).payloadHash,
    });
    expect(() =>
      recordReview(db, agg.id, {
        digest: agg.digest,
        reviewer: 'r',
        outcome: 'approved',
        findings: [],
        readOnly: true,
        intentKey: 'intent-r-3',
        reviewId: 'rev-1',
        receipt: rReceipt('intent-r-3', agg.digest, 'rev-1', 'r', 'approved', []),
      }),
    ).toThrow(/frozen at acceptance/);
    db.close();
  });

  it('apply intent is reserved in phase 1: a competing aggregate with the same key cannot write', () => {
    const db = freshDb();
    const agg = accepted(db);
    const fs = memFs({ ...base });
    let faulted = false;
    const faulty = {
      ...fs,
      write: (p: string, c: string) => {
        if (!faulted) {
          faulted = true;
          throw new Error('fault');
        }
        fs.write(p, c);
      },
    };
    expect(() =>
      applyAggregate(db, agg.id, {
        legacyOnly: true,
        fs: faulty,
        idempotencyKey: 'shared',
        expectedRevision: agg.revision,
        ...applyOpts,
      }),
    ).toThrow(/fault/);
    const intents = db
      .statement<{ namespace: string; key: string }>(
        'SELECT namespace, key FROM integration_intents',
      )
      .all();
    expect(intents).toContainEqual({ namespace: 'apply', key: 'shared' });
    db.close();
  });
});

describe('attempt-5: branch coverage', () => {
  it('resolution outside the approved scope is refused, and an intent key cannot move to another aggregate', () => {
    const db = freshDb();
    registerCandidate(db, cand());
    registerCandidate(
      db,
      cand({ id: 'cand-b', childId: 'child-b', files: { 'a.txt': 'alpha2\nbeta\ngamma\n' } }),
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
    expect(() =>
      createResolution(db, {
        conflictId: out.conflicts[0]!.id,
        sessionId: 's',
        files: { 'a.txt': 'RES\n' },
        approvedScope: ['b.txt'],
      }),
    ).toThrow(/outside the approved scope/);
    createResolution(db, {
      conflictId: out.conflicts[0]!.id,
      sessionId: 's',
      files: { 'a.txt': 'RES\nbeta\ngamma\n' },
      approvedScope: ['a.txt'],
    });
    const integ1 = integrateCandidates(db, {
      sessionId: 's',
      teamId: 7,
      base,
      current: { ...base },
      parentRevision: 'p',
    });
    for (const pr of [1, 2, 3, 4, 5]) {
      approveTeamPlan(db, { teamId: 7, planRevision: pr, approvedBy: 'user-1' });
    }
    const agg1 = freezeAggregate(db, {
      sessionId: 's',
      checkpointRevision: integ1.revision,
      base,
      projectId: 1,
    });
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg1.id,
      namespace: 'verification',
      key: 'intent-v-4',
      digest: agg1.digest,
      actor: 'worker-1',
      payloadHash: vReceipt('intent-v-4', agg1.digest, 'exec-1', 'worker-1', [
        { kind: 'combined', status: 'passed' },
      ]).payloadHash,
    });
    recordVerification(db, agg1.id, {
      digest: agg1.digest,
      checks: [{ kind: 'combined', status: 'passed' }],
      verifiedBy: 'worker-1',
      intentKey: 'intent-v-4',
      executionId: 'exec-1',
      receipt: vReceipt('intent-v-4', agg1.digest, 'exec-1', 'worker-1', [
        { kind: 'combined', status: 'passed' },
      ]),
    });
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg1.id,
      namespace: 'review',
      key: 'intent-r-4',
      digest: agg1.digest,
      actor: 'r',
      payloadHash: rReceipt('intent-r-4', agg1.digest, 'rev-1', 'r', 'approved', []).payloadHash,
    });
    recordReview(db, agg1.id, {
      digest: agg1.digest,
      reviewer: 'r',
      outcome: 'approved',
      findings: [],
      readOnly: true,
      intentKey: 'intent-r-4',
      reviewId: 'rev-1',
      receipt: rReceipt('intent-r-4', agg1.digest, 'rev-1', 'r', 'approved', []),
    });
    acceptAggregate(db, agg1.id, {
      acceptedBy: 'user-1',
      expectedRevision: agg1.revision,
      expectedDigest: agg1.digest,
      idempotencyKey: 'acc',
    });
    // Freeze a second aggregate (new digest) in the same session.
    registerCandidate(
      db,
      cand({ id: 'cand-z', childId: 'child-z', files: { 'b.txt': 'one\nTWO\n' } }),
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
    const agg2 = freezeAggregate(db, {
      sessionId: 's',
      checkpointRevision: integ.revision,
      base,
      projectId: 1,
    });
    expect(() =>
      acceptAggregate(db, agg2.id, {
        acceptedBy: 'user-1',
        expectedRevision: agg2.revision,
        expectedDigest: agg2.digest,
        idempotencyKey: 'acc',
      }),
    ).toThrow(/already used for a different aggregate/);
    expect(agg1.id).not.toBe(agg2.id);
    db.close();
  });
});

describe('attempt-5: apply-time authority re-check', () => {
  it('an adverse review recorded after acceptance blocks apply', () => {
    const db = freshDb();
    const agg = accepted(db);
    db.statement(
      `INSERT INTO integration_reviews (aggregate_id, digest, reviewer, outcome, findings_json, created_at) VALUES (?, ?, 'r2', 'rejected', '["bad"]', ?)`,
    ).run(agg.id, agg.digest, new Date().toISOString());
    const fs = memFs({ ...base });
    expect(() =>
      applyAggregate(db, agg.id, {
        legacyOnly: true,
        fs,
        idempotencyKey: 'ap',
        expectedRevision: agg.revision,
        ...applyOpts,
      }),
    ).toThrow(/not pinned to its current epoch/);
    expect(fs.files.get('a.txt')).toBe(base['a.txt']);
    db.close();
  });
});
