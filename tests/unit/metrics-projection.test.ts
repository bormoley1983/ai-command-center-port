/**
 * F5-4 slice 5 — metrics projection (task / project / global views).
 *
 * Covered: the three projection levels assembled from the slices 2-4
 * primitives (intervals, deduplicated event counts, per-currency costs)
 * plus the M0-10 additions: cross-run replay ownership (conflicting
 * ownership rejected, same-run replays deduplicated), token aggregation
 * over distinct invocations with missing-data counts, interrupted-interval
 * bounding via last confirmed activity, and retry-wait exclusion from
 * active time. Totals reconcile at all levels (hierarchical composition)
 * including non-exactly-representable costs; re-derivation after a
 * restart is deep-equal.
 */
import { describe, expect, it } from 'vitest';
import type { StateTransition } from '../../src/server/metrics/intervals.js';
import type { CountableEvent } from '../../src/server/metrics/event-counts.js';
import {
  projectMetrics,
  type ProjectedInvocation,
  type ProjectedRunInput,
  type ProjectedUsage,
} from '../../src/server/metrics/projection.js';

const NOW = '2026-12-14T12:00:00.000Z';

function transition(
  from: StateTransition['from'],
  to: StateTransition['to'],
  at: string,
): StateTransition {
  return { from, to, occurredAt: at };
}
function reviewRecorded(eventId: string, outcome = 'approved'): CountableEvent {
  return { eventId, type: 'review.recorded', payload: { outcome } };
}
function retryScheduled(eventId: string): CountableEvent {
  return { eventId, type: 'reviewer.retry.scheduled', payload: { attemptNumber: 1 } };
}
function usage(partial: Partial<ProjectedUsage> = {}): ProjectedUsage {
  return {
    status: 'reported',
    cost: null,
    currency: null,
    promptTokens: null,
    completionTokens: null,
    totalTokens: null,
    ...partial,
  };
}
function invocation(id: string, u: ProjectedUsage): ProjectedInvocation {
  return { invocationId: id, usage: u };
}

function runA(): ProjectedRunInput {
  return {
    runId: 'run-a',
    projectId: 'proj-1',
    createdAt: '2026-12-14T08:00:00.000Z',
    transitions: [
      transition('draft', 'planning', '2026-12-14T08:05:00.000Z'),
      transition('planning', 'executing', '2026-12-14T09:00:00.000Z'),
      transition('executing', 'reviewing', '2026-12-14T10:00:00.000Z'),
    ],
    events: [
      reviewRecorded('ev-1', 'changes_requested'),
      reviewRecorded('ev-2'),
      retryScheduled('ev-3'),
    ],
    invocations: [
      invocation(
        'inv-1',
        usage({
          cost: 1.5,
          currency: 'USD',
          promptTokens: 100,
          completionTokens: 50,
          totalTokens: 150,
        }),
      ),
      invocation(
        'inv-2',
        usage({
          cost: 2.25,
          currency: 'USD',
          promptTokens: 200,
          completionTokens: 100,
          totalTokens: 300,
        }),
      ),
      invocation('inv-3', usage({ status: 'missing' })),
    ],
  };
}

function runB(): ProjectedRunInput {
  return {
    runId: 'run-b',
    projectId: 'proj-1',
    createdAt: '2026-12-14T06:00:00.000Z',
    transitions: [
      transition('draft', 'executing', '2026-12-14T06:10:00.000Z'),
      transition('executing', 'accepted', '2026-12-14T07:00:00.000Z'),
    ],
    events: [reviewRecorded('ev-4')],
    invocations: [
      invocation(
        'inv-4',
        usage({ cost: 3, currency: 'EUR', promptTokens: 10, completionTokens: 0, totalTokens: 10 }),
      ),
      invocation('inv-5', usage({ status: 'invalid-cost', cost: null, currency: 'EUR' })),
    ],
  };
}

function runC(): ProjectedRunInput {
  return {
    runId: 'run-c',
    projectId: 'proj-2',
    createdAt: '2026-12-14T09:00:00.000Z',
    transitions: [transition('draft', 'planning', '2026-12-14T09:30:00.000Z')],
    events: [reviewRecorded('ev-5')],
    invocations: [invocation('inv-6', usage({ cost: 10, currency: 'ILS' }))],
  };
}

describe('projectMetrics — task level', () => {
  it('assembles time, deduplicated counts and per-currency costs for one run', () => {
    const p = projectMetrics([runA()], NOW);
    expect(p.tasks).toHaveLength(1);
    const task = p.tasks[0]!;
    expect(task.runId).toBe('run-a');
    expect(task.projectId).toBe('proj-1');
    // Time: draft (none) + planning 55m + executing 60m + reviewing open to
    // NOW 120m -> active 235m; elapsed = created 08:00 -> NOW 12:00 =
    // 240m; the open reviewing interval is PARTIAL (never complete fact).
    expect(task.time.elapsedMs).toBe(4 * 60 * 60 * 1000);
    expect(task.time.activeMs).toBe(235 * 60 * 1000);
    expect(task.time.partial).toBe(true);
    // Counts: 2 review cycles, 1 handoff (changes_requested), 1 retry.
    expect(task.counts).toEqual({ reviewCycles: 2, workerHandoffs: 1, retries: 1 });
    // Costs: USD 3.75 known (2), one unknown (missing usage) global.
    expect(task.costs).toEqual({
      currencies: [{ currency: 'USD', total: 3.75, knownCount: 2, unknownCount: 0 }],
      knownCount: 2,
      unknownCount: 1,
    });
  });

  it('a terminal run is NOT partial; an open non-terminal run IS', () => {
    const p = projectMetrics([runB(), runC()], NOW);
    const b = p.tasks.find((t) => t.runId === 'run-b')!;
    const c = p.tasks.find((t) => t.runId === 'run-c')!;
    expect(b.time.partial).toBe(false); // ended at accepted
    expect(c.time.partial).toBe(true); // open planning interval
  });
});

describe('projectMetrics — replay ownership (deterministic fixtures)', () => {
  it('same-run replays of events and invocations never inflate counts or costs', () => {
    const a = runA();
    const replayed: ProjectedRunInput = {
      ...a,
      events: [...a.events, reviewRecorded('ev-1', 'changes_requested'), retryScheduled('ev-3')],
      invocations: [
        ...a.invocations,
        invocation(
          'inv-1',
          usage({
            cost: 1.5,
            currency: 'USD',
            promptTokens: 100,
            completionTokens: 50,
            totalTokens: 150,
          }),
        ),
      ],
    };
    const p = projectMetrics([replayed], NOW);
    expect(p.tasks[0]!.counts).toEqual({ reviewCycles: 2, workerHandoffs: 1, retries: 1 });
    expect(p.tasks[0]!.costs.knownCount).toBe(2);
    expect(p.tasks[0]!.costs.currencies[0]).toEqual({
      currency: 'USD',
      total: 3.75,
      knownCount: 2,
      unknownCount: 0,
    });
    expect(p.global.counts).toEqual({ reviewCycles: 2, workerHandoffs: 1, retries: 1 });
    // Tokens deduplicate too.
    expect(p.tasks[0]!.tokens.prompt.knownCount).toBe(2);
    expect(p.tasks[0]!.tokens.prompt.total).toBe(300);
  });

  it('an event_id claimed by TWO runs is conflicting ownership — rejected, not misattributed', () => {
    const a = runA();
    const b = runB();
    const conflict: ProjectedRunInput = { ...b, events: [...b.events, reviewRecorded('ev-1')] };
    expect(() => projectMetrics([a, conflict], NOW)).toThrow(/ev-1/);
    // Order-independent: shuffling the runs does not change the rejection.
    expect(() => projectMetrics([conflict, a], NOW)).toThrow(/ev-1/);
    // Same across projects.
    const c = { ...runC(), projectId: 'proj-9' };
    expect(() =>
      projectMetrics([a, c, { ...b, events: [...b.events, reviewRecorded('ev-2')] }], NOW),
    ).toThrow(/ev-2/);
  });

  it('an invocation_id claimed by TWO runs is conflicting ownership — rejected', () => {
    const a = runA();
    const b = {
      ...runB(),
      invocations: [
        ...runB().invocations,
        invocation('inv-1', usage({ cost: 1.5, currency: 'USD' })),
      ],
    };
    expect(() => projectMetrics([a, b], NOW)).toThrow(/inv-1/);
  });
});

describe('projectMetrics — token metrics (M0-10: aggregate over distinct invocations, show missing data)', () => {
  it('aggregates reported tokens and counts missing-data invocations per field', () => {
    const p = projectMetrics([runA()], NOW);
    // inv-1: 100/50/150, inv-2: 200/100/300, inv-3: missing usage (unknown).
    expect(p.tasks[0]!.tokens).toEqual({
      prompt: { total: 300, knownCount: 2, unknownCount: 1 },
      completion: { total: 150, knownCount: 2, unknownCount: 1 },
      total: { total: 450, knownCount: 2, unknownCount: 1 },
    });
  });

  it('a reported zero is a known numeric zero; missing tokens are UNKNOWN (null), never zero-as-fact', () => {
    const run: ProjectedRunInput = {
      ...runB(),
      invocations: [
        invocation('inv-z', usage({ promptTokens: 0, completionTokens: 0, totalTokens: 0 })),
        invocation('inv-m', usage({ status: 'missing' })),
      ],
    };
    const t = projectMetrics([run], NOW).tasks[0]!.tokens;
    expect(t.prompt).toEqual({ total: 0, knownCount: 1, unknownCount: 1 });
    expect(t.completion.total).toBe(0);
    expect(t.total.total).toBe(0);
  });

  it('known tokens with an unknown price aggregate tokens independently of costs', () => {
    const run: ProjectedRunInput = {
      ...runB(),
      invocations: [
        invocation(
          'inv-x',
          usage({ status: 'missing', promptTokens: 42, completionTokens: 8, totalTokens: 50 }),
        ),
      ],
    };
    const task = projectMetrics([run], NOW).tasks[0]!;
    expect(task.tokens.prompt).toEqual({ total: 42, knownCount: 1, unknownCount: 0 });
    expect(task.tokens.completion.total).toBe(8);
    // The cost side still sees the invocation as unknown.
    expect(task.costs.knownCount).toBe(0);
    expect(task.costs.unknownCount).toBe(1);
  });

  it('a negative or non-finite token value is unknown, never trusted', () => {
    const run: ProjectedRunInput = {
      ...runB(),
      invocations: [
        invocation(
          'inv-n',
          usage({ promptTokens: -5, completionTokens: Number.NaN, totalTokens: 7 }),
        ),
      ],
    };
    const task = projectMetrics([run], NOW).tasks[0]!;
    expect(task.tokens.prompt).toEqual({ total: null, knownCount: 0, unknownCount: 1 });
    expect(task.tokens.completion).toEqual({ total: null, knownCount: 0, unknownCount: 1 });
    expect(task.tokens.total).toEqual({ total: 7, knownCount: 1, unknownCount: 0 });
  });

  it('overflowing token sums are explicitly unavailable (null) at task AND composed scope', () => {
    // 2**1023 is an exact integer; two of them sum to Infinity.
    const run: ProjectedRunInput = {
      ...runB(),
      invocations: [
        invocation('inv-b1', usage({ totalTokens: 2 ** 1023 })),
        invocation('inv-b2', usage({ totalTokens: 2 ** 1023 })),
      ],
    };
    const p = projectMetrics([run], NOW);
    expect(p.tasks[0]!.tokens.total).toEqual({ total: null, knownCount: 2, unknownCount: 0 });
    // Unavailability composes upward (sticky), counts retained.
    expect(p.global.tokens.total).toEqual({ total: null, knownCount: 2, unknownCount: 0 });
  });

  it('a wait with an unparseable timestamp is ignored (never corrupts active time)', () => {
    const run: ProjectedRunInput = {
      ...runA(),
      retryWaits: [{ startedAt: 'not-a-timestamp', endedAt: '2026-12-14T11:00:00.000Z' }],
    };
    const withJunk = projectMetrics([run], NOW).tasks[0]!;
    const clean = projectMetrics([runA()], NOW).tasks[0]!;
    expect(withJunk.time.activeMs).toBe(clean.time.activeMs);
  });

  it('token totals reconcile across scopes (project = tasks, global = projects)', () => {
    const all = [runA(), runB(), runC()];
    const p = projectMetrics(all, NOW);
    const proj1 = p.projects.find((x) => x.projectId === 'proj-1')!;
    const tasks1 = p.tasks.filter((t) => t.projectId === 'proj-1');
    for (const field of ['prompt', 'completion', 'total'] as const) {
      expect(proj1.tokens[field].total).toBe(
        tasks1.reduce((s, t) => s + (t.tokens[field].total ?? 0), 0),
      );
      expect(proj1.tokens[field].knownCount).toBe(
        tasks1.reduce((s, t) => s + t.tokens[field].knownCount, 0),
      );
      expect(proj1.tokens[field].unknownCount).toBe(
        tasks1.reduce((s, t) => s + t.tokens[field].unknownCount, 0),
      );
    }
    // run-c has NO token evidence at all -> its invocation is unknown.
    expect(p.global.tokens.prompt).toEqual({ total: 310, knownCount: 3, unknownCount: 3 });
  });
});

describe('projectMetrics — interrupted runs and retry waits (M0-10: last confirmed activity, backoff excluded)', () => {
  it('an interrupted run bounds its open interval at last confirmed activity and is PARTIAL at every scope', () => {
    const interrupted: ProjectedRunInput = {
      ...runC(),
      lastConfirmedActivityAt: '2026-12-14T10:00:00.000Z',
    };
    const p = projectMetrics([interrupted], NOW);
    const task = p.tasks[0]!;
    // created 09:00; draft->planning 09:30; last confirmed activity 10:00.
    // ELAPSED (ADR 0009 rule 3) = creation -> now for a NON-TERMINAL run:
    // 180m. Only the interrupted phase's ACTIVE time is capped at the last
    // confirmed activity (rule 5): planning 09:30->10:00 = 30m. The run is
    // PARTIAL (interrupted — never complete fact).
    expect(task.time.elapsedMs).toBe(3 * 60 * 60 * 1000);
    expect(task.time.activeMs).toBe(30 * 60 * 1000);
    expect(task.time.partial).toBe(true);
    // The partial marker propagates to the project and global scopes.
    expect(p.projects[0]!.partialRunCount).toBe(1);
    expect(p.global.partialRunCount).toBe(1);
  });

  it('last confirmed activity never EXTENDS a bounded interval (terminal run unaffected)', () => {
    const terminal: ProjectedRunInput = {
      ...runB(),
      lastConfirmedActivityAt: '2026-12-14T06:30:00.000Z',
    };
    const task = projectMetrics([terminal], NOW).tasks[0]!;
    // run-b ended at accepted 07:00; the 06:30 evidence must not truncate
    // the closed executing interval nor make a terminal run partial.
    expect(task.time.partial).toBe(false);
    expect(task.time.elapsedMs).toBe(60 * 60 * 1000);
  });

  it('a persisted retry wait is excluded from active time', () => {
    const run: ProjectedRunInput = {
      ...runA(),
      retryWaits: [{ startedAt: '2026-12-14T10:30:00.000Z', endedAt: '2026-12-14T11:00:00.000Z' }],
    };
    const task = projectMetrics([run], NOW).tasks[0]!;
    // reviewing 10:00->NOW (120m) minus the 30m retry wait = 90m;
    // active = 55 + 60 + 90 = 205m; still PARTIAL (open run).
    expect(task.time.activeMs).toBe(205 * 60 * 1000);
    expect(task.time.partial).toBe(true);
  });

  it('an open retry wait excludes activity up to now', () => {
    const run: ProjectedRunInput = {
      ...runA(),
      retryWaits: [{ startedAt: '2026-12-14T11:00:00.000Z', endedAt: null }],
    };
    const task = projectMetrics([run], NOW).tasks[0]!;
    // reviewing 10:00->11:00 active (60m), 11:00->NOW excluded (wait open).
    expect(task.time.activeMs).toBe(175 * 60 * 1000);
    expect(task.time.partial).toBe(true);
  });

  it('a retry wait is excluded from ACTIVE REVIEW only — a later execution phase keeps its time (ADR 0009 rule 4)', () => {
    // reviewing 09:00->10:00, then a manual review advances the run to
    // executing 10:00->NOW while the scheduled retry wait [09:30, 11:00]
    // is still pending. The wait excludes the overlapping REVIEW time
    // (09:30->10:00 = 30m) but must NOT remove the subsequent EXECUTION
    // time (10:00->NOW = 120m).
    const run: ProjectedRunInput = {
      runId: 'run-w',
      projectId: 'proj-1',
      createdAt: '2026-12-14T08:00:00.000Z',
      transitions: [
        transition('draft', 'reviewing', '2026-12-14T09:00:00.000Z'),
        transition('reviewing', 'executing', '2026-12-14T10:00:00.000Z'),
      ],
      events: [reviewRecorded('ev-w')],
      invocations: [],
      retryWaits: [{ startedAt: '2026-12-14T09:30:00.000Z', endedAt: '2026-12-14T11:00:00.000Z' }],
    };
    const task = projectMetrics([run], NOW).tasks[0]!;
    // draft 0 -> reviewing active 30m (60m minus the 30m wait overlap)
    // + executing active 120m (RETAINED) = 150m; elapsed 08:00->NOW 240m.
    expect(task.time.activeMs).toBe(150 * 60 * 1000);
    expect(task.time.elapsedMs).toBe(4 * 60 * 60 * 1000);
    expect(task.time.partial).toBe(true); // open run
    // Scope totals reconcile with the task values.
    const p = projectMetrics([run], NOW);
    expect(p.global.activeMs).toBe(task.time.activeMs);
  });

  it('two input rows with the SAME durable runId are rejected (no doubled evidence)', () => {
    const a = runA();
    expect(() => projectMetrics([a, a], NOW)).toThrow(/run-a/);
    // Same runId under a DIFFERENT project is still a duplicate input.
    expect(() => projectMetrics([a, { ...a, projectId: 'proj-2' }], NOW)).toThrow(/run-a/);
    // Order-independent rejection.
    expect(() => projectMetrics([{ ...a, projectId: 'proj-2' }, a], NOW)).toThrow(/run-a/);
  });

  it('wait exclusion reconciles: the project active sum equals the task sums', () => {
    const a = {
      ...runA(),
      retryWaits: [{ startedAt: '2026-12-14T10:30:00.000Z', endedAt: '2026-12-14T11:00:00.000Z' }],
    };
    const p = projectMetrics([a, runB()], NOW);
    const proj = p.projects[0]!;
    const tasks = p.tasks;
    expect(proj.activeMs).toBe(tasks.reduce((s, t) => s + t.time.activeMs, 0));
  });
});

describe('projectMetrics — currency reconciliation with non-exact costs', () => {
  it('project totals reconcile with the DISPLAYED task totals even when a small contribution rounds away (hierarchical composition)', () => {
    // Task A: USD [2**53, 1] — the canonical ascending sum rounds the 1
    // away (2**53 + 1 is not representable). Task B: USD [1].
    const taskA: ProjectedRunInput = {
      ...runB(),
      runId: 'run-x',
      events: [reviewRecorded('ev-x')],
      invocations: [
        invocation('inv-p', usage({ cost: 2 ** 53, currency: 'USD' })),
        invocation('inv-q', usage({ cost: 1, currency: 'USD' })),
      ],
    };
    const taskB: ProjectedRunInput = {
      ...runB(),
      runId: 'run-y',
      events: [reviewRecorded('ev-y')],
      invocations: [invocation('inv-r', usage({ cost: 1, currency: 'USD' }))],
    };
    const p = projectMetrics([taskA, taskB], NOW);
    const proj = p.projects[0]!;
    const usdTaskTotals = p.tasks.map(
      (t) => t.costs.currencies.find((c) => c.currency === 'USD')!.total,
    );
    expect(usdTaskTotals).toEqual([2 ** 53, 1]);
    // The project COMPOSES the displayed task totals (canonical ascending
    // order), so the hierarchy reconciles exactly: 1 + 2**53 rounds to
    // 2**53 — the same value a consumer adding the displayed numbers gets.
    const projUsd = proj.costs.currencies.find((c) => c.currency === 'USD')!;
    expect(projUsd.total).toBe(2 ** 53);
    expect(projUsd.knownCount).toBe(3); // invocation-level evidence preserved
    // Global boundary: one task per project — same policy holds.
    const p2 = projectMetrics(
      [
        { ...taskA, projectId: 'proj-1' },
        { ...taskB, projectId: 'proj-2' },
      ],
      NOW,
    );
    const globalUsd = p2.global.costs.currencies.find((c) => c.currency === 'USD')!;
    expect(globalUsd.total).toBe(2 ** 53);
    expect(globalUsd.knownCount).toBe(3);
  });

  it('an overflowed currency total stays unavailable when composed upward', () => {
    const taskA: ProjectedRunInput = {
      ...runB(),
      runId: 'run-x',
      events: [reviewRecorded('ev-x')],
      invocations: [
        invocation('inv-p', usage({ cost: Number.MAX_VALUE, currency: 'USD' })),
        invocation('inv-q', usage({ cost: Number.MAX_VALUE, currency: 'USD' })),
      ],
    };
    const taskB: ProjectedRunInput = {
      ...runB(),
      runId: 'run-y',
      events: [reviewRecorded('ev-y')],
      invocations: [invocation('inv-r', usage({ cost: 1, currency: 'USD' }))],
    };
    const p = projectMetrics([taskA, taskB], NOW);
    // Task A's own sum overflows -> its total is explicitly unavailable.
    const taskAUsd = p.tasks
      .find((t) => t.runId === 'run-x')!
      .costs.currencies.find((c) => c.currency === 'USD')!;
    expect(taskAUsd.total).toBeNull();
    // Unavailability is STICKY UPWARD: the composed project total stays
    // unavailable while the counts still describe every record.
    const usd = p.projects[0]!.costs.currencies.find((c) => c.currency === 'USD')!;
    expect(usd.total).toBeNull();
    expect(usd.knownCount).toBe(3);
  });
});

describe('projectMetrics — project and global levels reconcile', () => {
  const all = [runA(), runB(), runC()];

  it('project totals equal the sum of their task totals', () => {
    const p = projectMetrics(all, NOW);
    const proj1 = p.projects.find((x) => x.projectId === 'proj-1')!;
    const tasks1 = p.tasks.filter((t) => t.projectId === 'proj-1');
    expect(proj1.runCount).toBe(2);
    expect(proj1.activeMs).toBe(tasks1.reduce((s, t) => s + t.time.activeMs, 0));
    expect(proj1.elapsedMs).toBe(tasks1.reduce((s, t) => s + t.time.elapsedMs, 0));
    expect(proj1.partialRunCount).toBe(tasks1.filter((t) => t.time.partial).length);
    expect(proj1.counts).toEqual({
      reviewCycles: tasks1.reduce((s, t) => s + t.counts.reviewCycles, 0),
      workerHandoffs: tasks1.reduce((s, t) => s + t.counts.workerHandoffs, 0),
      retries: tasks1.reduce((s, t) => s + t.counts.retries, 0),
    });
    expect(proj1.costs.unknownCount).toBe(tasks1.reduce((s, t) => s + t.costs.unknownCount, 0));
  });

  it('global totals equal the sum of the project totals (cross-project)', () => {
    const p = projectMetrics(all, NOW);
    expect(p.global.runCount).toBe(3);
    expect(p.global.activeMs).toBe(p.projects.reduce((s, x) => s + x.activeMs, 0));
    expect(p.global.counts.reviewCycles).toBe(
      p.projects.reduce((s, x) => s + x.counts.reviewCycles, 0),
    );
    const globalCurrencies = Object.fromEntries(
      p.global.costs.currencies.map((c) => [c.currency, c.total]),
    );
    expect(globalCurrencies).toEqual({ USD: 3.75, EUR: 3, ILS: 10 });
    expect(p.global.costs.currencies.find((c) => c.currency === 'EUR')).toEqual({
      currency: 'EUR',
      total: 3,
      knownCount: 1,
      unknownCount: 1,
    });
    expect(p.global.costs.unknownCount).toBe(2); // missing usage + invalid cost
    expect(p.global.partialRunCount).toBe(2); // run-a open, run-c open; run-b terminal
  });

  it('projects and tasks are sorted deterministically', () => {
    const p = projectMetrics([runC(), runB(), runA()], NOW);
    expect(p.tasks.map((t) => t.runId)).toEqual(['run-a', 'run-b', 'run-c']);
    expect(p.projects.map((x) => x.projectId)).toEqual(['proj-1', 'proj-2']);
  });
});

describe('projectMetrics — restart stability', () => {
  it('re-deriving from the same durable input yields deep-equal projections', () => {
    const all = [runA(), runB(), runC()];
    const first = projectMetrics(all, NOW);
    const second = projectMetrics(all, NOW);
    expect(second).toEqual(first);
    const restarted = projectMetrics([runA(), runB(), runC()], NOW);
    expect(restarted).toEqual(first);
  });
});

describe('projectMetrics — empty input', () => {
  it('projects to empty task/project lists and a zeroed global view', () => {
    const p = projectMetrics([], NOW);
    expect(p.tasks).toEqual([]);
    expect(p.projects).toEqual([]);
    expect(p.global).toEqual({
      runCount: 0,
      elapsedMs: 0,
      activeMs: 0,
      partialRunCount: 0,
      counts: { reviewCycles: 0, workerHandoffs: 0, retries: 0 },
      costs: { currencies: [], knownCount: 0, unknownCount: 0 },
      tokens: {
        prompt: { total: null, knownCount: 0, unknownCount: 0 },
        completion: { total: null, knownCount: 0, unknownCount: 0 },
        total: { total: null, knownCount: 0, unknownCount: 0 },
      },
    });
  });
});
