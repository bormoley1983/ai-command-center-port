/**
 * F3.3 run store integration tests.
 *
 * Exercises the durable run state against a real migrated SQLite
 * database (in-memory + file for the restart case):
 *
 * - createRun: card/project validation, draft state, run-scoped event;
 * - transitionRun: the lifecycle table + expected state version
 *   (typed 409 — M0-03 "approvals for old revisions do not start extra
 *   work"), paused resume-state recording/clearing, full happy-path
 *   chain;
 * - plan revisions: per-run numbering, schema-version pinning,
 *   idempotent freezing;
 * - blocked questions: once-only answering;
 * - decisions: expected-run-version check, command-grant bindings,
 *   explicit supersession;
 * - event scoping: run events carry run_id and are isolated per run
 *   while board events stay unscoped; the global seq remains the
 *   cursor basis;
 * - persistence across a database reopen.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { readEvents } from '../../src/server/board/events.js';
import { RunError } from '../../src/server/runs/errors.js';
import { PLAN_SCHEMA_VERSION, type WritePlanStep } from '../../src/server/runs/plan-schema.js';
import {
  addQuestion,
  answerQuestion,
  createRun,
  freezePlanRevision,
  getActiveCommandApproval,
  getPlanRevision,
  getRun,
  listDecisions,
  listPlanRevisions,
  listQuestions,
  listRunsForCard,
  recordCommandApproval,
  recordDecision,
  resolveCommandApproval,
  savePlanRevision,
  supersedeDecision,
  transitionRun,
} from '../../src/server/runs/store.js';
import type { ResolvedCommandDisplay } from '../../src/server/commands/gate.js';
import type { PlanRevisionInput } from '../../src/server/runs/plan-schema.js';

let app: AppDatabase;
let sandboxRoot: string;
let projectId: number;
let cardId: number;

const ACTOR = 'test-owner';
const CLOCK = (): Date => new Date('2026-12-06T00:00:00.000Z');

beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  sandboxRoot = mkdtempSync(join(tmpdir(), 'acc-run-store-'));
  ({ projectId, cardId } = insertFixtures(app));
});

/**
 * Fixture project + card rows (direct inserts — the run store validates
 * their EXISTENCE, not their creation). Used for the in-memory database
 * and for the restart test's file database.
 */
function insertFixtures(db: AppDatabase): { projectId: number; cardId: number } {
  const projectId = Number(
    db
      .statement(
        "INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES ('fixture', ?, 0, '2026-12-06T00:00:00.000Z', 1)",
      )
      .run(join(sandboxRoot, 'workspace')).lastInsertRowid,
  );
  const cardId = Number(
    db
      .statement(
        "INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (?, 'default', 'feature', '', 'open', 1, '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')",
      )
      .run(projectId).lastInsertRowid,
  );
  return { projectId, cardId };
}

afterEach(() => {
  app.close();
  rmSync(sandboxRoot, { recursive: true, force: true });
});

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
      } satisfies WritePlanStep,
    ],
    roleAssignments: {
      coordinator: 'local-main',
      worker: 'local-main',
      reviewer: 'reviewer-alt',
    },
    readScope: ['src/'],
    commands: [],
  };
}

function expectRunError(fn: () => unknown, statusCode: number, messagePart?: string): void {
  try {
    fn();
    expect.unreachable('expected a RunError/BoardError');
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    expect((error as RunError).statusCode).toBe(statusCode);
    if (messagePart !== undefined) {
      expect((error as Error).message).toContain(messagePart);
    }
  }
}

function eventCount(type: string, runId?: number): number {
  const row = app
    .statement<{ c: number }>(
      runId === undefined
        ? 'SELECT COUNT(*) AS c FROM events WHERE type = ?'
        : 'SELECT COUNT(*) AS c FROM events WHERE type = ? AND run_id = ?',
    )
    .get(...(runId === undefined ? [type] : [type, runId]))!;
  return row.c;
}

/**
 * A resolved command display snapshot for the command-approval store
 * tests (the shape `requestCommandApproval` persists). `containmentStatus`
 * models the FAIL-CLOSED production default (no verified containment
 * adapter -> unavailable).
 */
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

describe('createRun', () => {
  it('creates a draft run with a run-scoped event', () => {
    const run = createRun(
      app,
      { cardId, projectId, goal: '  Implement the feature  ' },
      {
        actor: ACTOR,
        now: CLOCK,
      },
    );
    expect(run.state).toBe('draft');
    expect(run.stateVersion).toBe(1);
    expect(run.goal).toBe('Implement the feature');
    expect(run.cardId).toBe(cardId);
    expect(run.resumeState).toBeNull();
    expect(eventCount('run.created', run.id)).toBe(1);
    // The event is scoped to the run.
    const page = readEvents(app, { runId: run.id });
    expect(page.events).toHaveLength(1);
    expect(page.events[0]?.type).toBe('run.created');
    expect(page.events[0]?.runId).toBe(run.id);
  });

  it('rejects an empty goal (400) and unknown card/project (404)', () => {
    expectRunError(() => createRun(app, { cardId, projectId, goal: '  ' }, { actor: ACTOR }), 400);
    expectRunError(
      () => createRun(app, { cardId: 999, projectId, goal: 'x' }, { actor: ACTOR }),
      404,
    );
    expectRunError(
      () => createRun(app, { cardId, projectId: 999, goal: 'x' }, { actor: ACTOR }),
      404,
    );
  });

  it('keeps retry history separate per card (identities stay separate)', () => {
    const first = createRun(app, { cardId, projectId, goal: 'first' }, { actor: ACTOR });
    const second = createRun(app, { cardId, projectId, goal: 'retry' }, { actor: ACTOR });
    expect(first.id).not.toBe(second.id);
    expect(listRunsForCard(app, cardId).map((run) => run.id)).toEqual([first.id, second.id]);
  });
});

describe('transitionRun', () => {
  it('walks the full happy path with version bumps', () => {
    let run = createRun(app, { cardId, projectId, goal: 'feature' }, { actor: ACTOR });
    const steps = [
      'planning',
      'awaiting_plan_approval',
      'executing',
      'reviewing',
      'awaiting_acceptance',
      'applying',
      'accepted',
    ] as const;
    for (const [index, to] of steps.entries()) {
      run = transitionRun(
        app,
        run.id,
        { to, expectedStateVersion: run.stateVersion },
        {
          actor: ACTOR,
          now: CLOCK,
        },
      );
      expect(run.state, to).toBe(to);
      expect(run.stateVersion).toBe(index + 2);
    }
    expect(eventCount('run.transitioned', run.id)).toBe(steps.length);
  });

  it('refuses a stale expected version (typed 409 — M0-03)', () => {
    const run = createRun(app, { cardId, projectId, goal: 'feature' }, { actor: ACTOR });
    transitionRun(app, run.id, { to: 'planning', expectedStateVersion: 1 }, { actor: ACTOR });
    expectRunError(
      () =>
        transitionRun(
          app,
          run.id,
          { to: 'awaiting_plan_approval', expectedStateVersion: 1 },
          { actor: ACTOR },
        ),
      409,
      'expected state version 1, found 2',
    );
  });

  it('refuses transitions outside the table (400) and unknown states (400)', () => {
    const run = createRun(app, { cardId, projectId, goal: 'feature' }, { actor: ACTOR });
    expectRunError(
      () =>
        transitionRun(app, run.id, { to: 'executing', expectedStateVersion: 1 }, { actor: ACTOR }),
      400,
      'not allowed',
    );
    expectRunError(
      () =>
        transitionRun(
          app,
          run.id,
          { to: 'bogus' as never, expectedStateVersion: 1 },
          { actor: ACTOR },
        ),
      400,
    );
    expectRunError(
      () => transitionRun(app, 999, { to: 'planning', expectedStateVersion: 1 }, { actor: ACTOR }),
      404,
    );
  });

  it('records the resume state for paused and clears it when leaving', () => {
    let run = createRun(app, { cardId, projectId, goal: 'feature' }, { actor: ACTOR });
    run = transitionRun(
      app,
      run.id,
      { to: 'planning', expectedStateVersion: run.stateVersion },
      { actor: ACTOR },
    );
    run = transitionRun(
      app,
      run.id,
      { to: 'awaiting_plan_approval', expectedStateVersion: run.stateVersion },
      { actor: ACTOR },
    );
    run = transitionRun(
      app,
      run.id,
      { to: 'executing', expectedStateVersion: run.stateVersion },
      { actor: ACTOR },
    );

    // Pausing requires the resume state.
    expectRunError(
      () =>
        transitionRun(
          app,
          run.id,
          { to: 'paused', expectedStateVersion: run.stateVersion },
          { actor: ACTOR },
        ),
      400,
      'resume state',
    );
    run = transitionRun(
      app,
      run.id,
      {
        to: 'paused',
        expectedStateVersion: run.stateVersion,
        resumeState: 'executing',
        resumeReason: 'sustained tool activity checkpoint',
      },
      { actor: ACTOR },
    );
    expect(run.resumeState).toBe('executing');
    expect(run.resumeReason).toBe('sustained tool activity checkpoint');

    // Resume to the recorded state works; other targets do not.
    expectRunError(
      () =>
        transitionRun(
          app,
          run.id,
          { to: 'reviewing', expectedStateVersion: run.stateVersion },
          { actor: ACTOR },
        ),
      400,
    );
    run = transitionRun(
      app,
      run.id,
      { to: 'executing', expectedStateVersion: run.stateVersion },
      { actor: ACTOR },
    );
    expect(run.state).toBe('executing');
    // Leaving the blocker clears the resume columns (events keep history).
    expect(run.resumeState).toBeNull();
    expect(run.resumeReason).toBeNull();
  });

  it('resumes a paused BLOCKER back to its blocker state (resume kept from context)', () => {
    let run = createRun(app, { cardId, projectId, goal: 'feature' }, { actor: ACTOR });
    run = transitionRun(
      app,
      run.id,
      { to: 'planning', expectedStateVersion: run.stateVersion },
      { actor: ACTOR },
    );
    run = transitionRun(
      app,
      run.id,
      { to: 'awaiting_plan_approval', expectedStateVersion: run.stateVersion },
      { actor: ACTOR },
    );
    run = transitionRun(
      app,
      run.id,
      { to: 'executing', expectedStateVersion: run.stateVersion },
      { actor: ACTOR },
    );
    run = transitionRun(
      app,
      run.id,
      { to: 'awaiting_answer', expectedStateVersion: run.stateVersion },
      { actor: ACTOR },
    );
    // Pause WHILE blocked: the resume target is the blocker itself.
    run = transitionRun(
      app,
      run.id,
      {
        to: 'paused',
        expectedStateVersion: run.stateVersion,
        resumeState: 'awaiting_answer',
        resumeReason: 'user stepped away',
      },
      { actor: ACTOR },
    );
    // Resuming returns to the recorded blocker (no explicit resumeState
    // needed — the store carries it from the paused context).
    run = transitionRun(
      app,
      run.id,
      { to: 'awaiting_answer', expectedStateVersion: run.stateVersion },
      { actor: ACTOR },
    );
    expect(run.state).toBe('awaiting_answer');
    // The blocker keeps its resume record (awaiting_answer is a blocker).
    expect(run.resumeState).toBe('awaiting_answer');
  });

  it('rejects an unknown resume state (400)', () => {
    const run = createRun(app, { cardId, projectId, goal: 'feature' }, { actor: ACTOR });
    expectRunError(
      () =>
        transitionRun(
          app,
          run.id,
          { to: 'planning', expectedStateVersion: 1, resumeState: 'bogus' as never },
          { actor: ACTOR },
        ),
      400,
    );
  });
});

describe('plan revisions', () => {
  it('numbers revisions per run, pins the schema version and freezes idempotently', () => {
    const run = createRun(app, { cardId, projectId, goal: 'feature' }, { actor: ACTOR });
    const first = savePlanRevision(app, { runId: run.id, plan: validPlan() }, { actor: ACTOR });
    expect(first.revision).toBe(1);
    expect(first.schemaVersion).toBe(PLAN_SCHEMA_VERSION);
    expect(first.frozen).toBe(false);
    expect(first.steps).toEqual(validPlan().steps);
    expect(eventCount('plan.revision-submitted', run.id)).toBe(1);

    // A second revision supersedes (never edits).
    const secondPlan = validPlan();
    secondPlan.goal = 'Revised goal';
    const second = savePlanRevision(app, { runId: run.id, plan: secondPlan }, { actor: ACTOR });
    expect(second.revision).toBe(2);

    // Freeze: idempotent, one event, frozen_at recorded.
    const frozen = freezePlanRevision(app, run.id, 1, { actor: ACTOR, now: CLOCK });
    expect(frozen.frozen).toBe(true);
    expect(frozen.frozenAt).toBe('2026-12-06T00:00:00.000Z');
    const refrozen = freezePlanRevision(app, run.id, 1, { actor: ACTOR, now: CLOCK });
    expect(refrozen.frozen).toBe(true);
    expect(eventCount('plan.revision-frozen', run.id)).toBe(1);

    expect(listPlanRevisions(app, run.id).map((r) => r.revision)).toEqual([1, 2]);
    expect(getPlanRevision(app, run.id, 2)?.goal).toBe('Revised goal');
    expect(getPlanRevision(app, run.id, 99)).toBeUndefined();
  });

  it('rejects unknown runs and revisions', () => {
    expectRunError(
      () => savePlanRevision(app, { runId: 999, plan: validPlan() }, { actor: ACTOR }),
      404,
    );
    const run = createRun(app, { cardId, projectId, goal: 'feature' }, { actor: ACTOR });
    expectRunError(() => freezePlanRevision(app, run.id, 1, { actor: ACTOR }), 404);
  });
});

describe('blocked questions', () => {
  it('asks once, answers once (typed 409 after)', () => {
    const run = createRun(app, { cardId, projectId, goal: 'feature' }, { actor: ACTOR });
    const revision = savePlanRevision(app, { runId: run.id, plan: validPlan() }, { actor: ACTOR });

    const question = addQuestion(
      app,
      { runId: run.id, planRevisionId: revision.id, question: 'Which database should I use?' },
      { actor: ACTOR },
    );
    expect(question.state).toBe('open');
    expect(question.answeredAt).toBeNull();
    expect(eventCount('question.asked', run.id)).toBe(1);

    const answered = answerQuestion(
      app,
      question.id,
      { answer: 'SQLite' },
      { actor: ACTOR, now: CLOCK },
    );
    expect(answered.state).toBe('answered');
    expect(answered.answer).toBe('SQLite');
    expect(answered.answeredAt).toBe('2026-12-06T00:00:00.000Z');
    expect(eventCount('question.answered', run.id)).toBe(1);

    expectRunError(
      () => answerQuestion(app, question.id, { answer: 'again' }, { actor: ACTOR }),
      409,
    );
  });

  it('validates the question, the answer and the revision ownership', () => {
    const run = createRun(app, { cardId, projectId, goal: 'feature' }, { actor: ACTOR });
    const revision = savePlanRevision(app, { runId: run.id, plan: validPlan() }, { actor: ACTOR });
    expectRunError(
      () =>
        addQuestion(
          app,
          { runId: run.id, planRevisionId: revision.id, question: '  ' },
          { actor: ACTOR },
        ),
      400,
    );
    expectRunError(
      () =>
        addQuestion(
          app,
          { runId: run.id, planRevisionId: revision.id + 999, question: 'x' },
          { actor: ACTOR },
        ),
      409,
    );
    expectRunError(
      () =>
        addQuestion(
          app,
          { runId: 999, planRevisionId: revision.id, question: 'x' },
          { actor: ACTOR },
        ),
      404,
    );
    const question = addQuestion(
      app,
      { runId: run.id, planRevisionId: revision.id, question: 'Which one?' },
      { actor: ACTOR },
    );
    expectRunError(() => answerQuestion(app, question.id, { answer: '  ' }, { actor: ACTOR }), 400);
    expectRunError(() => answerQuestion(app, 999, { answer: 'x' }, { actor: ACTOR }), 404);
    expect(listQuestions(app, run.id)).toHaveLength(1);
  });
});

describe('decisions', () => {
  it('records a decision against the expected run version (M0-03)', () => {
    const run = createRun(app, { cardId, projectId, goal: 'feature' }, { actor: ACTOR });
    const revision = savePlanRevision(app, { runId: run.id, plan: validPlan() }, { actor: ACTOR });
    transitionRun(app, run.id, { to: 'planning', expectedStateVersion: 1 }, { actor: ACTOR });
    transitionRun(
      app,
      run.id,
      { to: 'awaiting_plan_approval', expectedStateVersion: 2 },
      { actor: ACTOR },
    );

    const decision = recordDecision(
      app,
      {
        runId: run.id,
        kind: 'plan',
        decision: 'approve',
        expectedRunVersion: 3,
        targetPlanRevision: revision.revision,
        reason: 'looks good',
      },
      { actor: ACTOR, now: CLOCK },
    );
    expect(decision.outcome).toBe('recorded');
    expect(decision.targetPlanRevision).toBe(1);
    expect(decision.expectedRunVersion).toBe(3);
    expect(decision.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(eventCount('decision.recorded', run.id)).toBe(1);
    expect(listDecisions(app, run.id)).toHaveLength(1);
  });

  it('refuses a decision for a stale run version (typed 409 — M0-03)', () => {
    const run = createRun(app, { cardId, projectId, goal: 'feature' }, { actor: ACTOR });
    transitionRun(app, run.id, { to: 'planning', expectedStateVersion: 1 }, { actor: ACTOR });
    expectRunError(
      () =>
        recordDecision(
          app,
          { runId: run.id, kind: 'plan', decision: 'approve', expectedRunVersion: 1 },
          { actor: ACTOR },
        ),
      409,
      'expected state version 1, found 2',
    );
    expect(listDecisions(app, run.id)).toHaveLength(0);
  });

  it('binds command grants and validates them', () => {
    const run = createRun(app, { cardId, projectId, goal: 'feature' }, { actor: ACTOR });
    // F4 review #2 (P1): command grants bind the APPROVED revision —
    // the run needs a plan revision for the binding to belong to.
    savePlanRevision(app, { runId: run.id, plan: validPlan() }, { actor: ACTOR });

    // A command grant without the full bindings is refused (400).
    expectRunError(
      () =>
        recordDecision(
          app,
          { runId: run.id, kind: 'command', decision: 'grant', expectedRunVersion: 1 },
          { actor: ACTOR },
        ),
      400,
      'must bind the planned command',
    );
    expectRunError(
      () =>
        recordDecision(
          app,
          {
            runId: run.id,
            kind: 'command',
            decision: 'grant',
            expectedRunVersion: 1,
            targetPlanRevision: 1,
            grant: {
              commandId: 'cmd-1',
              executable: 'npm',
              arguments: ['test'],
              workingDirectory: '',
              effectivePolicy: 'contained',
            },
          },
          { actor: ACTOR },
        ),
      400,
    );

    const grant = recordDecision(
      app,
      {
        runId: run.id,
        kind: 'command',
        decision: 'grant',
        expectedRunVersion: 1,
        targetPlanRevision: 1,
        grant: {
          commandId: 'cmd-1',
          executable: 'npm',
          arguments: ['test'],
          workingDirectory: '.',
          effectivePolicy: 'contained',
        },
      },
      { actor: ACTOR },
    );
    expect(grant.executable).toBe('npm');
    expect(grant.arguments).toEqual(['test']);
    expect(grant.workingDirectory).toBe('.');
    // F4 review #2: the grant carries the command + revision bindings.
    expect(grant.commandId).toBe('cmd-1');
    expect(grant.targetPlanRevision).toBe(1);
    expect(grant.effectivePolicy).toBe('contained');
  });

  it('rejects target revisions from other runs and supersedes explicitly', () => {
    const runA = createRun(app, { cardId, projectId, goal: 'A' }, { actor: ACTOR });
    const runB = createRun(app, { cardId, projectId, goal: 'B' }, { actor: ACTOR });
    const revisionA = savePlanRevision(
      app,
      { runId: runA.id, plan: validPlan() },
      { actor: ACTOR },
    );

    // Revision 1 of run A must not be targeted by a decision on run B.
    expectRunError(
      () =>
        recordDecision(
          app,
          {
            runId: runB.id,
            kind: 'plan',
            decision: 'approve',
            expectedRunVersion: 1,
            targetPlanRevision: revisionA.revision,
          },
          { actor: ACTOR },
        ),
      400,
    );

    const decision = recordDecision(
      app,
      { runId: runA.id, kind: 'plan', decision: 'approve', expectedRunVersion: 1 },
      { actor: ACTOR },
    );
    const superseded = supersedeDecision(app, decision.id, { actor: ACTOR });
    expect(superseded.outcome).toBe('superseded');
    // Only recorded decisions can be superseded; unknown ids are 400.
    expectRunError(() => supersedeDecision(app, decision.id, { actor: ACTOR }), 400);
    expectRunError(() => supersedeDecision(app, 'no-such-id', { actor: ACTOR }), 400);
    expect(listDecisions(app, runA.id)[0]?.outcome).toBe('superseded');
    expectRunError(
      () =>
        recordDecision(
          app,
          { runId: runA.id, kind: 'plan', decision: '  ', expectedRunVersion: 1 },
          { actor: ACTOR },
        ),
      400,
    );
  });
});

describe('command approvals (F4.7a Gap 2)', () => {
  it('records a pending approval with the resolved display snapshot', () => {
    const run = createRun(app, { cardId, projectId, goal: 'feature' }, { actor: ACTOR });
    const recorded = recordCommandApproval(
      app,
      { runId: run.id, commandId: 'cmd-1', display: commandApprovalDisplay('cmd-1') },
      { actor: ACTOR, now: CLOCK },
    );
    expect(recorded.id).toBeGreaterThan(0);
    expect(recorded.runId).toBe(run.id);
    expect(recorded.commandId).toBe('cmd-1');
    expect(recorded.status).toBe('pending');
    expect(recorded.display.executable).toBe('/workspace/run-1/bin/tool');
    expect(recorded.display.containmentStatus.available).toBe(false);
    expect(recorded.requestedAt).toBe('2026-12-06T00:00:00.000Z');
    expect(recorded.resolvedAt).toBeNull();
    // No event is written — the row IS the record (the run transition
    // carries the event); the decision stream stays untouched.
    expect(eventCount('decision.recorded', run.id)).toBe(0);
  });

  it('reads back the active pending approval (undefined when none)', () => {
    const run = createRun(app, { cardId, projectId, goal: 'feature' }, { actor: ACTOR });
    expect(getActiveCommandApproval(app, run.id)).toBeUndefined();
    recordCommandApproval(
      app,
      { runId: run.id, commandId: 'cmd-1', display: commandApprovalDisplay('cmd-1') },
      { actor: ACTOR, now: CLOCK },
    );
    const active = getActiveCommandApproval(app, run.id);
    expect(active?.commandId).toBe('cmd-1');
    expect(active?.status).toBe('pending');
  });

  it('supersedes a prior pending approval (single-pending invariant)', () => {
    const run = createRun(app, { cardId, projectId, goal: 'feature' }, { actor: ACTOR });
    recordCommandApproval(
      app,
      { runId: run.id, commandId: 'cmd-1', display: commandApprovalDisplay('cmd-1') },
      { actor: ACTOR, now: CLOCK },
    );
    const second = recordCommandApproval(
      app,
      { runId: run.id, commandId: 'cmd-2', display: commandApprovalDisplay('cmd-2') },
      { actor: ACTOR, now: CLOCK },
    );
    expect(second.commandId).toBe('cmd-2');
    // Only the second approval is pending; the first was superseded.
    expect(getActiveCommandApproval(app, run.id)?.id).toBe(second.id);
    const statuses = app
      .statement<{ status: string }>(
        'SELECT status FROM command_approvals WHERE run_id = ? ORDER BY id',
      )
      .all(run.id)
      .map((row) => row.status);
    expect(statuses).toEqual(['superseded', 'pending']);
  });

  it('resolves the pending approval to an explicit outcome', () => {
    const run = createRun(app, { cardId, projectId, goal: 'feature' }, { actor: ACTOR });
    recordCommandApproval(
      app,
      { runId: run.id, commandId: 'cmd-1', display: commandApprovalDisplay('cmd-1') },
      { actor: ACTOR, now: CLOCK },
    );
    const granted = resolveCommandApproval(app, run.id, 'granted', { actor: ACTOR, now: CLOCK });
    expect(granted?.status).toBe('granted');
    expect(granted?.resolvedAt).toBe('2026-12-06T00:00:00.000Z');
    // A resolved approval is no longer pending.
    expect(getActiveCommandApproval(app, run.id)).toBeUndefined();
    // Resolving with nothing pending is a no-op (undefined), never an error.
    expect(resolveCommandApproval(app, run.id, 'denied', { actor: ACTOR })).toBeUndefined();
  });

  it('validates the commandId + run and takes the default clock', () => {
    const run = createRun(app, { cardId, projectId, goal: 'feature' }, { actor: ACTOR });
    expectRunError(
      () =>
        recordCommandApproval(
          app,
          { runId: run.id, commandId: '   ', display: commandApprovalDisplay('x') },
          { actor: ACTOR },
        ),
      400,
      'requires a commandId',
    );
    expectRunError(
      () =>
        recordCommandApproval(
          app,
          { runId: 999, commandId: 'cmd-1', display: commandApprovalDisplay('cmd-1') },
          { actor: ACTOR },
        ),
      404,
    );
    // No clock injected: the default-clock path runs.
    const recorded = recordCommandApproval(
      app,
      { runId: run.id, commandId: 'cmd-1', display: commandApprovalDisplay('cmd-1') },
      { actor: ACTOR },
    );
    expect(recorded.status).toBe('pending');
    expect(recorded.requestedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });
});

describe('event scoping', () => {
  it('isolates run events while board events stay unscoped', () => {
    const runOne = createRun(app, { cardId, projectId, goal: 'one' }, { actor: ACTOR });
    const runTwo = createRun(app, { cardId, projectId, goal: 'two' }, { actor: ACTOR });
    transitionRun(app, runOne.id, { to: 'planning', expectedStateVersion: 1 }, { actor: ACTOR });
    // An unscoped (board) event interleaves.
    app
      .statement(
        `INSERT INTO events (event_id, type, version, occurred_at, actor, payload)
         VALUES ('board-event-1', 'card.created', 1, '2026-12-06T00:00:00.000Z', ?, '{}')`,
      )
      .run(ACTOR);

    const pageOne = readEvents(app, { runId: runOne.id });
    expect(pageOne.events.map((event) => event.type)).toEqual(['run.created', 'run.transitioned']);
    expect(pageOne.events.every((event) => event.runId === runOne.id)).toBe(true);

    const pageTwo = readEvents(app, { runId: runTwo.id });
    expect(pageTwo.events.map((event) => event.type)).toEqual(['run.created']);

    // The global stream still sees everything (board events included).
    const global = readEvents(app);
    expect(global.events).toHaveLength(4);
    // Cursor semantics per run: advancing past the last seq yields an
    // empty page with the cursor unchanged.
    const exhausted = readEvents(app, { runId: runOne.id, afterSeq: pageOne.nextCursor });
    expect(exhausted.events).toHaveLength(0);
    expect(exhausted.nextCursor).toBe(pageOne.nextCursor);
  });
});

describe('persistence across restart', () => {
  it('recovers runs, plan revisions and decisions from the file database', () => {
    const dbPath = join(sandboxRoot, 'runs.sqlite');
    const first = openDatabase({ path: dbPath });
    runMigrations(first, allMigrations);
    // The fixtures belong to the FILE database (the module-level ids
    // point at the in-memory one).
    const fixtures = insertFixtures(first);
    let runId = 0;
    try {
      const run = createRun(
        first,
        { cardId: fixtures.cardId, projectId: fixtures.projectId, goal: 'feature' },
        { actor: ACTOR },
      );
      runId = run.id;
      const revision = savePlanRevision(
        first,
        { runId: run.id, plan: validPlan() },
        { actor: ACTOR },
      );
      transitionRun(first, run.id, { to: 'planning', expectedStateVersion: 1 }, { actor: ACTOR });
      transitionRun(
        first,
        run.id,
        { to: 'awaiting_plan_approval', expectedStateVersion: 2 },
        { actor: ACTOR },
      );
      recordDecision(
        first,
        {
          runId: run.id,
          kind: 'plan',
          decision: 'approve',
          expectedRunVersion: 3,
          targetPlanRevision: revision.revision,
        },
        { actor: ACTOR },
      );
    } finally {
      first.close();
    }

    // Restart: a fresh connection to the same file recovers everything.
    const second = openDatabase({ path: dbPath });
    try {
      const recovered = getRun(second, runId);
      expect(recovered?.state).toBe('awaiting_plan_approval');
      expect(recovered?.stateVersion).toBe(3);
      expect(getPlanRevision(second, runId, 1)?.steps).toEqual(validPlan().steps);
      expect(listDecisions(second, runId)).toHaveLength(1);
      // run.created + plan.revision-submitted + 2 transitions + decision.
      expect(readEvents(second, { runId }).events).toHaveLength(5);
    } finally {
      second.close();
    }
  });
});
