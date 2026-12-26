/**
 * Recorded Windows two-worker demonstration (M1b, M1-A07/M1-A08).
 * Two worker children (child-a, child-b) produce candidates for the
 * same file; the scheduler-facing DatabaseCheckpointComposer blocks
 * on the combination conflict, a scoped resolution unblocks it, and
 * the combined aggregate is verified, reviewed, accepted and applied
 * with the exact reviewed digest. See
 * docs/second-deliverable-pack/tasks/m1-5-two-worker-demo.md for the
 * recorded run.
 */
import { describe, expect, it } from 'vitest';
import { openDatabase } from '../../../src/server/db/database.js';
import { runMigrations } from '../../../src/server/db/migrations.js';
import { allMigrations } from '../../../src/server/db/migrations-baseline.js';
import { validateCheckpoint } from '../../../src/server/team/checkpoint.js';
import {
  acceptAggregate,
  applyAggregate,
  createResolution,
  DatabaseCheckpointComposer,
  freezeAggregate,
  integrateCandidates,
  recordReview,
  recordVerification,
  registerCandidate,
  setTeamContext,
  hash,
  approveTeamPlan,
  registerDispatchReceipt,
} from '../../../src/server/integration/index.js';

describe('Windows two-worker demo: conflict, scoped resolution, combined apply', () => {
  it('two workers conflict in combination, resolve in scope, and apply the reviewed digest', () => {
    const db = openDatabase({ path: ':memory:' });
    runMigrations(db, allMigrations);
    db.statement(
      `INSERT OR IGNORE INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'm1-5', 'C:\\proj', 0, '2026-01-01')`,
    ).run();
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
    const base = { 'app.txt': 'title\nbody\nfoot\n', 'shared.txt': 'one\ntwo\n' };
    // Worker A edits the title; worker B edits the same line differently.
    registerCandidate(db, {
      id: 'cand-a',
      teamId: 7,
      childId: 'child-a',
      planRevision: 3,
      baseCheckpoint: 'ckpt-0',
      files: { 'app.txt': 'TITLE-A\nbody\nfoot\n' },
      checks: [{ kind: 'unit', status: 'passed' }],
    });
    registerCandidate(db, {
      id: 'cand-b',
      teamId: 7,
      childId: 'child-b',
      planRevision: 3,
      baseCheckpoint: 'ckpt-0',
      files: { 'app.txt': 'title-B\nbody\nfoot\n' },
      checks: [{ kind: 'unit', status: 'passed' }],
    });
    setTeamContext(db, {
      teamId: 7,
      sessionId: 'demo',
      base,
      current: { ...base },
      parentRevision: 'ckpt-0',
      planRevision: 3,
    });
    const composer = new DatabaseCheckpointComposer(db);
    const input = { teamId: 7, eligibleCandidateIds: ['cand-a', 'cand-b'] };
    expect(validateCheckpoint(composer.compose(input), input, input.eligibleCandidateIds)).toBe(
      false,
    ); // M1-A07: blocked
    const blocked = integrateCandidates(db, {
      sessionId: 'demo',
      teamId: 7,
      base,
      current: { ...base },
      parentRevision: 'ckpt-0',
    });
    if (blocked.status !== 'blocked') {
      throw new Error('expected blocked combination');
    }
    expect(blocked.conflicts[0]!.relPath).toBe('app.txt');
    // Scoped resolution within approved scope only.
    createResolution(db, {
      conflictId: blocked.conflicts[0]!.id,
      sessionId: 'demo',
      files: { 'app.txt': 'TITLE\nbody\nfoot\n' },
      approvedScope: ['app.txt'],
    });
    const resolved = integrateCandidates(db, {
      sessionId: 'demo',
      teamId: 7,
      base,
      current: { ...base },
      parentRevision: 'ckpt-0',
    });
    expect(resolved.status).toBe('ok');
    for (const pr of [1, 2, 3, 4, 5]) {
      approveTeamPlan(db, { teamId: 7, planRevision: pr, approvedBy: 'user-1' });
    }
    const agg = freezeAggregate(db, {
      sessionId: 'demo',
      checkpointRevision: resolved.revision,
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
      actor: 'reviewer-1',
      payloadHash: rReceipt('intent-r-1', agg.digest, 'rev-1', 'reviewer-1', 'approved', [])
        .payloadHash,
    });
    recordReview(db, agg.id, {
      digest: agg.digest,
      reviewer: 'reviewer-1',
      outcome: 'approved',
      findings: [],
      readOnly: true,
      intentKey: 'intent-r-1',
      reviewId: 'rev-1',
      receipt: rReceipt('intent-r-1', agg.digest, 'rev-1', 'reviewer-1', 'approved', []),
    });
    // Stale digest must not apply (M1-A08).
    expect(() =>
      acceptAggregate(db, agg.id, {
        acceptedBy: 'user-1',
        expectedRevision: agg.revision,
        expectedDigest: 'stale',
        idempotencyKey: 'acc-stale',
      }),
    ).toThrow(/digest/);
    const accepted = acceptAggregate(db, agg.id, {
      acceptedBy: 'user-1',
      expectedRevision: agg.revision,
      expectedDigest: agg.digest,
      idempotencyKey: 'acc',
    });
    const files = new Map(Object.entries(base));
    const fs = {
      canonicalRoot: () => 'C:\\proj',
      read: (p: string) => files.get(p) ?? null,
      write: (p: string, c: string) => void files.set(p, c),
      remove: (p: string) => void files.delete(p),
    };
    db.statement(
      `INSERT OR IGNORE INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'm1-5', ?, 0, '2026-01-01')`,
    ).run('C:\\proj');
    expect(
      applyAggregate(db, accepted.id, {
        legacyOnly: true,
        fs,
        idempotencyKey: 'ap',
        expectedRevision: accepted.revision,
        projectId: 1,
        workspaceRoot: 'C:\\proj',
        acquireHold: () => () => {},
      }).status,
    ).toBe('applied');
    expect(files.get('app.txt')).toBe('TITLE\nbody\nfoot\n');
    expect(files.get('shared.txt')).toBe('one\ntwo\n'); // untouched original preserved
    db.close();
  });
});
