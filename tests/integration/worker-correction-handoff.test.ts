/**
 * F5 remediation slice 2 (finding 1, P1) — the worker correction
 * handoff (integration tests, service level).
 *
 * Spec (technical specification): "On actionable findings, send the
 * full findings and relevant diff to the worker through the permitted
 * provider route, constrain fixes to the approved scope and review the
 * next proposal." Plan F5-2: "Create a new immutable proposal and a
 * new reviewer invocation for each revision."
 *
 * Covers:
 * - the ALLOWED route: the handoff delivers the FULL findings +
 *   limitations + suggested corrections + the bounded revision-scoped
 *   diff + the approved (frozen) plan + the current-proposal binding
 *   through the WORKER provider role (the permitted route) — and the
 *   worker's validated correction response submits the FRESH IMMUTABLE
 *   proposal (run -> reviewing);
 * - the SEPARATE review of that revision: a new reviewer invocation
 *   bound to the NEW proposal digest (the existing verified path);
 * - DENIED routes: local-only policy denial, unconfigured provider,
 *   capability denial — each fail closed BEFORE (or recorded at) the
 *   claim with NO proposal and the run unchanged;
 * - NO DUPLICATE handoffs: the single-active barrier (a second
 *   dispatch while one is active conflicts); the durable barrier
 *   survives a restart (the claimed row persists; reconcile never
 *   auto-redispach; recovery is the explicit cancellation);
 * - CANCELLATION: a run cancelled during the handoff terminalizes the
 *   handoff; the late worker response is NEVER applied (no proposal);
 * - STALE completion: a competing proposal during the call blocks the
 *   stale completion (the bound candidate is no longer current);
 * - an INVALID worker response is a recorded failure — never a
 *   proposal, never a finding.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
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
import { listProposals, transitionProposal } from '../../src/server/proposals/store.js';
import {
  recordOperationIntent,
  recordOperationPaths,
} from '../../src/server/workspace/operations.js';
import {
  claimReviewerInvocation,
  completeReviewerInvocation,
  recordVerifiedReview,
} from '../../src/server/review/invocations.js';
import { dispatchReviewerReview } from '../../src/server/review/dispatch.js';
import { getFixCycleContext } from '../../src/server/review/cycle-decisions.js';
import {
  abortActiveWorkerHandoffController,
  cancelActiveWorkerHandoff,
  claimWorkerHandoff,
  completeWorkerHandoff,
  dispatchWorkerCorrection,
  failWorkerHandoff,
  getActiveWorkerHandoff,
  getWorkerHandoff,
  listWorkerHandoffs,
  reconcileWorkerHandoffsOnStartup,
  requestActiveWorkerHandoffCancellation,
  type WorkerHandoffResult,
} from '../../src/server/worker/correction-handoff.js';
import { WORKER_CORRECTION_SCHEMA_VERSION } from '../../src/server/worker/correction-response.js';
import { saveProviderSettings } from '../../src/server/provider/settings.js';
import { startLitellmFake, type LitellmFake } from '../../src/server/provider/fake.js';
import { LITELLM_KEY_ENV_NAME } from '../../src/server/provider/settings.js';
import { readEvents } from '../../src/server/board/events.js';
import type { ProviderError } from '../../src/server/provider/errors.js';

let app: AppDatabase;
let sandboxRoot: string;
let projectId: number;
let cardId: number;
let runId: number;
const liveFakes: LitellmFake[] = [];

// MONOTONIC test clock: every `now()` advances 1s, so proposal/event
// timestamps are strictly increasing. (A FIXED clock makes `created_at`
// ties, and `listProposals`' (created_at, id) UUID tiebreak is then
// arbitrary — the fix-cycle context / dispatch candidate selection
// would be non-deterministic. Production uses real clocks, where
// created_at is monotonic.)
let clockMs = Date.parse('2026-12-16T18:00:00.000Z');
const DEPS = {
  now: (): Date => new Date((clockMs += 1000)),
  actor: 'owner',
};
const HANDOFF_DEPS = {
  actor: 'owner',
  now: DEPS.now,
  serviceInstance: 'test-instance',
  // The in-memory test database has no persistent private directory —
  // the corrected-content recording isolates the sandbox (the production
  // derivation is exercised by the file-database suites elsewhere).
  privateDataDir: join(tmpdir(), 'acc-worker-handoff-private'),
};

function basePlan(): PlanRevisionInput {
  return {
    goal: 'feature',
    steps: [
      {
        kind: 'files',
        changes: [{ operation: 'create', path: 'src/x.ts' }],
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

async function makeFake(responseText: string, latencyMs?: number): Promise<LitellmFake> {
  const fake = await startLitellmFake(
    latencyMs === undefined ? { responseText } : { responseText, latencyMs },
  );
  liveFakes.push(fake);
  return fake;
}

let settingsRevision = 0;
function saveLocalSettings(endpoint: string): void {
  saveProviderSettings(
    app,
    {
      endpoint,
      defaultModel: 'fake-local',
      models: [
        {
          alias: 'fake-local',
          classification: 'local',
          operatorConfirmedLocal: true,
        },
      ],
      roleOverrides: {},
      reviewerAlternatives: [],
    },
    settingsRevision,
    DEPS,
  );
  settingsRevision += 1;
}

/**
 * A run in `executing` whose CURRENT proposal CARRIES a VERIFIED
 * changes_requested review — the fix-cycle window (the dispatch's
 * below-cap changes_requested outcome, built through the same
 * production store chain). `carryPatch` adds a real file-operation
 * intent targeting a real workspace file (the scoped-diff fixture).
 */
function seedFixCycleRun(
  carryPatch: boolean,
  plan: PlanRevisionInput = basePlan(),
  carryPatchBaseIdentity?: unknown,
  createTargetFile = false,
): {
  proposalId: string;
  proposalDigest: string;
  targetFile?: string;
  targetOriginal?: string;
} {
  let run = createRun(app, { cardId, projectId, goal: 'feature' }, DEPS);
  run = transitionRun(
    app,
    run.id,
    { to: 'planning', expectedStateVersion: run.stateVersion },
    DEPS,
  );
  const revision = savePlanRevision(app, { runId: run.id, plan }, DEPS);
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
  let targetFile: string | undefined;
  let targetOriginal: string | undefined;
  if (carryPatch) {
    const intent = recordOperationIntent(app, {
      kind: 'file_create',
      runId: run.id,
      projectId,
      planRevisionId: revision.id,
    });
    recordOperationPaths(app, intent.id, [
      {
        relPath: 'src/x.ts',
        ...(carryPatchBaseIdentity === undefined ? {} : { beforeIdentity: carryPatchBaseIdentity }),
      },
    ]);
    // The workspace directory the guard realpaths (the project root). The
    // target FILE is created only when the test needs an existing target
    // (edit/delete) — a create correction requires the target ABSENT (the
    // round-3 target conditions: a create at an existing target is refused).
    mkdirSync(join(sandboxRoot, 'workspace', 'src'), { recursive: true });
    if (createTargetFile) {
      targetFile = join(sandboxRoot, 'workspace', 'src', 'x.ts');
      targetOriginal = '// original bytes\nexport const value = 1;\n';
      writeFileSync(targetFile, targetOriginal, 'utf8');
    }
  }
  const proposal = submitRunProposal(
    app,
    run.id,
    carryPatch ? {} : { analysisResult: { summary: 'analysis' } },
    DEPS,
  ).proposal;
  runId = run.id;
  // The VERIFIED changes_requested review (the production store chain:
  // claim -> complete -> record).
  transitionProposal(app, proposal.id, { to: 'under_review' }, DEPS);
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
    { result: JSON.stringify({ outcome: 'changes_requested' }) },
    DEPS,
  );
  recordVerifiedReview(
    app,
    {
      proposalId: proposal.id,
      invocationId: invocation.id,
      outcome: 'changes_requested',
      findings: [{ severity: 'warning', message: 'naming could mislead', evidenceRef: 'check 1' }],
      observedCheckIds: [],
      limitations: 'integration checks were not run',
      suggestedCorrections: 'rename the export and add a guard clause',
    },
    DEPS,
  );
  transitionProposal(app, proposal.id, { to: 'changes_requested' }, DEPS);
  // The run back to `executing` — the fix-cycle edge ("actionable
  // findings go back to the worker"), exactly the dispatch's outcome.
  const reviewing = getRun(app, run.id)!;
  transitionRun(
    app,
    run.id,
    { to: 'executing', expectedStateVersion: reviewing.stateVersion, reason: 'fix cycle' },
    DEPS,
  );
  return {
    proposalId: proposal.id,
    proposalDigest: proposal.proposalDigest,
    targetFile,
    targetOriginal,
  };
}

function correctionResponse(
  summary = 'correction applied',
  operations?: Array<{
    kind: 'file_create' | 'file_edit' | 'file_delete';
    relPath: string;
    content?: string;
  }>,
): string {
  return JSON.stringify({
    schemaVersion: WORKER_CORRECTION_SCHEMA_VERSION,
    analysisResult: { summary, corrections: ['renamed the export', 'added the guard clause'] },
    limitations: 'none',
    ...(operations === undefined ? {} : { operations }),
  });
}

async function expectStatusAsync(
  fn: () => Promise<unknown>,
  statusCode: number,
  part?: string,
): Promise<void> {
  try {
    await fn();
    expect.unreachable('expected a throw');
  } catch (error) {
    expect((error as ProviderError).statusCode).toBe(statusCode);
    if (part !== undefined) {
      expect((error as Error).message).toContain(part);
    }
  }
}

/** The handoff's role-call request (the completion carrying the context). */
function workerCallRequest(fake: LitellmFake): { content: string } | undefined {
  for (const record of fake.requests()) {
    const body = record.body as
      { model?: string; messages?: Array<{ role: string; content: string }> } | undefined;
    if (
      body?.model === 'fake-local' &&
      Array.isArray(body.messages) &&
      body.messages.length === 2 &&
      body.messages[1]?.role === 'user'
    ) {
      return { content: body.messages[1].content };
    }
  }
  return undefined;
}

beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  settingsRevision = 0;
  sandboxRoot = realpathSync(mkdtempSync(join(tmpdir(), 'acc-worker-handoff-')));
  projectId = Number(
    app
      .statement(
        "INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES ('fixture', ?, 0, '2026-12-06T00:00:00.000Z', 1)",
      )
      .run(join(sandboxRoot, 'workspace')).lastInsertRowid,
  );
  cardId = Number(
    app
      .statement(
        "INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (?, 'default', 'feature', '', 'open', 1, '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')",
      )
      .run(projectId).lastInsertRowid,
  );
});

afterEach(async () => {
  for (const fake of liveFakes.splice(0)) {
    await fake.close();
  }
  app.close();
  rmSync(sandboxRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  delete process.env[LITELLM_KEY_ENV_NAME];
});

describe('the allowed route — delivery through the worker provider route', () => {
  it('delivers the full findings + scoped diff + approved-plan binding and submits the fresh immutable proposal', async () => {
    const candidate = seedFixCycleRun(true);
    // P1-1 (round 1): a PATCH-BEARING candidate's correction carries the
    // corrected operations — a prose-only response would drop the patch.
    const correctedContent = '// corrected bytes\nexport const value = 42;\n';
    const fake = await makeFake(
      correctionResponse('the correction summary', [
        // P1-A (round 2): the correction matches the APPROVED change of the
        // current frozen plan (create src/x.ts) — the established operation
        // authorization (operation *** path).
        { kind: 'file_create', relPath: 'src/x.ts', content: correctedContent },
      ]),
    );
    saveLocalSettings(fake.url);

    const result = await dispatchWorkerCorrection(app, runId, {}, HANDOFF_DEPS);

    // The handoff completed and submitted the fresh revision.
    expect(result.status).toBe('completed');
    expect(result.applied).toBe(true);
    expect(result.handoff.status).toBe('completed');
    expect(result.handoff.role).toBe('worker');
    expect(result.handoff.routeAlias).toBe('fake-local');
    expect(result.resultProposal?.id).not.toBe(candidate.proposalId);
    expect(result.resultProposal?.digest).not.toBe(candidate.proposalDigest);

    // The fresh proposal is immutable history: the ORIGINAL is kept and
    // the new one carries the worker's validated correction response.
    // (Order-independent: listProposals sorts by (created_at, id) — the
    // fixed test clock makes the id tiebreak arbitrary, so bind by ID.)
    const proposals = listProposals(app, { runId });
    expect(proposals).toHaveLength(2);
    expect(proposals.some((p) => p.id === candidate.proposalId)).toBe(true);
    const fresh = proposals.find((p) => p.id === result.resultProposal?.id);
    expect(fresh).toBeDefined();
    expect(JSON.parse(fresh?.analysisResult ?? 'null')).toMatchObject({
      summary: 'the correction summary',
      corrections: ['renamed the export', 'added the guard clause'],
    });
    // P1-1 (round 1): the fresh proposal carries the CORRECTED PATCH —
    // the corrected immutable content (the content store digest), bound
    // to the handoff; the workspace bytes stay UNTOUCHED.
    const { createHash } = await import('node:crypto');
    const { listProposalOperations } = await import('../../src/server/proposals/store.js');
    const freshOperations = listProposalOperations(app, result.resultProposal?.id ?? '');
    expect(freshOperations.length).toBeGreaterThan(0);
    const correctedRow = freshOperations.find((operation) => operation.relPath === 'src/x.ts');
    expect(correctedRow).toBeDefined();
    // The corrected immutable content (the content store digest) — the
    // identities are stored as JSON text.
    expect(JSON.parse(correctedRow?.proposedIdentity ?? 'null')).toMatchObject({
      kind: 'file',
      digest: createHash('sha256').update(correctedContent).digest('hex'),
    });
    // The run moved to reviewing (the proposal-submission edge) — the
    // next loop step is the separate review of this revision.
    expect(getRun(app, runId)?.state).toBe('reviewing');
    expect(getFixCycleContext(app, runId)).toBeUndefined();

    // DELIVERY: the worker role call carried the FULL findings +
    // limitations + suggested corrections, the revision-scoped diff
    // entry (the bound proposal's own path), the approved frozen plan
    // and the current-proposal binding — through the worker route.
    const request = workerCallRequest(fake);
    expect(request).toBeDefined();
    const context = JSON.parse(request!.content) as Record<string, unknown>;
    expect(context.binding).toMatchObject({
      proposalId: candidate.proposalId,
      proposalDigest: candidate.proposalDigest,
    });
    expect(JSON.stringify(context.findings)).toContain('naming could mislead');
    expect(JSON.stringify(context.findings)).toContain('integration checks were not run');
    expect(JSON.stringify(context.findings)).toContain('rename the export and add a guard clause');
    expect(JSON.stringify(context.scopedDiff)).toContain('src/x.ts');
    expect(JSON.stringify(context.approvedPlan)).toContain('feature');
    expect(JSON.stringify(context)).toContain('approved scope');

    // The events record the handoff chain.
    const events = readEvents(app, { runId }).events;
    expect(events.some((event) => event.type === 'worker.handoff.dispatched')).toBe(true);
    expect(events.some((event) => event.type === 'worker.handoff.completed')).toBe(true);

    // The target workspace bytes are UNCHANGED — the handoff delivers
    // evidence + the correction record; it never writes the workspace
    // (guarded application is F6-owned).
    if (candidate.targetFile !== undefined) {
      const { readFileSync } = await import('node:fs');
      expect(readFileSync(candidate.targetFile, 'utf8')).toBe(candidate.targetOriginal);
    }
  });

  it('the next revision receives a SEPARATE verified review bound to the NEW digest', async () => {
    const candidate = seedFixCycleRun(false);
    const handoffFake = await makeFake(correctionResponse());
    saveLocalSettings(handoffFake.url);
    const handoff = await dispatchWorkerCorrection(app, runId, {}, HANDOFF_DEPS);
    expect(handoff.status).toBe('completed');
    const freshDigest = handoff.resultProposal?.digest;
    expect(freshDigest).toBeDefined();

    // The separate review of the NEW revision: a new reviewer
    // invocation bound to the new proposal digest (the existing
    // verified dispatch path — plan F5-2: "a new reviewer invocation
    // for each revision").
    const reviewFake = await makeFake(
      JSON.stringify({
        schemaVersion: 1,
        outcome: 'approved',
        findings: [],
        observedCheckIds: [],
      }),
    );
    saveLocalSettings(reviewFake.url);
    const review = await dispatchReviewerReview(app, runId, {}, HANDOFF_DEPS);
    expect(review.status).toBe('completed');
    expect(review.run?.state).toBe('awaiting_acceptance');
    expect(review.reviewId).toBeDefined();
    // The review is bound to the NEW proposal (not the reviewed one).
    const reviews = (await import('../../src/server/proposals/store.js')).listReviews(
      app,
      freshDigest === undefined ? '' : (handoff.resultProposal?.id ?? ''),
    );
    expect(reviews.at(-1)?.outcome).toBe('approved');
    expect(reviews.at(-1)?.verified).toBe(true);
    expect(candidate.proposalDigest).not.toBe(freshDigest);
  });
});

describe('denied routes — fail closed with no proposal', () => {
  it('refuses a local-only handoff when the worker route is cloud (403, before the claim)', async () => {
    seedFixCycleRun(false);
    const fake = await makeFake(correctionResponse());
    // A CLOUD default model: the worker role resolves to a non-local
    // route — the local-only policy denies BEFORE any claim.
    saveProviderSettings(
      app,
      {
        endpoint: fake.url,
        defaultModel: 'fake-cloud',
        models: [{ alias: 'fake-cloud', classification: 'cloud', operatorConfirmedLocal: false }],
        roleOverrides: {},
        reviewerAlternatives: [],
      },
      settingsRevision,
      DEPS,
    );
    settingsRevision += 1;

    await expectStatusAsync(
      () => dispatchWorkerCorrection(app, runId, { localOnly: true }, HANDOFF_DEPS),
      403,
      'Local-only',
    );
    expect(listWorkerHandoffs(app, runId)).toHaveLength(0);
    expect(getRun(app, runId)?.state).toBe('executing');
    // No completion request carried the proposal data.
    expect(workerCallRequest(fake)).toBeUndefined();
  });

  it('refuses an unconfigured provider (409, before the claim)', async () => {
    seedFixCycleRun(false);
    await expectStatusAsync(() => dispatchWorkerCorrection(app, runId, {}, HANDOFF_DEPS), 409);
    expect(listWorkerHandoffs(app, runId)).toHaveLength(0);
    expect(getRun(app, runId)?.state).toBe('executing');
  });

  it('records a capability denial on the handoff (run stays usable, no proposal)', async () => {
    seedFixCycleRun(false);
    const fake = await startLitellmFake({
      responseText: correctionResponse(),
      missingCapabilities: true,
    });
    liveFakes.push(fake);
    saveLocalSettings(fake.url);

    const result = await dispatchWorkerCorrection(app, runId, {}, HANDOFF_DEPS);
    expect(result.status).toBe('failed');
    expect(result.applied).toBe(false);
    expect(result.handoff.status).toBe('failed');
    expect(result.handoff.failureCode).toBe('capability_denied');
    // The denial is auditable (probe evidence recorded) and the run
    // stays usable (still executing, no proposal submitted).
    expect(result.handoff.probeEvidence).toBeTruthy();
    expect(getRun(app, runId)?.state).toBe('executing');
    expect(listProposals(app, { runId })).toHaveLength(1);
    // The capability gate stopped the flow BEFORE transmission: no
    // completion request carried the proposal data.
    expect(workerCallRequest(fake)).toBeUndefined();
  });

  it('refuses outside the fix-cycle window (typed, no claim, run unchanged)', async () => {
    // A run in `executing` with a frozen plan but NO proposal (the
    // normal post-approval state): no fix cycle window.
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
    runId = run.id;
    const fake = await makeFake(correctionResponse());
    saveLocalSettings(fake.url);

    await expectStatusAsync(
      () => dispatchWorkerCorrection(app, runId, {}, HANDOFF_DEPS),
      409,
      'fix cycle',
    );
    expect(listWorkerHandoffs(app, runId)).toHaveLength(0);
    expect(getRun(app, runId)?.state).toBe('executing');

    // A run in `reviewing` (a proposal without a VERIFIED
    // changes_requested review): the state gate fires first (400).
    submitRunProposal(app, runId, { analysisResult: { summary: 'analysis' } }, DEPS);
    expect(getRun(app, runId)?.state).toBe('reviewing');
    await expectStatusAsync(
      () => dispatchWorkerCorrection(app, runId, {}, HANDOFF_DEPS),
      400,
      'executing',
    );
    expect(listWorkerHandoffs(app, runId)).toHaveLength(0);

    // An unknown run 404s.
    await expectStatusAsync(() => dispatchWorkerCorrection(app, 999999, {}, HANDOFF_DEPS), 404);
  });
});

describe('no duplicate handoffs — the barrier', () => {
  it('a second dispatch while one is active conflicts (single active per run)', async () => {
    seedFixCycleRun(false);
    const fake = await makeFake(correctionResponse(), 250);
    saveLocalSettings(fake.url);

    const first = dispatchWorkerCorrection(app, runId, {}, HANDOFF_DEPS);
    // The claim is committed before the first await yields — the second
    // request hits the barrier while the first is in flight.
    await expectStatusAsync(
      () => dispatchWorkerCorrection(app, runId, {}, HANDOFF_DEPS),
      409,
      'active',
    );
    const result = await first;
    expect(result.status).toBe('completed');
    expect(listWorkerHandoffs(app, runId)).toHaveLength(1);
  });
});

describe('cancellation and stale completion — the late response is never applied', () => {
  it('a run cancelled during the handoff terminalizes it; the late response submits nothing', async () => {
    seedFixCycleRun(false);
    const fake = await makeFake(correctionResponse(), 250);
    saveLocalSettings(fake.url);

    const inFlight = dispatchWorkerCorrection(app, runId, {}, HANDOFF_DEPS);
    // The run-cancel boundary's integration (the same transaction the
    // cancel route runs): request the handoff cancellation, then move
    // the run.
    const { withWriteTransaction } = await import('../../src/server/db/transaction.js');
    withWriteTransaction(app, () => {
      requestActiveWorkerHandoffCancellation(app, runId, {
        actor: 'owner',
        now: DEPS.now,
      });
      const current = getRun(app, runId)!;
      transitionRun(
        app,
        runId,
        { to: 'cancelled', expectedStateVersion: current.stateVersion },
        DEPS,
      );
    });

    const result = await inFlight;
    expect(result.applied).toBe(false);
    expect(result.handoff.status).toBe('cancelled');
    // NO proposal was submitted for the cancelled handoff.
    expect(listProposals(app, { runId })).toHaveLength(1);
    expect(getRun(app, runId)?.state).toBe('cancelled');
  });

  it('a competing proposal during the call blocks the stale completion (stale candidate, pre-send)', async () => {
    seedFixCycleRun(false);
    const fake = await makeFake(correctionResponse(), 250);
    saveLocalSettings(fake.url);

    const inFlight = dispatchWorkerCorrection(app, runId, {}, HANDOFF_DEPS);
    // A competing worker-proposal path assembles a new revision while
    // the handoff is still in its probe (the synchronous action lands
    // before the pre-transmission rechecks — nothing is transmitted).
    submitRunProposal(app, runId, { analysisResult: { summary: 'competing' } }, DEPS);
    expect(getRun(app, runId)?.state).toBe('reviewing');

    const result = await inFlight;
    expect(result.applied).toBe(false);
    expect(result.status).toBe('failed');
    expect(result.handoff.status).toBe('failed');
    // The precise stale reason: the bound candidate is no longer the
    // run's current proposal (the candidate check runs first).
    expect(result.handoff.failureCode).toBe('stale_candidate');
    // The handoff submitted NOTHING: only the competing revision exists
    // beyond the original.
    expect(listProposals(app, { runId })).toHaveLength(2);
  });
});

describe('invalid worker output — a recorded failure, never a proposal', () => {
  it('records invalid_output and submits nothing (the run stays usable)', async () => {
    seedFixCycleRun(false);
    const fake = await makeFake('not-json{{');
    saveLocalSettings(fake.url);

    const result = await dispatchWorkerCorrection(app, runId, {}, HANDOFF_DEPS);
    expect(result.status).toBe('failed');
    expect(result.handoff.status).toBe('failed');
    expect(result.handoff.failureCode).toBe('invalid_output');
    expect(listProposals(app, { runId })).toHaveLength(1);
    expect(getRun(app, runId)?.state).toBe('executing');
    // The barrier is released (the handoff is terminal): a fresh
    // handoff may be dispatched (the recovery path).
    expect(getActiveWorkerHandoff(app, runId)).toBeUndefined();
  });
});

describe('provider failure paths — observed vs local settlement', () => {
  it('records an observed transient provider failure as provider_transient', async () => {
    seedFixCycleRun(false);
    const fake = await makeFake(correctionResponse());
    saveLocalSettings(fake.url);

    const result = await dispatchWorkerCorrection(
      app,
      runId,
      {},
      {
        actor: 'owner',
        now: DEPS.now,
        // The CALL transport answers an observed 503 (the probe stays on
        // the real fake via the default probeDeps).
        providerDeps: {
          fetchImpl: (async () => new Response('', { status: 503 })) as typeof fetch,
        },
      },
    );
    expect(result.status).toBe('failed');
    expect(result.handoff.status).toBe('failed');
    expect(result.handoff.failureCode).toBe('provider_transient');
    expect(listProposals(app, { runId })).toHaveLength(1);
    expect(getRun(app, runId)?.state).toBe('executing');
  });

  it('records an observed permanent provider failure as provider_error', async () => {
    seedFixCycleRun(false);
    const fake = await makeFake(correctionResponse());
    saveLocalSettings(fake.url);

    const result = await dispatchWorkerCorrection(
      app,
      runId,
      {},
      {
        actor: 'owner',
        now: DEPS.now,
        providerDeps: {
          fetchImpl: (async () => new Response('', { status: 400 })) as typeof fetch,
        },
      },
    );
    expect(result.status).toBe('failed');
    expect(result.handoff.failureCode).toBe('provider_error');
    expect(listProposals(app, { runId })).toHaveLength(1);
  });

  it('records a local settlement without an observed response as provider_settlement_uncertain (LEAN semantics: terminal, barrier released)', async () => {
    seedFixCycleRun(false);
    const fake = await makeFake(correctionResponse());
    saveLocalSettings(fake.url);

    const result = await dispatchWorkerCorrection(
      app,
      runId,
      {},
      {
        actor: 'owner',
        now: DEPS.now,
        providerDeps: {
          fetchImpl: (() => {
            throw 'bare string failure';
          }) as unknown as typeof fetch,
        },
      },
    );
    expect(result.status).toBe('failed');
    expect(result.handoff.status).toBe('failed');
    expect(result.handoff.failureCode).toBe('provider_settlement_uncertain');
    expect(result.handoff.failureReason).toContain('bare string failure');
    // LEAN handoff semantics: the barrier is RELEASED (a fresh handoff
    // may be dispatched — a retry can never duplicate state).
    expect(getActiveWorkerHandoff(app, runId)).toBeUndefined();
    expect(listProposals(app, { runId })).toHaveLength(1);
    expect(getRun(app, runId)?.state).toBe('executing');
  });

  it('records a capability probe failure as probe_error (unreachable endpoint)', async () => {
    seedFixCycleRun(false);
    // An unreachable endpoint: the reachability check fails — the
    // transient infrastructure outage (the probe report denies the
    // worker gate; no capability claim is invented).
    saveLocalSettings('http://127.0.0.1:1');

    const result = await dispatchWorkerCorrection(app, runId, {}, HANDOFF_DEPS);
    expect(result.status).toBe('failed');
    expect(result.handoff.status).toBe('failed');
    expect(result.handoff.failureCode).toBe('probe_error');
    expect(result.handoff.probeEvidence).toBeTruthy();
    expect(getRun(app, runId)?.state).toBe('executing');
    expect(listProposals(app, { runId })).toHaveLength(1);
  });

  it.each([false, true])('settles a thrown probe after cancellation = %s', async (cancelled) => {
    seedFixCycleRun(false);
    const fake = await makeFake(correctionResponse());
    saveLocalSettings(fake.url);
    const result = await dispatchWorkerCorrection(
      app,
      runId,
      {},
      {
        ...HANDOFF_DEPS,
        probeDeps: {
          get timeoutMs(): number {
            if (cancelled) {
              cancelActiveWorkerHandoff(app, runId, DEPS);
              throw 'probe stopped';
            }
            throw new Error('probe stopped');
          },
        },
      },
    );
    expect(result.applied).toBe(false);
    expect(result.handoff.failureCode).toBe(cancelled ? 'cancelled' : 'probe_error');
    expect(getActiveWorkerHandoff(app, runId)).toBeUndefined();
    expect(listProposals(app, { runId })).toHaveLength(1);
    expect(fake.requests()).toHaveLength(0);
  });

  it('keeps the explicit cancellation when a denial arrives during the probe', async () => {
    seedFixCycleRun(false);
    const fake = await makeFake(correctionResponse());
    saveLocalSettings(fake.url);
    const result = await dispatchWorkerCorrection(
      app,
      runId,
      {},
      {
        ...HANDOFF_DEPS,
        probeDeps: {
          fetchImpl: async () => {
            cancelActiveWorkerHandoff(app, runId, DEPS);
            return new Response('', { status: 401 });
          },
        },
      },
    );
    expect(result.applied).toBe(false);
    expect(result.handoff.status).toBe('cancelled');
    expect(listProposals(app, { runId })).toHaveLength(1);
    expect(fake.requests()).toHaveLength(0);
  });

  it.each(['probe', 'provider'] as const)(
    'refuses a correction if the frozen plan disappears during the %s call',
    async (phase) => {
      seedFixCycleRun(false);
      const fake = await makeFake(correctionResponse());
      saveLocalSettings(fake.url);
      const gate = gatedFetch(globalThis.fetch);
      const inFlight = dispatchWorkerCorrection(
        app,
        runId,
        {},
        {
          ...HANDOFF_DEPS,
          ...(phase === 'probe'
            ? { probeDeps: { fetchImpl: gate.fetchImpl } }
            : { providerDeps: { fetchImpl: gate.fetchImpl } }),
        },
      );
      await gate.entered;
      app
        .statement('UPDATE plan_revisions SET frozen = 0, frozen_at = NULL WHERE run_id = ?')
        .run(runId);
      gate.release();
      const result = await inFlight;
      expect(result.applied).toBe(false);
      expect(result.handoff.failureCode).toBe('plan_drifted');
      expect(result.handoff.failureReason).toContain('now none');
      expect(listProposals(app, { runId })).toHaveLength(1);
    },
  );

  it('records invalid_output with deps WITHOUT a clock (the real-clock fallback)', async () => {
    seedFixCycleRun(false);
    const fake = await makeFake('not-json{{');
    saveLocalSettings(fake.url);

    // Minimal deps (NO clock): the failure record + its event use the
    // real-clock fallback.
    const result = await dispatchWorkerCorrection(app, runId, {}, { actor: 'owner' });
    expect(result.status).toBe('failed');
    expect(result.handoff.failureCode).toBe('invalid_output');
    expect(result.handoff.terminalAt).toBeTruthy();
    expect(listProposals(app, { runId })).toHaveLength(1);
  });

  it('classifies an authentication-infrastructure probe failure as provider_error', async () => {
    seedFixCycleRun(false);
    // The endpoint REQUIRES a key the settings do not carry: the
    // endpoint answers 401 — the AUTHENTICATION check fails (the
    // infrastructure failure the classification distinguishes from a
    // capability denial).
    const fake = await startLitellmFake({
      responseText: correctionResponse(),
      requireApiKey: 'expected-key',
    });
    liveFakes.push(fake);
    saveLocalSettings(fake.url);

    const result = await dispatchWorkerCorrection(app, runId, {}, HANDOFF_DEPS);
    expect(result.status).toBe('failed');
    expect(result.handoff.status).toBe('failed');
    expect(result.handoff.failureCode).toBe('provider_error');
    expect(result.handoff.probeEvidence).toBeTruthy();
    expect(getRun(app, runId)?.state).toBe('executing');
    expect(listProposals(app, { runId })).toHaveLength(1);
  });

  it('claims a cloud worker route without local-only (operator confirmation recorded false; deps without a clock)', async () => {
    seedFixCycleRun(false);
    const fake = await startLitellmFake({
      responseText: correctionResponse(),
      models: ['fake-cloud'],
    });
    liveFakes.push(fake);
    saveProviderSettings(
      app,
      {
        endpoint: fake.url,
        defaultModel: 'fake-cloud',
        models: [{ alias: 'fake-cloud', classification: 'cloud', operatorConfirmedLocal: false }],
        roleOverrides: {},
        reviewerAlternatives: [],
      },
      settingsRevision,
      DEPS,
    );
    settingsRevision += 1;

    // MINIMAL deps: NO clock, NO serviceInstance — the claim records the
    // process-derived default; the real-clock fallback drives the records.
    const result = await dispatchWorkerCorrection(app, runId, {}, { actor: 'owner' });
    expect(result.status).toBe('completed');
    expect(result.handoff.routeClassification).toBe('cloud');
    expect(result.handoff.operatorConfirmedLocal).toBe(false);
    expect(result.handoff.serviceInstance).toMatch(/^service-\d+$/);
    expect(result.handoff.terminalAt).toBeTruthy();
    expect(listProposals(app, { runId })).toHaveLength(2);
  });
});

/**
 * A fetch gate: the test controls EXACTLY when the role call proceeds,
 * so mid-flight races (AFTER the pre-transmission rechecks) land in the
 * finalize deterministically. (Module level: shared by the mid-flight,
 * pin and policy suites.)
 */
function gatedFetch(passThrough: typeof fetch): {
  fetchImpl: typeof fetch;
  entered: Promise<void>;
  release: (outcome?: { error?: unknown }) => void;
} {
  let markEntered!: () => void;
  const entered = new Promise<void>((resolve) => {
    markEntered = resolve;
  });
  let markReleased!: (outcome: { error?: unknown }) => void;
  const released = new Promise<{ error?: unknown }>((resolve) => {
    markReleased = resolve;
  });
  const fetchImpl = (async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ): Promise<Response> => {
    markEntered();
    const outcome = await released;
    if (outcome.error !== undefined) {
      throw outcome.error;
    }
    return passThrough(input, init);
  }) as typeof fetch;
  return { fetchImpl, entered, release: (outcome) => markReleased(outcome ?? {}) };
}

function startGatedDispatch(gate: ReturnType<typeof gatedFetch>): Promise<WorkerHandoffResult> {
  // NOT awaited by the caller: this returns the IN-FLIGHT promise —
  // the test drives the gate (entered/release) while it runs.
  return dispatchWorkerCorrection(
    app,
    runId,
    {},
    {
      actor: 'owner',
      now: DEPS.now,
      providerDeps: { fetchImpl: gate.fetchImpl },
    },
  );
}

describe('mid-flight races — the gate fetch makes them deterministic', () => {
  it('a competing proposal DURING the call blocks the completion at the finalize (stale_candidate)', async () => {
    seedFixCycleRun(false);
    const fake = await makeFake(correctionResponse());
    saveLocalSettings(fake.url);
    const gate = gatedFetch(globalThis.fetch);
    const inFlight = startGatedDispatch(gate);
    await gate.entered;
    // The competing proposal lands AFTER the pre-transmission rechecks
    // (the call is in flight) — the finalize must see the changed
    // candidate and apply nothing.
    submitRunProposal(app, runId, { analysisResult: { summary: 'competing' } }, DEPS);
    gate.release();

    const result = await inFlight;
    expect(result.applied).toBe(false);
    expect(result.status).toBe('failed');
    expect(result.handoff.status).toBe('failed');
    expect(result.handoff.failureCode).toBe('stale_candidate');
    expect(listProposals(app, { runId })).toHaveLength(2);
  });

  it('a direct run cancellation DURING the call (handoff NOT cancelled) fails the finalize stale', async () => {
    seedFixCycleRun(false);
    const fake = await makeFake(correctionResponse());
    saveLocalSettings(fake.url);
    const gate = gatedFetch(globalThis.fetch);
    const inFlight = startGatedDispatch(gate);
    await gate.entered;
    // The run leaves `executing` WITHOUT the handoff cancellation
    // (a direct transition) — the candidate is unchanged, so the
    // run-state check is the precise reason.
    const live = getRun(app, runId)!;
    transitionRun(app, runId, { to: 'cancelled', expectedStateVersion: live.stateVersion }, DEPS);
    gate.release();

    const result = await inFlight;
    expect(result.applied).toBe(false);
    expect(result.status).toBe('failed');
    expect(result.handoff.status).toBe('failed');
    expect(result.handoff.failureCode).toBe('stale');
    expect(listProposals(app, { runId })).toHaveLength(1);
    expect(getRun(app, runId)?.state).toBe('cancelled');
  });

  it('a settings change DURING the call fails the finalize settings_drifted', async () => {
    seedFixCycleRun(false);
    const fake = await makeFake(correctionResponse());
    saveLocalSettings(fake.url);
    const gate = gatedFetch(globalThis.fetch);
    const inFlight = startGatedDispatch(gate);
    await gate.entered;
    // The authoritative settings change (revision bump) while the call
    // is in flight — the late response is never applied.
    saveProviderSettings(
      app,
      {
        endpoint: fake.url,
        defaultModel: 'fake-local',
        models: [{ alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true }],
        roleOverrides: {},
        reviewerAlternatives: [],
      },
      settingsRevision,
      DEPS,
    );
    settingsRevision += 1;
    gate.release();

    const result = await inFlight;
    expect(result.applied).toBe(false);
    expect(result.status).toBe('failed');
    expect(result.handoff.status).toBe('failed');
    expect(result.handoff.failureCode).toBe('settings_drifted');
    expect(listProposals(app, { runId })).toHaveLength(1);
  });

  it('a handoff cancellation DURING the call terminalizes not-applied (the late response is never applied)', async () => {
    seedFixCycleRun(false);
    const fake = await makeFake(correctionResponse());
    saveLocalSettings(fake.url);
    const gate = gatedFetch(globalThis.fetch);
    const inFlight = startGatedDispatch(gate);
    await gate.entered;
    // The handoff is cancelled while the call is in flight (the run
    // stays executing) — the finalize refuses the cancelled claim.
    requestActiveWorkerHandoffCancellation(app, runId, { actor: 'owner', now: DEPS.now });
    gate.release();

    const result = await inFlight;
    expect(result.applied).toBe(false);
    expect(result.status).toBe('not-applied');
    expect(result.handoff.status).toBe('cancelled');
    expect(listProposals(app, { runId })).toHaveLength(1);
    expect(getRun(app, runId)?.state).toBe('executing');
  });

  it('a direct run cancellation during the PROBE fails pre-send stale (nothing transmitted)', async () => {
    seedFixCycleRun(false);
    const fake = await makeFake(correctionResponse(), 250);
    saveLocalSettings(fake.url);

    const inFlight = dispatchWorkerCorrection(app, runId, {}, HANDOFF_DEPS);
    // The synchronous transition lands during the probe (before the
    // pre-transmission rechecks) — the candidate is unchanged, so the
    // run-state check is the precise reason; nothing is transmitted.
    const live = getRun(app, runId)!;
    transitionRun(app, runId, { to: 'cancelled', expectedStateVersion: live.stateVersion }, DEPS);

    const result = await inFlight;
    expect(result.applied).toBe(false);
    expect(result.status).toBe('failed');
    expect(result.handoff.failureCode).toBe('stale');
    expect(result.handoff.failureReason).toContain('no proposal data was transmitted');
    expect(listProposals(app, { runId })).toHaveLength(1);
  });

  it('a settings change during the PROBE fails pre-send settings_drifted', async () => {
    seedFixCycleRun(false);
    const fake = await makeFake(correctionResponse(), 250);
    saveLocalSettings(fake.url);

    const inFlight = dispatchWorkerCorrection(app, runId, {}, HANDOFF_DEPS);
    saveProviderSettings(
      app,
      {
        endpoint: fake.url,
        defaultModel: 'fake-local',
        models: [{ alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true }],
        roleOverrides: {},
        reviewerAlternatives: [],
      },
      settingsRevision,
      DEPS,
    );
    settingsRevision += 1;

    const result = await inFlight;
    expect(result.applied).toBe(false);
    expect(result.status).toBe('failed');
    expect(result.handoff.failureCode).toBe('settings_drifted');
    expect(result.handoff.failureReason).toContain('before transmission');
    expect(listProposals(app, { runId })).toHaveLength(1);
  });

  it('a cancellation DURING the call plus a transport failure reports not-applied (the late response is never applied)', async () => {
    seedFixCycleRun(false);
    const fake = await makeFake(correctionResponse());
    saveLocalSettings(fake.url);
    const gate = gatedFetch(globalThis.fetch);
    const inFlight = startGatedDispatch(gate);
    await gate.entered;
    // The handoff is cancelled AND the transport then fails — the catch's
    // lapsed check sees the cancellation: not-applied (never the
    // settlement-uncertain failure for a cancelled handoff).
    requestActiveWorkerHandoffCancellation(app, runId, { actor: 'owner', now: DEPS.now });
    gate.release({ error: new TypeError('network failure') });

    const result = await inFlight;
    expect(result.applied).toBe(false);
    expect(result.status).toBe('not-applied');
    expect(result.handoff.status).toBe('cancelled');
    expect(listProposals(app, { runId })).toHaveLength(1);
    expect(getRun(app, runId)?.state).toBe('executing');
  });
});

describe('hand-edited settings drift (same revision) — the pre-send rechecks fail closed', () => {
  it('local-only confirmation revoked during the probe: policy_revoked', async () => {
    seedFixCycleRun(false);
    const fake = await makeFake(correctionResponse(), 250);
    saveLocalSettings(fake.url);

    const inFlight = dispatchWorkerCorrection(app, runId, { localOnly: true }, HANDOFF_DEPS);
    // Hand-edited drift: the SAME revision, but the alias is no longer
    // operator-confirmed local.
    app
      .statement('UPDATE provider_settings SET models_json = ? WHERE id = 1')
      .run(
        JSON.stringify([
          { alias: 'fake-local', classification: 'cloud', operatorConfirmedLocal: false },
        ]),
      );

    const result = await inFlight;
    expect(result.status).toBe('failed');
    expect(result.handoff.failureCode).toBe('policy_revoked');
    expect(listProposals(app, { runId })).toHaveLength(1);
    expect(getRun(app, runId)?.state).toBe('executing');
  });

  it('worker route no longer resolves under changed settings (hand-edited): settings_drifted', async () => {
    seedFixCycleRun(false);
    const fake = await makeFake(correctionResponse(), 250);
    saveLocalSettings(fake.url);

    const inFlight = dispatchWorkerCorrection(app, runId, {}, HANDOFF_DEPS);
    // Hand-edited drift: the override points at an alias that is no
    // longer configured — route resolution must fail closed.
    app
      .statement('UPDATE provider_settings SET role_overrides_json = ? WHERE id = 1')
      .run(JSON.stringify({ worker: 'ghost' }));

    const result = await inFlight;
    expect(result.status).toBe('failed');
    expect(result.handoff.failureCode).toBe('settings_drifted');
    expect(result.handoff.failureReason).toContain('no longer resolves');
    expect(listProposals(app, { runId })).toHaveLength(1);
  });

  it('worker route changed at the same revision (hand-edited): settings_drifted (route changed)', async () => {
    seedFixCycleRun(false);
    const fake = await makeFake(correctionResponse(), 250);
    saveLocalSettings(fake.url);
    // A second configured alias so the hand-edited override resolves.
    app.statement('UPDATE provider_settings SET models_json = ? WHERE id = 1').run(
      JSON.stringify([
        { alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true },
        { alias: 'fake-other', classification: 'local', operatorConfirmedLocal: true },
      ]),
    );

    const inFlight = dispatchWorkerCorrection(app, runId, {}, HANDOFF_DEPS);
    // The override now resolves to a DIFFERENT alias than the claimed route.
    app
      .statement('UPDATE provider_settings SET role_overrides_json = ? WHERE id = 1')
      .run(JSON.stringify({ worker: 'fake-other' }));

    const result = await inFlight;
    expect(result.status).toBe('failed');
    expect(result.handoff.failureCode).toBe('settings_drifted');
    expect(result.handoff.failureReason).toContain('route changed');
    expect(listProposals(app, { runId })).toHaveLength(1);
  });
});

describe('store + reconciliation edges', () => {
  it('cancelActiveWorkerHandoff terminalizes the claim (event + barrier released)', () => {
    seedFixCycleRun(false);
    const claimed = claimWorkerHandoff(
      app,
      runId,
      {
        proposalId: 'bound-proposal',
        proposalDigest: 'bound-digest',
        planRevisionId: 1,
        routeAlias: 'fake-local',
        routeModel: 'fake-local',
        routeClassification: 'local',
        operatorConfirmedLocal: true,
        settingsRevision: 0,
        expectedStateVersion: getRun(app, runId)!.stateVersion,
        expectedPlanRevisionId: 1,
      },
      // No serviceInstance — the claim records the process-derived default.
      { actor: 'owner', now: DEPS.now },
    );
    const cancelled = cancelActiveWorkerHandoff(app, runId, { actor: 'owner', now: DEPS.now });
    expect(cancelled.id).toBe(claimed.id);
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.terminalAt).toBeTruthy();
    expect(getActiveWorkerHandoff(app, runId)).toBeUndefined();
    const events = readEvents(app, { runId }).events;
    expect(events.some((event) => event.type === 'worker.handoff.cancelled')).toBe(true);
    // Cancelling again (nothing active) is a typed refusal.
    expect(() => cancelActiveWorkerHandoff(app, runId, { actor: 'owner', now: DEPS.now })).toThrow(
      /no active worker correction handoff/,
    );
  });

  it('getWorkerHandoff returns undefined for an unknown id', () => {
    expect(getWorkerHandoff(app, 'nonexistent-id')).toBeUndefined();
  });

  it('the terminal store functions fail closed on a vanished row', () => {
    seedFixCycleRun(false);
    // The row never exists (rows are append-only — never deleted): the
    // store functions fail closed with the typed error rather than
    // settling nothing.
    expect(() =>
      failWorkerHandoff(app, 'nonexistent-id', { code: 'x', reason: 'y' }, HANDOFF_DEPS),
    ).toThrow(/vanished before settlement/);
    expect(() =>
      completeWorkerHandoff(
        app,
        'nonexistent-id',
        { result: '{}', resultProposalId: 'p', resultProposalDigest: 'd' },
        HANDOFF_DEPS,
      ),
    ).toThrow(/vanished before completion/);
    expect(() => cancelActiveWorkerHandoff(app, runId, { actor: 'owner' })).toThrow(
      /no active worker correction handoff/,
    );
  });

  it('cancelActiveWorkerHandoff terminalizes WITHOUT a clock (the real-clock fallback)', () => {
    seedFixCycleRun(false);
    claimWorkerHandoff(
      app,
      runId,
      {
        proposalId: 'bound-proposal',
        proposalDigest: 'bound-digest',
        planRevisionId: 1,
        routeAlias: 'fake-local',
        routeModel: 'fake-local',
        routeClassification: 'local',
        operatorConfirmedLocal: true,
        settingsRevision: 0,
        expectedStateVersion: getRun(app, runId)!.stateVersion,
        expectedPlanRevisionId: 1,
      },
      HANDOFF_DEPS,
    );
    // Minimal deps (NO clock): the cancellation record + its event use
    // the real-clock fallback.
    const cancelled = cancelActiveWorkerHandoff(app, runId, { actor: 'owner' });
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.terminalAt).toBeTruthy();
    expect(getActiveWorkerHandoff(app, runId)).toBeUndefined();
  });

  it('requestActiveWorkerHandoffCancellation is idempotent (undefined when nothing is active)', () => {
    seedFixCycleRun(false);
    // No active handoff: the run-cancel boundary's request is a no-op
    // (undefined) — the cancellation itself proceeds.
    expect(
      requestActiveWorkerHandoffCancellation(app, runId, { actor: 'owner', now: DEPS.now }),
    ).toBeUndefined();
  });

  it('abortActiveWorkerHandoffController is a no-op for an unknown handoff', () => {
    // No in-flight call for the id: the abort is a safe no-op (the
    // registry miss never throws — the cancel boundary calls it for any
    // captured target).
    expect(() => abortActiveWorkerHandoffController('unknown-handoff-id')).not.toThrow();
  });

  it('abortActiveWorkerHandoffController aborts a REGISTERED in-flight controller', async () => {
    // The cancel boundary aborts the in-flight call AFTER the cancel
    // transaction commits (the K4 pattern): the registered controller's
    // abort fires (the registry HIT). The gated fetch makes the
    // registration deterministic (the controller is registered before the
    // call enters the gate). The aborted call settles without applying.
    seedFixCycleRun(false);
    const fake = await makeFake(correctionResponse());
    saveLocalSettings(fake.url);
    const gate = gatedFetch(globalThis.fetch);
    const inFlight = startGatedDispatch(gate);
    await gate.entered; // the call is in flight — the controller is registered
    const active = getActiveWorkerHandoff(app, runId);
    expect(active).toBeDefined();
    expect(() => abortActiveWorkerHandoffController(active!.id)).not.toThrow();
    gate.release();
    const result = await inFlight;
    // The aborted call never applied a proposal.
    expect(result.applied).toBe(false);
    expect(listProposals(app, { runId })).toHaveLength(1);
  });

  it('reconciliation skips a dispatched row whose run has NO proposal (barrier holds)', () => {
    // A run in `executing` with a frozen plan but NO proposal + a claimed
    // handoff (the crash-simulation pattern): the reconciliation finds no
    // newer proposal — the barrier holds (the explicit cancellation is
    // the recovery). The claim never auto-re-dispatches.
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
    runId = run.id;
    const claimed = claimWorkerHandoff(
      app,
      runId,
      {
        proposalId: 'bound-proposal',
        proposalDigest: 'bound-digest',
        planRevisionId: 1,
        routeAlias: 'fake-local',
        routeModel: 'fake-local',
        routeClassification: 'local',
        operatorConfirmedLocal: true,
        settingsRevision: 0,
        expectedStateVersion: getRun(app, runId)!.stateVersion,
        expectedPlanRevisionId: 1,
      },
      HANDOFF_DEPS,
    );
    const outcome = reconcileWorkerHandoffsOnStartup(app, { actor: 'system' });
    // P2-3 (round 1): the reconciliation NEVER fabricates a completion —
    // the stranded row is recognized (counted) and the barrier holds.
    expect(outcome.considered).toBe(1);
    expect(outcome.stranded).toBe(1);
    const row = app
      .statement('SELECT status FROM worker_handoffs WHERE id = ?')
      .get(claimed.id) as { status: string };
    expect(row.status).toBe('dispatched');
  });
});

describe('plan/execution-epoch pins (P1-2 round 1) — replan/reapproval fails closed at BOTH boundaries', () => {
  it('a replan cycle during the PROBE fails pre-send stale_epoch (candidate unchanged)', async () => {
    seedFixCycleRun(false);
    const fake = await makeFake(correctionResponse(), 250);
    saveLocalSettings(fake.url);

    const inFlight = dispatchWorkerCorrection(app, runId, {}, HANDOFF_DEPS);
    // A transition cycle that RETURNS to `executing` WITHOUT touching the
    // candidate or the plan (the command-approval edge) — the execution
    // version (stateVersion) changed; the pin recheck must fail closed
    // before anything is transmitted.
    const live = getRun(app, runId)!;
    transitionRun(
      app,
      runId,
      { to: 'awaiting_command_approval', expectedStateVersion: live.stateVersion },
      DEPS,
    );
    const resumed = getRun(app, runId)!;
    transitionRun(
      app,
      runId,
      { to: 'executing', expectedStateVersion: resumed.stateVersion },
      DEPS,
    );

    const result = await inFlight;
    expect(result.applied).toBe(false);
    expect(result.status).toBe('failed');
    expect(result.handoff.failureCode).toBe('stale_epoch');
    expect(result.handoff.failureReason).toContain('before transmission');
    expect(listProposals(app, { runId })).toHaveLength(1);
  });

  it('a new frozen plan revision during the PROBE fails pre-send plan_drifted (no transition, candidate unchanged)', async () => {
    seedFixCycleRun(false);
    const fake = await makeFake(correctionResponse(), 250);
    saveLocalSettings(fake.url);

    const inFlight = dispatchWorkerCorrection(app, runId, {}, HANDOFF_DEPS);
    // A replan/reapproval lands while the probe is outstanding: a NEW
    // plan revision is frozen (the run stays `executing`, the candidate
    // unchanged) — the current approved plan no longer matches the pin.
    const revised = savePlanRevision(app, { runId, plan: basePlan() }, DEPS);
    freezePlanRevision(app, runId, revised.revision, DEPS);

    const result = await inFlight;
    expect(result.applied).toBe(false);
    expect(result.status).toBe('failed');
    expect(result.handoff.failureCode).toBe('plan_drifted');
    expect(result.handoff.failureReason).toContain('before transmission');
    expect(listProposals(app, { runId })).toHaveLength(1);
  });

  it('a replan cycle DURING the call fails the finalize stale_epoch (transactional)', async () => {
    seedFixCycleRun(false);
    const fake = await makeFake(correctionResponse());
    saveLocalSettings(fake.url);
    const gate = gatedFetch(globalThis.fetch);
    const inFlight = startGatedDispatch(gate);
    await gate.entered;
    // A transition cycle RETURNING to `executing` lands AFTER the
    // pre-transmission rechecks (the call is in flight) — the
    // transactional finalize epoch recheck must fail closed.
    const live = getRun(app, runId)!;
    transitionRun(
      app,
      runId,
      { to: 'awaiting_command_approval', expectedStateVersion: live.stateVersion },
      DEPS,
    );
    const resumed = getRun(app, runId)!;
    transitionRun(
      app,
      runId,
      { to: 'executing', expectedStateVersion: resumed.stateVersion },
      DEPS,
    );
    gate.release();

    const result = await inFlight;
    expect(result.applied).toBe(false);
    expect(result.status).toBe('failed');
    expect(result.handoff.status).toBe('failed');
    expect(result.handoff.failureCode).toBe('stale_epoch');
    expect(result.handoff.failureReason).toContain('during the invocation');
    expect(listProposals(app, { runId })).toHaveLength(1);
  });

  it('a new frozen plan revision DURING the call fails the finalize plan_drifted (transactional)', async () => {
    seedFixCycleRun(false);
    const fake = await makeFake(correctionResponse());
    saveLocalSettings(fake.url);
    const gate = gatedFetch(globalThis.fetch);
    const inFlight = startGatedDispatch(gate);
    await gate.entered;
    // The replan/reapproval lands AFTER the pre-transmission rechecks
    // (the call is in flight) — the TRANSACTIONAL finalize recheck must
    // fail closed (the submission assembles under the latest frozen
    // revision, which no longer matches the pin).
    const revised = savePlanRevision(app, { runId, plan: basePlan() }, DEPS);
    freezePlanRevision(app, runId, revised.revision, DEPS);
    gate.release();

    const result = await inFlight;
    expect(result.applied).toBe(false);
    expect(result.status).toBe('failed');
    expect(result.handoff.status).toBe('failed');
    expect(result.handoff.failureCode).toBe('plan_drifted');
    expect(result.handoff.failureReason).toContain('during the invocation');
    expect(listProposals(app, { runId })).toHaveLength(1);
  });
});

describe('corrected-intent policy (P1-1 round 1) — scope + the patch-drop guard', () => {
  it('a patch-bearing candidate with a PROSE-ONLY response is refused (the patch would be dropped)', async () => {
    seedFixCycleRun(true);
    const fake = await makeFake(correctionResponse());
    saveLocalSettings(fake.url);

    const result = await dispatchWorkerCorrection(app, runId, {}, HANDOFF_DEPS);
    expect(result.status).toBe('failed');
    expect(result.handoff.status).toBe('failed');
    expect(result.handoff.failureCode).toBe('invalid_output');
    expect(result.handoff.failureReason).toContain('patch-bearing');
    // Nothing was recorded or submitted.
    expect(listProposals(app, { runId })).toHaveLength(1);
    expect(getRun(app, runId)?.state).toBe('executing');
  });

  it('a corrected relPath outside the current frozen plan is refused (operation_not_approved; nothing recorded)', async () => {
    // P1-A (round 2): the established operation authorization — a path not
    // approved by the CURRENT frozen plan carries no new intent (this is
    // also the SUPERSEDED-scope case: a path only an older proposal touched).
    seedFixCycleRun(true);
    const fake = await makeFake(
      correctionResponse('corrected', [
        { kind: 'file_create', relPath: 'src/other.ts', content: '// out of scope\n' },
      ]),
    );
    saveLocalSettings(fake.url);
    const operationsBefore = Number(
      (
        app.statement('SELECT COUNT(*) AS c FROM operations WHERE run_id = ?').get(runId) as {
          c: number;
        }
      ).c,
    );

    const result = await dispatchWorkerCorrection(app, runId, {}, HANDOFF_DEPS);
    expect(result.status).toBe('failed');
    expect(result.handoff.status).toBe('failed');
    expect(result.handoff.failureCode).toBe('operation_not_approved');
    expect(result.handoff.failureReason).toContain('src/other.ts');
    // NOTHING was recorded (no intent) and no proposal submitted.
    const operationsAfter = Number(
      (
        app.statement('SELECT COUNT(*) AS c FROM operations WHERE run_id = ?').get(runId) as {
          c: number;
        }
      ).c,
    );
    expect(operationsAfter).toBe(operationsBefore);
    expect(listProposals(app, { runId })).toHaveLength(1);
    expect(getRun(app, runId)?.state).toBe('executing');
  });

  it('an analysis-only candidate carrying operations is refused (no authorized file-operation scope)', async () => {
    seedFixCycleRun(false);
    const fake = await makeFake(
      correctionResponse('corrected', [
        { kind: 'file_edit', relPath: 'src/x.ts', content: '// added\n' },
      ]),
    );
    saveLocalSettings(fake.url);

    const result = await dispatchWorkerCorrection(app, runId, {}, HANDOFF_DEPS);
    expect(result.status).toBe('failed');
    expect(result.handoff.failureCode).toBe('out_of_scope_output');
    expect(result.handoff.failureReason).toContain('analysis-only');
    expect(listProposals(app, { runId })).toHaveLength(1);
  });

  it('an unsupported operation kind (file_move) is a contract rejection', async () => {
    seedFixCycleRun(true);
    const fake = await makeFake(
      JSON.stringify({
        schemaVersion: WORKER_CORRECTION_SCHEMA_VERSION,
        analysisResult: { summary: 'ok', corrections: [] },
        operations: [{ kind: 'file_move', relPath: 'src/x.ts' }],
      }),
    );
    saveLocalSettings(fake.url);

    const result = await dispatchWorkerCorrection(app, runId, {}, HANDOFF_DEPS);
    expect(result.status).toBe('failed');
    expect(result.handoff.failureCode).toBe('invalid_output');
    expect(listProposals(app, { runId })).toHaveLength(1);
  });

  it('corrected-content recording without a derivable private dir fails closed (rollback, no proposal)', async () => {
    seedFixCycleRun(true);
    const fake = await makeFake(
      correctionResponse('corrected', [
        { kind: 'file_create', relPath: 'src/x.ts', content: '// corrected\n' },
      ]),
    );
    saveLocalSettings(fake.url);

    // Deps WITHOUT a privateDataDir override: the in-memory test database
    // has no derivable private directory — the content-store throw rolls
    // the finalize transaction back (the handoff stays dispatched — fail
    // closed, never a partial completion).
    await expect(
      dispatchWorkerCorrection(app, runId, {}, { actor: 'owner', now: DEPS.now }),
    ).rejects.toThrow();
    expect(listProposals(app, { runId })).toHaveLength(1);
    expect(getRun(app, runId)?.state).toBe('executing');
    const stranded = getActiveWorkerHandoff(app, runId);
    expect(stranded?.status).toBe('dispatched');
  });

  it('records a file_delete correction with the EXPLICIT absent postimage + the real base (nothing applied)', async () => {
    // P1-A (round 2): the plan approves delete src/x.ts (the correction
    // matches the approved change); the base is the real workspace file's
    // facts (the established beforeIdentity rule — NOT `absent` for an
    // existing-file delete); the postimage is the EXPLICIT {kind:'absent'}.
    const deletePlan: PlanRevisionInput = {
      ...basePlan(),
      steps: [
        {
          ...basePlan().steps[0]!,
          changes: [{ operation: 'delete', path: 'src/x.ts' }],
        },
      ],
    };
    const candidate = seedFixCycleRun(true, deletePlan, undefined, true);
    const fake = await makeFake(
      correctionResponse('deleted', [{ kind: 'file_delete', relPath: 'src/x.ts' }]),
    );
    saveLocalSettings(fake.url);

    const result = await dispatchWorkerCorrection(app, runId, {}, HANDOFF_DEPS);
    expect(result.status).toBe('completed');
    expect(result.applied).toBe(true);
    const { listProposalOperations } = await import('../../src/server/proposals/store.js');
    const { listOperationPaths } = await import('../../src/server/workspace/operations.js');
    const freshOperations = listProposalOperations(app, result.resultProposal?.id ?? '');
    const deletedRow = freshOperations.find((operation) => operation.relPath === 'src/x.ts');
    expect(deletedRow).toBeDefined();
    // The EXPLICIT absent postimage (the established delete rule).
    expect(JSON.parse(deletedRow?.proposedIdentity ?? 'null')).toMatchObject({ kind: 'absent' });
    // The base is the real workspace file's facts (NOT `absent`).
    const deletedPaths = listOperationPaths(app, deletedRow?.operationId ?? '');
    const deletedPath = deletedPaths.find((path) => path.relPath === 'src/x.ts');
    expect(JSON.parse(deletedPath?.beforeIdentity ?? 'null')).toMatchObject({ kind: 'file' });
    // The workspace bytes stay UNTOUCHED (the handoff never applies).
    if (candidate.targetFile !== undefined) {
      const { readFileSync } = await import('node:fs');
      expect(readFileSync(candidate.targetFile, 'utf8')).toBe(candidate.targetOriginal);
    }
    expect(getRun(app, runId)?.state).toBe('reviewing');
  });

  it('a content correction CANNOT authorize a MOVE destination (structural changes need explicit approval)', async () => {
    // P1-A (round 2): the established operation authorization — the plan
    // approves a MOVE (src/a.ts -> src/b.ts); a content correction (edit)
    // at the destination does not match an approved create/edit/delete
    // change, so it is refused (a correction never changes structure).
    const movePlan: PlanRevisionInput = {
      ...basePlan(),
      steps: [
        {
          ...basePlan().steps[0]!,
          changes: [{ operation: 'move', path: 'src/a.ts', destination: 'src/b.ts' }],
        },
      ],
    };
    seedFixCycleRun(true, movePlan);
    const fake = await makeFake(
      correctionResponse('moved', [
        { kind: 'file_edit', relPath: 'src/b.ts', content: '// at destination\n' },
      ]),
    );
    saveLocalSettings(fake.url);

    const result = await dispatchWorkerCorrection(app, runId, {}, HANDOFF_DEPS);
    expect(result.status).toBe('failed');
    expect(result.handoff.failureCode).toBe('operation_not_approved');
    expect(listProposals(app, { runId })).toHaveLength(1);
    expect(getRun(app, runId)?.state).toBe('executing');
  });

  it('a path-traversal relPath is a contract rejection (nothing recorded)', async () => {
    seedFixCycleRun(true);
    const fake = await makeFake(
      JSON.stringify({
        schemaVersion: WORKER_CORRECTION_SCHEMA_VERSION,
        analysisResult: { summary: 'ok', corrections: [] },
        operations: [{ kind: 'file_edit', relPath: '../escape.ts', content: '// x\n' }],
      }),
    );
    saveLocalSettings(fake.url);

    const result = await dispatchWorkerCorrection(app, runId, {}, HANDOFF_DEPS);
    expect(result.status).toBe('failed');
    expect(result.handoff.failureCode).toBe('invalid_output');
    expect(result.handoff.failureReason).toContain('safe relative path');
    expect(listProposals(app, { runId })).toHaveLength(1);
  });

  it('P1-A: a WRONG KIND on an approved path is refused (an edit-approved path cannot become delete/create)', async () => {
    // The plan approves create src/x.ts; the correction says file_delete at
    // the SAME path — the established operation authorization requires the
    // change operation to match (an edit/create-approved path cannot become
    // delete).
    seedFixCycleRun(true); // basePlan: create src/x.ts
    const fake = await makeFake(
      correctionResponse('wrong kind', [{ kind: 'file_delete', relPath: 'src/x.ts' }]),
    );
    saveLocalSettings(fake.url);

    const result = await dispatchWorkerCorrection(app, runId, {}, HANDOFF_DEPS);
    expect(result.status).toBe('failed');
    expect(result.handoff.failureCode).toBe('operation_not_approved');
    expect(result.handoff.failureReason).toContain('src/x.ts');
    expect(listProposals(app, { runId })).toHaveLength(1);
    expect(getRun(app, runId)?.state).toBe('executing');
  });

  it('P1-A: a SUPERSEDED-scope path (only an older proposal touched it) carries no new intent under the current frozen plan', async () => {
    // Seed the fix window under plan P1 (create src/x.ts), then REPLAN to P2
    // (create src/y.ts) — the current frozen plan no longer approves src/x.ts.
    // A correction carrying src/x.ts (superseded scope) is refused.
    seedFixCycleRun(true); // P1: create src/x.ts + the bound intent
    const replan = savePlanRevision(
      app,
      {
        runId,
        plan: {
          ...basePlan(),
          steps: [
            {
              ...basePlan().steps[0]!,
              changes: [{ operation: 'create', path: 'src/y.ts' }],
            },
          ],
        },
      },
      DEPS,
    );
    freezePlanRevision(app, runId, replan.revision, DEPS);

    const fake = await makeFake(
      correctionResponse('superseded', [
        { kind: 'file_create', relPath: 'src/x.ts', content: '// x\n' },
      ]),
    );
    saveLocalSettings(fake.url);

    const result = await dispatchWorkerCorrection(app, runId, {}, HANDOFF_DEPS);
    expect(result.status).toBe('failed');
    expect(result.handoff.failureCode).toBe('operation_not_approved');
    expect(result.handoff.failureReason).toContain('src/x.ts');
    expect(listProposals(app, { runId })).toHaveLength(1);
    expect(getRun(app, runId)?.state).toBe('executing');
  });

  it('P1-B: an analysis-only correction NEVER sweeps unrelated pending intents (explicit empty operationIds)', async () => {
    seedFixCycleRun(false); // analysis-only bound proposal
    // Stage an UNRELATED pending intent (independent of the handoff) under
    // the run's current frozen plan revision.
    const pinned = app
      .statement<{ id: number }>(
        'SELECT id FROM plan_revisions WHERE run_id = ? AND frozen = 1 ORDER BY id DESC LIMIT 1',
      )
      .get(runId)!;
    const pendingIntent = recordOperationIntent(app, {
      kind: 'file_create',
      runId,
      projectId,
      planRevisionId: pinned.id,
    });
    recordOperationPaths(app, pendingIntent.id, [{ relPath: 'src/pending.ts' }]);

    const fake = await makeFake(correctionResponse()); // prose-only (no operations)
    saveLocalSettings(fake.url);
    const result = await dispatchWorkerCorrection(app, runId, {}, HANDOFF_DEPS);
    expect(result.status).toBe('completed');

    // The fresh proposal is ANALYSIS-ONLY — the unrelated pending intent was
    // NOT swept into the handoff's result (the explicit empty operationIds).
    const { listProposalOperations } = await import('../../src/server/proposals/store.js');
    const freshOperations = listProposalOperations(app, result.resultProposal?.id ?? '');
    expect(freshOperations).toHaveLength(0);
    // The pending intent remains UNCONSUMED (still pending).
    const consumed = app
      .statement('SELECT 1 AS one FROM proposal_operations WHERE operation_id = ?')
      .get(pendingIntent.id);
    expect(consumed).toBeUndefined();
  });

  it('P2-E: the observed usage is persisted even when the output is INVALID (not only on completion)', async () => {
    seedFixCycleRun(false);
    const fake = await startLitellmFake({ responseText: 'not-json{{', usageMode: 'reported' });
    liveFakes.push(fake);
    saveLocalSettings(fake.url);

    const result = await dispatchWorkerCorrection(app, runId, {}, HANDOFF_DEPS);
    expect(result.handoff.failureCode).toBe('invalid_output');
    // The usage row exists (the provider consumed it AT RESPONSE TIME — the
    // terminal failure settles with the usage already recorded).
    const row = app
      .statement('SELECT status, prompt_tokens FROM worker_handoff_usage WHERE handoff_id = ?')
      .get(result.handoff.id) as { status: string; prompt_tokens: number | null } | undefined;
    expect(row).toBeDefined();
    expect(row?.status).toBe('recorded');
  });

  it('P1-A: an edit correction PRESERVES the source mode (the executable bit follows)', async () => {
    // P1-A (round 2): the established mode rule — an edit preserves the
    // source mode (the executable bit follows); a create uses the default.
    // The mode comes from the bound proposal's BASE identity (a JSON fact —
    // platform-independent; the Windows filesystem does not carry an
    // executable bit, so the real-file mode is not a reliable fixture here).
    const editPlan: PlanRevisionInput = {
      ...basePlan(),
      steps: [
        {
          ...basePlan().steps[0]!,
          changes: [{ operation: 'edit', path: 'src/x.ts' }],
        },
      ],
    };
    // The bound candidate's base for src/x.ts carries the executable mode;
    // the target file EXISTS (the edit guard requires it — the base comes
    // from the bound base identity, the real file only needs to be present).
    seedFixCycleRun(
      true,
      editPlan,
      { kind: 'file', mode: 0o100755, executable: true, size: 24, nlink: 1 },
      true,
    );
    const correctedContent = '#!/usr/bin/env node\nconsole.log(2);\n';
    const fake = await makeFake(
      correctionResponse('edited', [
        { kind: 'file_edit', relPath: 'src/x.ts', content: correctedContent },
      ]),
    );
    saveLocalSettings(fake.url);

    const result = await dispatchWorkerCorrection(app, runId, {}, HANDOFF_DEPS);
    expect(result.status).toBe('completed');
    const { listProposalOperations } = await import('../../src/server/proposals/store.js');
    const { listOperationPaths } = await import('../../src/server/workspace/operations.js');
    const freshOperations = listProposalOperations(app, result.resultProposal?.id ?? '');
    const editedRow = freshOperations.find((operation) => operation.relPath === 'src/x.ts');
    expect(editedRow).toBeDefined();
    const afterIdentity = JSON.parse(editedRow?.proposedIdentity ?? 'null') as {
      mode: number;
      executable: boolean;
      digest: string;
    };
    // The source mode is PRESERVED (the executable bit follows the mode).
    expect(afterIdentity.mode).toBe(0o100755);
    expect(afterIdentity.executable).toBe(true);
    const { createHash } = await import('node:crypto');
    expect(afterIdentity.digest).toBe(createHash('sha256').update(correctedContent).digest('hex'));
    // The base is the bound base identity (mode preserved, NOT absent).
    const editedPaths = listOperationPaths(app, editedRow?.operationId ?? '');
    const editedPath = editedPaths.find((path) => path.relPath === 'src/x.ts');
    const baseIdentity = JSON.parse(editedPath?.beforeIdentity ?? 'null') as {
      kind: string;
      mode: number;
      executable: boolean;
    };
    expect(baseIdentity.kind).toBe('file');
    expect(baseIdentity.mode).toBe(0o100755);
    expect(baseIdentity.executable).toBe(true);
  });

  it('P1-A: a create correction to a NON-EXISTENT unbound path records the absent base + default mode', async () => {
    // P1-A (round 2): the base identity of a path the bound proposal does
    // not carry resolves through the workspace guard — a target that does
    // not exist yields the `absent` base (a create) and the DEFAULT mode.
    const createPlan: PlanRevisionInput = {
      ...basePlan(),
      steps: [
        {
          ...basePlan().steps[0]!,
          changes: [{ operation: 'create', path: 'src/new.ts' }],
        },
      ],
    };
    seedFixCycleRun(true, createPlan); // bound intent is src/x.ts; src/new.ts is UNBOUND + non-existent
    const fake = await makeFake(
      correctionResponse('created', [
        { kind: 'file_create', relPath: 'src/new.ts', content: '// new file\n' },
      ]),
    );
    saveLocalSettings(fake.url);

    const result = await dispatchWorkerCorrection(app, runId, {}, HANDOFF_DEPS);
    expect(result.status).toBe('completed');
    const { listProposalOperations } = await import('../../src/server/proposals/store.js');
    const { listOperationPaths } = await import('../../src/server/workspace/operations.js');
    const freshOperations = listProposalOperations(app, result.resultProposal?.id ?? '');
    const newRow = freshOperations.find((operation) => operation.relPath === 'src/new.ts');
    expect(newRow).toBeDefined();
    const afterIdentity = JSON.parse(newRow?.proposedIdentity ?? 'null') as { mode: number };
    // A create uses the DEFAULT mode (not a preserved source mode).
    expect(afterIdentity.mode).toBe(0o100644);
    const createdPaths = listOperationPaths(app, newRow?.operationId ?? '');
    const createdPath = createdPaths.find((path) => path.relPath === 'src/new.ts');
    // The base of a non-existent target is `absent`.
    expect(JSON.parse(createdPath?.beforeIdentity ?? 'null')).toMatchObject({ kind: 'absent' });
  });

  it('P1-1: an edit correction to an EXISTING unbound path records the PRODUCTION base evidence (digest + stored bytes + marker)', async () => {
    // P1-1 (round 3): the production base-evidence path — an existing
    // workspace file UNBOUND by the proposal yields a reviewable base (the
    // verified handle read + digest + the stored base bytes + the
    // contentStore marker), NOT metadata-only (the round-2 fallback the
    // verified reviewer could not review). The correction is an EDIT (the
    // round-3 target conditions: a create at an existing target is refused;
    // an edit of an existing unbound target captures the base evidence).
    const { mkdirSync: mkdir, writeFileSync: write } = await import('node:fs');
    const dir = join(sandboxRoot, 'workspace', 'src');
    mkdir(dir, { recursive: true });
    const original = '// existing\n';
    write(join(dir, 'existing.ts'), original, 'utf8');

    const editPlan: PlanRevisionInput = {
      ...basePlan(),
      steps: [
        {
          ...basePlan().steps[0]!,
          changes: [{ operation: 'edit', path: 'src/existing.ts' }],
        },
      ],
    };
    seedFixCycleRun(true, editPlan);
    const correctedContent = '// corrected\n';
    const fake = await makeFake(
      correctionResponse('edited', [
        { kind: 'file_edit', relPath: 'src/existing.ts', content: correctedContent },
      ]),
    );
    saveLocalSettings(fake.url);

    const result = await dispatchWorkerCorrection(app, runId, {}, HANDOFF_DEPS);
    expect(result.status).toBe('completed');
    const { listProposalOperations } = await import('../../src/server/proposals/store.js');
    const { listOperationPaths } = await import('../../src/server/workspace/operations.js');
    const freshOperations = listProposalOperations(app, result.resultProposal?.id ?? '');
    const row = freshOperations.find((operation) => operation.relPath === 'src/existing.ts');
    expect(row).toBeDefined();
    const paths = listOperationPaths(app, row?.operationId ?? '');
    const path = paths.find((entry) => entry.relPath === 'src/existing.ts');
    // The base is the PRODUCTION base evidence: kind file + the content
    // digest of the ORIGINAL bytes + the contentStore provenance marker
    // (the verified review path reads the base FROM the store).
    const { createHash } = await import('node:crypto');
    const base = JSON.parse(path?.beforeIdentity ?? 'null') as {
      kind: string;
      digest?: string;
      contentStore?: boolean;
      size: number;
    };
    expect(base.kind).toBe('file');
    expect(base.size).toBe(original.length);
    expect(base.digest).toBe(createHash('sha256').update(original).digest('hex'));
    expect(base.contentStore).toBe(true);
    // The corrected (after) identity carries the corrected content.
    const after = JSON.parse(row?.proposedIdentity ?? 'null') as { digest: string };
    expect(after.digest).toBe(createHash('sha256').update(correctedContent).digest('hex'));
    // The original workspace bytes are UNCHANGED (the handoff never applies).
    const { readFileSync } = await import('node:fs');
    expect(readFileSync(join(dir, 'existing.ts'), 'utf8')).toBe(original);
  });

  it('P1-1: a correction targeting a DIRECTORY is a typed refusal (fail closed, nothing recorded)', async () => {
    // P1-1 (round 3): the established identity rule — M0 patch operations
    // are limited to REGULAR files; a correction target that resolves to a
    // DIRECTORY cannot yield reviewable base evidence, so the handoff fails
    // closed (operation_not_approved — no proposal, the run unchanged).
    // (An EDIT of the directory: the round-3 target conditions refuse a
    // create at an existing target, so the non-regular-file refusal is
    // exercised through an edit of the existing directory.)
    const { mkdirSync: mkdir } = await import('node:fs');
    const dirPlan: PlanRevisionInput = {
      ...basePlan(),
      steps: [
        {
          ...basePlan().steps[0]!,
          changes: [{ operation: 'edit', path: 'src/dir' }],
        },
      ],
    };
    seedFixCycleRun(true, dirPlan);
    mkdir(join(sandboxRoot, 'workspace', 'src', 'dir'), { recursive: true });
    const fake = await makeFake(
      correctionResponse('dir', [{ kind: 'file_edit', relPath: 'src/dir', content: '// x\n' }]),
    );
    saveLocalSettings(fake.url);

    const result = await dispatchWorkerCorrection(app, runId, {}, HANDOFF_DEPS);
    expect(result.status).toBe('failed');
    expect(result.handoff.failureCode).toBe('operation_not_approved');
    expect(result.handoff.failureReason).toContain('not a regular file');
    expect(listProposals(app, { runId })).toHaveLength(1);
    expect(getRun(app, runId)?.state).toBe('executing');
  });

  it('P1-A: an edit whose base carries NO mode falls back to the DEFAULT mode', async () => {
    // P1-A (round 2): the mode-preservation fallback — a bound base identity
    // of kind 'file' WITHOUT a mode field yields the DEFAULT mode (the
    // `?? DEFAULT_FILE_MODE` branch), never an undefined mode.
    const editPlan: PlanRevisionInput = {
      ...basePlan(),
      steps: [
        {
          ...basePlan().steps[0]!,
          changes: [{ operation: 'edit', path: 'src/x.ts' }],
        },
      ],
    };
    // The bound base for src/x.ts is a file WITHOUT a mode; the target
    // file EXISTS (the edit guard requires it).
    seedFixCycleRun(true, editPlan, { kind: 'file', size: 12, nlink: 1, executable: false }, true);
    const fake = await makeFake(
      correctionResponse('edited', [{ kind: 'file_edit', relPath: 'src/x.ts', content: '// x\n' }]),
    );
    saveLocalSettings(fake.url);

    const result = await dispatchWorkerCorrection(app, runId, {}, HANDOFF_DEPS);
    expect(result.status).toBe('completed');
    const { listProposalOperations } = await import('../../src/server/proposals/store.js');
    const freshOperations = listProposalOperations(app, result.resultProposal?.id ?? '');
    const row = freshOperations.find((operation) => operation.relPath === 'src/x.ts');
    const afterIdentity = JSON.parse(row?.proposedIdentity ?? 'null') as { mode: number };
    // The base had no mode -> the DEFAULT mode (not undefined).
    expect(afterIdentity.mode).toBe(0o100644);
  });

  it('P1-2: a MISSING edit/delete target is a guard refusal (propagated separately from an absent preimage)', async () => {
    // P1-2 (round 3): the operation-aware guard — an edit/delete target MUST
    // exist (the established writer rule). A MISSING target is a guard
    // refusal (operation_not_approved), NOT an absent preimage (the round-2
    // bug conflated a refusal with absence).
    const missingPlan: PlanRevisionInput = {
      ...basePlan(),
      steps: [
        {
          ...basePlan().steps[0]!,
          changes: [{ operation: 'edit', path: 'src/missing.ts' }],
        },
      ],
    };
    seedFixCycleRun(true, missingPlan);
    const fake = await makeFake(
      correctionResponse('edited', [
        { kind: 'file_edit', relPath: 'src/missing.ts', content: '// x\n' },
      ]),
    );
    saveLocalSettings(fake.url);

    const result = await dispatchWorkerCorrection(app, runId, {}, HANDOFF_DEPS);
    expect(result.status).toBe('failed');
    expect(result.handoff.failureCode).toBe('operation_not_approved');
    expect(result.handoff.failureReason).toContain('src/missing.ts');
    expect(listProposals(app, { runId })).toHaveLength(1);
    expect(getRun(app, runId)?.state).toBe('executing');
  });

  it('P1-2: an EXISTING create target is refused (the create target condition)', async () => {
    // P1-2 (round 3): the established writer rule — a create target must NOT
    // exist. A create at an EXISTING target is refused (operation_not_approved).
    const createPlan: PlanRevisionInput = {
      ...basePlan(),
      steps: [
        {
          ...basePlan().steps[0]!,
          changes: [{ operation: 'create', path: 'src/x.ts' }],
        },
      ],
    };
    seedFixCycleRun(true, createPlan, undefined, true); // the target file EXISTS
    const fake = await makeFake(
      correctionResponse('created', [
        { kind: 'file_create', relPath: 'src/x.ts', content: '// x\n' },
      ]),
    );
    saveLocalSettings(fake.url);

    const result = await dispatchWorkerCorrection(app, runId, {}, HANDOFF_DEPS);
    expect(result.status).toBe('failed');
    expect(result.handoff.failureCode).toBe('operation_not_approved');
    expect(result.handoff.failureReason).toContain('create target already exists');
    expect(listProposals(app, { runId })).toHaveLength(1);
    expect(getRun(app, runId)?.state).toBe('executing');
  });

  it('P1-1: an existing unbound target whose base CANNOT be published (no private dir) fails the handoff before submission', async () => {
    // P1-1 (round 3): reviewable base evidence requires the content store.
    // Without a derivable private directory the base cannot be published, so
    // the handoff fails BEFORE revision submission (never an unreviewable
    // revision).
    const { mkdirSync: mkdir, writeFileSync: write } = await import('node:fs');
    const dir = join(sandboxRoot, 'workspace', 'src');
    mkdir(dir, { recursive: true });
    write(join(dir, 'existing.ts'), '// existing\n', 'utf8');
    const editPlan: PlanRevisionInput = {
      ...basePlan(),
      steps: [
        {
          ...basePlan().steps[0]!,
          changes: [{ operation: 'edit', path: 'src/existing.ts' }],
        },
      ],
    };
    seedFixCycleRun(true, editPlan);
    const fake = await makeFake(
      correctionResponse('edited', [
        { kind: 'file_edit', relPath: 'src/existing.ts', content: '// x\n' },
      ]),
    );
    saveLocalSettings(fake.url);

    // deps WITHOUT a private data directory (the base cannot be published).
    const result = await dispatchWorkerCorrection(
      app,
      runId,
      {},
      {
        actor: 'owner',
        now: DEPS.now,
      },
    );
    expect(result.status).toBe('failed');
    expect(result.handoff.failureCode).toBe('operation_not_approved');
    expect(result.handoff.failureReason).toContain('src/existing.ts');
    expect(listProposals(app, { runId })).toHaveLength(1);
    expect(getRun(app, runId)?.state).toBe('executing');
  });

  it('P1-1: an existing unbound target ABOVE the write bound fails the handoff (reviewable base evidence cannot be captured)', async () => {
    // P1-1 (round 3): the production verified handle read bounds the base at
    // the write bound (an above-bound base throws). A target ABOVE the bound
    // cannot yield reviewable base evidence, so the handoff fails before
    // submission (never an unreviewable revision).
    const { mkdirSync: mkdir, writeFileSync: write } = await import('node:fs');
    const dir = join(sandboxRoot, 'workspace', 'src');
    mkdir(dir, { recursive: true });
    const bigFile = join(dir, 'big.ts');
    // A buffer above the default write bound (4 MiB).
    write(bigFile, Buffer.alloc(4 * 1024 * 1024 + 16, 0x61));
    const editPlan: PlanRevisionInput = {
      ...basePlan(),
      steps: [
        {
          ...basePlan().steps[0]!,
          changes: [{ operation: 'edit', path: 'src/big.ts' }],
        },
      ],
    };
    seedFixCycleRun(true, editPlan);
    const fake = await makeFake(
      correctionResponse('edited', [
        { kind: 'file_edit', relPath: 'src/big.ts', content: '// x\n' },
      ]),
    );
    saveLocalSettings(fake.url);

    const result = await dispatchWorkerCorrection(app, runId, {}, HANDOFF_DEPS);
    expect(result.status).toBe('failed');
    expect(result.handoff.failureCode).toBe('operation_not_approved');
    expect(result.handoff.failureReason).toContain('src/big.ts');
    expect(result.handoff.failureReason).toContain('reviewable base evidence');
    expect(listProposals(app, { runId })).toHaveLength(1);
    expect(getRun(app, runId)?.state).toBe('executing');
  });

  it('P1 (round 4): a DIRECTORY REPLACEMENT at a BOUND edit target is refused (regular-file validation BEFORE the base selection)', async () => {
    // P1 (round 4): the guard resolves directories ok, so a previously
    // reviewed regular file REPLACED by a directory before the correction is
    // refused by the regular-file validation BEFORE the base selection — the
    // bound-base branch must NOT take the stored base for a directory target
    // (the reviewer could otherwise read the old stored file evidence).
    const { mkdirSync: mkdir } = await import('node:fs');
    const editPlan: PlanRevisionInput = {
      ...basePlan(),
      steps: [
        {
          ...basePlan().steps[0]!,
          changes: [{ operation: 'edit', path: 'src/x.ts' }],
        },
      ],
    };
    // The bound intent for src/x.ts carries a base; the target file is NOT
    // created — it is REPLACED by a directory before the correction.
    seedFixCycleRun(
      true,
      editPlan,
      { kind: 'file', mode: 0o100644, executable: false, size: 24, nlink: 1 },
      false,
    );
    mkdir(join(sandboxRoot, 'workspace', 'src', 'x.ts'), { recursive: true });
    const fake = await makeFake(
      correctionResponse('edited', [{ kind: 'file_edit', relPath: 'src/x.ts', content: '// x\n' }]),
    );
    saveLocalSettings(fake.url);

    const result = await dispatchWorkerCorrection(app, runId, {}, HANDOFF_DEPS);
    expect(result.status).toBe('failed');
    expect(result.handoff.failureCode).toBe('operation_not_approved');
    expect(result.handoff.failureReason).toContain('not a regular file');
    // No corrected intent / fresh proposal recorded; the run is unchanged.
    expect(listProposals(app, { runId })).toHaveLength(1);
    expect(getRun(app, runId)?.state).toBe('executing');
  });

  it('P1 (round 4): a DIRECTORY REPLACEMENT at a BOUND delete target is refused (regular-file validation)', async () => {
    // P1 (round 4): the same regular-file validation guards a bound DELETE —
    // a directory replacement at a delete target is refused before the base
    // selection (no corrected intent / proposal recorded).
    const { mkdirSync: mkdir } = await import('node:fs');
    const deletePlan: PlanRevisionInput = {
      ...basePlan(),
      steps: [
        {
          ...basePlan().steps[0]!,
          changes: [{ operation: 'delete', path: 'src/x.ts' }],
        },
      ],
    };
    seedFixCycleRun(
      true,
      deletePlan,
      { kind: 'file', mode: 0o100644, executable: false, size: 24, nlink: 1 },
      false,
    );
    mkdir(join(sandboxRoot, 'workspace', 'src', 'x.ts'), { recursive: true });
    const fake = await makeFake(
      correctionResponse('deleted', [{ kind: 'file_delete', relPath: 'src/x.ts' }]),
    );
    saveLocalSettings(fake.url);

    const result = await dispatchWorkerCorrection(app, runId, {}, HANDOFF_DEPS);
    expect(result.status).toBe('failed');
    expect(result.handoff.failureCode).toBe('operation_not_approved');
    expect(result.handoff.failureReason).toContain('not a regular file');
    expect(listProposals(app, { runId })).toHaveLength(1);
    expect(getRun(app, runId)?.state).toBe('executing');
  });

  it('P1 (round 4): the recording carries the GUARD-NORMALIZED relPath (not the provider spelling)', async () => {
    // P1 (round 4): the provider may spell the path with backslashes (the
    // parser accepts it; the guard normalizes 'src\x.ts' -> 'src/x.ts'). The
    // recorded intent path is the GUARD-NORMALIZED relPath, not the
    // provider's spelling (the round-4 recording retained the provider path).
    const createPlan: PlanRevisionInput = {
      ...basePlan(),
      steps: [
        {
          ...basePlan().steps[0]!,
          changes: [{ operation: 'create', path: 'src/x.ts' }],
        },
      ],
    };
    seedFixCycleRun(true, createPlan, undefined, false); // the target is absent (a create)
    const correctedContent = '// corrected\n';
    const fake = await makeFake(
      correctionResponse('created', [
        // The provider's spelling uses a backslash (accepted by the parser,
        // normalized by the guard).
        { kind: 'file_create', relPath: 'src\\x.ts', content: correctedContent },
      ]),
    );
    saveLocalSettings(fake.url);

    const result = await dispatchWorkerCorrection(app, runId, {}, HANDOFF_DEPS);
    expect(result.status).toBe('completed');
    const { listProposalOperations } = await import('../../src/server/proposals/store.js');
    const freshOperations = listProposalOperations(app, result.resultProposal?.id ?? '');
    expect(freshOperations).toHaveLength(1);
    // The recorded relPath is the GUARD-NORMALIZED path (forward slash), not
    // the provider's backslash spelling.
    expect(freshOperations[0]?.relPath).toBe('src/x.ts');
    const after = JSON.parse(freshOperations[0]?.proposedIdentity ?? 'null') as { digest: string };
    const { createHash } = await import('node:crypto');
    expect(after.digest).toBe(createHash('sha256').update(correctedContent).digest('hex'));
  });

  it('P2-E: the observed usage is persisted even when the output is REFUSED (operation_not_approved)', async () => {
    seedFixCycleRun(true); // basePlan: create src/x.ts
    const fake = await startLitellmFake({
      responseText: correctionResponse('wrong kind', [
        { kind: 'file_delete', relPath: 'src/x.ts' },
      ]),
      usageMode: 'reported',
    });
    liveFakes.push(fake);
    saveLocalSettings(fake.url);

    const result = await dispatchWorkerCorrection(app, runId, {}, HANDOFF_DEPS);
    expect(result.handoff.failureCode).toBe('operation_not_approved');
    const row = app
      .statement('SELECT status FROM worker_handoff_usage WHERE handoff_id = ?')
      .get(result.handoff.id) as { status: string } | undefined;
    expect(row).toBeDefined();
    expect(row?.status).toBe('recorded');
  });
});

describe('worker usage persistence (usage follow-up, round 1)', () => {
  function usageRow(handoffId: string): {
    status: string;
    prompt_tokens: number | null;
    completion_tokens: number | null;
    total_tokens: number | null;
  } {
    return app
      .statement<{
        status: string;
        prompt_tokens: number | null;
        completion_tokens: number | null;
        total_tokens: number | null;
      }>(
        'SELECT status, prompt_tokens, completion_tokens, total_tokens FROM worker_handoff_usage WHERE handoff_id = ?',
      )
      .get(handoffId)!;
  }

  it('persists the OBSERVED usage with the completion (recorded + tokens)', async () => {
    seedFixCycleRun(false);
    const fake = await startLitellmFake({
      responseText: correctionResponse(),
      usageMode: 'reported',
    });
    liveFakes.push(fake);
    saveLocalSettings(fake.url);

    const result = await dispatchWorkerCorrection(app, runId, {}, HANDOFF_DEPS);
    expect(result.status).toBe('completed');
    const row = usageRow(result.handoff.id);
    expect(row.status).toBe('recorded');
    expect(row.prompt_tokens).toBe(10);
    expect(row.completion_tokens).toBe(5);
    expect(row.total_tokens).toBe(15);
  });

  it('persists the MISSING usage verdict (unknown, never zero-as-fact)', async () => {
    seedFixCycleRun(false);
    const fake = await startLitellmFake({
      responseText: correctionResponse(),
      usageMode: 'missing',
    });
    liveFakes.push(fake);
    saveLocalSettings(fake.url);

    const result = await dispatchWorkerCorrection(app, runId, {}, HANDOFF_DEPS);
    expect(result.status).toBe('completed');
    const row = usageRow(result.handoff.id);
    expect(row.status).toBe('missing');
    expect(row.prompt_tokens).toBeNull();
  });

  it('persists the INVALID usage verdict (recorded status invalid, no token claim)', async () => {
    seedFixCycleRun(false);
    const fake = await startLitellmFake({
      responseText: correctionResponse(),
      usageMode: 'invalid-cost',
    });
    liveFakes.push(fake);
    saveLocalSettings(fake.url);

    const result = await dispatchWorkerCorrection(app, runId, {}, HANDOFF_DEPS);
    expect(result.status).toBe('completed');
    const row = usageRow(result.handoff.id);
    expect(row.status).toBe('invalid');
    expect(row.prompt_tokens).toBeNull();
  });
});

describe('restart — the durable barrier, no auto re-dispatch, explicit recovery', () => {
  function fileDb(): AppDatabase {
    const db = openDatabase({ path: join(sandboxRoot, 'restart-handoff.db') });
    runMigrations(db, allMigrations);
    return db;
  }

  /** The board rows the run fixtures need (the file DB starts empty). */
  function seedBoardRows(target: AppDatabase): void {
    projectId = Number(
      target
        .statement(
          "INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES ('fixture', ?, 0, '2026-12-06T00:00:00.000Z', 1)",
        )
        .run(join(sandboxRoot, 'workspace')).lastInsertRowid,
    );
    cardId = Number(
      target
        .statement(
          "INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (?, 'default', 'feature', '', 'open', 1, '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')",
        )
        .run(projectId).lastInsertRowid,
    );
  }

  it('a claimed handoff survives a restart; reconcile never re-dispatches; cancel is the recovery', async () => {
    // Seed the fix-cycle state on a FILE database (the restart scenario).
    const db = fileDb();
    const prevApp = app;
    app = db;
    seedBoardRows(db);
    try {
      const candidate = seedFixCycleRun(false);
      const fake = await makeFake(correctionResponse());
      saveLocalSettings(fake.url);
      const settings = (await import('../../src/server/provider/settings.js')).loadProviderSettings(
        db,
      );
      expect(settings).not.toBeNull();
      const route = (
        await import('../../src/server/provider/settings.js')
      ).resolveModelRouteForRole(settings!, 'worker');

      // CRASH SIMULATION: the claim is committed (dispatched), the
      // process died before the transmission/finalize — the row is the
      // durable evidence.
      const claimed = claimWorkerHandoff(
        db,
        runId,
        {
          proposalId: candidate.proposalId,
          proposalDigest: candidate.proposalDigest,
          planRevisionId: 1,
          routeAlias: route.alias,
          routeModel: route.alias,
          routeClassification: route.classification,
          operatorConfirmedLocal: route.operatorConfirmedLocal,
          settingsRevision: settings!.revision,
          expectedStateVersion: getRun(app, runId)!.stateVersion,
          expectedPlanRevisionId: 1,
        },
        HANDOFF_DEPS,
      );
      expect(claimed.status).toBe('dispatched');

      // RESTART: reopen the database; the row persists; the startup
      // reconciliation NEVER auto-re-dispatches (no proposal newer than
      // the bound candidate -> the barrier holds for the operator).
      db.close();
      const reopened = openDatabase({ path: join(sandboxRoot, 'restart-handoff.db') });
      try {
        const countBefore = reopened
          .statement('SELECT COUNT(*) AS c FROM worker_handoffs')
          .get() as { c: number };
        expect(countBefore.c).toBe(1);
        reconcileWorkerHandoffsOnStartup(reopened);
        const after = reopened.statement('SELECT status FROM worker_handoffs').get() as {
          status: string;
        };
        expect(after.status).toBe('dispatched');
        // A fresh dispatch while the barrier holds CONFLICTS — no
        // duplicate handoff on restart.
        const before = getActiveWorkerHandoff(reopened, runId);
        expect(before?.id).toBe(claimed.id);
        await expectStatusAsync(
          () => dispatchWorkerCorrection(reopened, runId, {}, HANDOFF_DEPS),
          409,
          'active',
        );
        // The reconciliation created NO second handoff.
        expect(listWorkerHandoffs(reopened, runId)).toHaveLength(1);
      } finally {
        reopened.close();
      }

      // RECOVERY: the explicit cancellation terminalizes the stranded
      // handoff; a FRESH dispatch then proceeds and completes.
      const reopened2 = openDatabase({ path: join(sandboxRoot, 'restart-handoff.db') });
      try {
        requestActiveWorkerHandoffCancellation(reopened2, runId, {
          actor: 'owner',
          now: DEPS.now,
        });
        reconcileWorkerHandoffsOnStartup(reopened2);
        // The cancellation is terminal and survives reconciliation.
        const row = reopened2.statement('SELECT status FROM worker_handoffs').get() as {
          status: string;
        };
        expect(row.status).toBe('cancelled');

        const result = await dispatchWorkerCorrection(
          reopened2,
          runId,
          {},
          {
            ...HANDOFF_DEPS,
            now: DEPS.now,
          },
        );
        expect(result.status).toBe('completed');
        expect(listWorkerHandoffs(reopened2, runId)).toHaveLength(2);
        expect(result.resultProposal).toBeDefined();
        expect(candidate.proposalDigest).not.toBe(result.resultProposal?.digest);
      } finally {
        reopened2.close();
      }
    } finally {
      app = prevApp;
      try {
        db.close();
      } catch {
        /* already closed */
      }
    }
  });

  it('restart NEVER fabricates a completion: a pre-send claim + an independent proposal submission keeps the barrier (no re-dispatch, no fabricated completion)', async () => {
    // P2-3 (round 1): a proposal from the separate submission path is
    // NOT evidence that the worker returned or that its response
    // produced that proposal — the reconciliation must NOT mark the
    // stranded handoff completed. The barrier holds; the explicit
    // cancellation is the recovery.
    const db = fileDb();
    const prevApp = app;
    app = db;
    seedBoardRows(db);
    try {
      const candidate = seedFixCycleRun(false);
      const fake = await makeFake(correctionResponse());
      saveLocalSettings(fake.url);
      const settings = (await import('../../src/server/provider/settings.js')).loadProviderSettings(
        db,
      );
      const route = (
        await import('../../src/server/provider/settings.js')
      ).resolveModelRouteForRole(settings!, 'worker');
      claimWorkerHandoff(
        db,
        runId,
        {
          proposalId: candidate.proposalId,
          proposalDigest: candidate.proposalDigest,
          planRevisionId: 1,
          routeAlias: route.alias,
          routeModel: route.alias,
          routeClassification: route.classification,
          operatorConfirmedLocal: route.operatorConfirmedLocal,
          settingsRevision: settings!.revision,
          expectedStateVersion: getRun(app, runId)!.stateVersion,
          expectedPlanRevisionId: 1,
        },
        HANDOFF_DEPS,
      );
      // An INDEPENDENT proposal submission (the separate worker-proposal
      // path) — unrelated to the stranded handoff's worker call.
      submitRunProposal(app, runId, { analysisResult: { summary: 'fix' } }, DEPS);
      db.close();
      const reopened = openDatabase({ path: join(sandboxRoot, 'restart-handoff.db') });
      try {
        const outcome = reconcileWorkerHandoffsOnStartup(reopened);
        expect(outcome.considered).toBe(1);
        expect(outcome.stranded).toBe(1);
        // NO fabricated completion: the row STAYS dispatched with no
        // result-proposal claim; the independent proposal is intact.
        const row = reopened
          .statement('SELECT status, result_proposal_id FROM worker_handoffs')
          .get() as { status: string; result_proposal_id: string | null };
        expect(row.status).toBe('dispatched');
        expect(row.result_proposal_id).toBeNull();
        expect(listProposals(reopened, { runId })).toHaveLength(2);
        // NO re-dispatch: a fresh dispatch is refused (the run left
        // `executing` via the independent submission) and creates NO
        // second handoff — exactly one row, still the stranded one.
        await expectStatusAsync(
          () => dispatchWorkerCorrection(reopened, runId, {}, HANDOFF_DEPS),
          400,
        );
        expect(listWorkerHandoffs(reopened, runId)).toHaveLength(1);
        expect(getActiveWorkerHandoff(reopened, runId)?.id).toBeDefined();
        // The EXPLICIT cancellation is the recovery.
        requestActiveWorkerHandoffCancellation(reopened, runId, {
          actor: 'owner',
          now: DEPS.now,
        });
        const after = reopened.statement('SELECT status FROM worker_handoffs').get() as {
          status: string;
        };
        expect(after.status).toBe('cancelled');
      } finally {
        reopened.close();
      }
    } finally {
      app = prevApp;
      try {
        db.close();
      } catch {
        /* already closed */
      }
    }
  });
});
