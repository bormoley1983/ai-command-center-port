/**
 * F5-4 metrics — the phase-interval model (ADR 0009).
 *
 * Derives planning/execution/review/apply phase intervals from a run's
 * durable state-transition history and computes elapsed / active time and
 * partial-interval markers. Pure computation over transition data: the
 * event stream is the source of truth (ADR 0009 derives intervals from
 * `run.created` + `run.transitioned`); reading events into
 * {@link StateTransition}[] is the projection layer's job, not this
 * module's.
 *
 * Rules (ADR 0009 + the F5-0 baseline inventory §6.3):
 * - elapsed time = run creation to the terminal transition or now;
 * - active time = the sum of NONOVERLAPPING ACTIVE-phase intervals,
 *   excluding user waits, queues, blockers and outage backoff;
 * - an open (endedAt null) or interrupted interval is PARTIAL — never
 *   presented as a confirmed complete duration, never as zero;
 * - the state → phase / activity mapping is exhaustive over `RunState`
 *   (the `Record` type enforces it: a new lifecycle state fails the type
 *   check until it is classified here, so the mapping cannot drift from
 *   the state machine silently).
 */
import { isTerminalRunState, type RunState } from '../runs/lifecycle.js';

/** The four work phases (ADR 0009 rule 2). */
export type WorkPhase = 'planning' | 'execution' | 'review' | 'apply';

/**
 * Whether a state contributes ACTIVE time. `wait` = a user wait / queue /
 * blocker (excluded from active time); `none` = no work phase (pre-phase,
 * terminal).
 */
export type ActivityClass = 'active' | 'wait' | 'none';

/**
 * State → work phase. `null` = no work phase (the pre-phase `draft`, the
 * blockers and the terminal states — none is planning/execution/review/
 * apply work). Exhaustive over `RunState` (the Record type enforces it).
 */
export const PHASE_BY_STATE: Readonly<Record<RunState, WorkPhase | null>> = Object.freeze({
  draft: null,
  planning: 'planning',
  awaiting_plan_approval: 'planning',
  executing: 'execution',
  awaiting_command_approval: 'execution',
  awaiting_answer: 'execution',
  reviewing: 'review',
  awaiting_acceptance: 'review',
  applying: 'apply',
  accepted: null,
  paused: null,
  conflicted: null,
  recovery_required: null,
  failed: null,
  cancelled: null,
  rejected: null,
});

/**
 * State → activity class. ACTIVE states contribute active time; `wait`
 * states (user waits, queues, blockers) and `none` states (pre-phase,
 * terminal) are excluded. Exhaustive over `RunState`.
 */
export const ACTIVITY_BY_STATE: Readonly<Record<RunState, ActivityClass>> = Object.freeze({
  draft: 'none',
  planning: 'active',
  awaiting_plan_approval: 'wait',
  executing: 'active',
  awaiting_command_approval: 'wait',
  awaiting_answer: 'wait',
  reviewing: 'active',
  awaiting_acceptance: 'wait',
  applying: 'active',
  accepted: 'none',
  paused: 'wait',
  conflicted: 'wait',
  recovery_required: 'wait',
  failed: 'none',
  cancelled: 'none',
  rejected: 'none',
});

/** One run state change (the `run.transitioned` event's essence). */
export interface StateTransition {
  from: RunState;
  to: RunState;
  /** ISO timestamp (the event's `occurred_at`). */
  occurredAt: string;
}

/**
 * A phase interval (the F5-0 baseline shape): the state it covers, its
 * phase + activity class, its bounds and whether it is interrupted.
 * `endedAt === null` is an OPEN interval (the current state, or an
 * interruption the projection has not bounded with last confirmed
 * activity).
 */
export interface PhaseInterval {
  state: RunState;
  phase: WorkPhase | null;
  activity: ActivityClass;
  /** ISO timestamp — the run entered `state`. */
  startedAt: string;
  /** ISO timestamp, or null while open. */
  endedAt: string | null;
  interrupted: boolean;
}

/** The computed run time metrics (F5-4 slice 2). */
export interface RunTimeMetrics {
  /** Elapsed ms — run creation to the terminal transition or `now`. */
  elapsedMs: number;
  /** Active ms — the nonoverlapping sum of ACTIVE-phase intervals. */
  activeMs: number;
  /** True when any interval is open or interrupted (not a final duration). */
  partial: boolean;
}

function makeInterval(
  state: RunState,
  startedAt: string,
  endedAt: string | null,
  interrupted: boolean,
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

/**
 * Build the run's phase intervals from its ordered state transitions.
 *
 * The run starts in `draft` at `createdAt`. Each transition ends the
 * `from` state's interval at `occurredAt` and starts the `to` state's
 * interval; the final state's interval stays OPEN (`endedAt = null`).
 * Transitions are assumed ordered by `occurredAt` (the event stream's
 * `seq` order) — the construction is contiguous and nonoverlapping by
 * design.
 */
export function derivePhaseIntervals(
  transitions: readonly StateTransition[],
  createdAt: string,
): PhaseInterval[] {
  const intervals: PhaseInterval[] = [];
  const firstAt = transitions.length > 0 ? transitions[0]!.occurredAt : null;
  intervals.push(makeInterval('draft', createdAt, firstAt, false));
  for (let i = 0; i < transitions.length; i += 1) {
    const transition = transitions[i]!;
    const nextAt = i + 1 < transitions.length ? transitions[i + 1]!.occurredAt : null;
    intervals.push(makeInterval(transition.to, transition.occurredAt, nextAt, false));
  }
  return intervals;
}

/**
 * Compute the run's elapsed / active time + the partial marker.
 *
 * Elapsed runs from `createdAt` to the terminal transition (a terminal
 * final state bounds the run at the transition INTO it), to an explicitly
 * closed final interval's `endedAt`, or to `now` for an ongoing run.
 *
 * Active time sums the ACTIVE-phase intervals. An open ACTIVE interval
 * (an ongoing run) contributes up to `now`; a closed one contributes its
 * full duration. Overlapping intervals are MERGED before summing so a
 * total can never double-count (ADR 0009 rule 3 — the derivation is
 * nonoverlapping by design; the merge is the defensive guarantee).
 *
 * `partial` is true when any interval is open or interrupted — the
 * duration is not a confirmed final value and must never be presented as
 * complete (or as zero) fact.
 */
export function computeRunTimeMetrics(
  intervals: readonly PhaseInterval[],
  createdAt: string,
  now: string,
): RunTimeMetrics {
  const createdMs = Date.parse(createdAt);
  const nowMs = Date.parse(now);
  const last = intervals.length > 0 ? intervals[intervals.length - 1] : undefined;

  // Elapsed end: an explicitly closed final interval bounds at its end; a
  // TERMINAL final state bounds at the transition into it (the run ended);
  // otherwise an ongoing run extends to `now`.
  let elapsedEndMs: number;
  if (last === undefined) {
    elapsedEndMs = nowMs;
  } else if (last.endedAt !== null) {
    elapsedEndMs = Date.parse(last.endedAt);
  } else if (isTerminalRunState(last.state)) {
    elapsedEndMs = Date.parse(last.startedAt);
  } else {
    elapsedEndMs = nowMs;
  }
  const elapsedMs = Math.max(0, elapsedEndMs - createdMs);

  // Active time: merge overlapping ACTIVE intervals, then sum. `partial` is
  // set by any INTERRUPTED interval or any OPEN interval on a NON-TERMINAL
  // state (an ongoing run) — a terminal run's open final-state interval is
  // NOT partial (the run ended; the duration is final).
  let partial = false;
  const activeWindows: Array<[number, number]> = [];
  for (const interval of intervals) {
    if (
      interval.interrupted ||
      (interval.endedAt === null && !isTerminalRunState(interval.state))
    ) {
      partial = true;
    }
    if (interval.activity !== 'active') {
      continue;
    }
    const startMs = Date.parse(interval.startedAt);
    const endMs = interval.endedAt !== null ? Date.parse(interval.endedAt) : nowMs;
    activeWindows.push([startMs, Math.max(startMs, endMs)]);
  }
  activeWindows.sort((a, b) => a[0] - b[0]);
  let activeMs = 0;
  let mergedStart = Number.NaN;
  let mergedEnd = Number.NaN;
  for (const [startMs, endMs] of activeWindows) {
    if (Number.isNaN(mergedStart)) {
      mergedStart = startMs;
      mergedEnd = endMs;
      continue;
    }
    if (startMs > mergedEnd) {
      activeMs += mergedEnd - mergedStart;
      mergedStart = startMs;
      mergedEnd = endMs;
    } else {
      mergedEnd = Math.max(mergedEnd, endMs);
    }
  }
  if (!Number.isNaN(mergedStart)) {
    activeMs += mergedEnd - mergedStart;
  }

  return { elapsedMs, activeMs, partial };
}
