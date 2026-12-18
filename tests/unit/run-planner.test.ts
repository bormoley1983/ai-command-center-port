/**
 * F3.4 planner orchestration unit tests.
 *
 * The route-level tests (run-routes) drive the reachable HTTP surface;
 * this file covers the planner branches the routes cannot reach yet —
 * the acceptance transitions (review orchestration lands in F5) and
 * the command-blocker resolution (command execution lands in F4) — by
 * driving runs through the STORE and calling the orchestration
 * services directly. Also covers: replanning from `planning`, planRun
 * provider/schema failures, and the foreign-question guard.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { startLitellmFake, type LitellmFake } from '../../src/server/provider/fake.js';
import type { ProviderSettings } from '../../src/server/provider/settings.js';
import type { ProviderError } from '../../src/server/provider/errors.js';
import {
  addQuestion,
  createRun,
  freezePlanRevision,
  getActiveCommandApproval,
  getPlanRevision,
  getRun,
  listDecisions,
  recordCommandApproval,
  savePlanRevision,
  transitionRun,
  type RunRecord,
} from '../../src/server/runs/store.js';
import { assembleProposal } from '../../src/server/proposals/store.js';
import {
  claimReviewerInvocation,
  completeReviewerInvocation,
  recordVerifiedReview,
} from '../../src/server/review/invocations.js';
import type { ResolvedCommandDisplay } from '../../src/server/commands/gate.js';
import {
  answerRunQuestion,
  applyDecision,
  askRunQuestion,
  planRun,
} from '../../src/server/runs/planner.js';
import type { PlanRevisionInput } from '../../src/server/runs/plan-schema.js';

let app: AppDatabase;
let sandboxRoot: string;
let projectId: number;
let cardId: number;
const liveFakes: LitellmFake[] = [];

const ACTOR = 'test-owner';

beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  sandboxRoot = mkdtempSync(join(tmpdir(), 'acc-run-planner-'));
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
  rmSync(sandboxRoot, { recursive: true, force: true });
});

const DEPS = { actor: ACTOR };

function validPlan(): PlanRevisionInput {
  return {
    goal: 'Implement the feature',
    steps: [
      {
        kind: 'files',
        changes: [{ operation: 'create', path: 'src/feature.ts' }],
        dependencies: [],
        checkResources: [],
        checkFiles: [],
        checks: '',
        reason: 'implements the feature',
      },
    ],
    roleAssignments: { coordinator: 'fake-local', worker: 'fake-local', reviewer: 'fake-local' },
    readScope: ['src/'],
    commands: [],
  };
}

function coordinatorSettings(endpoint: string): ProviderSettings {
  return {
    endpoint,
    defaultModel: 'fake-local',
    models: [{ alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true }],
    roleOverrides: {},
    reviewerAlternatives: [],
    revision: 1,
    updatedAt: '2026-12-06T00:00:00.000Z',
  };
}

/** A resolved command display snapshot (the shape requestCommandApproval persists). */
function commandApprovalDisplay(commandId: string): ResolvedCommandDisplay {
  return {
    commandId,
    executable: '/workspace/run-1/bin/tool',
    plannedExecutable: 'tool',
    arguments: ['--flag', 'value'],
    workingDirectory: '/workspace/run-1',
    plannedWorkingDirectory: '.',
    purpose: 'test command',
    containment: 'contained',
    accessEffects: ['executes /workspace/run-1/bin/tool with 2 argument(s)'],
    containmentStatus: {
      mode: 'contained',
      available: false,
      reason: 'required capabilities not supported: process.containment=unsupported',
      capabilities: [{ id: 'process.containment', status: 'unsupported' }],
    },
  };
}

function newRun(): number {
  return createRun(app, { cardId, projectId, goal: 'feature' }, DEPS).id;
}

/** Drive a run through a transition chain; returns its current record. */
function drive(runId: number, ...to: Array<Parameters<typeof transitionRun>[2]['to']>): RunRecord {
  let run = getRun(app, runId)!;
  for (const state of to) {
    run = transitionRun(app, runId, { to: state, expectedStateVersion: run.stateVersion }, DEPS);
  }
  return run;
}

function expectStatus(fn: () => unknown, statusCode: number): void {
  try {
    fn();
    expect.unreachable('expected a throw');
  } catch (error) {
    expect((error as ProviderError).statusCode).toBe(statusCode);
  }
}

describe('applyDecision — acceptance transitions (F5 orchestration surface)', () => {
  /** F5-1: the acceptance decision is gated — it needs a proposal, and
   *  `accept` requires the targetDigest + a VERIFIED approved review.
   *  Build the frozen plan, the analysis-only proposal and the verified
   *  chain at the store level (exactly what the dispatch module
   *  produces). None of these steps transitions the run, so the drive
   *  version counts below stay unchanged. */
  function seedAcceptanceFixture(runId: number): { proposalDigest: string } {
    const revision = savePlanRevision(
      app,
      {
        runId,
        plan: {
          goal: 'feature',
          steps: [],
          roleAssignments: { coordinator: 'local', worker: 'local', reviewer: 'local' },
          readScope: [],
          commands: [],
        },
      },
      DEPS,
    );
    freezePlanRevision(app, runId, revision.revision, DEPS);
    const proposal = assembleProposal(app, { runId, analysisResult: { summary: 'done' } }, DEPS);
    const invocation = claimReviewerInvocation(
      app,
      {
        runId,
        proposalId: proposal.id,
        proposalDigest: proposal.proposalDigest,
        planRevisionId: revision.id,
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
    return { proposalDigest: proposal.proposalDigest };
  }

  it('accept moves awaiting_acceptance -> accepted (the unified analysis-only acceptance)', () => {
    const runId = newRun();
    const { proposalDigest } = seedAcceptanceFixture(runId);
    drive(
      runId,
      'planning',
      'awaiting_plan_approval',
      'executing',
      'reviewing',
      'awaiting_acceptance',
    );
    const outcome = applyDecision(
      app,
      {
        runId,
        kind: 'acceptance',
        decision: 'accept',
        expectedRunVersion: 6,
        targetDigest: proposalDigest,
      },
      DEPS,
    );
    // F5 remediation slice 1 (finding 2): the generic acceptance
    // decision routes through the SAME policy as the dedicated
    // acceptance endpoint — an analysis-only accept lands on the
    // terminal `accepted` state, NOT the premature `applying` state
    // (reserved for F6's authorized patch attempt).
    expect(outcome.run.state).toBe('accepted');
    expect(outcome.transition).toEqual({ from: 'awaiting_acceptance', to: 'accepted' });
  });

  it('reject moves awaiting_acceptance -> executing (new attempt)', () => {
    const runId = newRun();
    seedAcceptanceFixture(runId);
    drive(
      runId,
      'planning',
      'awaiting_plan_approval',
      'executing',
      'reviewing',
      'awaiting_acceptance',
    );
    const outcome = applyDecision(
      app,
      {
        runId,
        kind: 'acceptance',
        decision: 'reject',
        expectedRunVersion: 6,
        reason: 'patch rejected',
      },
      DEPS,
    );
    expect(outcome.run.state).toBe('executing');
    expect(outcome.transition).toEqual({ from: 'awaiting_acceptance', to: 'executing' });
  });

  it("refuses an ACCEPT decision outside the acceptance state (typed 400 — the dedicated route's state precondition; nothing recorded)", () => {
    // F5 remediation slice 1 review round 1 (P1): the generic accept
    // fails closed for EVERY state outside awaiting_acceptance BEFORE
    // recordDecision — the SAME state precondition as the dedicated
    // acceptance endpoint. A patch-bearing (or any) accept can never be
    // persisted outside the acceptance state.
    const runId = newRun();
    drive(runId, 'planning', 'awaiting_plan_approval');
    expectStatus(
      () =>
        applyDecision(
          app,
          { runId, kind: 'acceptance', decision: 'accept', expectedRunVersion: 3 },
          DEPS,
        ),
      400,
    );
    expect(getRun(app, runId)?.state).toBe('awaiting_plan_approval');
    expect(listDecisions(app, runId)).toHaveLength(0);
  });

  it('refuses an unknown acceptance decision value (400)', () => {
    const runId = newRun();
    expectStatus(
      () =>
        applyDecision(
          app,
          { runId, kind: 'acceptance', decision: 'maybe', expectedRunVersion: 1 },
          DEPS,
        ),
      400,
    );
  });
});

describe('applyDecision — command blocker resolution (F4 execution surface)', () => {
  it('grant resolves awaiting_command_approval -> executing', () => {
    const runId = newRun();
    drive(runId, 'planning', 'awaiting_plan_approval', 'executing', 'awaiting_command_approval');
    // F4 review #2 (P1): command grants bind the approved revision +
    // the planned command — seed a plan revision for the binding.
    savePlanRevision(app, { runId, plan: validPlan() }, DEPS);
    const outcome = applyDecision(
      app,
      {
        runId,
        kind: 'command',
        decision: 'grant',
        expectedRunVersion: 5,
        targetPlanRevision: 1,
        grant: {
          commandId: 'cmd-1',
          executable: 'npm',
          arguments: ['test'],
          workingDirectory: '.',
          effectivePolicy: 'contained',
        },
      },
      DEPS,
    );
    expect(outcome.run.state).toBe('executing');
    expect(outcome.transition).toEqual({ from: 'awaiting_command_approval', to: 'executing' });
  });

  it('deny resolves the blocker back to executing (explicit outcome)', () => {
    const runId = newRun();
    drive(runId, 'planning', 'awaiting_plan_approval', 'executing', 'awaiting_command_approval');
    const outcome = applyDecision(
      app,
      { runId, kind: 'command', decision: 'deny', expectedRunVersion: 5 },
      DEPS,
    );
    expect(outcome.run.state).toBe('executing');
    expect(outcome.transition).toEqual({ from: 'awaiting_command_approval', to: 'executing' });
  });

  it('resolves the pending command approval when the decision applies (Gap 2)', () => {
    const runId = newRun();
    drive(runId, 'planning', 'awaiting_plan_approval', 'executing', 'awaiting_command_approval');
    // The pending approval (as requestCommandApproval would record it).
    recordCommandApproval(
      app,
      { runId, commandId: 'cmd-1', display: commandApprovalDisplay('cmd-1') },
      DEPS,
    );
    savePlanRevision(app, { runId, plan: validPlan() }, DEPS);
    const outcome = applyDecision(
      app,
      {
        runId,
        kind: 'command',
        decision: 'grant',
        expectedRunVersion: 5,
        targetPlanRevision: 1,
        grant: {
          commandId: 'cmd-1',
          executable: 'npm',
          arguments: ['test'],
          workingDirectory: '.',
          effectivePolicy: 'contained',
        },
      },
      DEPS,
    );
    expect(outcome.run.state).toBe('executing');
    // The decision path resolved the pending approval (granted) — it is
    // no longer pending, so the run detail stops showing it.
    expect(getActiveCommandApproval(app, runId)).toBeUndefined();
    const statuses = app
      .statement<{ status: string }>('SELECT status FROM command_approvals WHERE run_id = ?')
      .all(runId)
      .map((row) => row.status);
    expect(statuses).toEqual(['granted']);
  });

  it('refuses an unknown command decision value (400)', () => {
    const runId = newRun();
    // 'approve' is not part of the command vocabulary (grant|deny).
    expectStatus(
      () =>
        applyDecision(
          app,
          { runId, kind: 'command', decision: 'approve', expectedRunVersion: 1 },
          DEPS,
        ),
      400,
    );
  });
});

describe('planRun — orchestration branches', () => {
  it('replans from `planning` without a transition (rejection -> new revision)', async () => {
    const endpoint = await startLitellmFake({ responseText: JSON.stringify(validPlan()) });
    liveFakes.push(endpoint);
    const runId = newRun();
    drive(runId, 'planning');
    const outcome = await planRun(
      app,
      coordinatorSettings(endpoint.url),
      {
        runId,
        expectedStateVersion: 2,
      },
      DEPS,
    );
    expect(outcome.outcome).toBe('plan-submitted');
    expect(outcome.run.state).toBe('awaiting_plan_approval');
    expect(outcome.planRevision?.revision).toBe(1);
  });

  it('refuses planning from a non-planning state (400)', async () => {
    const endpoint = await startLitellmFake({ responseText: JSON.stringify(validPlan()) });
    liveFakes.push(endpoint);
    const runId = newRun();
    drive(runId, 'planning', 'awaiting_plan_approval');
    await expect(
      planRun(app, coordinatorSettings(endpoint.url), { runId, expectedStateVersion: 3 }, DEPS),
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it.each([
    ['  Use the existing release checklist.  ', 'Context: Use the existing release checklist.'],
    ['   ', null],
  ])(
    'passes only meaningful context to a local-only planner (%j)',
    async (planContext, context) => {
      const endpoint = await startLitellmFake({ responseText: JSON.stringify(validPlan()) });
      liveFakes.push(endpoint);
      const runId = newRun();

      const outcome = await planRun(
        app,
        coordinatorSettings(endpoint.url),
        { runId, expectedStateVersion: 1, localOnly: true },
        { ...DEPS, planContext },
      );

      expect(outcome.outcome).toBe('plan-submitted');
      const request = endpoint.requests().find(({ method }) => method === 'POST');
      const body = request?.body as { messages: { role: string; content: string }[] };
      const prompt = body.messages.find(({ role }) => role === 'user')?.content;
      expect(prompt).toContain('Goal:');
      if (context === null) {
        expect(prompt).not.toContain('Context:');
      } else {
        expect(prompt?.split('\n')).toContain(context);
      }
    },
  );

  it('404s an unknown run', async () => {
    const endpoint = await startLitellmFake({ responseText: JSON.stringify(validPlan()) });
    liveFakes.push(endpoint);
    await expect(
      planRun(
        app,
        coordinatorSettings(endpoint.url),
        { runId: 999, expectedStateVersion: 1 },
        DEPS,
      ),
    ).rejects.toMatchObject({ statusCode: 404 });
  });

  it('409s a stale expected state version', async () => {
    const endpoint = await startLitellmFake({ responseText: JSON.stringify(validPlan()) });
    liveFakes.push(endpoint);
    const runId = newRun();
    await expect(
      planRun(app, coordinatorSettings(endpoint.url), { runId, expectedStateVersion: 99 }, DEPS),
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  it('fails the run when the coordinator output is schema-invalid JSON', async () => {
    // Valid JSON, invalid plan shape: the schema check fails the run.
    const endpoint = await startLitellmFake({ responseText: JSON.stringify({ goal: 42 }) });
    liveFakes.push(endpoint);
    const runId = newRun();
    const outcome = await planRun(
      app,
      coordinatorSettings(endpoint.url),
      {
        runId,
        expectedStateVersion: 1,
      },
      DEPS,
    );
    expect(outcome.outcome).toBe('provider-failed');
    expect(outcome.run.state).toBe('failed');
    expect(outcome.providerFailure).toContain('goal');
  });

  it('fails the run when the provider call throws (transport)', async () => {
    // A closed endpoint: the transport failure fails the run.
    const endpoint = await startLitellmFake({ responseText: JSON.stringify(validPlan()) });
    const url = endpoint.url;
    await endpoint.close();
    const runId = newRun();
    const outcome = await planRun(
      app,
      coordinatorSettings(url),
      {
        runId,
        expectedStateVersion: 1,
      },
      DEPS,
    );
    expect(outcome.outcome).toBe('provider-failed');
    expect(outcome.run.state).toBe('failed');
    expect(outcome.providerFailure).toContain('unreachable');
  });
});

describe('plan approval targets the revision awaiting approval (F3 review P1)', () => {
  it('refuses approving a rejected (stale, unfrozen) revision after a replan', async () => {
    const endpoint = await startLitellmFake({ responseText: JSON.stringify(validPlan()) });
    liveFakes.push(endpoint);
    const runId = newRun();
    // Revision 1 submitted -> awaiting.
    const first = await planRun(
      app,
      coordinatorSettings(endpoint.url),
      { runId, expectedStateVersion: 1 },
      DEPS,
    );
    expect(first.planRevision?.revision).toBe(1);
    expect(first.run.state).toBe('awaiting_plan_approval');
    // Reject revision 1 -> planning. Reject does NOT freeze: revision 1
    // stays unfrozen (that is exactly what made it approvable).
    const rejected = applyDecision(
      app,
      {
        runId,
        kind: 'plan',
        decision: 'reject',
        expectedRunVersion: first.run.stateVersion,
        targetPlanRevision: 1,
      },
      DEPS,
    );
    expect(rejected.run.state).toBe('planning');
    expect(getPlanRevision(app, runId, 1)?.frozen).toBe(false);
    // Replan -> revision 2 -> awaiting.
    const replanned = await planRun(
      app,
      coordinatorSettings(endpoint.url),
      { runId, expectedStateVersion: rejected.run.stateVersion },
      DEPS,
    );
    expect(replanned.planRevision?.revision).toBe(2);
    // Approving the STALE revision 1 with the CURRENT run version must
    // be refused — it is no longer the revision awaiting approval.
    expect(() =>
      applyDecision(
        app,
        {
          runId,
          kind: 'plan',
          decision: 'approve',
          expectedRunVersion: replanned.run.stateVersion,
          targetPlanRevision: 1,
        },
        DEPS,
      ),
    ).toThrow(/not the revision awaiting approval/);
    // The run is unchanged: still awaiting, revision 1 NOT frozen.
    expect(getRun(app, runId)?.state).toBe('awaiting_plan_approval');
    expect(getPlanRevision(app, runId, 1)?.frozen).toBe(false);
    // Approving the CURRENT revision 2 succeeds (freezes + executes).
    const approved = applyDecision(
      app,
      {
        runId,
        kind: 'plan',
        decision: 'approve',
        expectedRunVersion: replanned.run.stateVersion,
        targetPlanRevision: 2,
      },
      DEPS,
    );
    expect(approved.run.state).toBe('executing');
    expect(getPlanRevision(app, runId, 2)?.frozen).toBe(true);
  });
});

describe('one run launches one coordinator call (F3 review P2)', () => {
  it('refuses a second concurrent planning request before it reaches the provider', async () => {
    // latencyMs keeps the first coordinator call in flight while the
    // second request arrives (the fake records each received request).
    const endpoint = await startLitellmFake({
      responseText: JSON.stringify(validPlan()),
      latencyMs: 50,
    });
    liveFakes.push(endpoint);
    const runId = newRun();
    // First planning call reaches the provider and waits.
    const first = planRun(
      app,
      coordinatorSettings(endpoint.url),
      { runId, expectedStateVersion: 1 },
      DEPS,
    );
    // A second request (fresh key, the CURRENT run version) must be
    // refused by the in-flight guard — it never reaches the provider.
    const second = planRun(
      app,
      coordinatorSettings(endpoint.url),
      { runId, expectedStateVersion: getRun(app, runId)?.stateVersion ?? 1 },
      DEPS,
    );
    await expect(second).rejects.toMatchObject({ statusCode: 409 });
    const outcome = await first;
    expect(outcome.outcome).toBe('plan-submitted');
    // Exactly ONE provider call and ONE revision committed.
    expect(endpoint.requests().length).toBe(1);
    expect(outcome.planRevision?.revision).toBe(1);
    expect(getRun(app, runId)?.state).toBe('awaiting_plan_approval');
  });
});

describe('question flow guards', () => {
  it('answerRunQuestion refuses a question from another run (400)', () => {
    const runA = newRun();
    const runB = newRun();
    drive(runA, 'planning', 'awaiting_plan_approval', 'executing');
    const revision = savePlanRevision(app, { runId: runA, plan: validPlan() }, DEPS);
    const question = addQuestion(
      app,
      { runId: runA, planRevisionId: revision.id, question: 'Which one?' },
      DEPS,
    );
    try {
      answerRunQuestion(
        app,
        { runId: runB, questionId: question.id, answer: 'x', expectedStateVersion: 1 },
        DEPS,
      );
      expect.unreachable('expected a throw');
    } catch (error) {
      expect((error as ProviderError).statusCode).toBe(400);
      expect((error as Error).message).toContain('belongs to run');
    }
  });

  it('askRunQuestion moves executing -> awaiting_answer and back', () => {
    const runId = newRun();
    drive(runId, 'planning', 'awaiting_plan_approval', 'executing');
    const revision = savePlanRevision(app, { runId, plan: validPlan() }, DEPS);
    const asked = askRunQuestion(
      app,
      { runId, planRevisionId: revision.id, question: 'Which one?', expectedStateVersion: 4 },
      DEPS,
    );
    expect(asked.run.state).toBe('awaiting_answer');
    const answered = answerRunQuestion(
      app,
      { runId, questionId: asked.question.id, answer: 'SQLite', expectedStateVersion: 5 },
      DEPS,
    );
    expect(answered.run.state).toBe('executing');
    expect(answered.question.state).toBe('answered');
  });
});
