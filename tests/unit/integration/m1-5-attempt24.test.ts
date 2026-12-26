import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
  mkdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../../../src/server/db/database.js';
import { runMigrations } from '../../../src/server/db/migrations.js';
import { allMigrations } from '../../../src/server/db/migrations-baseline.js';
import { SafeApplyBackend } from '../../../src/server/workspace/safe-apply-backend.js';
import { getApplyBackend } from '../../../src/server/workspace/apply.js';
import {
  registerCandidate,
  integrateCandidates,
  freezeAggregate,
  acceptAggregate,
  approveTeamPlan,
  issueDispatch,
  mintDispatchReceipt,
  recordEvidenceFromDispatch,
  createAggregateF6Plan,
  applyPlannedAggregate,
} from '../../../src/server/integration/index.js';

const digest = (c: string) => createHash('sha256').update(c).digest('hex');
const identityOf = (path: string) => {
  const st = lstatSync(path);
  return {
    dev: st.dev,
    ino: st.ino,
    nlink: st.nlink,
    digest: digest(readFileSync(path, 'utf8')),
    mode: st.mode,
    modeBits: st.mode & 0o777,
  };
};
const hooks: any = {};

describe('attempt-24: ADR 0014 SafeApplyBackend', () => {
  it('edits through a same-directory rename and verifies the post-image', () => {
    const root = mkdtempSync(join(tmpdir(), 'm15-safe-'));
    writeFileSync(join(root, 'a.txt'), 'old\n');
    const backend = new SafeApplyBackend();
    backend.writeFile({
      rootDir: root,
      relPath: 'a.txt',
      content: Buffer.from('new\n'),
      mode: 0o644,
      expectedIdentity: identityOf(join(root, 'a.txt')),
      hooks,
    });
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('new\n');
    expect(lstatSync(join(root, 'a.txt')).isFile()).toBe(true);
  });

  it('refuses a write when the live digest no longer matches expectedIdentity', () => {
    const root = mkdtempSync(join(tmpdir(), 'm15-safe-'));
    writeFileSync(join(root, 'a.txt'), 'old\n');
    const expected = identityOf(join(root, 'a.txt'));
    writeFileSync(join(root, 'a.txt'), 'tampered\n');
    expect(() =>
      new SafeApplyBackend().writeFile({
        rootDir: root,
        relPath: 'a.txt',
        content: Buffer.from('new\n'),
        mode: 0o644,
        expectedIdentity: expected,
        hooks,
      }),
    ).toThrow(/digest.*changed/);
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('tampered\n');
  });

  it('refuses a write after a same-content inode substitution', () => {
    const root = mkdtempSync(join(tmpdir(), 'm15-safe-'));
    writeFileSync(join(root, 'a.txt'), 'same\n');
    const expected = identityOf(join(root, 'a.txt'));
    writeFileSync(join(root, 'swap.txt'), 'same\n');
    renameSync(join(root, 'swap.txt'), join(root, 'a.txt'));
    expect(() =>
      new SafeApplyBackend().writeFile({
        rootDir: root,
        relPath: 'a.txt',
        content: Buffer.from('new\n'),
        mode: 0o644,
        expectedIdentity: expected,
        hooks,
      }),
    ).toThrow(/dev\/ino\/nlink/);
  });

  it('creates only when the target is absent', () => {
    const root = mkdtempSync(join(tmpdir(), 'm15-safe-'));
    const backend = new SafeApplyBackend();
    backend.writeFile({
      rootDir: root,
      relPath: 'n.txt',
      content: Buffer.from('fresh\n'),
      mode: 0o644,
      expectedIdentity: null,
      hooks,
    });
    expect(readFileSync(join(root, 'n.txt'), 'utf8')).toBe('fresh\n');
    expect(() =>
      backend.writeFile({
        rootDir: root,
        relPath: 'n.txt',
        content: Buffer.from('again\n'),
        mode: 0o644,
        expectedIdentity: null,
        hooks,
      }),
    ).toThrow(/expected.*absent/);
  });

  it('deletes only through non-symlinked ancestors', () => {
    const root = mkdtempSync(join(tmpdir(), 'm15-safe-'));
    const real = mkdtempSync(join(tmpdir(), 'm15-real-'));
    writeFileSync(join(real, 'victim.txt'), 'keep\n');
    symlinkSync(real, join(root, 'link'), 'junction');
    expect(() =>
      new SafeApplyBackend().removeFile({
        rootDir: root,
        relPath: 'link/victim.txt',
        expectedIdentity: identityOf(join(real, 'victim.txt')),
        hooks,
      }),
    ).toThrow(/symlinked/);
    expect(existsSync(join(real, 'victim.txt'))).toBe(true);
  });

  it('getApplyBackend stays fail-closed (ADR 0014 §3) until the identity-bound proof obligation is met', () => {
    expect(getApplyBackend()).toBeNull();
  });
});

describe('attempt-24: durable apply hold', () => {
  it('refuses applyPlannedAggregate while a hold is already held', () => {
    const sandbox = mkdtempSync(join(tmpdir(), 'm15-hold-'));
    const workspaceRoot = join(sandbox, 'workspace');
    mkdirSync(workspaceRoot, { recursive: true });
    writeFileSync(join(workspaceRoot, 'a.txt'), 'alpha\nbeta\ngamma\n');
    const db: any = openDatabase({ path: ':memory:' });
    runMigrations(db, allMigrations);
    db.statement(
      `INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES ('m15', ?, 0, '2026-01-01', 1)`,
    ).run(workspaceRoot);
    const projectId = Number((db.statement('SELECT last_insert_rowid() AS id').get() as any).id);
    const cardId = Number(
      db
        .statement(
          `INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (?, 'default', 'a24', '', 'open', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
        )
        .run(projectId).lastInsertRowid,
    );
    const runId = Number(
      db
        .statement(
          `INSERT INTO runs (card_id, project_id, goal, state, created_at, updated_at) VALUES (?, ?, 'a24', 'active', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
        )
        .run(cardId, projectId).lastInsertRowid,
    );
    const base = { 'a.txt': 'alpha\nbeta\ngamma\n' };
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
      projectId,
    });
    const vChecks = [{ kind: 'combined', status: 'passed' }];
    const d1 = issueDispatch(db, { actor: 'worker-1' }).dispatchId;
    mintDispatchReceipt(db, {
      dispatchId: d1,
      aggregateId: agg.id,
      namespace: 'verification',
      key: 'iv',
      digest: agg.digest,
      actor: 'worker-1',
      payload: { executionId: 'e', verifiedBy: 'worker-1', checks: vChecks, digest: agg.digest },
    });
    recordEvidenceFromDispatch(db, agg.id, {
      namespace: 'verification',
      dispatchId: d1,
      verifiedBy: 'worker-1',
      executionId: 'e',
      checks: vChecks,
      intentKey: 'iv',
    });
    const d2 = issueDispatch(db, { actor: 'rev-1' }).dispatchId;
    mintDispatchReceipt(db, {
      dispatchId: d2,
      aggregateId: agg.id,
      namespace: 'review',
      key: 'ir',
      digest: agg.digest,
      actor: 'rev-1',
      payload: {
        reviewId: 'r1',
        reviewer: 'rev-1',
        outcome: 'approved',
        findings: [],
        digest: agg.digest,
      },
    });
    recordEvidenceFromDispatch(db, agg.id, {
      namespace: 'review',
      dispatchId: d2,
      reviewer: 'rev-1',
      outcome: 'approved',
      findings: [],
      reviewId: 'r1',
      intentKey: 'ir',
    });
    acceptAggregate(db, agg.id, {
      acceptedBy: 'user-1',
      runId,
      expectedRevision: agg.revision,
      expectedDigest: agg.digest,
      idempotencyKey: 'acc',
    });
    const opId = createAggregateF6Plan(db, agg.id, {
      runId,
      projectId,
      contentOptions: { privateDataDir: join(sandbox, 'private') },
    });
    db.statement(
      'INSERT INTO integration_apply_holds (operation_id, project_id, acquired_at) VALUES (?, ?, ?)',
    ).run(opId, projectId, new Date().toISOString());
    expect(() =>
      applyPlannedAggregate(db, agg.id, opId, {
        runId,
        projectId,
        backend: new SafeApplyBackend(),
        contentOptions: { privateDataDir: join(sandbox, 'private') },
      }),
    ).toThrow(/already held/);
    db.close();
  });
});
