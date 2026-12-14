/**
 * F5-4 slice 2 — the phase-interval model (ADR 0009).
 *
 * Pure computation over state-transition data. Covered:
 * - the state → phase / activity mapping is EXHAUSTIVE over RunState (a
 *   new lifecycle state cannot fall through unclassified);
 * - interval derivation is contiguous + nonoverlapping with an OPEN final
 *   interval (the current state);
 * - elapsed time bounds at the terminal transition / an interrupted end /
 *   `now` for an ongoing run;
 * - active time sums ACTIVE phases and EXCLUDES waits; overlapping
 *   intervals merge (never double-counted);
 * - open / interrupted intervals are marked PARTIAL — a terminal run is
 *   NOT partial (its duration is final), and an inverting window never
 *   contributes negative time.
 */
import { describe, expect, it } from 'vitest';
import {
  ACTIVITY_BY_STATE,
  PHASE_BY_STATE,
  computeRunTimeMetrics,
  derivePhaseIntervals,
  type PhaseInterval,
  type StateTransition,
} from '../../src/server/metrics/intervals.js';
import { RUN_STATES, type RunState } from '../../src/server/runs/lifecycle.js';

const T0 = '2026-12-14T10:00:00.000Z';
const MINUTE_MS = 60_000;
const at = (minutes: number): string =>
  new Date(Date.parse(T0) + minutes * MINUTE_MS).toISOString();

function interval(
  state: RunState,
  startedAt: string,
  endedAt: string | null,
  interrupted = false,
): PhaseInterval {
  return {
    state,
    phase: PHASE_BY_STATE[state],
    activity: ACTIVITY_BY_STATE[state],
    startedAt,
    endedAt,
    interrupted,
  };
}

describe('state → phase / activity mapping (ADR 0009 rule 2)', () => {
  it('classifies EVERY run state (exhaustive — no state falls through)', () => {
    for (const state of RUN_STATES) {
      expect(['planning', 'execution', 'review', 'apply', null]).toContain(PHASE_BY_STATE[state]);
      expect(['active', 'wait', 'none']).toContain(ACTIVITY_BY_STATE[state]);
    }
    // The lifecycle vocabulary is pinned: a new state fails the Record type
    // check until classified here (compile-time exhaustiveness).
    expect(RUN_STATES).toHaveLength(16);
  });

  it('maps the four work states to their phase + active class', () => {
    expect(PHASE_BY_STATE.planning).toBe('planning');
    expect(ACTIVITY_BY_STATE.planning).toBe('active');
    expect(PHASE_BY_STATE.executing).toBe('execution');
    expect(ACTIVITY_BY_STATE.executing).toBe('active');
    expect(PHASE_BY_STATE.reviewing).toBe('review');
    expect(ACTIVITY_BY_STATE.reviewing).toBe('active');
    expect(PHASE_BY_STATE.applying).toBe('apply');
    expect(ACTIVITY_BY_STATE.applying).toBe('active');
  });

  it('excludes user waits, queues and blockers from active time', () => {
    const waits: readonly RunState[] = [
      'awaiting_plan_approval',
      'awaiting_acceptance',
      'awaiting_command_approval',
      'awaiting_answer',
      'paused',
      'conflicted',
      'recovery_required',
    ];
    for (const state of waits) {
      expect(ACTIVITY_BY_STATE[state], state).toBe('wait');
    }
  });

  it('maps the pre-phase and terminal states to no phase / none', () => {
    expect(PHASE_BY_STATE.draft).toBeNull();
    expect(ACTIVITY_BY_STATE.draft).toBe('none');
    for (const state of ['accepted', 'failed', 'cancelled', 'rejected'] as const) {
      expect(PHASE_BY_STATE[state], state).toBeNull();
      expect(ACTIVITY_BY_STATE[state], state).toBe('none');
    }
  });
});

describe('derivePhaseIntervals', () => {
  it('builds a contiguous draft interval from creation to the first transition', () => {
    const transitions: StateTransition[] = [{ from: 'draft', to: 'planning', occurredAt: at(5) }];
    const intervals = derivePhaseIntervals(transitions, T0);
    expect(intervals).toHaveLength(2);
    expect(intervals[0]).toMatchObject({
      state: 'draft',
      startedAt: T0,
      endedAt: at(5),
      interrupted: false,
    });
    expect(intervals[1]).toMatchObject({
      state: 'planning',
      startedAt: at(5),
      endedAt: null,
      interrupted: false,
    });
  });

  it('chains transitions — each interval ends at the next transition; the last stays open', () => {
    const transitions: StateTransition[] = [
      { from: 'draft', to: 'planning', occurredAt: at(5) },
      { from: 'planning', to: 'executing', occurredAt: at(10) },
      { from: 'executing', to: 'reviewing', occurredAt: at(20) },
    ];
    const intervals = derivePhaseIntervals(transitions, T0);
    expect(intervals.map((i) => i.state)).toEqual(['draft', 'planning', 'executing', 'reviewing']);
    expect(intervals.map((i) => i.endedAt)).toEqual([at(5), at(10), at(20), null]);
  });

  it('a run with no transitions stays in draft (an open interval from creation)', () => {
    const intervals = derivePhaseIntervals([], T0);
    expect(intervals).toHaveLength(1);
    expect(intervals[0]).toMatchObject({ state: 'draft', startedAt: T0, endedAt: null });
  });
});

describe('computeRunTimeMetrics — elapsed', () => {
  it('bounds a TERMINAL run at the terminal transition (never extends to now)', () => {
    const transitions: StateTransition[] = [
      { from: 'draft', to: 'planning', occurredAt: at(5) },
      { from: 'planning', to: 'awaiting_plan_approval', occurredAt: at(10) },
      { from: 'awaiting_plan_approval', to: 'executing', occurredAt: at(15) },
      { from: 'executing', to: 'reviewing', occurredAt: at(25) },
      { from: 'reviewing', to: 'awaiting_acceptance', occurredAt: at(35) },
      { from: 'awaiting_acceptance', to: 'applying', occurredAt: at(40) },
      { from: 'applying', to: 'accepted', occurredAt: at(50) },
    ];
    const intervals = derivePhaseIntervals(transitions, T0);
    const metrics = computeRunTimeMetrics(intervals, T0, at(1000));
    expect(metrics.elapsedMs).toBe(50 * MINUTE_MS);
  });

  it('extends an ONGOING run to now and marks it partial', () => {
    const transitions: StateTransition[] = [
      { from: 'draft', to: 'planning', occurredAt: at(5) },
      { from: 'planning', to: 'executing', occurredAt: at(10) },
    ];
    const intervals = derivePhaseIntervals(transitions, T0);
    const metrics = computeRunTimeMetrics(intervals, T0, at(30));
    expect(metrics.elapsedMs).toBe(30 * MINUTE_MS);
    expect(metrics.partial).toBe(true);
  });

  it('bounds an INTERRUPTED run at its last confirmed activity (not now)', () => {
    const intervals: PhaseInterval[] = [
      interval('draft', T0, at(5)),
      interval('planning', at(5), at(10)),
      interval('executing', at(10), at(22), true),
    ];
    const metrics = computeRunTimeMetrics(intervals, T0, at(1000));
    expect(metrics.elapsedMs).toBe(22 * MINUTE_MS);
    expect(metrics.partial).toBe(true);
  });

  it('a terminal run is NOT partial (its duration is final)', () => {
    const transitions: StateTransition[] = [
      { from: 'draft', to: 'planning', occurredAt: at(5) },
      { from: 'planning', to: 'executing', occurredAt: at(10) },
      { from: 'executing', to: 'accepted', occurredAt: at(20) },
    ];
    const intervals = derivePhaseIntervals(transitions, T0);
    const metrics = computeRunTimeMetrics(intervals, T0, at(1000));
    expect(metrics.partial).toBe(false);
  });
});

describe('computeRunTimeMetrics — active time', () => {
  it('sums ACTIVE phases and EXCLUDES waits', () => {
    const intervals: PhaseInterval[] = [
      interval('draft', T0, at(5)), // none — excluded
      interval('planning', at(5), at(10)), // active — 5
      interval('awaiting_plan_approval', at(10), at(15)), // wait — excluded
      interval('executing', at(15), at(25)), // active — 10
      interval('awaiting_command_approval', at(25), at(28)), // wait — excluded
      interval('executing', at(28), at(30)), // active — 2
      interval('reviewing', at(30), at(40)), // active — 10
      interval('awaiting_acceptance', at(40), at(45)), // wait — excluded
    ];
    const metrics = computeRunTimeMetrics(intervals, T0, at(100));
    expect(metrics.activeMs).toBe((5 + 10 + 2 + 10) * MINUTE_MS);
  });

  it('MERGES overlapping active intervals (a total never double-counts)', () => {
    const intervals: PhaseInterval[] = [
      interval('planning', T0, at(20)),
      interval('planning', at(10), at(30)),
      interval('executing', at(50), at(60)),
    ];
    const metrics = computeRunTimeMetrics(intervals, T0, at(100));
    // [0,20] + [10,30] merge to [0,30] = 30; [50,60] = 10; total 40.
    expect(metrics.activeMs).toBe(40 * MINUTE_MS);
  });

  it('an open ACTIVE interval (ongoing run) contributes up to now', () => {
    const intervals: PhaseInterval[] = [
      interval('draft', T0, at(5)),
      interval('planning', at(5), at(10)),
      interval('executing', at(10), null), // open — ongoing
    ];
    const metrics = computeRunTimeMetrics(intervals, T0, at(30));
    // planning [5,10] = 5; executing [10, now=30] = 20; total 25.
    expect(metrics.activeMs).toBe(25 * MINUTE_MS);
    expect(metrics.partial).toBe(true);
  });

  it('an inverting window (end before start) contributes ZERO — never negative', () => {
    const intervals: PhaseInterval[] = [
      interval('planning', at(20), at(10)), // inverted
      interval('executing', at(10), at(20)), // valid — 10
    ];
    const metrics = computeRunTimeMetrics(intervals, T0, at(100));
    expect(metrics.activeMs).toBe(10 * MINUTE_MS);
  });

  it('a zero-length active interval contributes zero', () => {
    const intervals: PhaseInterval[] = [interval('planning', at(10), at(10))];
    const metrics = computeRunTimeMetrics(intervals, T0, at(100));
    expect(metrics.activeMs).toBe(0);
  });

  it('no intervals → zero elapsed/active, not partial', () => {
    const metrics = computeRunTimeMetrics([], T0, at(50));
    expect(metrics.elapsedMs).toBe(50 * MINUTE_MS);
    expect(metrics.activeMs).toBe(0);
    expect(metrics.partial).toBe(false);
  });
});
