/**
 * F5-4 slice 5 — metrics projection (task / project / global views).
 *
 * Covered: the three projection levels assembled from the slices 2-4
 * primitives (intervals, deduplicated event counts, per-currency costs);
 * totals reconciling at all levels; deterministic fixtures with duplicate
 * events (replays) and duplicate invocations; partial (open) vs terminal
 * intervals; missing usage surfacing as unknown; and restart-stability
 * (re-deriving from the same durable input yields deep-equal results).
 */
import { describe, expect, it } from 'vitest';
import type { StateTransition } from '../../src/server/metrics/intervals.js';
import type { CountableEvent } from '../../src/server/metrics/event-counts.js';
import type { CostRecord } from '../../src/server/metrics/costs.js';
import {
  projectMetrics,
  type ProjectedInvocation,
  type ProjectedRunInput,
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
function invocation(id: string, usage: CostRecord): ProjectedInvocation {
  return { invocationId: id, usage };
}
function known(cost: number, currency: string): CostRecord {
  return { status: 'reported', cost, currency };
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
      invocation('inv-1', known(1.5, 'USD')),
      invocation('inv-2', known(2.25, 'USD')),
      invocation('inv-3', { status: 'missing', cost: null, currency: null }),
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
      invocation('inv-4', known(3, 'EUR')),
      invocation('inv-5', { status: 'invalid-cost', cost: null, currency: 'EUR' }),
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
    invocations: [invocation('inv-6', known(10, 'ILS'))],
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

describe('projectMetrics — duplicate events and invocations (deterministic fixtures)', () => {
  it('replayed events never inflate counts at any level', () => {
    const a = runA();
    const replayed: ProjectedRunInput = {
      ...a,
      events: [...a.events, reviewRecorded('ev-1', 'changes_requested'), retryScheduled('ev-3')],
      invocations: [...a.invocations, invocation('inv-1', known(1.5, 'USD'))],
    };
    const p = projectMetrics([replayed], NOW);
    expect(p.tasks[0]!.counts).toEqual({ reviewCycles: 2, workerHandoffs: 1, retries: 1 });
    expect(p.tasks[0]!.costs.knownCount).toBe(2); // the replayed invocation counts once
    expect(p.tasks[0]!.costs.currencies[0]).toEqual({
      currency: 'USD',
      total: 3.75,
      knownCount: 2,
      unknownCount: 0,
    });
    // The global view deduplicates too.
    expect(p.global.counts).toEqual({ reviewCycles: 2, workerHandoffs: 1, retries: 1 });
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
    // Per-currency totals reconcile (exactly-representable values).
    for (const bucket of proj1.costs.currencies) {
      const taskTotal = tasks1
        .flatMap((t) => t.costs.currencies)
        .filter((c) => c.currency === bucket.currency)
        .reduce((s, c) => s + (c.total ?? 0), 0);
      expect(bucket.total).toBe(taskTotal);
    }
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
    // EUR bucket carries the invalid-cost unknown; ILS/USD none.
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
    // A fresh derivation after a "restart" (same durable rows, new object
    // identities) is identical — nothing is cached or accumulated.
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
    });
  });
});
