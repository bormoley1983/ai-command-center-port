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

function insertInvocation(runId: number, projectId: number, id: string, model: string): void {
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
       VALUES (?, ?, ?, 'digest', ?, 'reviewer', 'fake-local', ?, 'local', 1, 1, NULL, 'completed', NULL, NULL, NULL, '2026-12-14T01:00:00.000Z', '2026-12-14T02:00:00.000Z', 'test')`,
    )
    .run(id, runId, proposalId, revisionId, model);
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

describe('readRunProjectMap — run -> project attribution', () => {
  it('maps every run to its project (string keys for the view layer)', () => {
    const { projectId, cardId } = insertProjectCard();
    const runId = newRun(cardId, projectId, 'map run');
    const map = readRunProjectMap(app);
    expect(map.get(String(runId))).toBe(String(projectId));
  });
});
