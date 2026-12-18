/**
 * F6-3 resolution flow — git-availability and merge-outcome branch coverage.
 *
 * `createResolutionProposal` calls `gitMergeAvailable()` and
 * `mergeThreeWay()` without a dependency seam, so the git-unavailable guard
 * and the merge `unavailable` outcome cannot be driven through the real
 * `git` binary in a hosted test run. Both are REAL guards (git can genuinely
 * be absent; `git merge-file` can genuinely fail to spawn), so they are
 * covered here with a narrow, file-scoped stub of the merge primitives via
 * injected spawn. Everything else (classification, content store, identity
 * parsing, proposal assembly, history) uses the real implementations.
 *
 * The workspace originals are still never written.
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// `vi.hoisted` runs before the module graph is imported, so the mocks are
// available when `vi.mock`'s factory executes (vi.mock is itself hoisted).
const { spawnMock, gitAvailableMock } = vi.hoisted(() => ({
  spawnMock: vi.fn(),
  gitAvailableMock: vi.fn(),
}));

vi.mock('../../src/server/workspace/text-merge.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/server/workspace/text-merge.js')>();
  return {
    ...actual,
    // Only the availability probe is stubbed; classification stays real.
    gitMergeAvailable: (
      ...args: Parameters<typeof actual.gitMergeAvailable>
    ): ReturnType<typeof actual.gitMergeAvailable> => gitAvailableMock(...args),
    // mergeThreeWay runs the REAL algorithm but with an injected spawn so the
    // git merge-file result (clean / conflict / spawn-failure) is controlled.
    mergeThreeWay: (
      inputs: Parameters<typeof actual.mergeThreeWay>[0],
    ): ReturnType<typeof actual.mergeThreeWay> =>
      actual.mergeThreeWay(inputs, { spawn: spawnMock }),
  };
});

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
import {
  recordOperationIntent,
  recordOperationPaths,
} from '../../src/server/workspace/operations.js';
import { acquireReservation } from '../../src/server/workspace/reservations.js';
import { storeProposedContent } from '../../src/server/workspace/content-store.js';
import { createResolutionProposal } from '../../src/server/runs/resolution.js';
import type { WorkspaceError } from '../../src/server/workspace/errors.js';

let app: AppDatabase;
let sandboxRoot: string;
let workspaceRoot: string;
let projectId: number;
let cardId: number;
let DEPS: { now: () => Date; actor: string; privateDataDir: string };

function sha256Hex(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

function expectStatus(fn: () => unknown, statusCode: number, part?: string): void {
  try {
    fn();
    expect.unreachable('expected a throw');
  } catch (error) {
    expect((error as WorkspaceError).statusCode).toBe(statusCode);
    if (part !== undefined) {
      expect((error as Error).message).toContain(part);
    }
  }
}

function fileIdentity(
  content: string | Buffer,
  executable = false,
): { kind: 'file'; digest: string; size: number; executable: boolean } {
  return {
    kind: 'file',
    digest: sha256Hex(content),
    size: Buffer.byteLength(content),
    executable,
  };
}

function basePlan(): PlanRevisionInput {
  return {
    goal: 'feature',
    steps: [
      {
        kind: 'files',
        changes: [{ operation: 'create', path: 'src/feature.ts' }],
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

function privateDir(): string {
  return join(sandboxRoot, 'private');
}

function countRows(table: string): number {
  return app.statement<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n ?? 0;
}

/**
 * A patch-carrying proposal in `awaiting_acceptance` with a STORED base
 * preimage and a STORED proposed postimage, plus a live (drifted) file, so the
 * auto-merge path has all three sides available.
 */
function seedMergeable(options: { base: string; proposed: string; live: string }): {
  runId: number;
  proposalId: string;
  targetFile: string;
  stateVersion: number;
} {
  const relPath = 'src/x.ts';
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

  const targetFile = join(workspaceRoot, relPath);
  mkdirSync(join(targetFile, '..'), { recursive: true });

  const intent = recordOperationIntent(app, {
    kind: 'file_edit',
    runId: run.id,
    projectId,
    planRevisionId: revision.id,
  });
  recordOperationPaths(app, intent.id, [
    {
      relPath,
      beforeIdentity: fileIdentity(options.base),
      afterIdentity: fileIdentity(options.proposed),
    },
  ]);
  const proposal = submitRunProposal(app, run.id, {}, DEPS).proposal;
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

  // Store both postimage and preimage so the merge has proposed + base sides.
  storeProposedContent(app, options.proposed, { privateDataDir: privateDir() });
  storeProposedContent(app, options.base, { privateDataDir: privateDir() });
  // Live file = the drifted current side.
  writeFileSync(targetFile, options.live, 'utf8');

  return {
    runId: run.id,
    proposalId: proposal.id,
    targetFile,
    stateVersion: getRun(app, run.id)!.stateVersion,
  };
}

beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  sandboxRoot = realpathSync(mkdtempSync(join(tmpdir(), 'f6-3-merge-branch-')));
  workspaceRoot = join(sandboxRoot, 'workspace');
  mkdirSync(workspaceRoot, { recursive: true });
  mkdirSync(privateDir(), { recursive: true });
  DEPS = {
    now: (): Date => new Date('2026-12-07T12:00:00.000Z'),
    actor: 'owner',
    privateDataDir: privateDir(),
  };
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
  spawnMock.mockReset();
  gitAvailableMock.mockReset();
});

afterEach(() => {
  app.close();
  rmSync(sandboxRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const MERGE_SEED = {
  base: 'line1\nline2\nline3\n',
  proposed: 'line1\nline2\nline3 ADDED\n',
  live: 'line1 CHANGED\nline2\nline3\n',
};

describe('createResolutionProposal — git-availability guard (injected probe)', () => {
  it('refuses with the reported reason when the merge tool is unavailable', () => {
    const seed = seedMergeable(MERGE_SEED);
    gitAvailableMock.mockReturnValue({ available: false, reason: 'git not found on PATH' });
    expectStatus(
      () =>
        createResolutionProposal(
          app,
          {
            runId: seed.runId,
            sourceProposalId: seed.proposalId,
            actor: 'owner',
            expectedRunVersion: seed.stateVersion,
            resolutions: [{ relPath: 'src/x.ts', mode: 'merge' }],
          },
          DEPS,
        ),
      409,
      'git not found on PATH',
    );
    expect(countRows('f6_resolutions')).toBe(0);
  });

  it('refuses with the generic reason when git is unavailable without a reason', () => {
    const seed = seedMergeable(MERGE_SEED);
    // available:false with NO reason => the `git.reason ?? 'unknown'` fallback.
    gitAvailableMock.mockReturnValue({ available: false });
    expectStatus(
      () =>
        createResolutionProposal(
          app,
          {
            runId: seed.runId,
            sourceProposalId: seed.proposalId,
            actor: 'owner',
            expectedRunVersion: seed.stateVersion,
            resolutions: [{ relPath: 'src/x.ts', mode: 'merge' }],
          },
          DEPS,
        ),
      409,
      'unknown',
    );
    expect(countRows('f6_resolutions')).toBe(0);
  });
});

describe('createResolutionProposal — merge outcome branches (injected spawn)', () => {
  it('refuses with the spawn reason when the merge fails to start', () => {
    const seed = seedMergeable(MERGE_SEED);
    gitAvailableMock.mockReturnValue({ available: true, version: 'git version 2.45.0' });
    // error set => mergeThreeWay returns {outcome:'unavailable', reason: code}.
    spawnMock.mockReturnValue({
      status: null,
      stdout: Buffer.alloc(0),
      error: Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' }),
    });
    expectStatus(
      () =>
        createResolutionProposal(
          app,
          {
            runId: seed.runId,
            sourceProposalId: seed.proposalId,
            actor: 'owner',
            expectedRunVersion: seed.stateVersion,
            resolutions: [{ relPath: 'src/x.ts', mode: 'merge' }],
          },
          DEPS,
        ),
      409,
      'ENOENT',
    );
    expect(countRows('f6_resolutions')).toBe(0);
  });

  it('refuses when the merge run produces no exit status', () => {
    const seed = seedMergeable(MERGE_SEED);
    gitAvailableMock.mockReturnValue({ available: true, version: 'git version 2.45.0' });
    // status:null with NO error => the "did not run (no exit status)" reason.
    spawnMock.mockReturnValue({ status: null, stdout: Buffer.alloc(0) });
    expectStatus(
      () =>
        createResolutionProposal(
          app,
          {
            runId: seed.runId,
            sourceProposalId: seed.proposalId,
            actor: 'owner',
            expectedRunVersion: seed.stateVersion,
            resolutions: [{ relPath: 'src/x.ts', mode: 'merge' }],
          },
          DEPS,
        ),
      409,
      'did not run',
    );
    expect(countRows('f6_resolutions')).toBe(0);
  });

  it('accepts a clean three-way merge suggested by git and preserves the original', () => {
    const seed = seedMergeable(MERGE_SEED);
    gitAvailableMock.mockReturnValue({ available: true, version: 'git version 2.45.0' });
    // status:0 => clean merge; stdout carries the merged bytes.
    spawnMock.mockReturnValue({
      status: 0,
      stdout: Buffer.from('line1 CHANGED\nline2\nline3 ADDED\n', 'utf8'),
    });
    const result = createResolutionProposal(
      app,
      {
        runId: seed.runId,
        sourceProposalId: seed.proposalId,
        actor: 'owner',
        expectedRunVersion: seed.stateVersion,
        resolutions: [{ relPath: 'src/x.ts', mode: 'merge' }],
      },
      DEPS,
    );
    expect(result.kind).toBe('auto-merge');
    expect(result.paths[0]!.resolutionKind).toBe('auto-merge');
    expect(result.paths[0]!.digest).toBe(sha256Hex('line1 CHANGED\nline2\nline3 ADDED\n'));
    // ORIGINALS NEVER MODIFIED: the live file still holds the drifted bytes.
    expect(readFileSync(seed.targetFile, 'utf8')).toBe(MERGE_SEED.live);
  });
});
