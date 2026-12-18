/**
 * F4.5 immutable proposals + observed checks + reviews integration
 * tests.
 *
 * Covers (spec: "Proposed change: Immutable proposal ID, run/plan IDs,
 * ordered operation list, content digests and supported metadata for
 * base and proposal, linked check and review records, analysis result
 * when the patch is empty. Keep snapshots in private storage." +
 * "Review: ... Evidence comes from recorded execution and is linked by
 * ID."):
 * - CONTENT STORE: content-addressed private storage, round-trip,
 *   fail-closed without a private dir.
 * - PROPOSE-WRITE INTENDED AFTER IDENTITIES: create/edit content
 *   digest + mode preservation, delete absent, move source/destination
 *   identities; the proposed bytes live in private storage.
 * - ASSEMBLY: ordered operations from unconsumed intents, canonical
 *   base/proposal digests, frozen-plan requirement, empty patch
 *   requires an analysis result, consumption (no re-recording),
 *   snapshot-operation linkage.
 * - TRANSITIONS + CYCLE BUDGET: validated transitions, terminal
 *   states, the run-level review-cycle cap (two ordinary + two
 *   extended) with the typed pause refusal.
 * - CHECKS: linked to RECORDED executions (operation ids), run-scoped,
 *   independent of reviewer text.
 * - REVIEWS: bound to the proposal digest, findings severity + evidence
 *   reference, observed check ID membership enforced, same-model
 *   reviewers allowed.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { createRun, freezePlanRevision, savePlanRevision } from '../../src/server/runs/store.js';
import type { PlanRevisionInput } from '../../src/server/runs/plan-schema.js';
import { createPathGuard } from '../../src/server/workspace/path-guard.js';
import { proposeWriteTool, type ToolDispatchContext } from '../../src/server/workspace/tools.js';
import {
  storeProposedContent,
  readProposedContent,
  proposedContentDir,
} from '../../src/server/workspace/content-store.js';
import {
  markOperationCompleted,
  markOperationStarted,
  recordOperationIntent,
  recordOperationPaths,
  listOperationPaths,
} from '../../src/server/workspace/operations.js';
import {
  assembleProposal,
  getProposal,
  listProposalOperations,
  listProposals,
  recordCheck,
  listChecks,
  recordReview,
  listReviews,
  transitionProposal,
  runCycleCount,
  reviewLimitReached,
  REVIEW_CYCLE_LIMIT,
} from '../../src/server/proposals/store.js';
import type { WorkspaceError } from '../../src/server/workspace/errors.js';

let app: AppDatabase;
let sandboxRoot: string;
let workspaceRoot: string;
let privateDir: string;
let projectId: number;
let cardId: number;
let runId: number;

const DEPS = { now: (): Date => new Date('2026-12-07T12:00:00.000Z'), actor: 'owner' };

function sha256(content: string): string {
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

function seedWorkspace(): void {
  workspaceRoot = realpathSync(mkdtempSync(join(tmpdir(), 'acc-proposals-')));
  mkdirSync(join(workspaceRoot, 'src/util'), { recursive: true });
  mkdirSync(join(workspaceRoot, 'data'), { recursive: true });
  writeFileSync(join(workspaceRoot, 'src/main.txt'), 'main content');
  writeFileSync(join(workspaceRoot, 'src/util/helper.txt'), 'helper content');
  writeFileSync(join(workspaceRoot, 'data/records.csv'), 'a,b,c');
}

function basePlan(changes?: PlanRevisionInput['steps'][number]['changes']): PlanRevisionInput {
  return {
    goal: 'feature',
    steps: [
      {
        kind: 'files',
        changes: changes ?? [
          { operation: 'create', path: 'src/feature.ts' },
          { operation: 'edit', path: 'src/main.txt' },
        ],
        dependencies: [],
        checkResources: [],
        checkFiles: [],
        checks: '',
        reason: 'test',
      },
    ],
    roleAssignments: { coordinator: 'local', worker: 'local', reviewer: 'local' },
    readScope: ['src', 'data'],
    commands: [],
  };
}

function seedPlan(changes?: PlanRevisionInput['steps'][number]['changes']): number {
  const revision = savePlanRevision(app, { runId, plan: basePlan(changes) }, DEPS);
  freezePlanRevision(app, runId, revision.revision, DEPS);
  return revision.id;
}

function makeToolCtx(): ToolDispatchContext {
  return {
    app,
    root: workspaceRoot,
    guard: createPathGuard(workspaceRoot),
    runId,
    actor: 'worker',
    now: DEPS.now,
    privateDataDir: privateDir,
  };
}

beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  sandboxRoot = realpathSync(mkdtempSync(join(tmpdir(), 'acc-proposals-sandbox-')));
  privateDir = join(sandboxRoot, 'private');
  mkdirSync(privateDir, { recursive: true });
  seedWorkspace();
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
  runId = createRun(app, { cardId, projectId, goal: 'feature' }, DEPS).id;
});

afterEach(() => {
  app.close();
  rmSync(sandboxRoot, { recursive: true, force: true });
  rmSync(workspaceRoot, { recursive: true, force: true });
});

describe('content store (private storage)', () => {
  it('stores content content-addressed and reads it back', () => {
    const stored = storeProposedContent(app, 'proposed bytes', { privateDataDir: privateDir });
    expect(stored.digest).toBe(sha256('proposed bytes'));
    expect(stored.size).toBe('proposed bytes'.length);
    expect(stored.path.startsWith(proposedContentDir(app, { privateDataDir: privateDir }))).toBe(
      true,
    );
    expect(readProposedContent(stored).toString('utf8')).toBe('proposed bytes');
    // Identical content -> identical path (never rewritten).
    const again = storeProposedContent(app, 'proposed bytes', { privateDataDir: privateDir });
    expect(again.path).toBe(stored.path);
    expect(again.digest).toBe(stored.digest);
  });

  it('fails closed without a private directory', () => {
    // :memory: database + no override: proposals are never stored
    // anywhere else.
    expectStatus(() => storeProposedContent(app, 'x'), 409, 'private');
  });
});

describe('propose-write intended after identities', () => {
  it('create: records the content digest + default mode; bytes land in private storage', () => {
    seedPlan();
    const result = proposeWriteTool(makeToolCtx(), {
      role: 'worker',
      operation: 'create',
      relPath: 'src/feature.ts',
      content: 'new feature',
    });
    const paths = listOperationPaths(app, result.operation.id);
    expect(paths).toHaveLength(1);
    const after = JSON.parse(paths[0]!.afterIdentity ?? '{}') as {
      kind: string;
      digest: string;
      size: number;
      mode: number;
      executable: boolean;
    };
    expect(after.kind).toBe('file');
    expect(after.digest).toBe(sha256('new feature'));
    expect(after.size).toBe('new feature'.length);
    expect(after.mode).toBe(0o100644);
    expect(after.executable).toBe(false);
    // The bytes are in PRIVATE storage under the digest.
    expect(
      readProposedContent({ path: join(privateDir, 'proposal-content', after.digest) }).toString(
        'utf8',
      ),
    ).toBe('new feature');
    // The before identity is recorded too (the create target was absent).
    expect(JSON.parse(paths[0]!.beforeIdentity ?? '{}')).toEqual({ kind: 'absent' });
  });

  it('edit: preserves the source mode and digests the new content', () => {
    seedPlan();
    const before = proposeWriteTool(makeToolCtx(), {
      role: 'worker',
      operation: 'edit',
      relPath: 'src/main.txt',
      content: 'updated main',
    });
    const paths = listOperationPaths(app, before.operation.id);
    const after = JSON.parse(paths[0]!.afterIdentity ?? '{}') as { digest: string; mode: number };
    const base = JSON.parse(paths[0]!.beforeIdentity ?? '{}') as { digest: string; mode: number };
    expect(after.digest).toBe(sha256('updated main'));
    // The mode is preserved from the source (whatever the platform reports).
    expect(after.mode).toBe(base.mode);
  });

  it('base provenance: an edit whose base claim expires and whose base object is removed rejects registration (production path, round-6 P1)', () => {
    seedPlan();
    const proposed = proposeWriteTool(makeToolCtx(), {
      role: 'worker',
      operation: 'edit',
      relPath: 'src/main.txt',
      content: 'updated main',
    });
    // The production before-identity carries the provenance marker (the
    // base bytes were published to the content store; the verified review
    // reads them from there).
    const recorded = listOperationPaths(app, proposed.operation.id);
    const base = JSON.parse(recorded[0]!.beforeIdentity ?? '{}') as {
      digest: string;
      contentStore?: boolean;
    };
    expect(base.contentStore).toBe(true);

    // Hazard: the proposal's evidence is reconciled away, the base claim
    // expires, and cleanup removes the base object.
    app.statement('DELETE FROM operation_paths').run();
    const stale = new Date(Date.now() - 10 * 60_000).toISOString();
    app
      .statement(
        'UPDATE retention_content_claims SET created_at = ?, updated_at = ? WHERE digest = ?',
      )
      .run(stale, stale, base.digest);
    rmSync(join(privateDir, 'proposal-content', base.digest), { force: true });

    // Registration of the production base identity REJECTS the missing
    // evidence — the fence covers marked (store-referencing) identities;
    // a proposal whose required base evidence is missing can never commit.
    let error: unknown;
    try {
      recordOperationPaths(
        app,
        proposed.operation.id,
        [{ relPath: 'src/main.txt', beforeIdentity: base }],
        { privateDataDir: privateDir },
      );
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(Error);
    expect(String((error as Error).message)).toContain('missing');
    const count = app
      .statement('SELECT COUNT(*) AS c FROM operation_paths WHERE operation_id = ?')
      .get(proposed.operation.id) as { c: number };
    expect(Number(count.c)).toBe(0); // nothing committed
  });

  it('delete: records the absent postimage', () => {
    seedPlan([
      {
        operation: 'create',
        path: 'src/feature.ts',
      },
      { operation: 'delete', path: 'data/records.csv' },
    ]);
    const result = proposeWriteTool(makeToolCtx(), {
      role: 'worker',
      operation: 'delete',
      relPath: 'data/records.csv',
    });
    const paths = listOperationPaths(app, result.operation.id);
    expect(JSON.parse(paths[0]!.afterIdentity ?? '{}')).toEqual({ kind: 'absent' });
    expect((JSON.parse(paths[0]!.beforeIdentity ?? '{}') as { kind: string }).kind).toBe('file');
  });

  it('move: source absent + destination carries the source identity', () => {
    seedPlan([
      { operation: 'create', path: 'src/feature.ts' },
      { operation: 'move', path: 'src/util/helper.txt', destination: 'src/helper.txt' },
    ]);
    const result = proposeWriteTool(makeToolCtx(), {
      role: 'worker',
      operation: 'move',
      relPath: 'src/util/helper.txt',
      moveTo: 'src/helper.txt',
    });
    const paths = listOperationPaths(app, result.operation.id);
    expect(paths.map((path) => path.relPath)).toEqual(['src/util/helper.txt', 'src/helper.txt']);
    expect(JSON.parse(paths[0]!.afterIdentity ?? '{}')).toEqual({ kind: 'absent' });
    const destination = JSON.parse(paths[1]!.afterIdentity ?? '{}') as {
      kind: string;
      digest: string;
      moveTo: string;
    };
    expect(destination.kind).toBe('file');
    // The content does not change: the destination carries the SOURCE's
    // digest (computed within the write bound).
    expect(destination.digest).toBe(sha256('helper content'));
    expect(destination.moveTo).toBe('src/util/helper.txt');
  });

  it('fails closed when no private directory is available', () => {
    seedPlan();
    const ctx = makeToolCtx();
    delete (ctx as { privateDataDir?: string }).privateDataDir;
    expectStatus(
      () =>
        proposeWriteTool(ctx, {
          role: 'worker',
          operation: 'create',
          relPath: 'src/feature.ts',
          content: 'x',
        }),
      409,
      'private',
    );
  });
});

describe('assembleProposal', () => {
  it('aggregates unconsumed intents into an ordered immutable proposal', () => {
    seedPlan();
    proposeWriteTool(makeToolCtx(), {
      role: 'worker',
      operation: 'create',
      relPath: 'src/feature.ts',
      content: 'feature v1',
    });
    proposeWriteTool(makeToolCtx(), {
      role: 'worker',
      operation: 'edit',
      relPath: 'src/main.txt',
      content: 'main v2',
    });
    const proposal = assembleProposal(app, { runId }, DEPS);
    expect(proposal.status).toBe('proposed');
    expect(proposal.runId).toBe(runId);
    expect(proposal.projectId).toBe(projectId);
    expect(proposal.baseDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(proposal.proposalDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(proposal.baseDigest).not.toBe(proposal.proposalDigest);

    // Ordered operations: both intents, one row per path.
    const operations = listProposalOperations(app, proposal.id);
    expect(operations).toHaveLength(2);
    expect(operations.map((operation) => operation.relPath)).toEqual([
      'src/feature.ts',
      'src/main.txt',
    ]);
    expect(operations.map((operation) => operation.ordinal)).toEqual([1, 2]);
    // Base + proposed identities carried per operation.
    const create = operations[0]!;
    expect(JSON.parse(create.baseIdentity ?? '{}')).toEqual({ kind: 'absent' });
    expect((JSON.parse(create.proposedIdentity ?? '{}') as { digest: string }).digest).toBe(
      sha256('feature v1'),
    );
  });

  it('digests are sensitive to the proposed content', () => {
    seedPlan([
      { operation: 'create', path: 'src/a.ts' },
      { operation: 'create', path: 'src/b.ts' },
    ]);
    proposeWriteTool(makeToolCtx(), {
      role: 'worker',
      operation: 'create',
      relPath: 'src/a.ts',
      content: 'content A',
    });
    const first = assembleProposal(app, { runId }, DEPS);
    proposeWriteTool(makeToolCtx(), {
      role: 'worker',
      operation: 'create',
      relPath: 'src/b.ts',
      content: 'content B',
    });
    const second = assembleProposal(app, { runId }, DEPS);
    expect(second.proposalDigest).not.toBe(first.proposalDigest);
    expect(listProposals(app, { runId })).toHaveLength(2);
  });

  it('an empty patch REQUIRES an analysis result', () => {
    seedPlan();
    // No intents recorded: assembly without analysis is refused.
    expectStatus(
      () => assembleProposal(app, { runId }, DEPS),
      400,
      'empty patch requires an analysis result',
    );
    // With the analysis result: an analysis-only proposal is recorded.
    const proposal = assembleProposal(
      app,
      { runId, analysisResult: { summary: 'no file changes needed', outcome: 'analysis-only' } },
      DEPS,
    );
    expect(listProposalOperations(app, proposal.id)).toHaveLength(0);
    expect(JSON.parse(proposal.analysisResult ?? '{}')).toEqual({
      summary: 'no file changes needed',
      outcome: 'analysis-only',
    });
  });

  it('analysis-only proposals with DIFFERENT outcomes get DIFFERENT digests (F4 review #11)', () => {
    seedPlan();
    // Two distinct analysis-only outcomes in the SAME run: the old
    // proposal digest covered the file identities only, so both collapsed
    // onto one digest. The review binding now includes the canonical
    // analysis result + the proposal identity, so they differ.
    const first = assembleProposal(
      app,
      { runId, analysisResult: { outcome: 'analysis-only', summary: 'no changes needed' } },
      DEPS,
    );
    const second = assembleProposal(
      app,
      { runId, analysisResult: { outcome: 'analysis-only', summary: 'a different outcome' } },
      DEPS,
    );
    expect(second.proposalDigest).not.toBe(first.proposalDigest);
  });

  it('consumed operations are never re-recorded in another proposal', () => {
    seedPlan([
      { operation: 'create', path: 'src/a.ts' },
      { operation: 'create', path: 'src/b.ts' },
    ]);
    proposeWriteTool(makeToolCtx(), {
      role: 'worker',
      operation: 'create',
      relPath: 'src/a.ts',
      content: 'A',
    });
    const first = assembleProposal(app, { runId }, DEPS);
    expect(listProposalOperations(app, first.id)).toHaveLength(1);
    // A second assembly finds the intent CONSUMED -> empty patch ->
    // refuses without an analysis result.
    expectStatus(() => assembleProposal(app, { runId }, DEPS), 400, 'empty patch');
    // A NEW intent is picked up by the NEXT assembly (only the new one).
    proposeWriteTool(makeToolCtx(), {
      role: 'worker',
      operation: 'create',
      relPath: 'src/b.ts',
      content: 'B',
    });
    const second = assembleProposal(app, { runId }, DEPS);
    const operations = listProposalOperations(app, second.id);
    expect(operations).toHaveLength(1);
    expect(operations[0]!.relPath).toBe('src/b.ts');
  });

  it('requires an approved (frozen) plan revision', () => {
    // No plan at all.
    expectStatus(() => assembleProposal(app, { runId }, DEPS), 400, 'no approved (frozen) plan');
    // An UNFROZEN revision does not approve (explicit revision path).
    const unfrozen = savePlanRevision(app, { runId, plan: basePlan() }, DEPS);
    expectStatus(
      () => assembleProposal(app, { runId, planRevisionId: unfrozen.id }, DEPS),
      400,
      'not frozen',
    );
    // An explicit revision from ANOTHER run is refused.
    const otherRun = createRun(app, { cardId, projectId, goal: 'other' }, DEPS).id;
    const otherRevision = savePlanRevision(app, { runId: otherRun, plan: basePlan() }, DEPS);
    expectStatus(
      () => assembleProposal(app, { runId, planRevisionId: otherRevision.id }, DEPS),
      400,
      'does not belong',
    );
  });

  it('links a snapshot operation and refuses non-snapshot kinds', () => {
    seedPlan();
    proposeWriteTool(makeToolCtx(), {
      role: 'worker',
      operation: 'create',
      relPath: 'src/feature.ts',
      content: 'x',
    });
    const snapshotOp = recordOperationIntent(app, { kind: 'snapshot', runId, projectId }, DEPS);
    const proposal = assembleProposal(app, { runId, snapshotOperationId: snapshotOp.id }, DEPS);
    expect(proposal.snapshotOperationId).toBe(snapshotOp.id);

    // A file operation is not a snapshot operation.
    const fileOp = recordOperationIntent(app, { kind: 'file_create', runId, projectId }, DEPS);
    expectStatus(
      () => assembleProposal(app, { runId, snapshotOperationId: fileOp.id }, DEPS),
      400,
      'must reference a snapshot operation',
    );
  });

  it('refuses an unknown run', () => {
    expectStatus(() => assembleProposal(app, { runId: 999 }, DEPS), 404);
  });

  it('accepts an explicit frozen revision and works on the default clock', () => {
    const revisionId = seedPlan();
    proposeWriteTool(makeToolCtx(), {
      role: 'worker',
      operation: 'create',
      relPath: 'src/feature.ts',
      content: 'explicit revision',
    });
    // No deps at all: the wall clock is the default for created_at.
    const proposal = assembleProposal(app, { runId, planRevisionId: revisionId });
    expect(proposal.planRevisionId).toBe(revisionId);
    expect(new Date(proposal.createdAt).getTime()).not.toBeNaN();
  });

  it('refuses an unknown snapshot operation and digests legacy NULL identities', () => {
    const revisionId = seedPlan();
    expectStatus(
      () => assembleProposal(app, { runId, snapshotOperationId: 'no-such-snapshot' }, DEPS),
      400,
      'not found',
    );
    // A legacy/intent-only operation can carry NULL identity columns
    // (recorded before the after-identity extension existed). The
    // canonical digest treats a NULL identity as a null entry. The
    // invariant break is simulated at the DATA layer — the tool path
    // always records identities now. (F4 review #9: the operation is
    // bound to the proposal's revision so revision-consistent assembly
    // still collects it; the NULL PATH identities are what is digested.)
    const legacyOp = recordOperationIntent(
      app,
      { kind: 'file_create', runId, projectId, planRevisionId: revisionId },
      DEPS,
    );
    recordOperationPaths(app, legacyOp.id, [{ relPath: 'src/legacy.ts' }]);
    const legacy = assembleProposal(app, { runId }, DEPS);
    expect(listProposalOperations(app, legacy.id)).toHaveLength(1);
    expect(legacy.proposalDigest).toMatch(/^[0-9a-f]{64}$/);
  });

  it('does not mix intents authorized by a SUPERSEDED revision (F4 review #9)', () => {
    const rev1 = seedPlan([{ operation: 'create', path: 'src/a.ts' }]);
    // An intent authorized by revision 1...
    proposeWriteTool(makeToolCtx(), {
      role: 'worker',
      operation: 'create',
      relPath: 'src/a.ts',
      content: 'A',
    });
    // ...then a NEW approved (frozen) revision supersedes it.
    const rev2 = savePlanRevision(
      app,
      { runId, plan: basePlan([{ operation: 'create', path: 'src/b.ts' }]) },
      DEPS,
    );
    freezePlanRevision(app, runId, rev2.revision, DEPS);
    expect(rev2.id).not.toBe(rev1);
    // Assembly against the latest (rev2) EXCLUDES the rev1-authorized
    // intent — no revision mixing. Empty patch -> refuses without an
    // analysis result.
    expectStatus(() => assembleProposal(app, { runId }, DEPS), 400, 'empty patch');
  });

  it('refuses a snapshot operation from another run (F4 review #9)', () => {
    seedPlan();
    const otherRun = createRun(app, { cardId, projectId, goal: 'other' }, DEPS).id;
    const foreignSnapshot = recordOperationIntent(
      app,
      { kind: 'snapshot', runId: otherRun, projectId },
      DEPS,
    );
    expectStatus(
      () => assembleProposal(app, { runId, snapshotOperationId: foreignSnapshot.id }, DEPS),
      400,
      'belongs to run',
    );
  });

  it('filters the proposal list by status and returns all when unfiltered', () => {
    seedPlan([
      { operation: 'create', path: 'src/a.ts' },
      { operation: 'create', path: 'src/b.ts' },
    ]);
    proposeWriteTool(makeToolCtx(), {
      role: 'worker',
      operation: 'create',
      relPath: 'src/a.ts',
      content: 'A',
    });
    const first = assembleProposal(app, { runId }, DEPS);
    proposeWriteTool(makeToolCtx(), {
      role: 'worker',
      operation: 'create',
      relPath: 'src/b.ts',
      content: 'B',
    });
    const second = assembleProposal(app, { runId }, DEPS);
    transitionProposal(app, second.id, { to: 'under_review' }, DEPS);
    expect(listProposals(app, { runId, status: 'under_review' }).map((p) => p.id)).toEqual([
      second.id,
    ]);
    expect(listProposals(app, { runId, status: 'proposed' }).map((p) => p.id)).toEqual([first.id]);
    expect(listProposals(app, { runId })).toHaveLength(2);
    expect(listProposals(app, {})).toHaveLength(2);
  });
});

describe('transitions + review-cycle budget', () => {
  function seedOneProposal(): string {
    seedPlan([{ operation: 'create', path: 'src/feature.ts' }]);
    proposeWriteTool(makeToolCtx(), {
      role: 'worker',
      operation: 'create',
      relPath: 'src/feature.ts',
      content: 'x',
    });
    return assembleProposal(app, { runId }, DEPS).id;
  }

  it('walks the lifecycle with terminal states', () => {
    const id = seedOneProposal();
    const underReview = transitionProposal(app, id, { to: 'under_review' }, DEPS);
    expect(underReview.status).toBe('under_review');
    const changes = transitionProposal(app, id, { to: 'changes_requested' }, DEPS);
    expect(changes.status).toBe('changes_requested');
    expect(changes.cycleCount).toBe(1);
    expect(runCycleCount(app, runId)).toBe(1);
    // changes_requested exits only via superseded.
    expectStatus(
      () => transitionProposal(app, id, { to: 'under_review' }, DEPS),
      400,
      'cannot transition',
    );
    const superseded = transitionProposal(app, id, { to: 'superseded' }, DEPS);
    expect(superseded.status).toBe('superseded');
    // Terminal: no transitions out.
    expectStatus(() => transitionProposal(app, id, { to: 'under_review' }, DEPS), 400, 'terminal');
  });

  it('refuses illegal transitions (accepted is terminal; proposed cannot skip review to changes_requested)', () => {
    const id = seedOneProposal();
    const accepted = transitionProposal(app, id, { to: 'accepted' }, DEPS);
    expect(accepted.status).toBe('accepted');
    expectStatus(() => transitionProposal(app, id, { to: 'under_review' }, DEPS), 400, 'terminal');
    // proposed -> changes_requested is not a valid transition (the
    // review must happen first).
    const id2 = seedOneProposal();
    expectStatus(
      () => transitionProposal(app, id2, { to: 'changes_requested' }, DEPS),
      400,
      'cannot transition',
    );
  });

  it('enforces the run-level cycle cap (two ordinary + two extended)', () => {
    // Five create changes: four fix cycles fit, the fifth is refused.
    seedPlan([
      { operation: 'create', path: 'src/a.ts' },
      { operation: 'create', path: 'src/b.ts' },
      { operation: 'create', path: 'src/c.ts' },
      { operation: 'create', path: 'src/d.ts' },
      { operation: 'create', path: 'src/e.ts' },
    ]);
    const paths = ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts', 'src/e.ts'];
    for (let cycle = 0; cycle < REVIEW_CYCLE_LIMIT; cycle += 1) {
      proposeWriteTool(makeToolCtx(), {
        role: 'worker',
        operation: 'create',
        relPath: paths[cycle]!,
        content: `cycle ${String(cycle)}`,
      });
      const proposal = assembleProposal(app, { runId }, DEPS);
      transitionProposal(app, proposal.id, { to: 'under_review' }, DEPS);
      transitionProposal(app, proposal.id, { to: 'changes_requested' }, DEPS);
    }
    expect(runCycleCount(app, runId)).toBe(REVIEW_CYCLE_LIMIT);

    // The fifth changes_requested hits the cap: the typed pause refusal.
    proposeWriteTool(makeToolCtx(), {
      role: 'worker',
      operation: 'create',
      relPath: 'src/e.ts',
      content: 'cycle 4',
    });
    const fifth = assembleProposal(app, { runId }, DEPS);
    transitionProposal(app, fifth.id, { to: 'under_review' }, DEPS);
    expectStatus(
      () => transitionProposal(app, fifth.id, { to: 'changes_requested' }, DEPS),
      409,
      'review-cycle limit',
    );
    expect(reviewLimitReached(app, fifth.id)).toBe(true);
    // The pause options remain: reject or accept the unresolved outcome.
    const rejected = transitionProposal(app, fifth.id, { to: 'rejected' }, DEPS);
    expect(rejected.status).toBe('rejected');
  });

  it('refuses an unknown proposal', () => {
    expectStatus(() => transitionProposal(app, 'no-such-id', { to: 'under_review' }, DEPS), 404);
    expectStatus(() => getProposal(app, 'no-such-id'), 404);
  });

  it('transitions on the default clock (deps omitted)', () => {
    const id = seedOneProposal();
    // No deps: the wall clock defaults for the review timestamps.
    const underReview = transitionProposal(app, id, { to: 'under_review' });
    expect(underReview.status).toBe('under_review');
    const changes = transitionProposal(app, id, { to: 'changes_requested' });
    expect(changes.status).toBe('changes_requested');
    expect(changes.cycleCount).toBe(1);
  });
});

describe('observed checks (recorded execution, linked by ID)', () => {
  function seedProposal(): string {
    seedPlan();
    proposeWriteTool(makeToolCtx(), {
      role: 'worker',
      operation: 'create',
      relPath: 'src/feature.ts',
      content: 'x',
    });
    return assembleProposal(app, { runId }, DEPS).id;
  }

  it('records a check linked to a recorded execution', () => {
    const proposalId = seedProposal();
    // The recorded execution: a command operation (F4.4 gate shape).
    const commandOp = recordOperationIntent(app, { kind: 'command', runId, projectId }, DEPS);
    markOperationStarted(app, commandOp.id, { ownerEvidence: { kind: 'service_instance' } }, DEPS);
    // F4 review #10: the execution record must be COMPLETED before a
    // recorded_execution check can cite it as evidence.
    markOperationCompleted(app, commandOp.id, { output: { exitCode: 0 } }, DEPS);
    const check = recordCheck(
      app,
      {
        proposalId,
        checkKind: 'command_execution',
        operationId: commandOp.id,
        observedStatus: 'passed',
        observedDetail: { exitCode: 0, timedOut: false },
      },
      DEPS,
    );
    expect(check.operationId).toBe(commandOp.id);
    expect(check.source).toBe('recorded_execution');
    expect(JSON.parse(check.observedDetail ?? '{}')).toEqual({ exitCode: 0, timedOut: false });
    expect(listChecks(app, proposalId)).toHaveLength(1);
  });

  it("refuses checks referencing another run's execution or malformed input", () => {
    const proposalId = seedProposal();
    // Another run's operation.
    const otherRun = createRun(app, { cardId, projectId, goal: 'other' }, DEPS).id;
    const otherOp = recordOperationIntent(
      app,
      { kind: 'command', runId: otherRun, projectId },
      DEPS,
    );
    expectStatus(
      () =>
        recordCheck(
          app,
          {
            proposalId,
            checkKind: 'command_execution',
            operationId: otherOp.id,
            observedStatus: 'passed',
          },
          DEPS,
        ),
      409,
      'belongs to run',
    );
    // Unknown operation.
    expectStatus(
      () =>
        recordCheck(
          app,
          {
            proposalId,
            checkKind: 'command_execution',
            operationId: 'no-such-op',
            observedStatus: 'passed',
          },
          DEPS,
        ),
      404,
    );
    // Empty check kind / status.
    expectStatus(
      () => recordCheck(app, { proposalId, checkKind: '', observedStatus: 'passed' }, DEPS),
      400,
    );
    expectStatus(
      () => recordCheck(app, { proposalId, checkKind: 'test', observedStatus: '' }, DEPS),
      400,
    );
  });

  it('records a check on the default clock (deps omitted)', () => {
    const proposalId = seedProposal();
    // F4 review #10: a recorded_execution check cites a COMPLETED operation.
    const commandOp = recordOperationIntent(app, { kind: 'command', runId, projectId }, DEPS);
    markOperationStarted(app, commandOp.id, {}, DEPS);
    markOperationCompleted(app, commandOp.id, {}, DEPS);
    // No deps: the wall clock defaults for created_at.
    const check = recordCheck(app, {
      proposalId,
      checkKind: 'test',
      operationId: commandOp.id,
      observedStatus: 'passed',
    });
    expect(check.source).toBe('recorded_execution');
    expect(new Date(check.createdAt).getTime()).not.toBeNaN();
  });

  it('refuses recorded_execution without a COMPLETED execution record (F4 review #10)', () => {
    const proposalId = seedProposal();
    // No operation id: a recorded_execution check must cite the execution
    // it observed — a passing check is never persisted without evidence.
    expectStatus(
      () =>
        recordCheck(
          app,
          { proposalId, checkKind: 'command_execution', observedStatus: 'passed' },
          DEPS,
        ),
      400,
      'operation id',
    );
    // A STARTED (not yet completed) operation is not execution evidence.
    const startedOp = recordOperationIntent(app, { kind: 'command', runId, projectId }, DEPS);
    markOperationStarted(app, startedOp.id, {}, DEPS);
    expectStatus(
      () =>
        recordCheck(
          app,
          {
            proposalId,
            checkKind: 'command_execution',
            operationId: startedOp.id,
            observedStatus: 'passed',
          },
          DEPS,
        ),
      400,
      'COMPLETED',
    );
  });
});

describe('reviews (bound to the proposal digest)', () => {
  function seedProposalWithCheck(): { proposalId: string; checkId: number } {
    seedPlan();
    proposeWriteTool(makeToolCtx(), {
      role: 'worker',
      operation: 'create',
      relPath: 'src/feature.ts',
      content: 'x',
    });
    const proposalId = assembleProposal(app, { runId }, DEPS).id;
    // F4 review #10: the check cites a COMPLETED execution record.
    const commandOp = recordOperationIntent(app, { kind: 'command', runId, projectId }, DEPS);
    markOperationStarted(app, commandOp.id, {}, DEPS);
    markOperationCompleted(app, commandOp.id, {}, DEPS);
    const check = recordCheck(
      app,
      {
        proposalId,
        checkKind: 'command_execution',
        operationId: commandOp.id,
        observedStatus: 'passed',
      },
      DEPS,
    );
    return { proposalId, checkId: check.id };
  }

  it('records a review bound to the proposal digest with findings + check references', () => {
    const { proposalId, checkId } = seedProposalWithCheck();
    const proposal = getProposal(app, proposalId);
    const review = recordReview(
      app,
      {
        proposalId,
        reviewerModel: 'reviewer-model',
        reviewerInvocationId: 'invocation-1',
        outcome: 'changes_requested',
        findings: [
          { severity: 'warning', message: 'naming could improve', evidenceRef: 'check:1' },
        ],
        observedCheckIds: [checkId],
        limitations: { note: 'static review only' },
        suggestedCorrections: [{ path: 'src/feature.ts', suggestion: 'rename' }],
      },
      DEPS,
    );
    // Bound to the proposal's CURRENT digest.
    expect(review.proposalDigest).toBe(proposal.proposalDigest);
    expect(review.outcome).toBe('changes_requested');
    expect(JSON.parse(review.findings)).toEqual([
      { severity: 'warning', message: 'naming could improve', evidenceRef: 'check:1' },
    ]);
    expect(JSON.parse(review.observedCheckIds)).toEqual([checkId]);
    expect(listReviews(app, proposalId)).toHaveLength(1);
  });

  it('a separate reviewer can use the SAME model (multiple reviews allowed)', () => {
    const { proposalId, checkId } = seedProposalWithCheck();
    recordReview(
      app,
      {
        proposalId,
        reviewerModel: 'shared-model',
        outcome: 'changes_requested',
        findings: [{ severity: 'info', message: 'first' }],
        observedCheckIds: [checkId],
      },
      DEPS,
    );
    recordReview(
      app,
      {
        proposalId,
        reviewerModel: 'shared-model',
        outcome: 'approved',
        findings: [{ severity: 'info', message: 'second' }],
        observedCheckIds: [checkId],
      },
      DEPS,
    );
    expect(listReviews(app, proposalId)).toHaveLength(2);
  });

  it('enforces findings structure, outcome vocabulary and check membership', () => {
    const { proposalId, checkId } = seedProposalWithCheck();
    // Invalid outcome.
    expectStatus(
      () =>
        recordReview(
          app,
          {
            proposalId,
            reviewerModel: 'm',
            outcome: 'maybe' as never,
            findings: [{ severity: 'info', message: 'x' }],
            observedCheckIds: [],
          },
          DEPS,
        ),
      400,
      'outcome must be one of',
    );
    // Finding missing severity.
    expectStatus(
      () =>
        recordReview(
          app,
          {
            proposalId,
            reviewerModel: 'm',
            outcome: 'approved',
            findings: [{ message: 'no severity' } as never],
            observedCheckIds: [],
          },
          DEPS,
        ),
      400,
      'severity and message',
    );
    // A check ID that does not belong to the proposal: evidence is
    // linked by ID — reviewers never author check results.
    const otherRun = createRun(app, { cardId, projectId, goal: 'other' }, DEPS).id;
    void otherRun;
    expectStatus(
      () =>
        recordReview(
          app,
          {
            proposalId,
            reviewerModel: 'm',
            outcome: 'approved',
            findings: [{ severity: 'info', message: 'x' }],
            observedCheckIds: [checkId + 9999],
          },
          DEPS,
        ),
      400,
      'does not belong',
    );
    // Empty reviewer model.
    expectStatus(
      () =>
        recordReview(
          app,
          {
            proposalId,
            reviewerModel: '  ',
            outcome: 'approved',
            findings: [{ severity: 'info', message: 'x' }],
            observedCheckIds: [],
          },
          DEPS,
        ),
      400,
      'reviewer_model',
    );
  });

  it('records a CLEAN approval with an empty findings list (F4 review #12)', () => {
    const { proposalId } = seedProposalWithCheck();
    // An approved outcome with ZERO findings is a clean approval — the
    // old store rejected it (400 'non-empty array'); an empty findings
    // list is now valid (each finding PRESENT still needs severity +
    // message).
    const review = recordReview(
      app,
      {
        proposalId,
        reviewerModel: 'reviewer-model',
        outcome: 'approved',
        findings: [],
        observedCheckIds: [],
      },
      DEPS,
    );
    expect(review.outcome).toBe('approved');
    expect(JSON.parse(review.findings)).toEqual([]);
    expect(listReviews(app, proposalId)).toHaveLength(1);
  });

  it('requires observedCheckIds to be an array and records on the default clock', () => {
    const { proposalId } = seedProposalWithCheck();
    // Runtime guard: observedCheckIds must be an array.
    expectStatus(
      () =>
        recordReview(
          app,
          {
            proposalId,
            reviewerModel: 'm',
            outcome: 'approved',
            findings: [{ severity: 'info', message: 'x' }],
            observedCheckIds: 'nope' as never,
          },
          DEPS,
        ),
      400,
      'must be an array',
    );
    // No deps: the wall clock defaults for created_at.
    const review = recordReview(app, {
      proposalId,
      reviewerModel: 'm',
      outcome: 'approved',
      findings: [{ severity: 'info', message: 'x' }],
      observedCheckIds: [],
    });
    expect(review.outcome).toBe('approved');
    expect(new Date(review.createdAt).getTime()).not.toBeNaN();
  });
});
