/**
 * F5-4 slice 7 — the durable-state adapter (DB reader).
 *
 * Covered: the runs/events/invocations mapping into the slice-5
 * projection inputs (transitions from `run.transitioned` events,
 * per-run event grouping, invocation models, usage honestly reported as
 * MISSING — usage is validated at call time (F3) but not persisted per
 * invocation), terminal-state outcome mapping, the flow-issue event
 * reader (with the durable `seq` and the run_id/payload attribution
 * fallbacks), the run->project map, malformed-evidence refusal, and the
 * empty database.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AppDatabase } from '../../src/server/db/database.js';
import { openDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { createRun } from '../../src/server/runs/store.js';
import { savePlanRevision } from '../../src/server/runs/store.js';
import type { PlanRevisionInput } from '../../src/server/runs/plan-schema.js';
import {
  readFlowIssueEvents,
  readMetricsInputs,
  readRunProjectMap,
} from '../../src/server/metrics/adapter.js';
import { completeReviewerInvocation } from '../../src/server/review/invocations.js';

let app: AppDatabase;
let dir: string;
let sandboxRoot: string;
const DEPS = { actor: 'test-owner', now: (): Date => new Date('2026-12-14T00:00:00.000Z') };

let projectSeq = 0;
function insertProjectCard(): { projectId: number; cardId: number } {
  projectSeq += 1;
  const projectId = Number(
    app
      .statement(
        `INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES ('fixture-${projectSeq}', ?, 0, '2026-12-14T00:00:00.000Z', 1)`,
      )
      .run(join(sandboxRoot, `ws-${projectSeq}`)).lastInsertRowid,
  );
  const cardId = Number(
    app
      .statement(
        "INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (?, 'default', 'feature', '', 'open', 1, '2026-12-14T00:00:00.000Z', '2026-12-14T00:00:00.000Z')",
      )
      .run(projectId).lastInsertRowid,
  );
  return { projectId, cardId };
}

function newRun(cardId: number, projectId: number, goal: string): number {
  return createRun(app, { cardId, projectId, goal }, DEPS).id;
}

function insertTransition(
  runId: number,
  from: string,
  to: string,
  at: string,
  eventId: string,
): void {
  app
    .statement(
      `INSERT INTO events (event_id, type, version, occurred_at, actor, causation_id, run_id, payload)
       VALUES (?, 'run.transitioned', 1, ?, 'test-owner', NULL, ?, ?)`,
    )
    .run(eventId, at, runId, JSON.stringify({ runId, from, to }));
}

function insertEvent(
  runId: number | null,
  type: string,
  at: string,
  eventId: string,
  payload: unknown,
  seq?: number,
): void {
  app
    .statement(
      `INSERT INTO events (seq, event_id, type, version, occurred_at, actor, causation_id, run_id, payload)
       VALUES (?, ?, ?, 1, ?, 'test-owner', NULL, ?, ?)`,
    )
    .run(
      seq ?? null,
      eventId,
      type,
      at,
      runId,
      typeof payload === 'string' ? payload : JSON.stringify(payload),
    );
}

function insertInvocation(
  runId: number,
  projectId: number,
  id: string,
  model: string,
  status = 'completed',
): { proposalId: string; revisionId: number } {
  const plan: PlanRevisionInput = {
    goal: 'g',
    steps: [],
    roleAssignments: { coordinator: 'c', worker: 'w', reviewer: 'r' },
    readScope: [],
    commands: [],
  };
  const revisionId = savePlanRevision(app, { runId, plan }, DEPS).id;
  const proposalId = `proposal-${runId}-${id}`;
  app
    .statement(
      `INSERT INTO proposals
         (id, run_id, project_id, plan_revision_id, status, base_digest, proposal_digest,
          snapshot_operation_id, analysis_result, cycle_count, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'approved', 'base', 'digest', NULL, NULL, 0, '2026-12-14T00:00:00.000Z', '2026-12-14T00:00:00.000Z')`,
    )
    .run(proposalId, runId, projectId, revisionId);
  app
    .statement(
      `INSERT INTO reviewer_invocations
         (id, run_id, proposal_id, proposal_digest, plan_revision_id, role, route_alias,
          route_model, route_classification, operator_confirmed_local, settings_revision,
          probe_evidence, status, failure_code, failure_reason, result, dispatched_at,
          terminal_at, service_instance)
       VALUES (?, ?, ?, 'digest', ?, 'reviewer', 'fake-local', ?, 'local', 1, 1, NULL, ?, ?, NULL, NULL, '2026-12-14T01:00:00.000Z', ?, 'test')`,
    )
    .run(
      id,
      runId,
      proposalId,
      revisionId,
      model,
      status,
      status === 'completed' ? '2026-12-14T02:00:00.000Z' : null,
    );
  return { proposalId, revisionId };
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'acc-metrics-adapter-'));
  sandboxRoot = mkdtempSync(join(tmpdir(), 'acc-metrics-adapter-ws-'));
  app = openDatabase({ path: join(dir, 'test.db') });
  runMigrations(app, allMigrations);
});

afterAll(() => {
  app.close();
  rmSync(dir, { recursive: true, force: true });
  rmSync(sandboxRoot, { recursive: true, force: true });
});

describe('readMetricsInputs — mapping durable state', () => {
  it('maps runs, transitions, per-run events and invocation models', () => {
    const { projectId, cardId } = insertProjectCard();
    const runA = newRun(cardId, projectId, 'run a');
    const runB = newRun(cardId, projectId, 'run b');
    insertTransition(runA, 'draft', 'planning', '2026-12-14T01:00:00.000Z', 'ev-a1');
    insertTransition(runA, 'planning', 'executing', '2026-12-14T02:00:00.000Z', 'ev-a2');
    insertTransition(runB, 'draft', 'accepted', '2026-12-14T01:30:00.000Z', 'ev-b1');
    insertEvent(runA, 'review.recorded', '2026-12-14T03:00:00.000Z', 'ev-a3', {
      outcome: 'approved',
    });
    insertEvent(runB, 'reviewer.retry.scheduled', '2026-12-14T03:30:00.000Z', 'ev-b2', {
      attemptNumber: 1,
    });
    insertInvocation(runA, projectId, 'inv-a1', 'model-x');
    insertInvocation(runA, projectId, 'inv-a2', 'model-y');
    insertInvocation(runB, projectId, 'inv-b1', 'model-x');

    const inputs = readMetricsInputs(app);
    const a = inputs.find((r) => r.runId === String(runA))!;
    const b = inputs.find((r) => r.runId === String(runB))!;
    expect(a).toBeDefined();
    expect(b).toBeDefined();
    expect(a.projectId).toBe(String(projectId));
    expect(a.createdAt).toBe('2026-12-14T00:00:00.000Z'); // runs.created_at (DEPS clock)
    // Transitions from the run.transitioned events, in durable order.
    expect(a.transitions).toEqual([
      { from: 'draft', to: 'planning', occurredAt: '2026-12-14T01:00:00.000Z' },
      { from: 'planning', to: 'executing', occurredAt: '2026-12-14T02:00:00.000Z' },
    ]);
    expect(b.transitions).toEqual([
      { from: 'draft', to: 'accepted', occurredAt: '2026-12-14T01:30:00.000Z' },
    ]);
    // Events grouped per run (the counters pick what they count).
    expect(a.events.map((e) => e.eventId)).toContain('ev-a3');
    expect(a.events.map((e) => e.eventId)).not.toContain('ev-b2');
    expect(b.events.map((e) => e.eventId)).toContain('ev-b2');
    // Invocations with their durable route models; usage is honestly
    // MISSING (validated at call time, not persisted per invocation).
    expect(a.invocations.map((i) => i.invocationId)).toEqual(['inv-a1', 'inv-a2']);
    expect(a.invocations.map((i) => i.model)).toEqual(['model-x', 'model-y']);
    expect(a.invocations[0]!.usage).toEqual({
      status: 'missing',
      cost: null,
      currency: null,
      promptTokens: null,
      completionTokens: null,
      totalTokens: null,
    });
    // Outcome: runA is non-terminal (executing via createRun default draft —
    // no terminal evidence); runB's transitions end accepted but the RUNS
    // row state is what carries outcome evidence.
    expect(a.outcome).toBeNull(); // createRun leaves state 'draft' (non-terminal)
    expect(b.outcome).toBeNull();
  });

  it('maps the terminal state to the outcome evidence', () => {
    const { projectId, cardId } = insertProjectCard();
    const runId = newRun(cardId, projectId, 'terminal run');
    app.statement("UPDATE runs SET state = 'accepted' WHERE id = ?").run(runId);
    const inputs = readMetricsInputs(app);
    const run = inputs.find((r) => r.runId === String(runId))!;
    expect(run.outcome).toBe('accepted');
  });

  it('skips malformed transition evidence (a payload without a valid from/to)', () => {
    const { projectId, cardId } = insertProjectCard();
    const runId = newRun(cardId, projectId, 'malformed transitions');
    insertEvent(runId, 'run.transitioned', '2026-12-14T01:00:00.000Z', 'ev-m1', {
      runId,
      from: 'draft',
    }); // no 'to'
    insertEvent(runId, 'run.transitioned', '2026-12-14T02:00:00.000Z', 'ev-m2', 'not-json'); // malformed JSON
    insertEvent(runId, 'run.transitioned', '2026-12-14T03:00:00.000Z', 'ev-m3', {
      runId,
      from: 'nope',
      to: 'executing',
    }); // unknown state
    insertTransition(runId, 'draft', 'executing', '2026-12-14T04:00:00.000Z', 'ev-m4'); // the only valid one
    const inputs = readMetricsInputs(app);
    const run = inputs.find((r) => r.runId === String(runId))!;
    expect(run.transitions).toEqual([
      { from: 'draft', to: 'executing', occurredAt: '2026-12-14T04:00:00.000Z' },
    ]);
  });

  it('a non-object event payload carries NO payload (never guessed), a NULL run_id is unattributable', () => {
    const { projectId, cardId } = insertProjectCard();
    const runId = newRun(cardId, projectId, 'payload edges');
    app
      .statement(
        `INSERT INTO events (event_id, type, version, occurred_at, actor, causation_id, run_id, payload)
         VALUES ('ev-arr', 'review.recorded', 1, '2026-12-14T02:00:00.000Z', 'test-owner', NULL, ?, '[1,2]')`,
      )
      .run(runId);
    // A NULL run_id event belongs to no run's view.
    app
      .statement(
        `INSERT INTO events (event_id, type, version, occurred_at, actor, causation_id, run_id, payload)
         VALUES ('ev-null-run', 'review.recorded', 1, '2026-12-14T03:00:00.000Z', 'test-owner', NULL, NULL, '{"outcome":"approved"}')`,
      )
      .run();
    const inputs = readMetricsInputs(app);
    const run = inputs.find((r) => r.runId === String(runId))!;
    const arr = run.events.find((e) => e.eventId === 'ev-arr')!;
    expect(arr.payload).toBeUndefined();
    expect(run.events.map((e) => e.eventId)).not.toContain('ev-null-run');
  });

  it('an empty database reads as empty (nothing fabricated)', () => {
    const empty = openDatabase({ path: ':memory:' });
    try {
      runMigrations(empty, allMigrations);
      expect(readMetricsInputs(empty)).toEqual([]);
      expect(readFlowIssueEvents(empty)).toEqual([]);
      expect(readRunProjectMap(empty).size).toBe(0);
    } finally {
      empty.close();
    }
  });
});

describe('readFlowIssueEvents — durable flow-issue events', () => {
  it('maps opened/resolved events with the durable seq and run attribution', () => {
    const { projectId, cardId } = insertProjectCard();
    const runId = newRun(cardId, projectId, 'flow issues');
    insertEvent(
      runId,
      'flow_issue.opened',
      '2026-12-14T05:00:00.000Z',
      'ev-f1',
      { runId, flowIssueId: 1, type: 'reviewer_outage', status: 'open' },
      900,
    );
    insertEvent(
      runId,
      'flow_issue.resolved',
      '2026-12-14T06:00:00.000Z',
      'ev-f2',
      { runId, flowIssueId: 1, type: 'reviewer_outage', status: 'resolved', resolution: 'done' },
      901,
    );
    const events = readFlowIssueEvents(app).filter(
      (e) => e.eventId === 'ev-f1' || e.eventId === 'ev-f2',
    );
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      eventId: 'ev-f1',
      type: 'flow_issue.opened',
      runId: String(runId),
      seq: 900,
    });
    expect(events[1]).toMatchObject({ eventId: 'ev-f2', type: 'flow_issue.resolved', seq: 901 });
    // The durable seq is carried for the view's fallback precedence.
    expect(events[0]!.seq).toBeLessThan(events[1]!.seq!);
  });

  it('falls back to the payload runId when the run_id column is absent, and skips unattributable events', () => {
    insertEvent(null, 'flow_issue.opened', '2026-12-14T05:00:00.000Z', 'ev-f3', {
      runId: 4242,
      type: 'extended_review_cycle',
      status: 'open',
    });
    insertEvent(null, 'flow_issue.opened', '2026-12-14T05:30:00.000Z', 'ev-f4', {
      type: 'extended_review_cycle', // no runId anywhere -> unattributable
      status: 'open',
    });
    const events = readFlowIssueEvents(app).filter(
      (e) => e.eventId === 'ev-f3' || e.eventId === 'ev-f4',
    );
    expect(events.map((e) => e.eventId)).toEqual(['ev-f3']);
    expect(events[0]!.runId).toBe('4242');
  });

  it('skips a flow-issue event with a malformed payload (never guessed)', () => {
    insertEvent(1, 'flow_issue.opened', '2026-12-14T07:00:00.000Z', 'ev-f5', 'not-json');
    const events = readFlowIssueEvents(app).filter((e) => e.eventId === 'ev-f5');
    expect(events).toEqual([]);
  });
});

describe('readMetricsInputs — durable usage (version 27)', () => {
  function insertUsage(
    invocationId: string,
    row: {
      status: 'recorded' | 'missing' | 'invalid';
      prompt?: number;
      completion?: number;
      total?: number;
      cost?: number;
      currency?: string;
    },
  ): void {
    app
      .statement(
        `INSERT INTO invocation_usage
           (invocation_id, status, prompt_tokens, completion_tokens, total_tokens, cost, currency, recorded_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, '2026-12-14T03:00:00.000Z')`,
      )
      .run(
        invocationId,
        row.status,
        row.prompt ?? null,
        row.completion ?? null,
        row.total ?? null,
        row.cost ?? null,
        row.currency ?? null,
      );
  }

  it('maps recorded/invalid/missing/legacy usage rows honestly', () => {
    const { projectId, cardId } = insertProjectCard();
    const runId = newRun(cardId, projectId, 'usage run');
    insertInvocation(runId, projectId, 'inv-invalid', 'model-x');
    insertInvocation(runId, projectId, 'inv-missing', 'model-x');
    insertInvocation(runId, projectId, 'inv-rec', 'model-x');
    insertUsage('inv-rec', {
      status: 'recorded',
      prompt: 100,
      completion: 50,
      total: 150,
      cost: 0.05,
      currency: 'USD',
    });
    insertUsage('inv-invalid', { status: 'invalid' });
    insertUsage('inv-missing', { status: 'missing' });
    // inv-legacy: NO row at all (settled before version 27).
    const run = readMetricsInputs(app).find((r) => r.runId === String(runId))!;
    // ORDER BY id (TEXT collation): inv-invalid < inv-missing < inv-rec.
    expect(run.invocations.map((i) => [i.invocationId, i.usage])).toEqual([
      [
        'inv-invalid',
        {
          status: 'invalid-cost',
          cost: null,
          currency: null,
          promptTokens: null,
          completionTokens: null,
          totalTokens: null,
          recordedAt: '2026-12-14T03:00:00.000Z',
        },
      ],
      [
        'inv-missing',
        {
          status: 'missing',
          cost: null,
          currency: null,
          promptTokens: null,
          completionTokens: null,
          totalTokens: null,
        },
      ],
      [
        'inv-rec',
        {
          status: 'reported',
          cost: 0.05,
          currency: 'USD',
          promptTokens: 100,
          completionTokens: 50,
          totalTokens: 150,
          recordedAt: '2026-12-14T03:00:00.000Z',
        },
      ],
    ]);
  });

  it('completeReviewerInvocation persists the validated usage verdict atomically', () => {
    const { projectId, cardId } = insertProjectCard();
    const runId = newRun(cardId, projectId, 'producer run');
    // recorded verdict.
    insertInvocation(runId, projectId, 'inv-live', 'model-x', 'dispatched');
    completeReviewerInvocation(
      app,
      'inv-live',
      {
        result: '{"outcome":"approved"}',
        usage: {
          status: 'recorded',
          usage: {
            promptTokens: 10,
            completionTokens: 5,
            totalTokens: 15,
            cost: 0.01,
            currency: 'USD',
          },
        },
      },
      DEPS,
    );
    expect(
      app.statement('SELECT status FROM reviewer_invocations WHERE id = ?').get('inv-live'),
    ).toMatchObject({ status: 'completed' });
    expect(
      app
        .statement(
          'SELECT status, cost, currency, prompt_tokens FROM invocation_usage WHERE invocation_id = ?',
        )
        .get('inv-live'),
    ).toMatchObject({ status: 'recorded', cost: 0.01, currency: 'USD', prompt_tokens: 10 });
    // invalid verdict stored AS invalid (fields stay null — never data).
    insertInvocation(runId, projectId, 'inv-bad', 'model-x', 'dispatched');
    completeReviewerInvocation(
      app,
      'inv-bad',
      { result: '{}', usage: { status: 'invalid', usage: null } },
      DEPS,
    );
    expect(
      app
        .statement('SELECT status, cost FROM invocation_usage WHERE invocation_id = ?')
        .get('inv-bad'),
    ).toMatchObject({ status: 'invalid', cost: null });
    // no usage input -> NO row (legacy semantics preserved).
    insertInvocation(runId, projectId, 'inv-legacy2', 'model-x', 'dispatched');
    completeReviewerInvocation(app, 'inv-legacy2', { result: '{}' }, DEPS);
    expect(
      app
        .statement('SELECT COUNT(*) AS n FROM invocation_usage WHERE invocation_id = ?')
        .get('inv-legacy2'),
    ).toMatchObject({ n: 0 });
  });

  it('usage evidence survives a database reopen', () => {
    const { projectId, cardId } = insertProjectCard();
    const runId = newRun(cardId, projectId, 'reopen run');
    insertInvocation(runId, projectId, 'inv-reopen', 'model-x');
    insertUsage('inv-reopen', {
      status: 'recorded',
      prompt: 7,
      completion: 3,
      total: 10,
      cost: 0.02,
      currency: 'EUR',
    });
    // A SEPARATE connection to the same file database, reopened fresh.
    const reopened = openDatabase({ path: join(dir, 'test.db') });
    try {
      runMigrations(reopened, allMigrations);
      const run = readMetricsInputs(reopened).find((r) => r.runId === String(runId))!;
      expect(run.invocations[0]!.usage).toEqual({
        status: 'reported',
        cost: 0.02,
        currency: 'EUR',
        promptTokens: 7,
        completionTokens: 3,
        totalTokens: 10,
        recordedAt: '2026-12-14T03:00:00.000Z',
      });
    } finally {
      reopened.close();
    }
  });
});

describe('readMetricsInputs — retry-wait windows from the durable schedule', () => {
  function insertSchedule(
    runId: number,
    proposalId: string,
    revisionId: number,
    row: {
      role: string;
      status: 'scheduled' | 'dispatched' | 'cancelled';
      created: string;
      updated: string;
      settled: string | null;
      /** The durable dispatch-event time (distinct from `updated` when set). */
      dispatchedAt?: string;
    },
  ): number {
    const id = Number(
      app
        .statement(
          `INSERT INTO reviewer_retry_schedule
             (run_id, proposal_id, proposal_digest, plan_revision_id, role, attempt_number, phase,
              route_alias, route_model, route_classification, operator_confirmed_local, settings_revision,
              next_attempt_at, status, created_at, updated_at, settled_at)
           VALUES (?, ?, 'digest', ?, ?, 1, 'retry', 'fake-local', 'model-x', 'local', 1, 1, ?, ?, ?, ?, ?)`,
        )
        .run(
          runId,
          proposalId,
          revisionId,
          row.role,
          Number(Date.parse(row.created)),
          row.status,
          row.created,
          row.updated,
          row.settled,
        ).lastInsertRowid,
    );
    if (row.dispatchedAt !== undefined) {
      // The durable dispatch event keyed by schedule ID (the adapter's
      // authoritative boundary — NOT the mutable updated_at).
      app
        .statement(
          `INSERT INTO events (event_id, type, version, occurred_at, actor, causation_id, run_id, payload)
           VALUES (?, 'reviewer.retry.dispatched', 1, ?, 'test-owner', NULL, ?, ?)`,
        )
        .run(
          `ev-disp-${id}`,
          row.dispatchedAt,
          runId,
          JSON.stringify({ runId, scheduleId: id, proposalId }),
        );
    }
    return id;
  }

  it('derives bounded waits: pending OPEN, dispatch-event boundary, cancelled-before-dispatch at settle', () => {
    const { projectId, cardId } = insertProjectCard();
    const runId = newRun(cardId, projectId, 'waits run');
    const { proposalId, revisionId } = insertInvocation(runId, projectId, 'inv-w', 'model-x');
    // Distinct roles: the unique-pending index allows one scheduled/dispatched per (run, role).
    insertSchedule(runId, proposalId, revisionId, {
      role: 'reviewer',
      status: 'scheduled',
      created: '2026-12-14T09:00:00.000Z',
      updated: '2026-12-14T09:00:00.000Z',
      settled: null,
    });
    // Dispatched: the EVENT (09:20) is the boundary — updated_at (09:25,
    // e.g. the invocation-link write) must NOT move it.
    insertSchedule(runId, proposalId, revisionId, {
      role: 'worker',
      status: 'dispatched',
      created: '2026-12-14T09:10:00.000Z',
      updated: '2026-12-14T09:25:00.000Z',
      settled: null,
      dispatchedAt: '2026-12-14T09:20:00.000Z',
    });
    // Cancelled BEFORE dispatch: bounded at the cancel (settle) boundary.
    insertSchedule(runId, proposalId, revisionId, {
      role: 'reviewer',
      status: 'cancelled',
      created: '2026-12-14T09:30:00.000Z',
      updated: '2026-12-14T09:40:00.000Z',
      settled: '2026-12-14T09:40:00.000Z',
    });
    const run = readMetricsInputs(app).find((r) => r.runId === String(runId))!;
    expect(run.retryWaits).toEqual([
      { startedAt: '2026-12-14T09:00:00.000Z', endedAt: null },
      { startedAt: '2026-12-14T09:10:00.000Z', endedAt: '2026-12-14T09:20:00.000Z' },
      { startedAt: '2026-12-14T09:30:00.000Z', endedAt: '2026-12-14T09:40:00.000Z' },
    ]);
  });

  it('the dispatch boundary is STABLE: settling (and a later updated_at) never moves it', () => {
    const { projectId, cardId } = insertProjectCard();
    const runId = newRun(cardId, projectId, 'stable wait');
    const { proposalId, revisionId } = insertInvocation(runId, projectId, 'inv-s', 'model-x');
    // created 08:00, dispatched 08:30 (event), later settled 09:00 with a
    // nonzero provider duration: the retry's 08:30-09:00 execution was
    // ACTIVE reviewer work — later reads must still exclude only the
    // original backoff [08:00, 08:30].
    insertSchedule(runId, proposalId, revisionId, {
      role: 'worker',
      status: 'dispatched',
      created: '2026-12-14T08:00:00.000Z',
      updated: '2026-12-14T08:30:00.000Z',
      settled: null,
      dispatchedAt: '2026-12-14T08:30:00.000Z',
    });
    const before = readMetricsInputs(app).find((r) => r.runId === String(runId))!;
    expect(before.retryWaits).toEqual([
      { startedAt: '2026-12-14T08:00:00.000Z', endedAt: '2026-12-14T08:30:00.000Z' },
    ]);
    // Settle the schedule (status + settled_at + a mutable updated_at).
    app
      .statement(
        "UPDATE reviewer_retry_schedule SET status = 'settled', settled_at = '2026-12-14T09:00:00.000Z', updated_at = '2026-12-14T09:00:00.000Z' WHERE run_id = ?",
      )
      .run(runId);
    const after = readMetricsInputs(app).find((r) => r.runId === String(runId))!;
    expect(after.retryWaits).toEqual([
      { startedAt: '2026-12-14T08:00:00.000Z', endedAt: '2026-12-14T08:30:00.000Z' },
    ]);
  });
});

describe('readMetricsInputs — snapshot coherence under concurrent commits', () => {
  it('a concurrent commit yields a coherent projection (no torn evidence, no crash)', () => {
    const other = openDatabase({ path: join(dir, 'test.db') });
    try {
      runMigrations(other, allMigrations);
      // Connection B commits a COMPLETE run chain.
      const bProjectId = Number(
        other
          .statement(
            "INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES ('snap-ws', ?, 0, '2026-12-14T00:00:00.000Z', 1)",
          )
          .run(join(sandboxRoot, 'snap-ws')).lastInsertRowid,
      );
      const bCardId = Number(
        other
          .statement(
            "INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (?, 'default', 'snap', '', 'open', 1, '2026-12-14T00:00:00.000Z', '2026-12-14T00:00:00.000Z')",
          )
          .run(bProjectId).lastInsertRowid,
      );
      const bRunId = createRun(
        other,
        { cardId: bCardId, projectId: bProjectId, goal: 'snap' },
        DEPS,
      ).id;
      // A reads: the new run appears COMPLETE (run row + created event) —
      // one consistent snapshot, never a torn half-run.
      const snapRun = readMetricsInputs(app).find((r) => r.runId === String(bRunId))!;
      expect(snapRun).toBeDefined();
      expect(snapRun.projectId).toBe(String(bProjectId));
      expect(snapRun.createdAt).toBe('2026-12-14T00:00:00.000Z');
      // B commits a transition afterwards; A's next read includes it.
      other
        .statement(
          `INSERT INTO events (event_id, type, version, occurred_at, actor, causation_id, run_id, payload)
           VALUES ('ev-snap-1', 'run.transitioned', 1, '2026-12-14T01:00:00.000Z', 'test-owner', NULL, ?, ?)`,
        )
        .run(bRunId, JSON.stringify({ runId: bRunId, from: 'draft', to: 'executing' }));
      const snapRun2 = readMetricsInputs(app).find((r) => r.runId === String(bRunId))!;
      expect(snapRun2.transitions).toEqual([
        { from: 'draft', to: 'executing', occurredAt: '2026-12-14T01:00:00.000Z' },
      ]);
    } finally {
      other.close();
    }
  });
});

describe('readRunProjectMap — run -> project attribution', () => {
  it('maps every run to its project (string keys for the view layer)', () => {
    const { projectId, cardId } = insertProjectCard();
    const runId = newRun(cardId, projectId, 'map run');
    const map = readRunProjectMap(app);
    expect(map.get(String(runId))).toBe(String(projectId));
  });
});

describe('readMetricsInputs — worker-inclusive D6b projection', () => {
  function insertHandoff(id: string, runId: number, terminalAt: string | null): void {
    app
      .statement(
        `INSERT INTO worker_handoffs (id, run_id, proposal_id, proposal_digest, plan_revision_id, role, route_alias, route_model, route_classification, operator_confirmed_local, settings_revision, status, dispatched_at, terminal_at, service_instance)
         VALUES (?, ?, 'p-1', 'd-1', 1, 'worker', 'alias', 'worker-model', 'class', 1, 1, 'completed', '2026-12-14T01:00:00.000Z', ?, 'svc-9')`,
      )
      .run(id, runId, terminalAt);
  }
  it('projects worker handoffs with recorded/missing/invalid usage, skipping unknown runs', () => {
    const { projectId, cardId } = insertProjectCard();
    const runId = newRun(cardId, projectId, 'worker run');
    insertHandoff('h-recorded', runId, '2026-12-14T02:00:00.000Z');
    insertHandoff('h-missing', runId, null);
    insertHandoff('h-invalid', runId, '2026-12-14T03:00:00.000Z');
    insertHandoff('h-unknown-run', 99999, '2026-12-14T02:00:00.000Z');
    app
      .statement(
        `INSERT INTO worker_handoff_usage (handoff_id, status, prompt_tokens, completion_tokens, total_tokens, cost, currency, recorded_at) VALUES ('h-recorded', 'recorded', 100, 20, 120, 0.1, 'USD', '2026-12-14T02:00:00.000Z')`,
      )
      .run();
    app
      .statement(
        `INSERT INTO worker_handoff_usage (handoff_id, status, recorded_at) VALUES ('h-invalid', 'invalid', '2026-12-14T03:00:00.000Z')`,
      )
      .run();
    const input = readMetricsInputs(app).find((r) => r.runId === String(runId))!;
    const byId = new Map(input.invocations.map((i) => [i.invocationId, i]));
    expect(byId.get('h-recorded')!.usage).toMatchObject({ status: 'reported', totalTokens: 120 });
    expect(byId.get('h-recorded')).toMatchObject({
      agent: 'worker',
      service: 'svc-9',
      endedAt: '2026-12-14T02:00:00.000Z',
    });
    expect(byId.get('h-missing')!.usage.status).toBe('missing');
    expect(byId.get('h-invalid')!.usage.status).toBe('invalid-cost');
    expect(byId.has('h-unknown-run')).toBe(false);
  });
});
