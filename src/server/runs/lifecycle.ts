/**
 * Run lifecycle (F3) — the state transition table.
 *
 * Technical specification ("Run and provider contracts"): "Keep card
 * and run identities separate so retries preserve prior outcomes.
 * Normal lifecycle is `draft -> planning -> awaiting_plan_approval ->
 * executing -> reviewing -> awaiting_acceptance -> applying ->
 * accepted`. Branches include `awaiting_command_approval`,
 * `awaiting_answer`, `paused`, `conflicted`, `recovery_required`,
 * `failed`, `cancelled` and `rejected`. Record the resume state and
 * reason for each blocker. Approval rejection returns to planning or
 * terminates at user direction. Patch rejection ends the attempt and
 * supports a new attempt. Analysis-only acceptance records the outcome
 * without entering file application."
 *
 * The table is DATA (like the F2 card lifecycle): every edge carries
 * its spec trigger, so the store enforces one vocabulary and the tests
 * pin the whole matrix. `paused` is special: its resume target is
 * dynamic (the recorded `resume_state`), so `canRunTransition` takes
 * an optional resume context instead of a static edge list.
 *
 * Blocker states (awaiting_command_approval, awaiting_answer, paused,
 * conflicted, recovery_required) are exported as a set: entering one
 * records resume state + reason (runs.resume_state/resume_reason).
 */

/** The run lifecycle vocabulary (spec line: normal lifecycle + branches). */
export const RUN_STATES = [
  'draft',
  'planning',
  'awaiting_plan_approval',
  'executing',
  'reviewing',
  'awaiting_acceptance',
  'applying',
  'accepted',
  'awaiting_command_approval',
  'awaiting_answer',
  'paused',
  'conflicted',
  'recovery_required',
  'failed',
  'cancelled',
  'rejected',
] as const;
export type RunState = (typeof RUN_STATES)[number];

/** Terminal states: no outgoing transitions (retries start NEW runs). */
export const TERMINAL_RUN_STATES: readonly RunState[] = Object.freeze([
  'accepted',
  'failed',
  'cancelled',
  'rejected',
]);

/**
 * States that block on an external input. Entering one records the
 * resume state and reason (spec: "Record the resume state and reason
 * for each blocker").
 */
export const BLOCKER_RUN_STATES: readonly RunState[] = Object.freeze([
  'awaiting_command_approval',
  'awaiting_answer',
  'paused',
  'conflicted',
  'recovery_required',
]);

export interface RunTransition {
  from: RunState;
  to: RunState;
  /** The spec trigger for this edge (documentation + test pinning). */
  trigger: string;
}

/**
 * The allowed transitions, each with its spec trigger. `paused` has no
 * static edges — its target is the recorded resume state (see
 * `canRunTransition`).
 */
export const RUN_TRANSITIONS: readonly RunTransition[] = Object.freeze([
  // --- normal lifecycle -------------------------------------------------
  { from: 'draft', to: 'planning', trigger: 'start planning' },
  { from: 'draft', to: 'cancelled', trigger: 'user cancellation before planning' },
  { from: 'planning', to: 'awaiting_plan_approval', trigger: 'plan revision submitted' },
  {
    from: 'awaiting_plan_approval',
    to: 'executing',
    trigger: 'plan approval (decision: approve)',
  },
  { from: 'executing', to: 'reviewing', trigger: 'proposal submitted / worker finished' },
  {
    from: 'reviewing',
    to: 'awaiting_acceptance',
    trigger: 'review completed without actionable findings',
  },
  {
    from: 'awaiting_acceptance',
    to: 'applying',
    trigger: 'acceptance bound to the proposal digest (patch attempt)',
  },
  {
    from: 'applying',
    to: 'accepted',
    trigger: 'application verified (accepted)',
  },
  // --- approval rejection / termination ---------------------------------
  {
    from: 'awaiting_plan_approval',
    to: 'planning',
    trigger: 'approval rejection returns to planning',
  },
  {
    from: 'awaiting_plan_approval',
    to: 'rejected',
    trigger: 'approval rejection terminates at user direction',
  },
  // --- patch rejection / analysis-only acceptance ------------------------
  {
    from: 'awaiting_acceptance',
    to: 'executing',
    trigger: 'patch rejection ends the attempt and supports a new attempt',
  },
  {
    from: 'awaiting_acceptance',
    to: 'accepted',
    trigger: 'analysis-only acceptance (no file application)',
  },
  {
    from: 'awaiting_acceptance',
    to: 'rejected',
    trigger: 'user rejects the run at acceptance',
  },
  // F6-3 (conflict resolution): superseding a conflicted proposal and
  // submitting a fresh resolution proposal returns the run to review so the
  // new proposal obtains its own verified review (review/dispatch.ts is
  // gated on `reviewing`). Without this edge a resolution proposal could
  // never be reviewed/accepted through the service-owned pipeline.
  {
    from: 'awaiting_acceptance',
    to: 'reviewing',
    trigger: 'conflict resolution superseded the proposal; a fresh one needs review',
  },
  // --- review fix cycles / review limits ---------------------------------
  {
    from: 'reviewing',
    to: 'executing',
    trigger: 'actionable findings go back to the worker (fix cycle)',
  },
  {
    from: 'reviewing',
    to: 'paused',
    trigger: 'review-cycle cap / reviewer outage pause (record resume state)',
  },
  // F5-2 (ADR 0008 cycle-cap options): the explicit-consent acceptance of
  // the unresolved outcome — the ONLY new paused edge. It is the consent
  // decision path's exclusive target: `applyCycleDecision` gates it on a
  // cycle-cap pause (review.cycle.cap_reached), the current proposal
  // digest and a VERIFIED changes_requested review, and the acceptance
  // never confers verified-review provenance (F5-0 §6.1). Continue/reject
  // reuse the existing dynamic resume edge + the awaiting_plan_approval
  // edges (no further table change).
  {
    from: 'paused',
    to: 'accepted',
    trigger: 'cycle-cap explicit consent acceptance (F5-2 decision path only)',
  },
  // --- command + question blockers ---------------------------------------
  {
    from: 'executing',
    to: 'awaiting_command_approval',
    trigger: 'a command needs its fresh explicit approval',
  },
  {
    from: 'awaiting_command_approval',
    to: 'executing',
    trigger: 'command granted OR denied (explicit outcomes; denial resumes without it)',
  },
  {
    from: 'executing',
    to: 'awaiting_answer',
    trigger: 'blocked question (plan question step / worker question)',
  },
  {
    from: 'awaiting_answer',
    to: 'executing',
    trigger: 'answer received',
  },
  // --- conflict + recovery -----------------------------------------------
  {
    from: 'executing',
    to: 'conflicted',
    trigger: 'target identity differs — conflict before mutating',
  },
  {
    from: 'conflicted',
    to: 'executing',
    trigger: 'resolution proposed against updated originals (new proposal)',
  },
  {
    from: 'conflicted',
    to: 'planning',
    trigger: 'replan against the updated originals',
  },
  {
    from: 'executing',
    to: 'recovery_required',
    trigger: 'crash / uncertain external effect — reconcile before continuing',
  },
  {
    from: 'recovery_required',
    to: 'executing',
    trigger: 'reconciliation verified — resume from the committed checkpoint',
  },
  // --- explicit pause + resume --------------------------------------------
  {
    from: 'executing',
    to: 'paused',
    trigger: 'explicit pause / sustained tool activity checkpoint',
  },
  {
    from: 'awaiting_command_approval',
    to: 'paused',
    trigger: 'explicit pause while blocked',
  },
  {
    from: 'awaiting_answer',
    to: 'paused',
    trigger: 'explicit pause while blocked',
  },
  // --- failure / cancellation (from every non-terminal state) -------------
  { from: 'planning', to: 'failed', trigger: 'planner failure' },
  { from: 'executing', to: 'failed', trigger: 'worker failure' },
  { from: 'reviewing', to: 'failed', trigger: 'review failure' },
  { from: 'applying', to: 'failed', trigger: 'application failure (rollback verified)' },
  { from: 'recovery_required', to: 'failed', trigger: 'reconciliation failed' },
  { from: 'planning', to: 'cancelled', trigger: 'user cancellation' },
  { from: 'awaiting_plan_approval', to: 'cancelled', trigger: 'user cancellation' },
  { from: 'executing', to: 'cancelled', trigger: 'user cancellation' },
  { from: 'awaiting_command_approval', to: 'cancelled', trigger: 'user cancellation' },
  { from: 'awaiting_answer', to: 'cancelled', trigger: 'user cancellation' },
  { from: 'reviewing', to: 'cancelled', trigger: 'user cancellation' },
  { from: 'awaiting_acceptance', to: 'cancelled', trigger: 'user cancellation' },
  { from: 'applying', to: 'cancelled', trigger: 'user cancellation' },
  { from: 'conflicted', to: 'cancelled', trigger: 'user cancellation' },
  { from: 'recovery_required', to: 'cancelled', trigger: 'user cancellation' },
  { from: 'paused', to: 'cancelled', trigger: 'user cancellation while paused' },
]);

const TRANSITIONS_BY_STATE: ReadonlyMap<RunState, readonly RunState[]> = ((): ReadonlyMap<
  RunState,
  readonly RunState[]
> => {
  const map = new Map<RunState, RunState[]>();
  for (const state of RUN_STATES) {
    map.set(state, []);
  }
  for (const transition of RUN_TRANSITIONS) {
    map.get(transition.from)!.push(transition.to);
  }
  return map;
})();

export function isRunState(value: string): value is RunState {
  return (RUN_STATES as readonly string[]).includes(value);
}

export function isTerminalRunState(state: RunState): boolean {
  return TERMINAL_RUN_STATES.includes(state);
}

export function isBlockerRunState(state: RunState): boolean {
  return BLOCKER_RUN_STATES.includes(state);
}

/**
 * Context for the dynamic `paused` edges: the run's recorded resume
 * state. `paused -> resumeState` is allowed; any other `paused` edge
 * is not (the store records resume_state when entering `paused`).
 */
export interface RunTransitionContext {
  resumeState?: RunState | null;
}

/**
 * Whether a transition is allowed. `paused` resolves dynamically: the
 * recorded resume state is allowed, and so are the static `paused`
 * edges (cancellation). Every other state consults the static table
 * (an unknown stored state has NO edges — fail closed, the F2
 * card-store pattern).
 */
export function canRunTransition(
  from: RunState,
  to: RunState,
  context: RunTransitionContext = {},
): boolean {
  if (from === 'paused') {
    const staticAllowed = (TRANSITIONS_BY_STATE.get('paused') ?? []).includes(to);
    const resume = context.resumeState;
    return staticAllowed || (resume !== undefined && resume !== null && to === resume);
  }
  return (TRANSITIONS_BY_STATE.get(from) ?? []).includes(to);
}

/** The statically allowed targets of a state (empty for terminal/paused). */
export function allowedRunTransitions(from: RunState): readonly RunState[] {
  return TRANSITIONS_BY_STATE.get(from) ?? [];
}
