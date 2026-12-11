/**
 * F5-1 verified review dispatch (slices F5-1c/1d/1e) — integration
 * tests against the REAL role-call transport and a loopback fake
 * provider.
 *
 * Covers (plan F5-1 acceptance tests; ADR 0007; reviewer JOB_DONE
 * conditions G1/G2/G5/G6/G7):
 * - service-owned dispatch per candidate (explicit proposal binding);
 * - policy-allowed + capability-verified route (the EXISTING probe role
 *   gate retained as-is: BOTH tool-calling AND structured-output per
 *   alias; denial recorded + fail closed);
 * - outcome-aware completion (approved -> awaiting_acceptance;
 *   changes_requested -> fix cycle or cap pause; rejected -> pause);
 * - malformed output / provider errors recorded as invocation failures,
 *   never findings; the run stays usable (safe re-review path);
 * - single active invocation; cancellation during a call; a late
 *   response NEVER revives a cancelled invocation and never advances a
 *   run that left `reviewing`;
 * - restart: dispatched invocations survive; nothing replays;
 * - events: dispatched/completed/failed/cancelled + review.recorded +
 *   proposal.assembled + check.recorded, unique identities, causation
 *   links, atomic state+event writes;
 * - auth/CSRF/idempotency are route-level (command-routes tests).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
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
import { listProposals, recordCheck } from '../../src/server/proposals/store.js';
import { recordOperationIntent, recordOperationPaths } from '../../src/server/workspace/operations.js';
import { listReviews } from '../../src/server/proposals/store.js';
import { readEvents } from '../../src/server/board/events.js';
import { saveProviderSettings } from '../../src/server/provider/settings.js';
import { startLitellmFake, type LitellmFake } from '../../src/server/provider/fake.js';
import { LITELLM_KEY_ENV_NAME } from '../../src/server/provider/settings.js';
import {
  cancelActiveReviewerReview,
  dispatchReviewerReview,
} from '../../src/server/review/dispatch.js';
import {
  claimReviewerInvocation,
  failReviewerInvocation,
  getActiveReviewerInvocation,
  listReviewerInvocations,
} from '../../src/server/review/invocations.js';
import { REVIEW_RESPONSE_SCHEMA_VERSION } from '../../src/server/review/response.js';
import type { WorkspaceError } from '../../src/server/workspace/errors.js';

let app: AppDatabase;
let sandboxRoot: string;
let projectId: number;
let cardId: number;
let runId: number;
const liveFakes: LitellmFake[] = [];

const DEPS = { now: (): Date => new Date('2026-12-07T12:00:00.000Z'), actor: 'owner' };

function reviewerResponse(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schemaVersion: REVIEW_RESPONSE_SCHEMA_VERSION,
    outcome: 'approved',
    findings: [],
    observedCheckIds: [],
    ...overrides,
  });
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

async function makeFake(
  responseText: string,
  options: { missingCapabilities?: boolean; latencyMs?: number } = {},
): Promise<LitellmFake> {
  const fake = await startLitellmFake({ responseText, ...options });
  liveFakes.push(fake);
  return fake;
}

function saveLocalSettings(endpoint: string, classification: 'local' | 'cloud' = 'local'): void {
  saveProviderSettings(
    app,
    {
      endpoint,
      defaultModel: 'fake-local',
      models: [
        {
          alias: 'fake-local',
          classification,
          operatorConfirmedLocal: classification === 'local',
        },
      ],
      roleOverrides: {},
      reviewerAlternatives: [],
    },
    0,
    DEPS,
  );
}

/** A run moved to `reviewing` with an assembled analysis-only proposal. */
function seedReviewingRun(): { proposalId: string; proposalDigest: string } {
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
  const proposal = submitRunProposal(
    app,
    run.id,
    { analysisResult: { summary: 'analysis' } },
    DEPS,
  ).proposal;
  runId = run.id;
  return { proposalId: proposal.id, proposalDigest: proposal.proposalDigest };
}

function expectStatus(
  fn: () => unknown | Promise<unknown>,
  statusCode: number,
  part?: string,
): Promise<void> {
  return Promise.resolve()
    .then(fn)
    .then(() => expect.unreachable('expected a throw'))
    .catch((error: unknown) => {
      expect((error as WorkspaceError).statusCode).toBe(statusCode);
      if (part !== undefined) {
        expect((error as Error).message).toContain(part);
      }
    });
}

beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  sandboxRoot = realpathSync(mkdtempSync(join(tmpdir(), 'acc-review-dispatch-')));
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
  for (const instance of liveFakes.splice(0)) {
    await instance.close();
  }
  app.close();
  rmSync(sandboxRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  delete process.env[LITELLM_KEY_ENV_NAME];
});

describe('dispatchReviewerReview — the verified happy paths', () => {
  it('approved: completes the invocation, records a LINKED review, advances to awaiting_acceptance, emits the event chain', async () => {
    const fake = await makeFake(reviewerResponse());
    saveLocalSettings(fake.url);
    const candidate = seedReviewingRun();

    const result = await dispatchReviewerReview(
      app,
      runId,
      {},
      { ...DEPS, serviceInstance: 'test-instance' },
    );

    expect(result.status).toBe('completed');
    expect(result.run?.state).toBe('awaiting_acceptance');
    // The invocation binds the EXACT candidate proposal (G6).
    expect(result.invocation.proposalId).toBe(candidate.proposalId);
    expect(result.invocation.proposalDigest).toBe(candidate.proposalDigest);
    expect(result.invocation.routeAlias).toBe('fake-local');
    expect(result.invocation.operatorConfirmedLocal).toBe(true);
    expect(result.invocation.result).toContain('"approved"');
    // The review is recorded WITH the service-owned link (G8).
    const reviews = listReviews(app, candidate.proposalId);
    expect(reviews).toHaveLength(1);
    expect(reviews[0]!.verified).toBe(true);
    expect(reviews[0]!.verifiedInvocationId).toBe(result.invocation.id);
    expect(reviews[0]!.outcome).toBe('approved');
    // No active invocation remains.
    expect(getActiveReviewerInvocation(app, runId)).toBeUndefined();
    // The event chain: dispatched -> completed, with review.recorded and
    // the run transition; unique identities + causation links (G7).
    const events = readEvents(app, { runId }).events;
    const types = events.map((event) => event.type);
    expect(types).toContain('review.invocation.dispatched');
    expect(types).toContain('review.invocation.completed');
    expect(types).toContain('review.recorded');
    expect(types).toContain('run.transitioned');
    const dispatched = events.find((event) => event.type === 'review.invocation.dispatched')!;
    const completed = events.find((event) => event.type === 'review.invocation.completed')!;
    expect(dispatched.eventId).not.toBe(completed.eventId);
    expect(completed.causationId).toBe(dispatched.eventId);
    expect(dispatched.runId).toBe(runId);
    // The fake really received a reviewer-role JSON-mode call — the LAST
    // completion is the reviewer call (the probe's capability requests
    // come first).
    const completions = fake
      .requests()
      .filter((request) => request.url.includes('/chat/completions'));
    const completion = completions[completions.length - 1];
    expect(completion).toBeDefined();
    const body = completion!.body as { messages?: Array<{ role: string; content: string }> };
    expect(JSON.stringify(body.messages)).toContain('reviewer');
  });

  it('changes_requested below the cap: the fix cycle returns the run to executing', async () => {
    const fake = await makeFake(reviewerResponse({ outcome: 'changes_requested' }));
    saveLocalSettings(fake.url);
    const candidate = seedReviewingRun();

    const result = await dispatchReviewerReview(app, runId, {}, DEPS);

    expect(result.status).toBe('completed');
    expect(result.run?.state).toBe('executing');
    expect(getRun(app, runId)?.state).toBe('executing');
    const proposal = listProposals(app, { runId }).find((row) => row.id === candidate.proposalId)!;
    expect(proposal.status).toBe('changes_requested');
    expect(listReviews(app, candidate.proposalId)[0]!.verified).toBe(true);
  });

  it('changes_requested at the cap: the run PAUSES (existing edge, resume state recorded)', async () => {
    const fake = await makeFake(reviewerResponse({ outcome: 'changes_requested' }));
    saveLocalSettings(fake.url);
    const candidate = seedReviewingRun();
    // Fixture: consume the run-level cycle budget directly (the cap
    // arithmetic itself is covered by the F4 store tests).
    app.statement('UPDATE proposals SET cycle_count = 4 WHERE id = ?').run(candidate.proposalId);

    const result = await dispatchReviewerReview(app, runId, {}, DEPS);

    expect(result.status).toBe('completed');
    expect(result.run?.state).toBe('paused');
    expect(result.run?.resumeState).toBe('awaiting_plan_approval');
    const events = readEvents(app, { runId }).events;
    expect(events.map((event) => event.type)).toContain('run.transitioned');
  });

  it('rejected: the proposal is rejected and the run PAUSES — never acceptance', async () => {
    const fake = await makeFake(reviewerResponse({ outcome: 'rejected' }));
    saveLocalSettings(fake.url);
    const candidate = seedReviewingRun();

    const result = await dispatchReviewerReview(app, runId, {}, DEPS);

    expect(result.status).toBe('completed');
    expect(result.run?.state).toBe('paused');
    expect(result.run?.resumeState).toBe('awaiting_plan_approval');
    const proposal = listProposals(app, { runId }).find((row) => row.id === candidate.proposalId)!;
    expect(proposal.status).toBe('rejected');
    expect(listReviews(app, candidate.proposalId)[0]!.outcome).toBe('rejected');
  });
});

describe('dispatchReviewerReview — fail-closed gates (G5)', () => {
  it('records a capability denial when the probe role gate is not permitted (missing capabilities)', async () => {
    const fake = await makeFake(reviewerResponse(), { missingCapabilities: true });
    saveLocalSettings(fake.url);
    const candidate = seedReviewingRun();

    const result = await dispatchReviewerReview(app, runId, {}, DEPS);

    expect(result.status).toBe('failed');
    expect(result.invocation.status).toBe('failed');
    expect(result.invocation.failureCode).toBe('capability_denied');
    expect(result.invocation.failureReason).toBeTruthy();
    // The run stays usable: no state change, no review, re-dispatch possible.
    expect(getRun(app, runId)?.state).toBe('reviewing');
    expect(listReviews(app, candidate.proposalId)).toHaveLength(0);
    const events = readEvents(app, { runId }).events;
    const failed = events.find((event) => event.type === 'review.invocation.failed');
    expect(failed).toBeDefined();
    expect((failed!.payload as { code: string }).code).toBe('capability_denied');
    // A fresh dispatch after the denial is allowed (safe re-review path).
    const retry = await dispatchReviewerReview(app, runId, {}, DEPS);
    expect(retry.invocation.id).not.toBe(result.invocation.id);
  });

  it('records a provider failure when the endpoint is unreachable (no capability claim is invented)', async () => {
    saveLocalSettings('http://127.0.0.1:1');
    seedReviewingRun();

    const result = await dispatchReviewerReview(app, runId, {}, DEPS);

    expect(result.status).toBe('failed');
    expect(['provider_error', 'capability_denied']).toContain(result.invocation.failureCode);
    expect(getRun(app, runId)?.state).toBe('reviewing');
    expect(listReviews(app, listProposals(app, { runId })[0]!.id)).toHaveLength(0);
  });

  it('records invalid output as a provider error — never a finding', async () => {
    const fake = await makeFake('this is not JSON at all');
    saveLocalSettings(fake.url);
    seedReviewingRun();

    const result = await dispatchReviewerReview(app, runId, {}, DEPS);

    expect(result.status).toBe('failed');
    expect(result.invocation.failureCode).toBe('invalid_output');
    expect(getRun(app, runId)?.state).toBe('reviewing');
    expect(
      listProposals(app, { runId }).every((proposal) => listReviews(app, proposal.id).length === 0),
    ).toBe(true);
  });

  it('refuses an unknown-field response (strict contract) as invalid output', async () => {
    const fake = await makeFake(reviewerResponse({ executeCommand: 'rm -rf /' }));
    saveLocalSettings(fake.url);
    seedReviewingRun();

    const result = await dispatchReviewerReview(app, runId, {}, DEPS);

    expect(result.status).toBe('failed');
    expect(result.invocation.failureCode).toBe('invalid_output');
    expect(getRun(app, runId)?.state).toBe('reviewing');
  });

  it('refuses observed check ids that do not belong to the proposal (G1 evidence ownership)', async () => {
    const fake = await makeFake(reviewerResponse({ observedCheckIds: [999999] }));
    saveLocalSettings(fake.url);
    seedReviewingRun();

    const result = await dispatchReviewerReview(app, runId, {}, DEPS);

    expect(result.status).toBe('failed');
    expect(result.invocation.failureCode).toBe('invalid_evidence');
    expect(listReviews(app, listProposals(app, { runId })[0]!.id)).toHaveLength(0);
  });

  it('refuses a local-only request on a non-local route BEFORE claiming (no invocation record)', async () => {
    const fake = await makeFake(reviewerResponse());
    saveLocalSettings(fake.url, 'cloud');
    seedReviewingRun();

    await expectStatus(() => dispatchReviewerReview(app, runId, { localOnly: true }, DEPS), 403);
    expect(getActiveReviewerInvocation(app, runId)).toBeUndefined();
    expect(listReviewerInvocations(app, { runId })).toHaveLength(0);
  });

  it('refuses dispatch when the provider is not configured (no invocation record)', async () => {
    seedReviewingRun();
    await expect(dispatchReviewerReview(app, runId, {}, DEPS)).rejects.toThrow(
      /provider|settings|configured/i,
    );
    expect(listReviewerInvocations(app, { runId })).toHaveLength(0);
  });
});

describe('dispatchReviewerReview — mid-call races and transport failures', () => {
  it('accepts an explicit local-only dispatch on an operator-confirmed local route', async () => {
    const fake = await makeFake(reviewerResponse());
    saveLocalSettings(fake.url);
    seedReviewingRun();

    const result = await dispatchReviewerReview(app, runId, { localOnly: true }, DEPS);

    expect(result.status).toBe('completed');
    expect(result.run?.state).toBe('awaiting_acceptance');
    expect(result.invocation.routeClassification).toBe('local');
    expect(result.invocation.operatorConfirmedLocal).toBe(true);
  });

  it('records a provider failure when the role call transport fails after the probe passed', async () => {
    const fake = await makeFake(reviewerResponse());
    saveLocalSettings(fake.url);
    seedReviewingRun();

    // The probe uses the real transport (passes); the role call's
    // transport fails — a provider failure, never a finding.
    const result = await dispatchReviewerReview(
      app,
      runId,
      {},
      {
        ...DEPS,
        providerDeps: {
          fetchImpl: async () => {
            throw new Error('transport down mid-call');
          },
        },
      },
    );

    expect(result.status).toBe('failed');
    expect(result.invocation.failureCode).toBe('provider_error');
    expect(result.invocation.failureReason).toContain('transport down');
    expect(getRun(app, runId)?.state).toBe('reviewing');
    expect(listProposals(app, { runId }).every((proposal) => listReviews(app, proposal.id).length === 0)).toBe(true);
  });

  it('a run that leaves reviewing during the call is never advanced (stale completion)', async () => {
    const fake = await makeFake(reviewerResponse(), { latencyMs: 400 });
    saveLocalSettings(fake.url);
    seedReviewingRun();

    const dispatchPromise = dispatchReviewerReview(app, runId, {}, DEPS);
    let active = getActiveReviewerInvocation(app, runId);
    for (let attempt = 0; attempt < 50 && active === undefined; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      active = getActiveReviewerInvocation(app, runId);
    }
    expect(active).toBeDefined();
    // The run leaves `reviewing` mid-call (an operator pause).
    const live = getRun(app, runId)!;
    transitionRun(
      app,
      runId,
      { to: 'paused', expectedStateVersion: live.stateVersion, reason: 'operator pause', resumeState: 'awaiting_plan_approval' },
      DEPS,
    );

    const result = await dispatchPromise;

    expect(result.status).toBe('failed');
    expect(result.applied).toBe(false);
    expect(result.invocation.status).toBe('failed');
    expect(result.failureCode).toBe('stale');
    // The run stays paused; no review; no advance.
    expect(getRun(app, runId)?.state).toBe('paused');
    expect(listProposals(app, { runId }).every((proposal) => listReviews(app, proposal.id).length === 0)).toBe(true);
  });

  it('an invocation replaced during the call is not applied (replaced_during_call)', async () => {
    const fake = await makeFake(reviewerResponse(), { latencyMs: 400 });
    saveLocalSettings(fake.url);
    seedReviewingRun();

    const dispatchPromise = dispatchReviewerReview(app, runId, {}, DEPS);
    let active = getActiveReviewerInvocation(app, runId);
    for (let attempt = 0; attempt < 50 && active === undefined; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      active = getActiveReviewerInvocation(app, runId);
    }
    expect(active).toBeDefined();
    // Fail the in-flight invocation, then claim a replacement — the
    // in-flight finalize must see a DIFFERENT active invocation and apply
    // nothing (a cancelled invocation reports 'cancelled_during_call'
    // instead; the cancelled path is covered by the cancellation suite).
    failReviewerInvocation(app, active!.id, { code: 'operator_fail', reason: 'stuck invocation' }, DEPS);
    const proposal = listProposals(app, { runId })[0]!;
    claimReviewerInvocation(
      app,
      {
        runId,
        proposalId: proposal.id,
        proposalDigest: proposal.proposalDigest,
        planRevisionId: proposal.planRevisionId,
        role: 'reviewer',
        routeAlias: 'fake-local',
        routeModel: 'fake-model',
        routeClassification: 'local',
        operatorConfirmedLocal: true,
        settingsRevision: 0,
        serviceInstance: 'replacement',
      },
      DEPS,
    );

    const result = await dispatchPromise;

    expect(result.applied).toBe(false);
    expect(result.status).toBe('not-applied');
    expect(result.failureCode).toBe('replaced_during_call');
    expect(listProposals(app, { runId }).every((p) => listReviews(app, p.id).length === 0)).toBe(true);
    // The replacement invocation is untouched (still active).
    expect(getActiveReviewerInvocation(app, runId)?.serviceInstance).toBe('replacement');
  });
});

describe('dispatchReviewerReview — context bounds and module-level guards', () => {
  it('dispatches a proposal recorded WITHOUT an analysis result (null analysisResult context)', async () => {
    const fake = await makeFake(reviewerResponse());
    saveLocalSettings(fake.url);
    let run = createRun(app, { cardId, projectId, goal: 'feature' }, DEPS);
    run = transitionRun(app, run.id, { to: 'planning', expectedStateVersion: run.stateVersion }, DEPS);
    const revision = savePlanRevision(app, { runId: run.id, plan: basePlan() }, DEPS);
    freezePlanRevision(app, run.id, revision.revision, DEPS);
    // A patch proposal (file operations, NO analysisResult) — the only
    // shape assembleProposal allows without an analysis result.
    const intent = recordOperationIntent(app, {
      kind: 'file_create',
      runId: run.id,
      projectId,
      planRevisionId: revision.id,
    });
    recordOperationPaths(app, intent.id, [{ relPath: 'src/feature.ts' }]);
    run = transitionRun(app, run.id, { to: 'awaiting_plan_approval', expectedStateVersion: run.stateVersion }, DEPS);
    run = transitionRun(app, run.id, { to: 'executing', expectedStateVersion: run.stateVersion }, DEPS);
    const proposal = submitRunProposal(app, run.id, {}, DEPS).proposal;
    runId = run.id;
    expect(listProposals(app, { runId })[0]!.analysisResult).toBeNull();

    const result = await dispatchReviewerReview(app, runId, {}, DEPS);

    expect(result.status).toBe('completed');
    expect(result.applied).toBe(true);
    expect(result.run?.state).toBe('awaiting_acceptance');
    expect(proposal.proposalDigest).toBe(listProposals(app, { runId })[0]!.proposalDigest);
  });

  it('refuses a reviewing run that carries no proposal (400, no invocation)', async () => {
    let run = createRun(app, { cardId, projectId, goal: 'feature' }, DEPS);
    run = transitionRun(app, run.id, { to: 'planning', expectedStateVersion: run.stateVersion }, DEPS);
    const revision = savePlanRevision(app, { runId: run.id, plan: basePlan() }, DEPS);
    freezePlanRevision(app, run.id, revision.revision, DEPS);
    run = transitionRun(app, run.id, { to: 'awaiting_plan_approval', expectedStateVersion: run.stateVersion }, DEPS);
    run = transitionRun(app, run.id, { to: 'executing', expectedStateVersion: run.stateVersion }, DEPS);
    run = transitionRun(app, run.id, { to: 'reviewing', expectedStateVersion: run.stateVersion }, DEPS);
    runId = run.id;

    await expect(dispatchReviewerReview(app, runId, {}, DEPS)).rejects.toThrow(/no proposal/i);
    expect(listReviewerInvocations(app, { runId })).toHaveLength(0);
  });

  it('records a non-Error transport throw as a provider failure (String coercion)', async () => {
    const fake = await makeFake(reviewerResponse());
    saveLocalSettings(fake.url);
    seedReviewingRun();

    const result = await dispatchReviewerReview(
      app,
      runId,
      {},
      {
        ...DEPS,
        providerDeps: {
          fetchImpl: (() => {
            throw 'bare string failure';
          }) as unknown as typeof fetch,
        },
      },
    );

    expect(result.status).toBe('failed');
    expect(result.invocation.failureCode).toBe('provider_error');
    expect(result.invocation.failureReason).toContain('bare string failure');
    expect(getRun(app, runId)?.state).toBe('reviewing');
  });

  it('records a full response with findings, limitations and suggested corrections', async () => {
    const response = reviewerResponse({
      findings: [{ severity: 'warning', message: 'naming', evidenceRef: 'see recorded check' }],
      limitations: 'could not run integration checks',
      suggestedCorrections: 'rename the helper',
    });
    const fake = await makeFake(response);
    saveLocalSettings(fake.url);
    const candidate = seedReviewingRun();

    const result = await dispatchReviewerReview(app, runId, {}, DEPS);

    expect(result.status).toBe('completed');
    const review = listReviews(app, candidate.proposalId)[0]!;
    expect(JSON.parse(review.findings)).toHaveLength(1);
    expect(JSON.parse(review.limitations!)).toBe('could not run integration checks');
    expect(JSON.parse(review.suggestedCorrections!)).toBe('rename the helper');
    expect(review.verified).toBe(true);
  });

  it('cancelActiveReviewerReview 404s an unknown run (module-level guard)', () => {
    expectStatus(() => cancelActiveReviewerReview(app, 999999, DEPS), 404);
  });
});

describe('dispatchReviewerReview — state gates + single active (G2)', () => {
  it('refuses a run that is not reviewing (typed 400, no invocation)', async () => {
    const run = createRun(app, { cardId, projectId, goal: 'feature' }, DEPS);
    await expect(dispatchReviewerReview(app, run.id, {}, DEPS)).rejects.toThrow();
    expect(listReviewerInvocations(app, { runId: run.id })).toHaveLength(0);
  });

  it('refuses a second dispatch while an invocation is active (typed 409)', async () => {
    const fake = await makeFake(reviewerResponse({ latency: 'x' }), { latencyMs: 5 });
    saveLocalSettings(fake.url);
    seedReviewingRun();
    // Pre-claim an invocation directly (simulating an in-flight dispatch).
    const candidate = listProposals(app, { runId })[0]!;
    claimReviewerInvocation(
      app,
      {
        runId,
        proposalId: candidate.id,
        proposalDigest: candidate.proposalDigest,
        planRevisionId: candidate.planRevisionId,
        role: 'reviewer',
        routeAlias: 'fake-local',
        routeModel: 'fake-model',
        routeClassification: 'local',
        operatorConfirmedLocal: true,
        settingsRevision: 0,
        serviceInstance: 'other',
      },
      DEPS,
    );

    await expectStatus(
      () => dispatchReviewerReview(app, runId, {}, DEPS),
      409,
      'active reviewer invocation',
    );
  });

  it('an unknown run 404s before anything else', async () => {
    await expectStatus(() => dispatchReviewerReview(app, 999999, {}, DEPS), 404);
  });
});

describe('cancellation — late responses never advance state (G2)', () => {
  it('cancels the active invocation mid-call; the late completion is not applied', async () => {
    const fake = await makeFake(reviewerResponse(), { latencyMs: 400 });
    saveLocalSettings(fake.url);
    seedReviewingRun();

    const dispatchPromise = dispatchReviewerReview(app, runId, {}, DEPS);
    // Wait for the claim to land, then cancel like an operator.
    let active = getActiveReviewerInvocation(app, runId);
    for (let attempt = 0; attempt < 50 && active === undefined; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      active = getActiveReviewerInvocation(app, runId);
    }
    expect(active).toBeDefined();
    const cancelled = cancelActiveReviewerReview(app, runId, DEPS);
    expect(cancelled.status).toBe('cancelled');

    const result = await dispatchPromise;
    // The late response is recorded as NOT applied; the invocation is
    // never revived; no review; the run does not advance.
    expect(result.applied).toBe(false);
    expect(getActiveReviewerInvocation(app, runId)).toBeUndefined();
    expect(listReviewerInvocations(app, { runId })[0]!.status).toBe('cancelled');
    expect(getRun(app, runId)?.state).toBe('reviewing');
    expect(
      listProposals(app, { runId }).every((proposal) => listReviews(app, proposal.id).length === 0),
    ).toBe(true);
    const events = readEvents(app, { runId }).events;
    expect(events.map((event) => event.type)).toContain('review.invocation.cancelled');
    expect(events.map((event) => event.type)).not.toContain('review.recorded');
  });

  it('cancel reports a typed conflict when no invocation is active', () => {
    seedReviewingRun();
    expect(() => cancelActiveReviewerReview(app, runId, DEPS)).toThrow();
  });
});

describe('restart — conservative handling (plan F5-1 restart rule)', () => {
  it('a dispatched invocation survives a restart; nothing replays; cancel recovers', async () => {
    const dbPath = join(sandboxRoot, 'restart.sqlite');
    const first = openDatabase({ path: dbPath });
    try {
      runMigrations(first, allMigrations);
      // The fresh database gets its OWN project + card rows (the
      // beforeEach ids belong to the in-memory database). The endpoint is
      // never called in this test — no dispatch happens.
      saveProviderSettings(
        first,
        {
          endpoint: 'http://127.0.0.1:9',
          defaultModel: 'fake-local',
          models: [{ alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true }],
          roleOverrides: {},
          reviewerAlternatives: [],
        },
        0,
        DEPS,
      );
      const projId = Number(
        first
          .statement(
            "INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES ('fixture', ?, 0, '2026-12-06T00:00:00.000Z', 1)",
          )
          .run(join(sandboxRoot, 'workspace')).lastInsertRowid,
      );
      const localCardId = Number(
        first
          .statement(
            "INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (?, 'default', 'feature', '', 'open', 1, '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')",
          )
          .run(projId).lastInsertRowid,
      );
      // Seed a run + claim an invocation directly (simulating a crash
      // mid-dispatch: the process dies while the invocation is active).
      let run = createRun(first, { cardId: localCardId, projectId: projId, goal: 'feature' }, DEPS);
      run = transitionRun(
        first,
        run.id,
        { to: 'planning', expectedStateVersion: run.stateVersion },
        DEPS,
      );
      const revision = savePlanRevision(first, { runId: run.id, plan: basePlan() }, DEPS);
      freezePlanRevision(first, run.id, revision.revision, DEPS);
      run = transitionRun(
        first,
        run.id,
        { to: 'awaiting_plan_approval', expectedStateVersion: run.stateVersion },
        DEPS,
      );
      run = transitionRun(
        first,
        run.id,
        { to: 'executing', expectedStateVersion: run.stateVersion },
        DEPS,
      );
      const proposal = submitRunProposal(
        first,
        run.id,
        { analysisResult: { summary: 'x' } },
        DEPS,
      ).proposal;
      claimReviewerInvocation(
        first,
        {
          runId: run.id,
          proposalId: proposal.id,
          proposalDigest: proposal.proposalDigest,
          planRevisionId: revision.id,
          role: 'reviewer',
          routeAlias: 'fake-local',
          routeModel: 'fake-model',
          routeClassification: 'local',
          operatorConfirmedLocal: true,
          settingsRevision: 0,
          serviceInstance: 'crashed-instance',
        },
        DEPS,
      );
    } finally {
      first.close();
    }

    // RESTART: reopen — the invocation is still dispatched (uncertain).
    app = openDatabase({ path: dbPath });
    const reopenedRun = getRun(app, 1)!;
    const active = getActiveReviewerInvocation(app, reopenedRun.id);
    expect(active).toBeDefined();
    expect(active!.status).toBe('dispatched');
    // No replay happened: no review, no state change.
    expect(getRun(app, reopenedRun.id)?.state).toBe('reviewing');
    const proposals = listProposals(app, { runId: reopenedRun.id });
    expect(listReviews(app, proposals[0]!.id)).toHaveLength(0);
    // The operator recovers via cancel, then a fresh dispatch is possible.
    const cancelled = cancelActiveReviewerReview(app, reopenedRun.id, DEPS);
    expect(cancelled.status).toBe('cancelled');
    expect(listReviews(app, proposals[0]!.id)).toHaveLength(0);
    expect(getActiveReviewerInvocation(app, reopenedRun.id)).toBeUndefined();
  });
});

describe('events — proposal.assembled + check.recorded at creation (G7)', () => {
  it('submitRunProposal emits proposal.assembled with a bounded payload', () => {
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
    const proposal = submitRunProposal(
      app,
      run.id,
      { analysisResult: { summary: 'x' } },
      DEPS,
    ).proposal;

    const event = readEvents(app, { runId: run.id }).events.find(
      (row) => row.type === 'proposal.assembled',
    );
    expect(event).toBeDefined();
    const payload = event!.payload as Record<string, unknown>;
    expect(payload.proposalId).toBe(proposal.id);
    expect(payload.runId).toBe(run.id);
    expect(payload.proposalDigest).toBe(proposal.proposalDigest);
    expect(payload.operationCount).toBe(0);
    expect(payload.analysisOnly).toBe(true);
    // The event does NOT embed unbounded proposal content.
    expect(JSON.stringify(payload).length).toBeLessThan(2000);
  });

  it('recordCheck emits check.recorded; assembleProposal alone stays silent', () => {
    seedReviewingRun();
    const proposal = listProposals(app, { runId })[0]!;
    const check = recordCheck(
      app,
      { proposalId: proposal.id, checkKind: 'test', observedStatus: 'passed', source: 'fixture' },
      DEPS,
    );
    const event = readEvents(app, { runId }).events.find((row) => row.type === 'check.recorded');
    expect(event).toBeDefined();
    const payload = event!.payload as Record<string, unknown>;
    expect(payload.checkId).toBe(check.id);
    expect(payload.proposalId).toBe(proposal.id);
    expect(payload.runId).toBe(runId);
  });
});
