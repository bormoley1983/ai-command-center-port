import { describe, expect, it } from 'vitest';
import { openDatabase } from '../../../src/server/db/database.js';
import { runMigrations } from '../../../src/server/db/migrations.js';
import { allMigrations } from '../../../src/server/db/migrations-baseline.js';
import { integrationMigration } from '../../../src/server/db/migrations-integration.js';
import {
  registerCandidate,
  integrateCandidates,
  freezeAggregate,
  recordVerification,
  recordReview,
  acceptAggregate,
  applyAggregate,
  createResolution,
  getAggregate,
  rejectAggregate,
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
const base = { 'a.txt': 'alpha\nbeta\ngamma\n', 'b.txt': 'one\ntwo\n' };
function freshDb() {
  const db = openDatabase({ path: ':memory:' });
  runMigrations(db, allMigrations);
  db.statement(
    `INSERT OR IGNORE INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'm1-5', 'C:\\proj', 0, '2026-01-01')`,
  ).run();
  return db;
}
function memFs(files: Record<string, string>) {
  const map = new Map(Object.entries(files));
  return {
    files: map,
    canonicalRoot: () => 'C:\\proj',
    read: (p: string) => map.get(p) ?? null,
    write: (p: string, c: string) => void map.set(p, c),
    remove: (p: string) => void map.delete(p),
  };
}
const applyOpts = { projectId: 1, workspaceRoot: 'C:\\proj', acquireHold: () => () => {} };
function accepted(db: ReturnType<typeof freshDb>) {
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
  acceptAggregate(db, agg.id, {
    acceptedBy: 'user-1',
    expectedRevision: agg.revision,
    expectedDigest: agg.digest,
    idempotencyKey: 'acc',
  });
  return agg;
}

describe('attempt-6: finding 1 — only the phase-1 owner may perform effects', () => {
  it('same-key replay after a preimage mismatch is refused; new key after re-evidence applies', () => {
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
    fs.write('a.txt', base['a.txt']);
    expect(() =>
      applyAggregate(db, agg.id, {
        legacyOnly: true,
        fs,
        idempotencyKey: 'ap',
        expectedRevision: agg.revision,
        ...applyOpts,
      }),
    ).toThrow(/frozen|already reserved/);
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

  it('same-key replay after an uncertain failure is refused', () => {
    const db = freshDb();
    const agg = accepted(db);
    const files = new Map(Object.entries(base));
    const written = new Set<string>();
    const lying: any = {
      canonicalRoot: () => 'C:\\proj',
      read: (p: string) => (written.has(p) ? 'WRONG' : (files.get(p) ?? null)),
      write: (p: string, c: string) => {
        written.add(p);
        files.set(p, c);
      },
      remove: (p: string) => void files.delete(p),
    };
    expect(() =>
      applyAggregate(db, agg.id, {
        legacyOnly: true,
        fs: lying,
        idempotencyKey: 'ap',
        expectedRevision: agg.revision,
        ...applyOpts,
      }),
    ).toThrow(/postimage/);
    expect(() =>
      applyAggregate(db, agg.id, {
        legacyOnly: true,
        fs: memFs({ ...base }),
        idempotencyKey: 'ap',
        expectedRevision: agg.revision,
        ...applyOpts,
      }),
    ).toThrow(/already reserved/);
    db.close();
  });

  it('an uncertain path blocks a second aggregate in the same session', () => {
    const db = freshDb();
    const agg = accepted(db);
    const files = new Map(Object.entries(base));
    const written = new Set<string>();
    const lying: any = {
      canonicalRoot: () => 'C:\\proj',
      read: (p: string) => (written.has(p) ? 'WRONG' : (files.get(p) ?? null)),
      write: (p: string, c: string) => {
        written.add(p);
        files.set(p, c);
      },
      remove: (p: string) => void files.delete(p),
    };
    expect(() =>
      applyAggregate(db, agg.id, {
        legacyOnly: true,
        fs: lying,
        idempotencyKey: 'ap',
        expectedRevision: agg.revision,
        ...applyOpts,
      }),
    ).toThrow(/postimage/);
    registerCandidate(db, {
      id: 'cand-b',
      teamId: 7,
      childId: 'child-b',
      planRevision: 3,
      baseCheckpoint: 'ckpt',
      files: { 'b.txt': 'one\nTWO\n' },
      checks: [{ kind: 'unit', status: 'passed' }],
    });
    const integ = integrateCandidates(db, {
      sessionId: 's',
      teamId: 7,
      base,
      current: { ...base },
      parentRevision: 'p',
    });
    // The uncertain operation also serializes freeze; reconcile the op
    // record first, then freeze/accept and confirm apply still blocks.
    for (const pr of [1, 2, 3, 4, 5]) {
      approveTeamPlan(db, { teamId: 7, planRevision: pr, approvedBy: 'user-1' });
    }
    expect(() =>
      freezeAggregate(db, {
        sessionId: 's',
        checkpointRevision: integ.revision,
        base,
        projectId: 1,
      }),
    ).toThrow(/in-flight apply/);
    db.statement("UPDATE integration_apply_operations SET state = 'reconciled'").run();
    for (const pr of [1, 2, 3, 4, 5]) {
      approveTeamPlan(db, { teamId: 7, planRevision: pr, approvedBy: 'user-1' });
    }
    const agg2 = freezeAggregate(db, {
      sessionId: 's',
      checkpointRevision: integ.revision,
      base,
      projectId: 1,
    });
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg2.id,
      namespace: 'verification',
      key: 'intent-v-3',
      digest: agg2.digest,
      actor: 'worker-1',
      payloadHash: vReceipt('intent-v-3', agg2.digest, 'exec-1', 'worker-1', [
        { kind: 'combined', status: 'passed' },
      ]).payloadHash,
    });
    recordVerification(db, agg2.id, {
      digest: agg2.digest,
      checks: [{ kind: 'combined', status: 'passed' }],
      verifiedBy: 'worker-1',
      intentKey: 'intent-v-3',
      executionId: 'exec-1',
      receipt: vReceipt('intent-v-3', agg2.digest, 'exec-1', 'worker-1', [
        { kind: 'combined', status: 'passed' },
      ]),
    });
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg2.id,
      namespace: 'review',
      key: 'intent-r-3',
      digest: agg2.digest,
      actor: 'r',
      payloadHash: rReceipt('intent-r-3', agg2.digest, 'rev-1', 'r', 'approved', []).payloadHash,
    });
    recordReview(db, agg2.id, {
      digest: agg2.digest,
      reviewer: 'r',
      outcome: 'approved',
      findings: [],
      readOnly: true,
      intentKey: 'intent-r-3',
      reviewId: 'rev-1',
      receipt: rReceipt('intent-r-3', agg2.digest, 'rev-1', 'r', 'approved', []),
    });
    acceptAggregate(db, agg2.id, {
      acceptedBy: 'user-1',
      expectedRevision: agg2.revision,
      expectedDigest: agg2.digest,
      idempotencyKey: 'acc2',
    });
    expect(() =>
      applyAggregate(db, agg2.id, {
        legacyOnly: true,
        fs: memFs({ ...base }),
        idempotencyKey: 'ap2',
        expectedRevision: agg2.revision,
        ...applyOpts,
      }),
    ).toThrow(/uncertain apply path/);
    db.close();
  });
});

describe('attempt-6: finding 5 — completion markers enforced at freeze', () => {
  it('a stopped (prefix) checkpoint cannot freeze', () => {
    const db = freshDb();
    registerCandidate(db, {
      id: 'cand-a',
      teamId: 7,
      childId: 'child-a',
      planRevision: 3,
      baseCheckpoint: 'ckpt',
      files: { 'a.txt': 'ALPHA\nbeta\ngamma\n' },
      checks: [],
    });
    registerCandidate(db, {
      id: 'cand-b',
      teamId: 7,
      childId: 'child-b',
      planRevision: 3,
      baseCheckpoint: 'ckpt',
      files: { 'b.txt': 'one\nTWO\n' },
      checks: [],
    });
    const partial = integrateCandidates(db, {
      sessionId: 's',
      teamId: 7,
      base,
      current: { ...base },
      parentRevision: 'p',
      stopAfter: 1,
    });
    for (const pr of [1, 2, 3, 4, 5]) {
      approveTeamPlan(db, { teamId: 7, planRevision: pr, approvedBy: 'user-1' });
    }
    expect(() =>
      freezeAggregate(db, {
        sessionId: 's',
        checkpointRevision: partial.revision,
        base,
        projectId: 1,
      }),
    ).toThrow(/incomplete/);
    db.close();
  });

  it('freezing with a mismatched base is refused', () => {
    const db = freshDb();
    registerCandidate(db, {
      id: 'cand-a',
      teamId: 7,
      childId: 'child-a',
      planRevision: 3,
      baseCheckpoint: 'ckpt',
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
    expect(() =>
      freezeAggregate(db, {
        sessionId: 's',
        checkpointRevision: integ.revision,
        base: { ...base, 'a.txt': 'OTHER\n' },
        projectId: 1,
      }),
    ).toThrow(/base does not match/);
    db.close();
  });

  it('a per-candidate blocked checkpoint cannot freeze after resolution without reintegration', () => {
    const db = freshDb();
    registerCandidate(db, {
      id: 'cand-a',
      teamId: 7,
      childId: 'child-a',
      planRevision: 3,
      baseCheckpoint: 'ckpt',
      files: { 'a.txt': 'ALPHA\nbeta\ngamma\n' },
      checks: [],
    });
    registerCandidate(db, {
      id: 'cand-b',
      teamId: 7,
      childId: 'child-b',
      planRevision: 3,
      baseCheckpoint: 'ckpt',
      files: { 'a.txt': 'ALPHA2\nbeta\ngamma\n' },
      checks: [],
    });
    const out = integrateCandidates(db, {
      sessionId: 's',
      teamId: 7,
      base,
      current: { 'a.txt': 'alpha\nbeta\ngamma\n', 'b.txt': 'one\ntwo\n' },
      parentRevision: 'p',
    });
    expect(out.status).toBe('blocked');
    if (out.status !== 'blocked') {
      throw new Error('expected blocked outcome');
    }
    expect(out.conflicts.length).toBeGreaterThan(0);
    const blockedRevision = out.revision;
    createResolution(db, {
      conflictId: out.conflicts[0]!.id,
      sessionId: 's',
      files: { 'a.txt': 'RESOLVED\nbeta\ngamma\n' },
      approvedScope: ['a.txt'],
    });
    for (const pr of [1, 2, 3, 4, 5]) {
      approveTeamPlan(db, { teamId: 7, planRevision: pr, approvedBy: 'user-1' });
    }
    expect(() =>
      freezeAggregate(db, {
        sessionId: 's',
        checkpointRevision: blockedRevision,
        base,
        projectId: 1,
      }),
    ).toThrow(/incomplete/);
    db.close();
  });

  it('freeze is refused while an apply operation is in flight in the session', () => {
    const db = freshDb();
    const agg = accepted(db);
    const integ2 = integrateCandidates(db, {
      sessionId: 's',
      teamId: 7,
      base,
      current: { ...base },
      parentRevision: 'p',
    });
    db.statement(
      `INSERT INTO integration_apply_operations (key, aggregate_id, session_id, expected_revision, expected_digest, state, created_at)
      VALUES ('inflight', ?, 's', ?, ?, 'in-progress', '2026-01-01T00:00:00.000Z')`,
    ).run(agg.id, agg.revision, agg.digest);
    for (const pr of [1, 2, 3, 4, 5]) {
      approveTeamPlan(db, { teamId: 7, planRevision: pr, approvedBy: 'user-1' });
    }
    expect(() =>
      freezeAggregate(db, {
        sessionId: 's',
        checkpointRevision: integ2.revision,
        base,
        projectId: 1,
      }),
    ).toThrow(/in-flight apply/);
    db.close();
  });
});

describe('attempt-6: finding 6 — predecessor-tree merges', () => {
  it('a child merges against its recorded predecessor checkpoint tree, not the global base', () => {
    const db = freshDb();
    // Predecessor checkpoint: a.txt has x=1.
    registerCandidate(db, {
      id: 'cand-p',
      teamId: 7,
      childId: 'child-p',
      planRevision: 3,
      baseCheckpoint: 'p',
      files: { 'a.txt': 'x=1\nrest\n' },
      checks: [],
    });
    const pred = integrateCandidates(db, {
      sessionId: 's',
      teamId: 7,
      base,
      current: { ...base },
      parentRevision: 'p',
    });
    // Child submits a.txt with x=0 relative to global base; against its
    // predecessor (x=1) this is a revert, so it must merge cleanly to x=0.
    registerCandidate(db, {
      id: 'cand-c',
      teamId: 7,
      childId: 'child-c',
      planRevision: 3,
      baseCheckpoint: pred.revision,
      dependsOn: ['cand-p'],
      files: { 'a.txt': 'x=0\nrest\n' },
      checks: [],
    });
    const out = integrateCandidates(db, {
      sessionId: 's',
      teamId: 7,
      base,
      current: { ...base },
      parentRevision: 'p',
      enforcePredecessor: true,
    });
    expect(out.status).toBe('ok');
    expect(out.tree['a.txt']).toBe('x=0\nrest\n');
    db.close();
  });

  it('enforcePredecessor refuses a baseCheckpoint that is neither parent nor a session checkpoint', () => {
    const db = freshDb();
    registerCandidate(db, {
      id: 'cand-x',
      teamId: 7,
      childId: 'child-x',
      planRevision: 3,
      baseCheckpoint: 'missing',
      files: { 'a.txt': 'x\n' },
      checks: [],
    });
    expect(() =>
      integrateCandidates(db, {
        sessionId: 's',
        teamId: 7,
        base,
        current: { ...base },
        parentRevision: 'p',
        enforcePredecessor: true,
      }),
    ).toThrow(/records base checkpoint missing/);
    db.close();
  });
});

describe('attempt-6: finding 8 — historical attempt-4 v52 upgrade', () => {
  it('a database created by the folded attempt-4 v52 upgrades to v54 preserving processed rows', () => {
    const db = openDatabase({ path: ':memory:' });
    runMigrations(
      db,
      allMigrations.filter((m) => m.version < 52),
    );
    // Reproduce the folded attempt-4 v52 (input_digest column, intents,
    // team context) exactly as recorded in v52's predecessorSql.
    for (const sql of integrationMigration.predecessorSql![0]!) {
      db.db.exec(sql);
    }
    db.db
      .exec(`INSERT INTO integration_processed (session_id, candidate_id, checkpoint_revision, input_digest, created_at)
      VALUES ('s', 'cand-a', 'rev-1', 'digest-1', '2026-01-01T00:00:00.000Z')`);
    expect(() => runMigrations(db, allMigrations)).not.toThrow();
    expect(
      db
        .statement<{ value: string }>("SELECT value FROM app_meta WHERE key = 'schema_version'")
        .get()?.value,
    ).toBe('105');
    const row = db
      .statement<any>(
        'SELECT session_id, candidate_id, checkpoint_revision, input_digest FROM integration_processed',
      )
      .get();
    expect(row).toMatchObject({
      session_id: 's',
      candidate_id: 'cand-a',
      checkpoint_revision: 'rev-1',
      input_digest: 'digest-1',
    });
    // Reopen-equivalent: a second migration run is idempotent.
    expect(() => runMigrations(db, allMigrations)).not.toThrow();
    db.close();
  });
});

describe('attempt-6: finding 2 — epoch retirement', () => {
  it('stale evidence is rejected after a preimage mismatch bumps the epoch', () => {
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
    // Re-accepting on the old (retired) evidence must fail.
    expect(() =>
      acceptAggregate(db, agg.id, {
        acceptedBy: 'user-1',
        expectedRevision: agg.revision,
        expectedDigest: agg.digest,
        idempotencyKey: 'acc-old',
      }),
    ).toThrow(/intent-backed verification evidence/);
    db.close();
  });
});

describe('attempt-6: branch coverage', () => {
  it('without enforcePredecessor, an unknown baseCheckpoint falls back to the global base', () => {
    const db = freshDb();
    registerCandidate(db, {
      id: 'cand-x',
      teamId: 7,
      childId: 'child-x',
      planRevision: 3,
      baseCheckpoint: 'unknown',
      files: { 'a.txt': 'x\n' },
      checks: [],
    });
    const out = integrateCandidates(db, {
      sessionId: 's',
      teamId: 7,
      base,
      current: { ...base },
      parentRevision: 'p',
    });
    expect(out.status).toBe('ok');
    db.close();
  });

  it('freeze refuses a checkpoint whose contributions diverge from the required set', () => {
    const db = freshDb();
    registerCandidate(db, {
      id: 'cand-a',
      teamId: 7,
      childId: 'child-a',
      planRevision: 3,
      baseCheckpoint: 'ckpt',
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
    db.statement(
      'UPDATE integration_checkpoints SET contributions_json = \'["cand-a","cand-extra"]\' WHERE revision = ?',
    ).run(integ.revision);
    for (const pr of [1, 2, 3, 4, 5]) {
      approveTeamPlan(db, { teamId: 7, planRevision: pr, approvedBy: 'user-1' });
    }
    expect(() =>
      freezeAggregate(db, {
        sessionId: 's',
        checkpointRevision: integ.revision,
        base,
        projectId: 1,
      }),
    ).toThrow(/required candidate set/);
    db.close();
  });

  it('a failed check at the current epoch invalidates apply-time authorization', () => {
    const db = freshDb();
    const agg = accepted(db);
    db.statement(
      `INSERT INTO integration_checks (aggregate_id, digest, kind, status, epoch, created_at) VALUES (?, ?, 'combined', 'failed', 0, '2026-01-01T00:00:00.000Z')`,
    ).run(agg.id, agg.digest);
    expect(() =>
      applyAggregate(db, agg.id, {
        legacyOnly: true,
        fs: memFs({ ...base }),
        idempotencyKey: 'ap',
        expectedRevision: agg.revision,
        ...applyOpts,
      }),
    ).toThrow(/not pinned to its current epoch/);
    db.close();
  });
});

describe('attempt-6: additional branch coverage', () => {
  it('reject intent replay returns prior; reject of non-frozen aggregate throws', () => {
    const db = freshDb();
    registerCandidate(db, {
      id: 'cand-a',
      teamId: 7,
      childId: 'child-a',
      planRevision: 3,
      baseCheckpoint: 'ckpt',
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
    expect(
      rejectAggregate(db, agg.id, { expectedRevision: agg.revision, idempotencyKey: 'rej' }).status,
    ).toBe('rejected');
    expect(
      rejectAggregate(db, agg.id, { expectedRevision: agg.revision, idempotencyKey: 'rej' }).status,
    ).toBe('rejected');
    expect(() =>
      rejectAggregate(db, agg.id, { expectedRevision: agg.revision, idempotencyKey: 'rej2' }),
    ).toThrow(/only a frozen/);
    db.close();
  });

  it('recordReview with findings cannot support acceptance', () => {
    const db = freshDb();
    registerCandidate(db, {
      id: 'cand-a',
      teamId: 7,
      childId: 'child-a',
      planRevision: 3,
      baseCheckpoint: 'ckpt',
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
      key: 'intent-v-4',
      digest: agg.digest,
      actor: 'worker-1',
      payloadHash: vReceipt('intent-v-4', agg.digest, 'exec-1', 'worker-1', [
        { kind: 'combined', status: 'passed' },
      ]).payloadHash,
    });
    recordVerification(db, agg.id, {
      digest: agg.digest,
      checks: [{ kind: 'combined', status: 'passed' }],
      verifiedBy: 'worker-1',
      intentKey: 'intent-v-4',
      executionId: 'exec-1',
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
      actor: 'r',
      payloadHash: rReceipt('intent-r-4', agg.digest, 'rev-1', 'r', 'approved', ['issue'])
        .payloadHash,
    });
    recordReview(db, agg.id, {
      digest: agg.digest,
      reviewer: 'r',
      outcome: 'approved',
      findings: ['issue'],
      readOnly: true,
      intentKey: 'intent-r-4',
      reviewId: 'rev-1',
      receipt: rReceipt('intent-r-4', agg.digest, 'rev-1', 'r', 'approved', ['issue']),
    });
    expect(() =>
      acceptAggregate(db, agg.id, {
        acceptedBy: 'user-1',
        expectedRevision: agg.revision,
        expectedDigest: agg.digest,
        idempotencyKey: 'acc',
      }),
    ).toThrow(/latest approved review/);
    db.close();
  });

  it('recordVerification rejects a missing combined check and recordReview rejects non-read-only', () => {
    const db = freshDb();
    registerCandidate(db, {
      id: 'cand-a',
      teamId: 7,
      childId: 'child-a',
      planRevision: 3,
      baseCheckpoint: 'ckpt',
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
      key: 'intent-v-5',
      digest: agg.digest,
      actor: 'worker-1',
      payloadHash: vReceipt('intent-v-5', agg.digest, 'exec-1', 'worker-1', [
        { kind: 'unit', status: 'passed' },
      ]).payloadHash,
    });
    expect(() =>
      recordVerification(db, agg.id, {
        digest: agg.digest,
        checks: [{ kind: 'unit', status: 'passed' }],
        verifiedBy: 'worker-1',
        intentKey: 'intent-v-5',
        executionId: 'exec-1',
        receipt: vReceipt('intent-v-5', agg.digest, 'exec-1', 'worker-1', [
          { kind: 'unit', status: 'passed' },
        ]),
      }),
    ).toThrow(/combined/);
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'review',
      key: 'intent-r-5',
      digest: agg.digest,
      actor: 'r',
      payloadHash: rReceipt('intent-r-5', agg.digest, 'r1', 'r', 'approved', []).payloadHash,
    });
    expect(() =>
      recordReview(db, agg.id, {
        digest: agg.digest,
        reviewer: 'r',
        outcome: 'approved',
        findings: [],
        readOnly: false,
        intentKey: 'intent-r-5',
        reviewId: 'r1',
        receipt: rReceipt('intent-r-5', agg.digest, 'r1', 'r', 'approved', []),
      }),
    ).toThrow(/read-only/);
    db.close();
  });
});

describe('attempt-6: mergeThreeWayText identity branches', () => {
  it('candidate equal to base returns current; candidate equal to current returns current', async () => {
    const { mergeThreeWayText } = await import('../../../src/server/integration/index.js');
    expect(mergeThreeWayText('a\nb\n', 'a\nCHANGED\n', 'a\nb\n')).toBe('a\nCHANGED\n');
    expect(mergeThreeWayText('a\nb\n', 'a\nSAME\n', 'a\nSAME\n')).toBe('a\nSAME\n');
  });
});

describe('attempt-6: merge conflict branches', () => {
  it('overlapping edits conflict; deletion against an edit conflicts', async () => {
    const { mergeThreeWayText } = await import('../../../src/server/integration/index.js');
    expect(mergeThreeWayText('a\nb\nc\n', 'a\nCUR\nc\n', 'a\nCAND\nc\n')).toBeNull();
    const db = freshDb();
    registerCandidate(db, {
      id: 'cand-del',
      teamId: 7,
      childId: 'child-del',
      planRevision: 3,
      baseCheckpoint: 'ckpt',
      files: { 'a.txt': null },
      checks: [],
    });
    const out = integrateCandidates(db, {
      sessionId: 's',
      teamId: 7,
      base,
      current: { ...base, 'a.txt': 'alpha\nEDITED\ngamma\n' },
      parentRevision: 'p',
    });
    expect(out.status).toBe('blocked');
    db.close();
  });
});
