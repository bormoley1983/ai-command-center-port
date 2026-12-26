import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openDatabase } from '../../../src/server/db/database.js';
import { runMigrations } from '../../../src/server/db/migrations.js';
import { allMigrations } from '../../../src/server/db/migrations-baseline.js';
import {
  acceptAggregate,
  applyAggregate,
  applyJournalState,
  composeCheckpoint,
  createResolution,
  freezeAggregate,
  integrateCandidates,
  mergeThreeWayText,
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
    canonicalRoot: () => 'C:\\proj',
    read: (p) => files.get(p) ?? null,
    write: (p, c) => void files.set(p, c),
    remove: (p) => void files.delete(p),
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
const cand = (over: Record<string, unknown> = {}) => ({
  id: 'cand-a',
  teamId: 7,
  childId: 'child-a',
  planRevision: 3,
  baseCheckpoint: 'ckpt-base',
  files: { 'a.txt': 'ALPHA\nbeta\ngamma\n' },
  checks: [{ kind: 'unit', status: 'passed' }],
  ...over,
});
function acceptedAgg(db: ReturnType<typeof freshDb>) {
  registerCandidate(db, cand());
  registerCandidate(
    db,
    cand({ id: 'cand-b', childId: 'child-b', files: { 'b.txt': 'one\nTWO\n' } }),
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
    readOnly: true,
    intentKey: 'intent-r-1',
    reviewId: 'rev-1',
    digest: agg.digest,
    reviewer: 'r',
    outcome: 'approved',
    findings: [],
    receipt: rReceipt('intent-r-1', agg.digest, 'rev-1', 'r', 'approved', []),
  });
  return { agg };
}

describe('remediation: evidence authority', () => {
  it('failed combined check blocks acceptance even with an approval', () => {
    const db = freshDb();
    const { agg } = acceptedAgg(db);
    // acceptedAgg already verified+approved; use fresh aggregate with failed check
    const db2 = freshDb();
    registerCandidate(db2, cand());
    const integ = integrateCandidates(db2, {
      sessionId: 's1',
      teamId: 7,
      base,
      current: { ...base },
      parentRevision: 'p1',
    });
    for (const pr of [1, 2, 3, 4, 5]) {
      approveTeamPlan(db2, { teamId: 7, planRevision: pr, approvedBy: 'user-1' });
    }
    const a2 = freezeAggregate(db2, {
      sessionId: 's1',
      checkpointRevision: integ.revision,
      base,
      projectId: 1,
    });
    registerDispatchReceipt(db2, {
      dispatchId: 'disp-1',
      aggregateId: a2.id,
      namespace: 'verification',
      key: 'intent-v-2',
      digest: a2.digest,
      actor: 'worker-1',
      payloadHash: vReceipt('intent-v-2', a2.digest, 'exec-1', 'worker-1', [
        { kind: 'combined', status: 'failed' },
      ]).payloadHash,
    });
    recordVerification(db2, a2.id, {
      digest: a2.digest,
      checks: [{ kind: 'combined', status: 'failed' }],
      verifiedBy: 'worker-1',
      intentKey: 'intent-v-2',
      executionId: 'exec-1',
      receipt: vReceipt('intent-v-2', a2.digest, 'exec-1', 'worker-1', [
        { kind: 'combined', status: 'failed' },
      ]),
    });
    registerDispatchReceipt(db2, {
      dispatchId: 'disp-1',
      aggregateId: a2.id,
      namespace: 'review',
      key: 'intent-r-2',
      digest: a2.digest,
      actor: 'r',
      payloadHash: rReceipt('intent-r-2', a2.digest, 'rev-1', 'r', 'approved', []).payloadHash,
    });
    recordReview(db2, a2.id, {
      readOnly: true,
      intentKey: 'intent-r-2',
      reviewId: 'rev-1',
      digest: a2.digest,
      reviewer: 'r',
      outcome: 'approved',
      findings: [],
      receipt: rReceipt('intent-r-2', a2.digest, 'rev-1', 'r', 'approved', []),
    });
    expect(() =>
      acceptAggregate(db2, a2.id, {
        acceptedBy: 'user-1',
        expectedRevision: a2.revision,
        expectedDigest: a2.digest,
        idempotencyKey: 'k',
      }),
    ).toThrow(/verification/);
    expect(agg.id).toBeTruthy();
    db.close();
    db2.close();
  });
  it('a later rejection displaces an earlier approval', () => {
    const db = freshDb();
    registerCandidate(db, cand());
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
    registerDispatchReceipt(db, {
      dispatchId: 'disp-1',
      aggregateId: agg.id,
      namespace: 'review',
      key: 'intent-r2',
      digest: agg.digest,
      actor: 'r2',
      payloadHash: rReceipt('intent-r2', agg.digest, 'rev-1', 'r2', 'rejected', ['bad'])
        .payloadHash,
    });
    recordReview(db, agg.id, {
      readOnly: true,
      intentKey: 'intent-r2',
      reviewId: 'rev-1',
      digest: agg.digest,
      reviewer: 'r2',
      outcome: 'rejected',
      findings: ['bad'],
      receipt: rReceipt('intent-r2', agg.digest, 'rev-1', 'r2', 'rejected', ['bad']),
    });
    expect(() =>
      acceptAggregate(db, agg.id, {
        acceptedBy: 'user-1',
        expectedRevision: agg.revision,
        expectedDigest: agg.digest,
        idempotencyKey: 'k',
      }),
    ).toThrow(/review/);
    db.close();
  });
  it('acceptance key cannot be reused for apply; applied aggregate cannot be rejected', () => {
    const db = freshDb();
    const { agg } = acceptedAgg(db);
    acceptAggregate(db, agg.id, {
      acceptedBy: 'user-1',
      expectedRevision: agg.revision,
      expectedDigest: agg.digest,
      idempotencyKey: 'shared',
    });
    const fs = memFs({ ...base });
    db.statement(
      `INSERT OR IGNORE INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'm1-5', ?, 0, '2026-01-01')`,
    ).run('C:\\proj');
    const applied = applyAggregate(db, agg.id, {
      legacyOnly: true,
      fs,
      idempotencyKey: 'shared',
      expectedRevision: agg.revision,
      projectId: 1,
      workspaceRoot: 'C:\\proj',
      acquireHold: () => () => {},
    });
    expect(applied.status).toBe('applied');
    expect(() =>
      rejectAggregate(db, agg.id, { expectedRevision: agg.revision, idempotencyKey: 'r1' }),
    ).toThrow(/only a frozen/);
    db.close();
  });
});

describe('remediation: conflicts, freeze, validation', () => {
  it('replaying an unresolved conflict reuses the same conflict id', () => {
    const db = freshDb();
    registerCandidate(db, cand());
    registerCandidate(
      db,
      cand({ id: 'cand-b', childId: 'child-b', files: { 'a.txt': 'alpha2\nbeta\ngamma\n' } }),
    );
    const o1 = integrateCandidates(db, {
      sessionId: 's1',
      teamId: 7,
      base,
      current: { ...base },
      parentRevision: 'p1',
    });
    const o2 = integrateCandidates(db, {
      sessionId: 's1',
      teamId: 7,
      base,
      current: { ...base },
      parentRevision: 'p1',
    });
    expect(o1.status).toBe('blocked');
    expect(o2.status).toBe('blocked');
    if (o1.status === 'blocked' && o2.status === 'blocked') {
      expect(o2.conflicts[0]!.id).toBe(o1.conflicts[0]!.id);
    }
    for (const pr of [1, 2, 3, 4, 5]) {
      approveTeamPlan(db, { teamId: 7, planRevision: pr, approvedBy: 'user-1' });
    }
    expect(() =>
      freezeAggregate(db, { sessionId: 's1', checkpointRevision: o1.revision, base, projectId: 1 }),
    ).toThrow(/open conflict/);
    db.close();
  });
  it('freeze requires checkpoint ownership and binds resolution ids and base digest', () => {
    const db = freshDb();
    registerCandidate(db, cand());
    registerCandidate(
      db,
      cand({ id: 'cand-b', childId: 'child-b', files: { 'a.txt': 'alpha2\nbeta\ngamma\n' } }),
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
    createResolution(db, {
      conflictId: out.conflicts[0]!.id,
      sessionId: 's1',
      files: { 'a.txt': 'RES\nbeta\ngamma\n' },
      approvedScope: ['a.txt'],
    });
    const resolved = integrateCandidates(db, {
      sessionId: 's1',
      teamId: 7,
      base,
      current: { ...base },
      parentRevision: 'p1',
    });
    for (const pr of [1, 2, 3, 4, 5]) {
      approveTeamPlan(db, { teamId: 7, planRevision: pr, approvedBy: 'user-1' });
    }
    expect(() =>
      freezeAggregate(db, {
        sessionId: 'other',
        checkpointRevision: resolved.revision,
        base,
        projectId: 1,
      }),
    ).toThrow(/session/);
    for (const pr of [1, 2, 3, 4, 5]) {
      approveTeamPlan(db, { teamId: 7, planRevision: pr, approvedBy: 'user-1' });
    }
    const agg = freezeAggregate(db, {
      sessionId: 's1',
      checkpointRevision: resolved.revision,
      base,
      projectId: 1,
    });
    expect(agg.resolutionIds.length).toBe(1);
    expect(agg.postimages['a.txt']).toBe('RES\nbeta\ngamma\n');
    expect(agg.baseDigest).toBeTruthy();
    db.close();
  });
  it('unknown dependencies, cycles, wrong plan revision and unsafe paths are rejected', () => {
    const db = freshDb();
    expect(() =>
      registerCandidate(db, cand({ id: 'bad', files: { '../escape.txt': 'x' } })),
    ).toThrow(/unsafe path/);
    registerCandidate(db, cand({ dependsOn: ['missing'] }));
    expect(() =>
      integrateCandidates(db, {
        sessionId: 's1',
        teamId: 7,
        base,
        current: { ...base },
        parentRevision: 'p1',
      }),
    ).toThrow(/unknown/);
    const db2 = freshDb();
    registerCandidate(db2, cand({ dependsOn: ['cand-b'] }));
    registerCandidate(db2, cand({ id: 'cand-b', dependsOn: ['cand-a'] }));
    expect(() =>
      integrateCandidates(db2, {
        sessionId: 's1',
        teamId: 7,
        base,
        current: { ...base },
        parentRevision: 'p1',
      }),
    ).toThrow(/cycle/);
    const db3 = freshDb();
    registerCandidate(db3, cand());
    expect(() =>
      integrateCandidates(db3, {
        sessionId: 's1',
        teamId: 7,
        base,
        current: { ...base },
        parentRevision: 'p1',
        planRevision: 99,
      }),
    ).toThrow(/plan revision/);
    expect(
      composeCheckpoint(db3, {
        sessionId: 's1',
        teamId: 7,
        base,
        current: { ...base },
        parentRevision: 'p1',
      }).status,
    ).toBe('ok');
    db.close();
    db2.close();
    db3.close();
  });
  it('merge conflicts on same-gap insertions and insertion at edit boundary', () => {
    expect(mergeThreeWayText('a\nb', 'a\nX\nb', 'a\nY\nb')).toBeNull();
    expect(mergeThreeWayText('a\nb\nc', 'a\nB\nc', 'a\nX\nb\nc')).toBeNull();
    expect(mergeThreeWayText('a\nb\nc', 'A\nb\nc', 'a\nb\nC')).toBe('A\nb\nC');
  });
});

describe('remediation: durable journal and persisted restart', () => {
  it('mid-apply fault leaves a committed journal with rolled_back state', () => {
    const db = freshDb();
    const { agg } = acceptedAgg(db);
    acceptAggregate(db, agg.id, {
      acceptedBy: 'user-1',
      expectedRevision: agg.revision,
      expectedDigest: agg.digest,
      idempotencyKey: 'a1',
    });
    const fs = memFs({ ...base });
    let writes = 0;
    const faulty: IntegrationFs = {
      canonicalRoot: () => 'C:\\proj',
      read: (p) => fs.read(p),
      write: (p, c) => {
        writes++;
        if (writes === 2) {
          throw new Error('fault');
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
        idempotencyKey: 'ap1',
        expectedRevision: agg.revision,
        projectId: 1,
        workspaceRoot: 'C:\\proj',
        acquireHold: () => () => {},
      }),
    ).toThrow(/fault/);
    expect(fs.files.get('a.txt')).toBe(base['a.txt']);
    expect(Object.values(applyJournalState(db, agg.id)).length).toBeGreaterThan(0);
    expect(Object.values(applyJournalState(db, agg.id))).not.toContain('applied');
    db.close();
  });
  it('persisted file DB restart recovers without duplicate contribution', () => {
    const dir = mkdtempSync(join(tmpdir(), 'm1-5-'));
    const path = join(dir, 'test.db');
    try {
      const db = openDatabase({ path });
      runMigrations(db, allMigrations);
      registerCandidate(db, cand());
      registerCandidate(
        db,
        cand({ id: 'cand-b', childId: 'child-b', files: { 'b.txt': 'one\nTWO\n' } }),
      );
      integrateCandidates(db, {
        sessionId: 's1',
        teamId: 7,
        base,
        current: { ...base },
        parentRevision: 'p1',
        stopAfter: 1,
      });
      db.close();
      const reopened = openDatabase({ path });
      runMigrations(reopened, allMigrations);
      const resumed = integrateCandidates(reopened, {
        sessionId: 's1',
        teamId: 7,
        base,
        current: { ...base },
        parentRevision: 'p1',
      });
      expect(resumed).toMatchObject({ status: 'ok', contributions: ['cand-a', 'cand-b'] });
      reopened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
