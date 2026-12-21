/**
 * M0-10 — file-level restore / deletion drill (F6 closeout).
 *
 * No backup/restore route exists in src/server/routes (the
 * application has no production backup feature; adding one is a
 * maintainer decision, not this slice). This drill therefore runs
 * the operator procedure against the local SQLite data itself:
 *
 * 1. Drive the production apply-intent service and the guarded
 *    apply engine (same seed shape as M0-07) and capture the
 *    persisted journal evidence: the FILE_APPLY operation row,
 *    its operation_paths postimage, and the content-store bytes.
 * 2. Assert apply-intent recording alone leaves the content store
 *    untouched (no bytes are written into the store by intent).
 * 3. Corrupt the target file, then restore it from the journal
 *    postimage + content-store bytes (identity-verified) and
 *    assert exact byte equality.
 * 4. Delete the target file and restore it the same way.
 * 5. Tamper the content-store bytes and assert the restore
 *    refuses (digest mismatch) and leaves the target untouched.
 *
 * The restore step is a drill procedure, not a product route.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import {
  createRun,
  freezePlanRevision,
  getRun,
  savePlanRevision,
  transitionRun,
} from '../../src/server/runs/store.js';
import type { PlanRevisionInput } from '../../src/server/runs/plan-schema.js';
import { submitRunProposal } from '../../src/server/commands/orchestration.js';
import { applyIntent, FILE_APPLY_OPERATION_KIND } from '../../src/server/runs/apply-intent.js';
import {
  listOperationPaths,
  listOperations,
  recordApplyPlan,
  recordOperationIntent,
  recordOperationPaths,
} from '../../src/server/workspace/operations.js';
import {
  claimReviewerInvocation,
  completeReviewerInvocation,
  recordVerifiedReview,
} from '../../src/server/review/invocations.js';
import { acquireReservation } from '../../src/server/workspace/reservations.js';
import { applyOperation, assertMutationIdentity } from '../../src/server/workspace/apply.js';
import type {
  ApplyBackend,
  MutationBoundaryHooks,
  MutationIdentity,
} from '../../src/server/workspace/apply.js';
import { storeProposedContent } from '../../src/server/workspace/content-store.js';
import type { WorkspaceError } from '../../src/server/workspace/errors.js';

let app: AppDatabase;
let sandboxRoot: string;
let workspaceRoot: string;
let privateDataDir: string;
let projectId: number;
let cardId: number;

const DEPS = { now: (): Date => new Date('2026-12-07T12:00:00.000Z'), actor: 'owner' };
const BASE_CONTENT = '// original bytes\nexport const value = 1;\n';
const PROPOSED_CONTENT = '// proposed bytes\nexport const value = 2;\n';
const REL_PATH = 'src/x.ts';

function sha256(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

function fileIdentity(content: string): {
  kind: 'file';
  digest: string;
  size: number;
  executable: boolean;
} {
  return {
    kind: 'file',
    digest: sha256(content),
    size: Buffer.byteLength(content),
    executable: false,
  };
}

function basePlan(): PlanRevisionInput {
  return {
    goal: 'feature',
    steps: [
      {
        kind: 'files',
        changes: [{ operation: 'edit', path: REL_PATH }],
        dependencies: [],
        checkResources: [],
        checkFiles: [],
        checks: '',
        reason: 'test',
      },
    ],
    roleAssignments: { coordinator: 'local', worker: 'local', reviewer: 'local' },
    readScope: ['src'],
    commands: [],
  };
}

/** A real-writing identity-checking backend (test double, not production). */
class RealWriteBackend implements ApplyBackend {
  readonly id = 'm0-10-real-write-backend';
  writeFile(input: {
    rootDir: string;
    relPath: string;
    content: Buffer;
    mode: number;
    expectedIdentity: MutationIdentity | null;
    hooks: MutationBoundaryHooks;
  }): void {
    const abs = join(input.rootDir, input.relPath);
    assertMutationIdentity(input.expectedIdentity, abs);
    writeFileSync(abs, input.content);
  }
  removeFile(input: {
    rootDir: string;
    relPath: string;
    expectedIdentity: MutationIdentity;
    hooks: MutationBoundaryHooks;
  }): void {
    const abs = join(input.rootDir, input.relPath);
    assertMutationIdentity(input.expectedIdentity, abs);
    rmSync(abs);
  }
  moveFile(_input: {
    rootDir: string;
    fromRelPath: string;
    toRelPath: string;
    sourceIdentity: MutationIdentity;
    destIdentity: MutationIdentity | null;
    hooks: MutationBoundaryHooks;
  }): void {
    throw new Error('move not needed by this test');
  }
}
type Seed = {
  runId: number;
  proposalDigest: string;
  targetFile: string;
  stateVersion: number;
};

function seedPatchCarryingRun(): Seed {
  const targetFile = join(workspaceRoot, 'src', 'x.ts');
  mkdirSync(join(workspaceRoot, 'src'), { recursive: true });
  writeFileSync(targetFile, BASE_CONTENT, 'utf8');
  let run = createRun(app, { cardId, projectId, goal: 'feature' }, DEPS);
  run = transitionRun(
    app,
    run.id,
    { to: 'planning', expectedStateVersion: run.stateVersion },
    DEPS,
  );
  const revision = savePlanRevision(app, { runId: run.id, plan: basePlan() }, DEPS);
  freezePlanRevision(app, run.id, revision.revision, DEPS);
  run = transitionRun(
    app,
    run.id,
    { to: 'awaiting_plan_approval', expectedStateVersion: run.stateVersion },
    DEPS,
  );
  run = transitionRun(
    app,
    run.id,
    { to: 'executing', expectedStateVersion: run.stateVersion },
    DEPS,
  );
  const intent = recordOperationIntent(app, {
    kind: 'file_edit',
    runId: run.id,
    projectId,
    planRevisionId: revision.id,
  });
  recordOperationPaths(app, intent.id, [
    {
      relPath: REL_PATH,
      beforeIdentity: fileIdentity(BASE_CONTENT),
      afterIdentity: fileIdentity(PROPOSED_CONTENT),
    },
  ]);
  const proposal = submitRunProposal(app, run.id, {}, DEPS).proposal;
  const invocation = claimReviewerInvocation(
    app,
    {
      runId: run.id,
      proposalId: proposal.id,
      proposalDigest: proposal.proposalDigest,
      planRevisionId: proposal.planRevisionId,
      role: 'reviewer',
      routeAlias: 'fake-local',
      routeModel: 'fake-model',
      routeClassification: 'local',
      operatorConfirmedLocal: true,
      settingsRevision: 0,
      serviceInstance: 'test-instance',
    },
    DEPS,
  );
  completeReviewerInvocation(
    app,
    invocation.id,
    { result: JSON.stringify({ outcome: 'approved' }) },
    DEPS,
  );
  recordVerifiedReview(
    app,
    {
      proposalId: proposal.id,
      invocationId: invocation.id,
      outcome: 'approved',
      findings: [],
      observedCheckIds: [],
    },
    DEPS,
  );
  transitionRun(
    app,
    run.id,
    {
      to: 'awaiting_acceptance',
      expectedStateVersion: getRun(app, run.id)!.stateVersion,
      reason: 'review approved',
    },
    DEPS,
  );
  acquireReservation(app, { projectId, runId: run.id }, { now: DEPS.now });
  return {
    runId: run.id,
    proposalDigest: proposal.proposalDigest,
    targetFile,
    stateVersion: getRun(app, run.id)!.stateVersion,
  };
}

/** Snapshot of every file under a directory: relative path -> bytes. */
function snapshotTree(root: string): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  const walk = (dir: string, prefix: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        walk(join(dir, entry.name), rel);
      } else if (entry.isFile()) {
        out.set(rel, readFileSync(join(dir, entry.name)));
      }
    }
  };
  if (existsSync(root)) {
    walk(root, '');
  }
  return out;
}

/**
 * Drill restore: re-materialize the target from the journal's
 * recorded postimage digest + the content-store bytes, verifying
 * the digest before writing. Throws (leaving the target untouched)
 * when the stored bytes no longer match the journal.
 */
function restoreFromJournal(operationId: string): void {
  const paths = listOperationPaths(app, operationId);
  expect(paths).toHaveLength(1);
  const path = paths[0]!;
  const after = JSON.parse(path.afterIdentity!) as { kind: string; digest: string; size: number };
  // Content-addressed store: select the object by the journal
  // postimage digest, not by store size (other objects may exist).
  const stored = [...snapshotTree(privateDataDir).entries()].find(
    ([rel]) => rel.split('/').at(-1) === after.digest,
  )?.[1];
  if (stored === undefined) {
    throw new Error(`content-store object for journal postimage ${after.digest} is missing`);
  }
  if (sha256(stored) !== after.digest || stored.length !== after.size) {
    throw new Error(`content-store bytes do not match journal postimage ${after.digest}`);
  }
  const abs = join(workspaceRoot, path.relPath);
  mkdirSync(join(abs, '..'), { recursive: true });
  writeFileSync(abs, stored);
}

function appliedSeed(): { seed: Seed; operationId: string } {
  const seed = seedPatchCarryingRun();
  const beforeIntent = snapshotTree(privateDataDir);
  const result = applyIntent(
    app,
    {
      runId: seed.runId,
      proposalDigest: seed.proposalDigest,
      expectedRunVersion: seed.stateVersion,
    },
    DEPS,
  );
  const operationId = result.operation.id;
  // Intent recording is journal-only: the content store is untouched.
  expect(snapshotTree(privateDataDir)).toEqual(beforeIntent);
  expect(getRun(app, seed.runId)!.state).toBe('applying');
  storeProposedContent(app, PROPOSED_CONTENT, { privateDataDir });
  recordApplyPlan(app, operationId, [
    {
      relPath: REL_PATH,
      operationType: 'edit',
      orderIndex: 0,
      expectedPostimageDigest: sha256(PROPOSED_CONTENT),
      expectedMode: 0o100644,
    },
  ]);
  const applied = applyOperation(app, operationId, {
    backend: new RealWriteBackend(),
    contentOptions: { privateDataDir },
  });
  expect(applied.status).toBe('completed');
  expect(readFileSync(seed.targetFile)).toEqual(Buffer.from(PROPOSED_CONTENT, 'utf8'));
  expect(listOperations(app, { runId: seed.runId }).find((o) => o.id === operationId)!.status).toBe(
    'completed',
  );
  expect(
    listOperations(app, { runId: seed.runId }).filter((o) => o.kind === FILE_APPLY_OPERATION_KIND),
  ).toHaveLength(1);
  return { seed, operationId };
}

beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  sandboxRoot = realpathSync(mkdtempSync(join(tmpdir(), 'm0-10-restore-drill-')));
  workspaceRoot = join(sandboxRoot, 'workspace');
  privateDataDir = join(sandboxRoot, 'private');
  mkdirSync(workspaceRoot, { recursive: true });
  mkdirSync(privateDataDir, { recursive: true });
  projectId = Number(
    app
      .statement(
        "INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES ('fixture', ?, 0, '2026-12-06T00:00:00.000Z', 1)",
      )
      .run(workspaceRoot).lastInsertRowid,
  );
  cardId = Number(
    app
      .statement(
        "INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (?, 'default', 'feature', '', 'open', 1, '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')",
      )
      .run(projectId).lastInsertRowid,
  );
});

afterEach(() => {
  app.close();
  rmSync(sandboxRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

describe('M0-10 restore drill', () => {
  it('restores exact applied bytes after the target is corrupted', () => {
    const { seed, operationId } = appliedSeed();
    writeFileSync(seed.targetFile, '// corrupted after apply\n', 'utf8');
    restoreFromJournal(operationId);
    expect(readFileSync(seed.targetFile)).toEqual(Buffer.from(PROPOSED_CONTENT, 'utf8'));
    expect(sha256(readFileSync(seed.targetFile))).toBe(sha256(PROPOSED_CONTENT));
  });

  it('restores the file after it is deleted', () => {
    const { seed, operationId } = appliedSeed();
    rmSync(seed.targetFile);
    expect(existsSync(seed.targetFile)).toBe(false);
    restoreFromJournal(operationId);
    expect(readFileSync(seed.targetFile)).toEqual(Buffer.from(PROPOSED_CONTENT, 'utf8'));
  });

  it('refuses to restore from tampered content-store bytes and leaves the target untouched', () => {
    const { seed, operationId } = appliedSeed();
    const relPath = [...snapshotTree(privateDataDir).keys()].find(
      (rel) => rel.split('/').at(-1) === sha256(PROPOSED_CONTENT),
    );
    expect(relPath).toBeDefined();
    writeFileSync(join(privateDataDir, relPath!), '// tampered\n', 'utf8');
    writeFileSync(seed.targetFile, '// sentinel\n', 'utf8');
    try {
      restoreFromJournal(operationId);
      expect.unreachable('expected a digest-mismatch refusal');
    } catch (error) {
      expect((error as Error).message).toContain('do not match journal postimage');
      expect((error as WorkspaceError).statusCode).toBeUndefined();
    }
    expect(readFileSync(seed.targetFile, 'utf8')).toBe('// sentinel\n');
  });
});
