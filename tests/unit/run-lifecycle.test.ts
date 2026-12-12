/**
 * F3.3 run lifecycle unit tests.
 *
 * Pins the whole transition matrix from the technical specification:
 * the normal lifecycle, every branch state, the terminal set, the
 * blocker set, the dynamic `paused` resume edges (including the
 * always-allowed cancellation) and fail-closed behavior for unknown
 * stored states.
 */
import { describe, expect, it } from 'vitest';
import {
  BLOCKER_RUN_STATES,
  RUN_STATES,
  RUN_TRANSITIONS,
  TERMINAL_RUN_STATES,
  allowedRunTransitions,
  canRunTransition,
  isBlockerRunState,
  isRunState,
  isTerminalRunState,
  type RunState,
} from '../../src/server/runs/lifecycle.js';

describe('vocabulary', () => {
  it('carries exactly the spec states (normal lifecycle + branches)', () => {
    expect([...RUN_STATES].sort()).toEqual(
      [
        'accepted',
        'applying',
        'awaiting_acceptance',
        'awaiting_answer',
        'awaiting_command_approval',
        'awaiting_plan_approval',
        'cancelled',
        'conflicted',
        'draft',
        'executing',
        'failed',
        'paused',
        'planning',
        'rejected',
        'recovery_required',
        'reviewing',
      ].sort(),
    );
    expect(new Set(RUN_STATES).size).toBe(RUN_STATES.length);
  });

  it('recognizes states, terminal and blocker sets', () => {
    expect(isRunState('executing')).toBe(true);
    expect(isRunState('bogus')).toBe(false);
    expect([...TERMINAL_RUN_STATES].sort()).toEqual([
      'accepted',
      'cancelled',
      'failed',
      'rejected',
    ]);
    expect(isTerminalRunState('accepted')).toBe(true);
    expect(isTerminalRunState('executing')).toBe(false);
    expect([...BLOCKER_RUN_STATES].sort()).toEqual([
      'awaiting_answer',
      'awaiting_command_approval',
      'conflicted',
      'paused',
      'recovery_required',
    ]);
    expect(isBlockerRunState('paused')).toBe(true);
    expect(isBlockerRunState('executing')).toBe(false);
  });

  it('only references vocabulary states in the table', () => {
    for (const transition of RUN_TRANSITIONS) {
      expect(isRunState(transition.from), transition.from).toBe(true);
      expect(isRunState(transition.to), transition.to).toBe(true);
      expect(transition.trigger.length).toBeGreaterThan(0);
    }
  });
});

describe('normal lifecycle (spec order)', () => {
  const happyPath: RunState[] = [
    'draft',
    'planning',
    'awaiting_plan_approval',
    'executing',
    'reviewing',
    'awaiting_acceptance',
    'applying',
    'accepted',
  ];

  it('allows every consecutive pair of the normal lifecycle', () => {
    for (let index = 0; index < happyPath.length - 1; index += 1) {
      const from = happyPath[index]!;
      const to = happyPath[index + 1]!;
      expect(canRunTransition(from, to), `${from} -> ${to}`).toBe(true);
    }
  });

  it('refuses skipping ahead (draft cannot jump to executing)', () => {
    expect(canRunTransition('draft', 'executing')).toBe(false);
    expect(canRunTransition('draft', 'accepted')).toBe(false);
    // draft -> planning (start) and draft -> cancelled (user cancellation
    // before planning) are the only edges.
    expect([...allowedRunTransitions('draft')].sort()).toEqual(['cancelled', 'planning']);
  });
});

describe('branches and decisions', () => {
  it('plan approval: approve -> executing, reject -> planning or rejected, cancel allowed', () => {
    expect(canRunTransition('awaiting_plan_approval', 'executing')).toBe(true);
    expect(canRunTransition('awaiting_plan_approval', 'planning')).toBe(true);
    expect(canRunTransition('awaiting_plan_approval', 'rejected')).toBe(true);
    expect(canRunTransition('awaiting_plan_approval', 'cancelled')).toBe(true);
    expect(canRunTransition('awaiting_plan_approval', 'draft')).toBe(false);
  });

  it('acceptance: patch apply, analysis-only accept, patch rejection restarts the attempt', () => {
    expect(canRunTransition('awaiting_acceptance', 'applying')).toBe(true);
    expect(canRunTransition('awaiting_acceptance', 'accepted')).toBe(true);
    expect(canRunTransition('awaiting_acceptance', 'executing')).toBe(true);
    expect(canRunTransition('awaiting_acceptance', 'rejected')).toBe(true);
    expect(canRunTransition('awaiting_acceptance', 'cancelled')).toBe(true);
  });

  it('review: clean -> acceptance, findings -> fix cycle, caps -> paused', () => {
    expect(canRunTransition('reviewing', 'awaiting_acceptance')).toBe(true);
    expect(canRunTransition('reviewing', 'executing')).toBe(true);
    expect(canRunTransition('reviewing', 'paused')).toBe(true);
    expect(canRunTransition('reviewing', 'failed')).toBe(true);
    expect(canRunTransition('reviewing', 'accepted')).toBe(false);
  });

  it('command and question blockers resolve back to executing', () => {
    expect(canRunTransition('executing', 'awaiting_command_approval')).toBe(true);
    expect(canRunTransition('awaiting_command_approval', 'executing')).toBe(true);
    expect(canRunTransition('executing', 'awaiting_answer')).toBe(true);
    expect(canRunTransition('awaiting_answer', 'executing')).toBe(true);
    expect(canRunTransition('awaiting_command_approval', 'accepted')).toBe(false);
  });

  it('conflict and recovery edges follow the spec', () => {
    expect(canRunTransition('executing', 'conflicted')).toBe(true);
    expect(canRunTransition('conflicted', 'executing')).toBe(true);
    expect(canRunTransition('conflicted', 'planning')).toBe(true);
    expect(canRunTransition('executing', 'recovery_required')).toBe(true);
    expect(canRunTransition('recovery_required', 'executing')).toBe(true);
    expect(canRunTransition('recovery_required', 'failed')).toBe(true);
    expect(canRunTransition('conflicted', 'accepted')).toBe(false);
  });

  it('failure and cancellation are reachable from every non-terminal, non-paused-only state', () => {
    const failureCapable: RunState[] = [
      'planning',
      'executing',
      'reviewing',
      'applying',
      'recovery_required',
    ];
    for (const state of failureCapable) {
      expect(canRunTransition(state, 'failed'), `${state} -> failed`).toBe(true);
    }
    for (const state of RUN_STATES) {
      if (TERMINAL_RUN_STATES.includes(state)) {
        continue;
      }
      expect(canRunTransition(state, 'cancelled'), `${state} -> cancelled`).toBe(true);
    }
  });
});

describe('terminal states', () => {
  it('have no outgoing transitions (retries start new runs)', () => {
    for (const state of TERMINAL_RUN_STATES) {
      expect(allowedRunTransitions(state), state).toEqual([]);
      for (const to of RUN_STATES) {
        expect(canRunTransition(state, to), `${state} -> ${to}`).toBe(false);
      }
    }
  });
});

describe('paused (dynamic resume)', () => {
  it('resumes only to the recorded resume state', () => {
    expect(canRunTransition('paused', 'executing', { resumeState: 'executing' })).toBe(true);
    expect(canRunTransition('paused', 'awaiting_answer', { resumeState: 'awaiting_answer' })).toBe(
      true,
    );
    expect(canRunTransition('paused', 'executing', { resumeState: 'awaiting_answer' })).toBe(false);
    expect(canRunTransition('paused', 'executing', {})).toBe(false);
    expect(canRunTransition('paused', 'executing', { resumeState: null })).toBe(false);
  });

  it('cancellation is always allowed from paused', () => {
    expect(canRunTransition('paused', 'cancelled', { resumeState: 'executing' })).toBe(true);
    expect(canRunTransition('paused', 'cancelled', {})).toBe(true);
    // The static edge list documents the cancellation + the F5-2
    // cycle-cap explicit-consent acceptance (the decision path's
    // exclusive target); the resume target is dynamic.
    expect(allowedRunTransitions('paused')).toEqual(['accepted', 'cancelled']);
  });
});

describe('fail closed', () => {
  it('an unknown stored state has no outgoing edges', () => {
    const unknown = 'not-a-state' as RunState;
    expect(allowedRunTransitions(unknown)).toEqual([]);
    for (const to of RUN_STATES) {
      expect(canRunTransition(unknown, to)).toBe(false);
    }
  });

  it('no state transitions into a terminal state except the spec edges', () => {
    // accepted: only from applying + awaiting_acceptance (analysis-only)
    // + paused (the F5-2 cycle-cap explicit-consent acceptance — the
    // decision path's exclusive target, gated by applyCycleDecision).
    const intoAccepted = RUN_TRANSITIONS.filter((t) => t.to === 'accepted').map((t) => t.from);
    expect(intoAccepted.sort()).toEqual(['applying', 'awaiting_acceptance', 'paused']);
    // rejected: only from awaiting_plan_approval + awaiting_acceptance
    const intoRejected = RUN_TRANSITIONS.filter((t) => t.to === 'rejected').map((t) => t.from);
    expect(intoRejected.sort()).toEqual(['awaiting_acceptance', 'awaiting_plan_approval']);
  });
});
