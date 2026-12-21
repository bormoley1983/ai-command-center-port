/**
 * M0-07 — applied-byte and Git/non-Git assertions (F6 closeout).
 *
 * Separately recorded evidence (candidate evidence is not sufficient):
 * for a Git project and for a non-Git project, drive the production
 * apply-intent service on a patch-bearing, verified-reviewed proposal
 * and then the guarded apply engine, asserting:
 * - apply-intent is intent-only: target bytes and (for Git) the index
 *   and worktree are untouched;
 * - after apply, the target file holds EXACTLY the proposed bytes
 *   (digest + byte equality), and the operation/path journal records
 *   the applied digest;
 * - Git: an unrelated staged user modification survives apply and
 *   `git status` shows only the intended file changed;
 * - a drifted target is refused by apply-intent (typed 409), with the
 *   drifted bytes preserved and no acceptance decision / apply intent
 *   recorded;
 * - the production backend registry is still unavailable (ADR 0014):
 *   applyOperation without an injected backend refuses before any
 *   filesystem mutation.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import {
  createRun,
  freezePlanRevision,
  getRun,
  listDecisions,
  savePlanRevision,
  transitionRun,
} from '../../src/server/runs/store.js';
import type { PlanRevisionInput } from '../../src/server/runs/plan-schema.js';
import { submitRunProposal } from '../../src/server/commands/orchestration.js';
import { applyIntent, FILE_APPLY_OPERATION_KIND } from '../../src/server/runs/apply-intent.js';
import {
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

function git(args: string[]): string {
  return execFileSync('git', ['-C', workspaceRoot, ...args], { encoding: 'utf8' }).trim();
}

/** Raw (untrimmed) git output — byte-level comparisons. */
function gitBuffer(args: string[]): Buffer {
  return execFileSync('git', ['-C', workspaceRoot, ...args]);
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
  readonly id = 'm0-07-real-write-backend';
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
    chmodSync(abs, input.mode & 0o7777);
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

function seedPatchCarryingRun(options: { gitProject?: boolean } = {}): {
  runId: number;
  proposalDigest: string;
  targetFile: string;
  stateVersion: number;
} {
  const targetFile = join(workspaceRoot, 'src', 'x.ts');
  mkdirSync(join(workspaceRoot, 'src'), { recursive: true });
  writeFileSync(targetFile, BASE_CONTENT, 'utf8');
  if (options.gitProject) {
    git(['init', '-q']);
    git(['config', 'user.email', 'm0-07@example.invalid']);
    git(['config', 'user.name', 'M0-07 Fixture']);
    writeFileSync(join(workspaceRoot, 'other.txt'), 'unrelated staged user work\n', 'utf8');
    git(['add', '-A']);
    git(['commit', '-qm', 'initial']);
    // An unrelated staged user modification that apply must preserve.
    writeFileSync(join(workspaceRoot, 'other.txt'), 'unrelated staged user work v2\n', 'utf8');
    git(['add', 'other.txt']);
  }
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

function applyRecordedIntent(seed: ReturnType<typeof seedPatchCarryingRun>): string {
  const result = applyIntent(
    app,
    {
      runId: seed.runId,
      proposalDigest: seed.proposalDigest,
      expectedRunVersion: seed.stateVersion,
    },
    DEPS,
  );
  return result.operation.id;
}

beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  sandboxRoot = realpathSync(mkdtempSync(join(tmpdir(), 'm0-07-applied-bytes-')));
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

describe('M0-07 applied bytes — non-Git project', () => {
  it('applies exactly the proposed bytes after an intent-only recording', () => {
    expect(existsSync(join(workspaceRoot, '.git'))).toBe(false);
    const seed = seedPatchCarryingRun();
    const operationId = applyRecordedIntent(seed);
    expect(getRun(app, seed.runId)!.state).toBe('applying');
    expect(readFileSync(seed.targetFile, 'utf8')).toBe(BASE_CONTENT);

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
    const result = applyOperation(app, operationId, {
      backend: new RealWriteBackend(),
      contentOptions: { privateDataDir },
    });

    expect(result.status).toBe('completed');
    expect(readFileSync(seed.targetFile)).toEqual(Buffer.from(PROPOSED_CONTENT, 'utf8'));
    expect(sha256(readFileSync(seed.targetFile))).toBe(sha256(PROPOSED_CONTENT));
    expect(result.paths).toEqual([
      { relPath: REL_PATH, state: 'completed', appliedDigest: sha256(PROPOSED_CONTENT) },
    ]);
    expect(
      listOperations(app, { runId: seed.runId }).find((o) => o.id === operationId)!.status,
    ).toBe('completed');
  });

  it.each([{ gitProject: false }, { gitProject: true }])(
    'refuses a drifted target with a typed 409 and preserves bytes and history (gitProject=%s)',
    ({ gitProject }) => {
      const seed = seedPatchCarryingRun({ gitProject });
      const gitBefore = gitProject
        ? {
            head: git(['rev-parse', 'HEAD']),
            branch: git(['branch', '--show-current']),
            stagedBlob: gitBuffer(['show', ':other.txt']),
            worktree: readFileSync(join(workspaceRoot, 'other.txt')),
          }
        : null;
      writeFileSync(seed.targetFile, '// user edit after review\n', 'utf8');
      const eventsBefore = Number(
        app
          .statement<{ n: number }>('SELECT COUNT(*) AS n FROM events WHERE run_id = ?')
          .get(seed.runId)!.n,
      );
      try {
        applyIntent(
          app,
          {
            runId: seed.runId,
            proposalDigest: seed.proposalDigest,
            expectedRunVersion: seed.stateVersion,
          },
          DEPS,
        );
        expect.unreachable('expected a 409');
      } catch (error) {
        expect((error as WorkspaceError).statusCode).toBe(409);
      }
      expect(readFileSync(seed.targetFile, 'utf8')).toBe('// user edit after review\n');
      expect(getRun(app, seed.runId)!.state).toBe('awaiting_acceptance');
      expect(
        listOperations(app, { runId: seed.runId }).filter(
          (o) => o.kind === FILE_APPLY_OPERATION_KIND,
        ),
      ).toHaveLength(0);
      expect(listDecisions(app, seed.runId).filter((d) => d.kind === 'acceptance')).toHaveLength(0);
      expect(
        Number(
          app
            .statement<{ n: number }>('SELECT COUNT(*) AS n FROM events WHERE run_id = ?')
            .get(seed.runId)!.n,
        ),
      ).toBe(eventsBefore);
      if (gitBefore !== null) {
        expect(git(['rev-parse', 'HEAD'])).toBe(gitBefore.head);
        expect(git(['branch', '--show-current'])).toBe(gitBefore.branch);
        expect(gitBuffer(['show', ':other.txt'])).toEqual(gitBefore.stagedBlob);
        expect(readFileSync(join(workspaceRoot, 'other.txt'))).toEqual(gitBefore.worktree);
      }
    },
  );
});

describe('M0-07 applied bytes — Git project', () => {
  it('leaves index/worktree untouched on intent, then applies exact bytes preserving staged user work', () => {
    const seed = seedPatchCarryingRun({ gitProject: true });
    const statusBefore = git(['status', '--porcelain']);
    const stagedBefore = git(['diff', '--cached', '--name-only']);
    // Byte-level Git recheck: staged blob, worktree copy, HEAD and
    // branch must survive intent recording and apply unchanged.
    const gitBefore = {
      head: git(['rev-parse', 'HEAD']),
      branch: git(['branch', '--show-current']),
      stagedBlob: gitBuffer(['show', ':other.txt']),
      worktree: readFileSync(join(workspaceRoot, 'other.txt')),
    };
    expect(statusBefore).toBe('M  other.txt');
    expect(stagedBefore).toBe('other.txt');

    const operationId = applyRecordedIntent(seed);
    expect(git(['status', '--porcelain'])).toBe(statusBefore);
    expect(git(['diff', '--cached', '--name-only'])).toBe(stagedBefore);
    expect(git(['rev-parse', 'HEAD'])).toBe(gitBefore.head);
    expect(git(['branch', '--show-current'])).toBe(gitBefore.branch);
    expect(gitBuffer(['show', ':other.txt'])).toEqual(gitBefore.stagedBlob);
    expect(readFileSync(join(workspaceRoot, 'other.txt'))).toEqual(gitBefore.worktree);
    expect(readFileSync(seed.targetFile, 'utf8')).toBe(BASE_CONTENT);
    expect(relative(workspaceRoot, seed.targetFile).replace(/\\/g, '/')).toBe(REL_PATH);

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
    const result = applyOperation(app, operationId, {
      backend: new RealWriteBackend(),
      contentOptions: { privateDataDir },
    });
    expect(result.status).toBe('completed');
    expect(readFileSync(seed.targetFile)).toEqual(Buffer.from(PROPOSED_CONTENT, 'utf8'));

    // Only the intended file changed in the worktree; the staged
    // user modification is still staged and unstaged-dirty nowhere.
    expect(git(['status', '--porcelain'])).toBe('M  other.txt\n M src/x.ts');
    expect(git(['diff', '--cached', '--name-only'])).toBe('other.txt');
    expect(git(['rev-parse', 'HEAD'])).toBe(gitBefore.head);
    expect(git(['branch', '--show-current'])).toBe(gitBefore.branch);
    expect(gitBuffer(['show', ':other.txt'])).toEqual(gitBefore.stagedBlob);
    expect(readFileSync(join(workspaceRoot, 'other.txt'))).toEqual(gitBefore.worktree);
    expect(lstatSync(seed.targetFile).isFile()).toBe(true);
  });
});

describe('M0-07 production backend', () => {
  it('refuses applyOperation without an injected backend before any mutation', () => {
    const seed = seedPatchCarryingRun();
    const operationId = applyRecordedIntent(seed);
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
    try {
      applyOperation(app, operationId, { contentOptions: { privateDataDir } });
      expect.unreachable('expected a backend-unavailable refusal');
    } catch (error) {
      expect((error as WorkspaceError).statusCode).toBe(409);
      expect((error as Error).message).toContain('backend');
    }
    expect(readFileSync(seed.targetFile, 'utf8')).toBe(BASE_CONTENT);
  });
});
