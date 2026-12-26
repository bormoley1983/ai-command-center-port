import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
  applyAggregateViaF6,
} from '../../../src/server/integration/index.js';
import type {
  ApplyBackend,
  MutationBoundaryHooks,
  MutationIdentity,
} from '../../../src/server/workspace/apply.js';

class FsBackend implements ApplyBackend {
  readonly id = 'test-fs-backend';
  writeFile(input: {
    rootDir: string;
    relPath: string;
    content: Buffer;
    mode: number;
    expectedIdentity: MutationIdentity | null;
    hooks: MutationBoundaryHooks;
  }): void {
    input.hooks.beforeMutation?.({
      relPath: input.relPath,
      fromRelPath: undefined,
      toRelPath: undefined,
    } as never);
    writeFileSync(join(input.rootDir, input.relPath), input.content);
    input.hooks.afterMutation?.({
      relPath: input.relPath,
      fromRelPath: undefined,
      toRelPath: undefined,
    } as never);
  }
  removeFile(input: { rootDir: string; relPath: string; hooks: MutationBoundaryHooks }): void {
    rmSync(join(input.rootDir, input.relPath), { force: true });
    void input;
  }
  moveFile(): void {
    throw new Error('not used');
  }
}

describe('attempt-17: F6 bridge applies an accepted aggregate through applyOperation', () => {
  it('edits the workspace file and journals the operation completed', () => {
    const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'm15-f6-')));
    const workspaceRoot = join(sandbox, 'workspace');
    mkdirSync(workspaceRoot, { recursive: true });
    writeFileSync(join(workspaceRoot, 'a.txt'), 'alpha\nbeta\ngamma\n');
    const db: any = openDatabase({ path: ':memory:' });
    runMigrations(db, allMigrations);
    db.statement(
      `INSERT OR IGNORE INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'm1-5', 'C:\\proj', 0, '2026-01-01')`,
    ).run();
    db.exec('PRAGMA foreign_keys = OFF');
    db.statement(
      `INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES ('m15', ?, 0, '2026-01-01', 1)`,
    ).run(workspaceRoot);
    const projectId = Number((db.statement('SELECT last_insert_rowid() AS id').get() as any).id);
    const cardId = Number(
      db
        .statement(
          `INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (?, 'default', 'a17', '', 'open', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
        )
        .run(projectId).lastInsertRowid,
    );
    const runId = Number(
      db
        .statement(
          `INSERT INTO runs (card_id, project_id, goal, state, created_at, updated_at) VALUES (?, ?, 'a17', 'active', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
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
    registerDispatchReceipt(db, {
      dispatchId: 'd1',
      aggregateId: agg.id,
      namespace: 'verification',
      key: 'iv',
      digest: agg.digest,
      actor: 'worker-1',
      payloadHash: hash({
        executionId: 'e',
        verifiedBy: 'worker-1',
        checks: vChecks,
        digest: agg.digest,
      }),
    });
    recordEvidenceFromDispatch(db, agg.id, {
      namespace: 'verification',
      dispatchId: 'd1',
      verifiedBy: 'worker-1',
      executionId: 'e',
      checks: vChecks,
      intentKey: 'iv',
    });
    registerDispatchReceipt(db, {
      dispatchId: 'd2',
      aggregateId: agg.id,
      namespace: 'review',
      key: 'ir',
      digest: agg.digest,
      actor: 'rev-1',
      payloadHash: hash({
        reviewId: 'r1',
        reviewer: 'rev-1',
        outcome: 'approved',
        findings: [],
        digest: agg.digest,
      }),
    });
    recordEvidenceFromDispatch(db, agg.id, {
      namespace: 'review',
      dispatchId: 'd2',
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
    const opId = applyAggregateViaF6(db, agg.id, {
      runId,
      projectId,
      backend: new FsBackend(),
      contentOptions: { privateDataDir: join(sandbox, 'private') },
    });
    expect(readFileSync(join(workspaceRoot, 'a.txt'), 'utf8')).toBe('ALPHA\nbeta\ngamma\n');
    const row = db.statement('SELECT status FROM operations WHERE id = ?').get(opId) as any;
    expect(row.status).toBe('completed');
    db.close();
  });
});
