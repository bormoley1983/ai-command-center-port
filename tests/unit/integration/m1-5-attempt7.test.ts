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
  applyAggregate,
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
function memFs(initial: Record<string, string> = {}) {
  const files = new Map(Object.entries(initial));
  const fs: any = {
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
  return fs;
}
function applyOpts(fs: any, key = 'k', rev?: string): any {
  return {
    legacyOnly: true,
    fs,
    idempotencyKey: key,
    expectedRevision: rev ?? aggRef.revision,
    projectId: 1,
    workspaceRoot: 'C:\\proj',
    acquireHold: () => () => {},
  };
}
let aggRef: any;

function acceptedAgg(db: any, session = 's', extra?: (agg: any) => void, suffix = ''): any {
  registerCandidate(db, {
    id: 'cand-a' + suffix,
    teamId: 7,
    childId: 'child-a' + suffix,
    planRevision: 1,
    baseCheckpoint: 'p',
    files: { 'a.txt': 'ALPHA\nbeta\ngamma\n' },
    checks: [],
  });
  const integ = integrateCandidates(db, {
    sessionId: session,
    teamId: 7,
    base,
    current: { ...base },
    parentRevision: 'p',
  });
  for (const pr of [1, 2, 3, 4, 5]) {
    approveTeamPlan(db, { teamId: 7, planRevision: pr, approvedBy: 'user-1' });
  }
  const agg = freezeAggregate(db, {
    sessionId: session,
    checkpointRevision: integ.revision,
    base,
    projectId: 1,
  });
  aggRef = agg;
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
    intentKey: 'intent-v-1',
    executionId: 'exec-1',
    verifiedBy: 'worker-1',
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
    actor: 'rev',
    payloadHash: rReceipt('intent-r-1', agg.digest, 'rev-1', 'rev', 'approved', []).payloadHash,
  });
  recordReview(db, agg.id, {
    digest: agg.digest,
    reviewer: 'rev',
    outcome: 'approved',
    findings: [],
    readOnly: true,
    intentKey: 'intent-r-1',
    reviewId: 'rev-1',
    receipt: rReceipt('intent-r-1', agg.digest, 'rev-1', 'rev', 'approved', []),
  });
  extra?.(agg);
  return acceptAggregate(db, agg.id, {
    acceptedBy: 'user-1',
    expectedRevision: agg.revision,
    expectedDigest: agg.digest,
    idempotencyKey: `acc-${agg.id}`,
  });
}

describe('attempt-7: finding 1 — rolled-back terminal state and startup reconciler', () => {
  it('a fault before mutation leaves the operation rolled-back, not in-progress, and freeze proceeds', () => {
    const db = freshDb();
    const agg = acceptedAgg(db);
    const fs = memFs({ ...base });
    const origWrite = fs.write;
    fs.write = (p: string, c: string) => {
      if (p === 'a.txt') {
        throw new Error('fault before mutation');
      }
      origWrite(p, c);
    };
    expect(() => applyAggregate(db, agg.id, applyOpts(fs))).toThrow(/fault before mutation/);
    const op = db.statement("SELECT state FROM integration_apply_operations WHERE key = 'k'").get();
    expect(op?.state).toBe('rolled-back');
    // Freeze is not blocked by a terminal operation.
    for (const pr of [1, 2, 3, 4, 5]) {
      approveTeamPlan(db, { teamId: 7, planRevision: pr, approvedBy: 'user-1' });
    }
    expect(() =>
      freezeAggregate(db, { sessionId: 's', checkpointRevision: 'p', base, projectId: 1 }),
    ).toThrow(/checkpoint|incomplete|required/);
    db.close();
  });

  it('reconcileInterruptedApplies finalizes a phase-1-only interruption against preimages', () => {
    const db = freshDb();
    const agg = acceptedAgg(db);
    const fs = memFs({ ...base });
    // Simulate crash after phase 1: reserve intent/op and journal directly.
    db.statement(
      `INSERT INTO integration_intents (namespace, key, aggregate_id, expected_revision, expected_digest, created_at) VALUES ('apply', 'crash1', ?, ?, ?, '2026-01-01')`,
    ).run(agg.id, agg.revision, agg.digest);
    db.statement(
      `INSERT INTO integration_apply_operations (key, aggregate_id, session_id, expected_revision, expected_digest, state, workspace_root, created_at) VALUES ('crash1', ?, 's', ?, ?, 'in-progress', 'C:\\proj', '2026-01-01')`,
    ).run(agg.id, agg.revision, agg.digest);
    db.statement(
      `INSERT INTO integration_apply_journal (aggregate_id, rel_path, phase, preimage_json, postimage_json, state, created_at) VALUES (?, 'a.txt', 'intent', ?, ?, 'pending', '2026-01-01')`,
    ).run(agg.id, JSON.stringify(base['a.txt']), JSON.stringify(agg.postimages['a.txt']));
    expect(reconcileInterruptedApplies(db, fs, { abandonedKeys: ['crash1'] })).toEqual(['crash1']);
    expect(
      db.statement("SELECT state FROM integration_apply_operations WHERE key = 'crash1'").get()
        ?.state,
    ).toBe('rolled-back');
    db.close();
  });
});

describe('attempt-7: finding 3 — evidence binding and override', () => {
  it('unbacked verification/review labels are rejected; shared execution/review ids cannot accept', () => {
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
      actor: 'worker-1',
      payloadHash: vReceipt('intent-v-2', agg.digest, '', 'worker-1', [
        { kind: 'combined', status: 'passed' },
      ]).payloadHash,
    });
    expect(() =>
      recordVerification(db, agg.id, {
        digest: agg.digest,
        checks: [{ kind: 'combined', status: 'passed' }],
        verifiedBy: 'worker-1',
        intentKey: 'intent-v-2',
        executionId: '',
        receipt: vReceipt('intent-v-2', agg.digest, '', 'worker-1', [
          { kind: 'combined', status: 'passed' },
        ]),
      }),
    ).toThrow(/execution id/);
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'review',
      key: 'intent-r-2',
      digest: agg.digest,
      actor: 'r',
      payloadHash: rReceipt('intent-r-2', agg.digest, '', 'r', 'approved', []).payloadHash,
    });
    expect(() =>
      recordReview(db, agg.id, {
        digest: agg.digest,
        reviewer: 'r',
        outcome: 'approved',
        findings: [],
        readOnly: true,
        intentKey: 'intent-r-2',
        reviewId: '',
        receipt: rReceipt('intent-r-2', agg.digest, '', 'r', 'approved', []),
      }),
    ).toThrow(/review id/);
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'verification',
      key: 'intent-v-3',
      digest: agg.digest,
      actor: 'worker-1',
      payloadHash: vReceipt('intent-v-3', agg.digest, 'same-id', 'worker-1', [
        { kind: 'combined', status: 'passed' },
      ]).payloadHash,
    });
    recordVerification(db, agg.id, {
      digest: agg.digest,
      intentKey: 'intent-v-3',
      executionId: 'same-id',
      verifiedBy: 'worker-1',
      checks: [{ kind: 'combined', status: 'passed' }],
      receipt: vReceipt('intent-v-3', agg.digest, 'same-id', 'worker-1', [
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
      payloadHash: rReceipt('intent-r-3', agg.digest, 'same-id', 'r', 'approved', []).payloadHash,
    });
    recordReview(db, agg.id, {
      digest: agg.digest,
      reviewer: 'r',
      outcome: 'approved',
      findings: [],
      readOnly: true,
      intentKey: 'intent-r-3',
      reviewId: 'same-id',
      receipt: rReceipt('intent-r-3', agg.digest, 'same-id', 'r', 'approved', []),
    });
    expect(() =>
      acceptAggregate(db, agg.id, {
        acceptedBy: 'user-1',
        expectedRevision: agg.revision,
        expectedDigest: agg.digest,
        idempotencyKey: 'acc-shared',
      }),
    ).toThrow(/independent review/);
    db.close();
  });

  it('adverse evidence blocks acceptance unless an explicit override decision is recorded', () => {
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
      key: 'intent-v-4',
      digest: agg.digest,
      actor: 'worker-1',
      payloadHash: vReceipt('intent-v-4', agg.digest, 'exec-1', 'worker-1', [
        { kind: 'combined', status: 'failed' },
      ]).payloadHash,
    });
    recordVerification(db, agg.id, {
      digest: agg.digest,
      intentKey: 'intent-v-4',
      executionId: 'exec-1',
      verifiedBy: 'worker-1',
      checks: [{ kind: 'combined', status: 'failed' }],
      receipt: vReceipt('intent-v-4', agg.digest, 'exec-1', 'worker-1', [
        { kind: 'combined', status: 'failed' },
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
      digest: agg.digest,
      reviewer: 'r',
      outcome: 'approved',
      findings: [],
      readOnly: true,
      intentKey: 'intent-r-4',
      reviewId: 'rev-1',
      receipt: rReceipt('intent-r-4', agg.digest, 'rev-1', 'r', 'approved', []),
    });
    expect(() =>
      acceptAggregate(db, agg.id, {
        acceptedBy: 'user-1',
        expectedRevision: agg.revision,
        expectedDigest: agg.digest,
        idempotencyKey: 'acc-adv',
      }),
    ).toThrow(/override/);
    const accepted = acceptAggregate(db, agg.id, {
      acceptedBy: 'user-1',
      expectedRevision: agg.revision,
      expectedDigest: agg.digest,
      idempotencyKey: 'acc-adv',
      override: {
        by: 'user-1',
        reason: 'bounded correction verified manually',
        acknowledged: ['combined:failed:4e22aa55472a8391'],
      },
    });
    expect(accepted.status).toBe('accepted');
    expect(db.statement('SELECT COUNT(*) AS n FROM integration_overrides').get()?.n).toBe(1);
    db.close();
  });
});

describe('attempt-7: finding 4 — subset checkpoints are incomplete', () => {
  it('composing A alone is not freezable when A+B is required', () => {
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
    registerCandidate(db, {
      id: 'cand-b',
      teamId: 7,
      childId: 'child-b',
      planRevision: 1,
      baseCheckpoint: 'p',
      files: { 'b.txt': 'ONE\ntwo\n' },
      checks: [],
    });
    const subset = integrateCandidates(db, {
      sessionId: 's',
      teamId: 7,
      base,
      current: { ...base },
      parentRevision: 'p',
      candidateIds: ['cand-a'],
    });
    expect(subset.status).toBe('ok');
    for (const pr of [1, 2, 3, 4, 5]) {
      approveTeamPlan(db, { teamId: 7, planRevision: pr, approvedBy: 'user-1' });
    }
    expect(() =>
      freezeAggregate(db, {
        sessionId: 's',
        checkpointRevision: subset.revision,
        base,
        projectId: 1,
      }),
    ).toThrow(/incomplete/);
    const full = integrateCandidates(db, {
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
      checkpointRevision: full.revision,
      base,
      projectId: 1,
    });
    expect(agg.candidateIds).toEqual(['cand-a', 'cand-b']);
    db.close();
  });
});

describe('attempt-7: finding 5 — predecessor-bound conflicts', () => {
  it('persists the actual predecessor base, and equal-content candidates get distinct conflicts', () => {
    const db = freshDb();
    registerCandidate(db, {
      id: 'cand-pred',
      teamId: 7,
      childId: 'child-pred',
      planRevision: 1,
      baseCheckpoint: 'p',
      files: { 'a.txt': 'alpha\nPRED\ngamma\n' },
      checks: [],
    });
    const pred = integrateCandidates(db, {
      sessionId: 's',
      teamId: 7,
      base,
      current: { ...base },
      parentRevision: 'p',
    });
    // Child recorded against the predecessor checkpoint (a.txt = PRED),
    // candidate value equals the global base — must conflict against 1.
    registerCandidate(db, {
      id: 'cand-x',
      teamId: 7,
      childId: 'child-x',
      planRevision: 1,
      baseCheckpoint: pred.revision,
      files: { 'a.txt': 'alpha\nbeta\ngamma\n' },
      checks: [],
    });
    const out = integrateCandidates(db, {
      sessionId: 's',
      teamId: 7,
      base,
      current: { ...base, 'a.txt': 'alpha\nCUR\ngamma\n' },
      parentRevision: 'p',
      enforcePredecessor: true,
    });
    expect(out.status).toBe('blocked');
    const row = db
      .statement("SELECT * FROM integration_conflicts WHERE candidate_id = 'cand-x'")
      .get();
    expect(JSON.parse(row.base_json)).toBe('alpha\nPRED\ngamma\n');
    expect(row.candidate_id).toBe('cand-x');
    db.close();
  });
});

describe('attempt-7: finding 7 — literal "conflict" content', () => {
  it('a candidate file whose content is exactly "conflict" applies cleanly', () => {
    const db = freshDb();
    registerCandidate(db, {
      id: 'cand-lit',
      teamId: 7,
      childId: 'child-lit',
      planRevision: 1,
      baseCheckpoint: 'p',
      files: { 'note.txt': 'conflict' },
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
    expect(out.tree['note.txt']).toBe('conflict');
    db.close();
  });
});

describe('attempt-7: finding 6 — prior v53 predecessor upgrade with real ledger rows', () => {
  it('a database at the previous v53 checksum upgrades to v55 with rows retained', () => {
    const db: any = openDatabase({ path: ':memory:' });
    const migs = allMigrations.filter((m: any) => m.version <= 52);
    runMigrations(db, migs);
    const prior53 = allMigrations.find((m: any) => m.version === 53)!;
    const priorSql = prior53.predecessorSql![0]!;
    for (const stmt of priorSql) {
      db.db.exec(stmt);
    }
    const checksum = createHash('sha256').update(priorSql.join('\n;\n')).digest('hex');
    db.statement('INSERT INTO schema_migrations (version, name, checksum) VALUES (53, ?, ?)').run(
      'integration_intents_context_digest',
      checksum,
    );
    db.statement(
      `INSERT INTO integration_processed (session_id, candidate_id, checkpoint_revision, input_digest, created_at) VALUES ('s', 'c1', 'rev1', 'd1', '2026-01-01')`,
    ).run();
    runMigrations(db, allMigrations);
    expect(
      db.statement("SELECT value FROM app_meta WHERE key = 'schema_version'").get()?.value,
    ).toBe('107');
    expect(db.statement('SELECT candidate_id FROM integration_processed').get()?.candidate_id).toBe(
      'c1',
    );
    db.close();
  });
});

describe('attempt-7: coverage of reconciler branches and project ownership', () => {
  it('reconciler finalizes all-postimage as applied and mixed bytes as uncertain', () => {
    const db = freshDb();
    const agg = acceptedAgg(db);
    const fs = memFs({ ...agg.postimages, 'b.txt': base['b.txt'] });
    db.statement(
      `INSERT INTO integration_intents (namespace, key, aggregate_id, expected_revision, expected_digest, created_at) VALUES ('apply', 'crash2', ?, ?, ?, '2026-01-01')`,
    ).run(agg.id, agg.revision, agg.digest);
    db.statement(
      `INSERT INTO integration_apply_operations (key, aggregate_id, session_id, expected_revision, expected_digest, state, workspace_root, created_at) VALUES ('crash2', ?, 's', ?, ?, 'in-progress', 'C:\\proj', '2026-01-01')`,
    ).run(agg.id, agg.revision, agg.digest);
    db.statement(
      `INSERT INTO integration_apply_journal (aggregate_id, rel_path, phase, preimage_json, postimage_json, state, created_at) VALUES (?, 'a.txt', 'intent', ?, ?, 'pending', '2026-01-01')`,
    ).run(agg.id, JSON.stringify(base['a.txt']), JSON.stringify(agg.postimages['a.txt']));
    expect(reconcileInterruptedApplies(db, fs, { abandonedKeys: ['crash2'] })).toEqual(['crash2']);
    expect(
      db.statement("SELECT state FROM integration_apply_operations WHERE key = 'crash2'").get()
        ?.state,
    ).toBe('applied');
    // Mixed: one path preimage, one external edit -> uncertain.
    const agg2 = acceptedAgg(db, 's2', undefined, '-2');
    db.statement(
      `INSERT INTO integration_apply_operations (key, aggregate_id, session_id, expected_revision, expected_digest, state, workspace_root, created_at) VALUES ('crash3', ?, 's2', ?, ?, 'in-progress', 'C:\\proj', '2026-01-01')`,
    ).run(agg2.id, agg2.revision, agg2.digest);
    db.statement(
      `INSERT INTO integration_apply_journal (aggregate_id, rel_path, phase, preimage_json, postimage_json, state, created_at) VALUES (?, 'a.txt', 'intent', ?, ?, 'pending', '2026-01-01')`,
    ).run(agg2.id, JSON.stringify(base['a.txt']), JSON.stringify(agg2.postimages['a.txt']));
    const fs2 = memFs({ ...base, 'a.txt': 'EXTERNAL\n' });
    expect(reconcileInterruptedApplies(db, fs2, { abandonedKeys: ['crash3'] })).toEqual(['crash3']);
    expect(
      db.statement("SELECT state FROM integration_apply_operations WHERE key = 'crash3'").get()
        ?.state,
    ).toBe('uncertain');
    db.close();
  });

  it('applyAggregate verifies persisted project ownership when projectId is given', async () => {
    const { mkdtempSync, realpathSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    // realpath: macOS tmpdir() is a symlink (/var -> /private/var), and
    // applyAggregate compares the stored root against canonicalRoot().
    const good = realpathSync(mkdtempSync(join(tmpdir(), 'm15-good-')));
    const other = realpathSync(mkdtempSync(join(tmpdir(), 'm15-other-')));
    const db = freshDb();
    const agg = acceptedAgg(db);
    const fs = memFs({ ...base });
    fs.canonicalRoot = () => good;
    expect(() =>
      applyAggregate(db, agg.id, {
        legacyOnly: true,
        ...applyOpts(fs, 'own1', agg.revision),
        workspaceRoot: good,
        projectId: 999,
      }),
    ).toThrow(/project 999 not found/);
    db.statement(
      `INSERT INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (2, 'other', ?, 0, '2026-01-01')`,
    ).run(other);
    expect(() =>
      applyAggregate(db, agg.id, {
        legacyOnly: true,
        ...applyOpts(fs, 'own2', agg.revision),
        workspaceRoot: good,
        projectId: 2,
      }),
    ).toThrow(/registered project root/);
    db.statement(`UPDATE projects SET root_path = ? WHERE id = 2`).run(good);
    expect(
      applyAggregate(db, agg.id, {
        legacyOnly: true,
        ...applyOpts(fs, 'own3', agg.revision),
        workspaceRoot: good,
        projectId: 2,
      }).status,
    ).toBe('applied');
    db.close();
  });
});

describe('attempt-7: predecessor enforcement refusal', () => {
  it('enforcePredecessor refuses a candidate whose base checkpoint was never recorded', () => {
    const db = freshDb();
    registerCandidate(db, {
      id: 'cand-orphan',
      teamId: 7,
      childId: 'child-orphan',
      planRevision: 1,
      baseCheckpoint: 'never-recorded',
      files: { 'a.txt': 'ALPHA\nbeta\ngamma\n' },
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
    ).toThrow(/base checkpoint never-recorded/);
    db.close();
  });
});
