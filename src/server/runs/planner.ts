/**
 * Run orchestration (F3) — planner flow + decision application.
 *
 * Connects the provider client (role calls), the plan schema (U3-
 * adapted WritePlan), the lifecycle table and the run store into the
 * M0-03 flows:
 *
 * - `planRun`: draft -> planning -> coordinator role call (JSON mode)
 *   -> validated plan revision -> awaiting_plan_approval. Provider or
 *   plan-parse failures transition the run to `failed` with the reason
 *   recorded on the transition event ("Report provider failure
 *   separately from a worker or reviewer finding"). The HTTP call runs
 *   OUTSIDE any write transaction (a hung endpoint must not hold the
 *   SQLite writer lock).
 * - `applyDecision`: one write transaction recording the decision AND
 *   applying its lifecycle effect (plan approve freezes the revision
 *   and moves to executing; reject returns to planning or terminates;
 *   command grant/deny resolves the command blocker; acceptance accept
 *   records the analysis-only acceptance (accepted) through the ONE
 *   acceptance policy — a patch-bearing decision is refused BEFORE
 *   persistence — and reject moves new-attempt). The expected RUN
 *   version is checked before anything is recorded — "approvals for
 *   old revisions do not start extra work" (M0-03).
 * - `askRunQuestion` / `answerRunQuestion`: the blocked-question
 *   flows (executing <-> awaiting_answer).
 *
 * Idempotency is layered ON TOP by the route layer (runIdempotent) —
 * these services are the plain mutations, the same split as the board.
 */
import type { AppDatabase } from '../db/database.js';
import { withWriteTransaction } from '../db/transaction.js';
import type { ProviderSettings } from '../provider/settings.js';
import { callRole, type RoleCallDeps, type RoleCallResult } from '../provider/client.js';
import { parsePlanRevisionInput, type PlanRevisionInput } from './plan-schema.js';
import {
  addQuestion,
  answerQuestion,
  freezePlanRevision,
  getPlanRevision,
  getRun,
  listPlanRevisions,
  recordDecision,
  resolveCommandApproval,
  savePlanRevision,
  transitionRun,
  type CommandGrantBindings,
  type DecisionKind,
  type DecisionRecord,
  type PlanRevisionRecord,
  type QuestionRecord,
  type RunDeps,
  type RunRecord,
} from './store.js';
import {
  invalidDecisionError,
  invalidRunInputError,
  invalidRunTransitionError,
  planAlreadyInProgressError,
  planRevisionConflictError,
  runNotFoundError,
  staleRunVersionError,
} from './errors.js';
import { listProposals, transitionProposal } from '../proposals/store.js';
import { recordApprovedRelease, supersedeReleasesForRun } from '../launch/release.js';
import { proposalConflictError } from '../proposals/errors.js';
import { evaluateAcceptancePolicy, type AcceptancePolicyOutcome } from './acceptance-policy.js';

export interface PlanRunInput {
  runId: number;
  /** The run's state version the caller read (expected-state-version contract). */
  expectedStateVersion: number;
  /** Local-only task: the coordinator route must be operator-confirmed local. */
  localOnly?: boolean;
}

export type PlanRunOutcomeKind = 'plan-submitted' | 'provider-failed';

export interface PlanRunOutcome {
  outcome: PlanRunOutcomeKind;
  run: RunRecord;
  planRevision?: PlanRevisionRecord;
  /** Provider/plan-parse failure reason (present when outcome is provider-failed). */
  providerFailure?: string;
  /** The coordinator role call (alias/usage evidence; present on success). */
  roleCall?: Pick<RoleCallResult, 'role' | 'alias' | 'usageStatus'>;
}

/**
 * The coordinator prompt. The model must answer with ONE JSON object
 * matching the plan revision schema (goal, steps [the adapted
 * WritePlan entries], roleAssignments, readScope, commands) — the
 * schema is validated server-side before anything is stored.
 */
export const PLAN_SYSTEM_PROMPT = [
  'You are the planning coordinator of a local AI command center.',
  'Break the goal into an ordered plan and answer with ONE JSON object and nothing else.',
  'The JSON object must have exactly these fields:',
  '- goal: string (the normalized goal)',
  '- steps: array of plan steps, each {kind, changes, dependencies, checkResources, checkFiles, checks, reason}',
  '  where kind is one of files|folder|operation|read|question;',
  '  changes is an array of {operation, path, destination?} with operation one of edit|create|delete|move;',
  '  move requires destination and destination is only allowed for move;',
  '  paths are relative to the project root, never contain "..";',
  '  dependencies is an array of UUID strings; checkResources/checkFiles are arrays of paths;',
  '  checks is a string (required when checkResources or checkFiles are non-empty);',
  '- roleAssignments: {coordinator, worker, reviewer} — each a model alias from the task context;',
  '- readScope: array of relative paths the plan may read;',
  '- commands: array of {id (UUID), executable, arguments (array), workingDirectory (relative), purpose?}.',
  'Every command still requires a fresh explicit approval before execution.',
].join(' ');

function userPrompt(goal: string, context?: string): string {
  const parts = [`Goal: ${goal}`];
  if (context !== undefined && context.trim() !== '') {
    parts.push(`Context: ${context.trim()}`);
  }
  parts.push('Answer with the plan JSON object only.');
  return parts.join('\n');
}

export interface PlanRunDeps extends RunDeps, RoleCallDeps {
  /** Extra context appended to the coordinator prompt (project facts). */
  planContext?: string;
}

/**
 * Run the planner flow for a draft (first plan) or planning (replan
 * after an approval rejection) run. Returns the outcome:
 * `plan-submitted` (revision saved, run awaiting approval) or
 * `provider-failed` (run failed; the reason is on the run's transition
 * event and in `providerFailure`).
 */
/**
 * Coordinator calls in flight per run (F3 review P2, gap 6). A second
 * planRun for a run whose first coordinator call has not settled is
 * refused: both calls would reach the provider while only one result
 * can commit (the loser's transaction hits a stale run version).
 * Process-local by design — a restart clears the set (the in-flight
 * call died with the process), so a post-restart retry proceeds; the
 * stranded-idempotency-claim concern is the idempotency layer's.
 */
const inFlightPlanRuns = new Set<number>();

export async function planRun(
  app: AppDatabase,
  settings: ProviderSettings,
  input: PlanRunInput,
  deps: PlanRunDeps,
): Promise<PlanRunOutcome> {
  // The check-then-add is synchronous (no await between the two), so
  // two concurrent requests cannot both pass the guard for one run.
  if (inFlightPlanRuns.has(input.runId)) {
    throw planAlreadyInProgressError(input.runId);
  }
  inFlightPlanRuns.add(input.runId);
  try {
    return await executePlanRun(app, settings, input, deps);
  } finally {
    inFlightPlanRuns.delete(input.runId);
  }
}

async function executePlanRun(
  app: AppDatabase,
  settings: ProviderSettings,
  input: PlanRunInput,
  deps: PlanRunDeps,
): Promise<PlanRunOutcome> {
  // 1. Expected-version check, then into `planning`:
  //    - draft -> planning (first plan);
  //    - planning -> planning (REPLANNING after an approval rejection —
  //      the run is already in the planning state, no transition);
  //    - anything else: illegal (typed 400 via the transition check).
  const current = getRun(app, input.runId);
  if (current === undefined) {
    throw runNotFoundError(input.runId);
  }
  if (current.stateVersion !== input.expectedStateVersion) {
    throw staleRunVersionError(input.expectedStateVersion, current.stateVersion);
  }
  let planning: RunRecord;
  if (current.state === 'draft') {
    planning = transitionRun(
      app,
      input.runId,
      { to: 'planning', expectedStateVersion: current.stateVersion, reason: 'planning started' },
      deps,
    );
  } else if (current.state === 'planning') {
    planning = current;
  } else {
    throw invalidRunTransitionError(current.state, 'planning');
  }

  // 2. Coordinator role call — OUTSIDE the write transaction.
  let roleCall: RoleCallResult;
  try {
    roleCall = await callRole(
      settings,
      'coordinator',
      {
        messages: [
          { role: 'system', content: PLAN_SYSTEM_PROMPT },
          { role: 'user', content: userPrompt(planning.goal, deps.planContext) },
        ],
        jsonMode: true,
        ...(input.localOnly === undefined ? {} : { localOnly: input.localOnly }),
      },
      deps,
    );
  } catch (error) {
    return await failRun(app, input.runId, planning, error, deps);
  }

  // 3. Parse + validate the coordinator's plan JSON (schema + semantics).
  let plan: PlanRevisionInput;
  try {
    const parsedContent = JSON.parse(roleCall.content) as unknown;
    const parsed = parsePlanRevisionInput(parsedContent);
    if (!parsed.ok) {
      throw new Error(parsed.reason);
    }
    plan = parsed.value;
  } catch (error) {
    return await failRun(app, input.runId, planning, error, deps);
  }

  // 4. Save the revision + planning -> awaiting_plan_approval (one
  // transaction: state and events together).
  return withWriteTransaction(app, () => {
    const planRevision = savePlanRevision(app, { runId: input.runId, plan }, deps);
    const run = transitionRun(
      app,
      input.runId,
      {
        to: 'awaiting_plan_approval',
        expectedStateVersion: planning.stateVersion,
        reason: `plan revision ${String(planRevision.revision)} submitted`,
      },
      deps,
    );
    return {
      outcome: 'plan-submitted' as const,
      run,
      planRevision,
      roleCall: { role: roleCall.role, alias: roleCall.alias, usageStatus: roleCall.usageStatus },
    };
  });
}

/** Transition a planning run to `failed` with the reason recorded. */
async function failRun(
  app: AppDatabase,
  runId: number,
  planning: RunRecord,
  error: unknown,
  deps: RunDeps,
): Promise<PlanRunOutcome> {
  const reason = error instanceof Error ? error.message : String(error);
  const run = transitionRun(
    app,
    runId,
    {
      to: 'failed',
      expectedStateVersion: planning.stateVersion,
      reason: `provider failure: ${reason}`,
    },
    deps,
  );
  return { outcome: 'provider-failed', run, providerFailure: reason };
}

// ---------------------------------------------------------------------------
// Decisions
// ---------------------------------------------------------------------------

export interface ApplyDecisionInput {
  runId: number;
  kind: DecisionKind;
  decision: string;
  /** The run's state version the decision was made against (typed 409 on stale). */
  expectedRunVersion: number;
  targetPlanRevision?: number;
  targetDigest?: string;
  reason?: string;
  grant?: CommandGrantBindings;
}

export interface ApplyDecisionOutcome {
  decision: DecisionRecord;
  /** The run AFTER the decision's lifecycle effect (if any). */
  run: RunRecord;
  /** The lifecycle transition applied by the decision (null when none). */
  transition: { from: RunRecord['state']; to: RunRecord['state'] } | null;
}

/**
 * Record a decision and apply its lifecycle effect in ONE transaction.
 *
 * Vocabulary per kind (unknown values are typed 400s):
 * - plan: `approve` (freeze the target revision, awaiting_plan_approval
 *   -> executing), `reject` (-> planning), `reject-terminate` (->
 *   rejected — "terminates at user direction"). Plan decisions MUST
 *   target a plan revision of the run, and an already-frozen revision
 *   conflicts (409) — "approvals for old revisions do not start extra
 *   work".
 * - command: `grant` (bindings required) / `deny`; when the run is in
 *   `awaiting_command_approval`, either outcome resolves the blocker
 *   back to `executing`.
 * - acceptance: `accept` (awaiting_acceptance -> accepted — the
 *   analysis-only acceptance under the ONE acceptance policy
 *   (runs/acceptance-policy.ts): a patch-bearing decision is refused
 *   BEFORE persistence or state advancement until F6-1 authorizes the
 *   transition) / `reject` (-> executing — "patch rejection ends the
 *   attempt and supports a new attempt").
 * - question: refused here — question answers flow through
 *   `answerRunQuestion` (the question IS the decision target).
 */
export function applyDecision(
  app: AppDatabase,
  input: ApplyDecisionInput,
  deps: RunDeps,
): ApplyDecisionOutcome {
  return withWriteTransaction(app, () => {
    // F5 remediation slice 1 (finding 2, P1) + review round 1 (P1): the
    // ONE acceptance policy (runs/acceptance-policy.ts) is evaluated
    // BEFORE the decision is persisted — under the SAME state
    // precondition as the dedicated acceptance endpoint. An ordinary
    // generic accept FAILS CLOSED for EVERY state outside
    // `awaiting_acceptance` and for every un-acceptable proposal
    // (patch-bearing, stale digest, unverified review): nothing is
    // recorded, nothing moves (the F6 authorization contract does not
    // exist yet). Both acceptance entry points enforce the SAME
    // policy. Generic REJECT and the ADR 0008 cycle-cap consent path
    // are separate explicitly-authorized semantics and stay unchanged.
    let acceptancePolicy: AcceptancePolicyOutcome | null = null;
    if (input.kind === 'acceptance' && input.decision === 'accept') {
      const before = getRun(app, input.runId);
      if (before !== undefined) {
        if (before.state !== 'awaiting_acceptance') {
          // The dedicated route's state precondition (same message):
          // acceptance happens only at the acceptance surface — a
          // decision recorded in ANY other state (e.g. a patch-bearing
          // proposal still in `reviewing`) can never be persisted.
          throw invalidRunInputError(
            `the acceptance step requires the run to be in awaiting_acceptance (got ${before.state})`,
          );
        }
        acceptancePolicy = evaluateAcceptancePolicy(app, input.runId, {
          requireDigest: true,
          targetDigest: input.targetDigest,
        });
      }
    }
    // The expected-run-version check happens inside recordDecision —
    // a stale decision is refused BEFORE anything is recorded or any
    // transition is applied (one transaction: all-or-nothing).
    const decision = recordDecision(app, input, deps);
    const runBefore = getRun(app, input.runId);
    if (runBefore === undefined) {
      // recordDecision 404s unknown runs; defense in depth.
      throw invalidDecisionError(`run ${String(input.runId)} disappeared mid-transaction`);
    }
    let transition: ApplyDecisionOutcome['transition'] = null;
    let run = runBefore;

    if (input.kind === 'plan') {
      if (
        input.decision !== 'approve' &&
        input.decision !== 'reject' &&
        input.decision !== 'reject-terminate'
      ) {
        throw invalidDecisionError(
          `plan decisions accept approve|reject|reject-terminate, got "${input.decision}"`,
        );
      }
      if (input.targetPlanRevision === undefined) {
        throw invalidDecisionError('plan decisions must target a plan revision');
      }
      const revision = getPlanRevision(app, input.runId, input.targetPlanRevision);
      if (revision === undefined) {
        throw invalidDecisionError(
          `plan revision ${String(input.targetPlanRevision)} does not belong to run ${String(input.runId)}`,
        );
      }
      if (input.decision === 'approve') {
        if (revision.frozen) {
          // Approving an already-frozen revision is a conflict, not a
          // new approval — "approvals for old revisions do not start
          // extra work" (M0-03).
          throw planRevisionConflictError(
            `plan revision ${String(revision.revision)} is already approved (frozen); approvals are not repeatable`,
          );
        }
        // F3 review P1 (gap 1): approval must target the revision
        // CURRENTLY awaiting approval — the run's latest revision.
        // A rejected revision stays UNFROZEN (reject does not freeze),
        // so after reject(rev 1) -> replan(rev 2), approving rev 1
        // with the current run version would freeze the stale rejected
        // plan and start work on it. Refuse: the target must be the
        // revision the operator is actually approving.
        const latest = listPlanRevisions(app, input.runId).at(-1);
        if (latest?.revision !== revision.revision) {
          throw planRevisionConflictError(
            `plan revision ${String(input.targetPlanRevision)} is not the revision awaiting approval (latest is ${String(latest?.revision ?? 'none')}); approval must target the revision currently awaiting approval`,
          );
        }
        // Freeze the approved revision. Launch-owned runs record a
        // durable release (held for Manual, pending for YOLO) and wait
        // for Proceed / a mode-revision-checked claim; legacy runs
        // keep the historic approve -> executing transition.
        freezePlanRevision(app, input.runId, input.targetPlanRevision, deps);
        if (recordApprovedRelease(app, input.runId, input.targetPlanRevision, decision.id, deps)) {
          run = runBefore;
          transition = null;
        } else {
          transition = { from: runBefore.state, to: 'executing' };
          run = transitionRun(
            app,
            input.runId,
            {
              to: 'executing',
              expectedStateVersion: input.expectedRunVersion,
              reason: `plan revision ${String(input.targetPlanRevision)} approved`,
            },
            deps,
          );
        }
      } else if (input.decision === 'reject') {
        // Rejection makes any unreleased release for the old revision
        // stale: invalidate it so a stale tab cannot Proceed/claim it
        // after replan produces a newer revision.
        supersedeReleasesForRun(app, input.runId, deps, 'plan-rejected');
        transition = { from: runBefore.state, to: 'planning' };
        run = transitionRun(
          app,
          input.runId,
          {
            to: 'planning',
            expectedStateVersion: input.expectedRunVersion,
            reason: 'plan approval rejected — replanning',
          },
          deps,
        );
      } else {
        supersedeReleasesForRun(app, input.runId, deps, 'plan-rejected-terminated');
        transition = { from: runBefore.state, to: 'rejected' };
        run = transitionRun(
          app,
          input.runId,
          {
            to: 'rejected',
            expectedStateVersion: input.expectedRunVersion,
            reason: input.reason ?? 'plan approval rejected — terminated at user direction',
          },
          deps,
        );
      }
    } else if (input.kind === 'command') {
      if (input.decision !== 'grant' && input.decision !== 'deny') {
        throw invalidDecisionError(`command decisions accept grant|deny, got "${input.decision}"`);
      }
      // Gap 2 (F4.7a): the decision path resolves the pending command
      // approval — granted/denied mirrors the decision outcome on the
      // approval record (best-effort: resolves nothing when no approval
      // is pending, e.g. a proactive grant recorded outside the blocked
      // flow). Inside this transaction, so the decision, the approval
      // resolution and the transition are all-or-nothing.
      // v14 (Codex P2): a GRANT links the approval to THIS specific grant
      // decision (granted_decision_id) so the pending-execution exclusion
      // matches the single-use claim to this grant — a stale claim on an
      // earlier failed grant in the same revision can no longer hide this
      // fresh approval's Execute control.
      resolveCommandApproval(
        app,
        input.runId,
        input.decision === 'grant' ? 'granted' : 'denied',
        deps,
        input.decision === 'grant' ? decision.id : undefined,
      );
      if (runBefore.state === 'awaiting_command_approval') {
        transition = { from: runBefore.state, to: 'executing' };
        run = transitionRun(
          app,
          input.runId,
          {
            to: 'executing',
            expectedStateVersion: input.expectedRunVersion,
            reason: `command decision: ${input.decision} (explicit outcome)`,
          },
          deps,
        );
      }
    } else if (input.kind === 'acceptance') {
      if (input.decision !== 'accept' && input.decision !== 'reject') {
        throw invalidDecisionError(
          `acceptance decisions accept accept|reject, got "${input.decision}"`,
        );
      }
      if (runBefore.state === 'awaiting_acceptance') {
        // F5-1 (closes the F5-0 G4 gap; ADR 0007) + F5 remediation
        // slice 1 (finding 2, P1): the decision stays digest-bound AND
        // routes through the ONE acceptance policy (runs/acceptance-
        // policy.ts) — the SAME policy the dedicated acceptance
        // endpoint enforces. The accept decision's policy evaluation
        // (digest binding, patch refusal, outcome-aware verified-review
        // gate) ran BEFORE recordDecision above: a patch-bearing
        // decision is refused BEFORE persistence or state advancement
        // until F6-1 authorizes the transition (nothing is recorded,
        // nothing moves, the original bytes are untouched).
        if (input.decision === 'accept') {
          const policy = acceptancePolicy;
          if (policy === null) {
            // Defense in depth: the pre-persistence evaluation above
            // covers exactly this case (kind acceptance + accept +
            // awaiting_acceptance).
            throw invalidDecisionError(
              'the acceptance policy was not evaluated for this acceptance decision',
            );
          }
          // Analysis-only acceptance lands on the TERMINAL `accepted`
          // state — the lifecycle edge "analysis-only acceptance (no
          // file application)" — the SAME outcome as the dedicated
          // acceptance endpoint. The `applying` state is reserved for
          // F6's authorized patch attempt (its trigger: "acceptance
          // bound to the proposal digest (patch attempt)"), which this
          // policy refuses until the F6 authorization contract exists.
          // The proposal transitions alongside the run (the dedicated
          // route's F4 review finding #5 behavior: an accepted run must
          // not leave a `proposed`/`under_review` proposal behind).
          transitionProposal(
            app,
            policy.proposal.id,
            { to: 'accepted' },
            deps.now === undefined ? {} : { now: deps.now },
          );
          transition = { from: runBefore.state, to: 'accepted' };
          run = transitionRun(
            app,
            input.runId,
            {
              to: 'accepted',
              expectedStateVersion: input.expectedRunVersion,
              reason:
                'acceptance recorded (analysis-only acceptance — no file application; bound to proposal digest ' +
                `${policy.proposal.proposalDigest}; verified review ${String(policy.verifiedReviewId)})`,
            },
            deps,
          );
        } else {
          // reject: the patch rejection ends the attempt and supports a
          // new attempt. The decision stays digest-bound: a mismatched
          // digest — on reject OR accept — is a typed conflict (F5-1
          // G4); a rejection WITHOUT a digest remains the usable safe
          // path.
          const proposals = listProposals(app, { runId: input.runId });
          const proposal = proposals[proposals.length - 1];
          if (proposal === undefined) {
            throw invalidDecisionError(
              `run ${String(input.runId)} is awaiting_acceptance but has no proposal to decide on`,
            );
          }
          if (input.targetDigest !== undefined && input.targetDigest !== proposal.proposalDigest) {
            throw proposalConflictError(
              `acceptance decision is bound to proposal digest ${input.targetDigest}, but the run's current proposal digest is ${proposal.proposalDigest} — re-review the current proposal`,
            );
          }
          transition = { from: runBefore.state, to: 'executing' };
          run = transitionRun(
            app,
            input.runId,
            {
              to: 'executing',
              expectedStateVersion: input.expectedRunVersion,
              reason: 'patch rejection ends the attempt — new attempt',
            },
            deps,
          );
        }
      }
    } else {
      throw invalidDecisionError(
        'question decisions are recorded through the question answer flow',
      );
    }

    return { decision, run, transition };
  });
}

// ---------------------------------------------------------------------------
// Blocked questions
// ---------------------------------------------------------------------------

export interface AskRunQuestionInput {
  runId: number;
  planRevisionId: number;
  question: string;
  /** The run's state version the caller read. */
  expectedStateVersion: number;
}

/**
 * Ask a blocking question: executing -> awaiting_answer with the
 * question recorded (one transaction).
 */
export function askRunQuestion(
  app: AppDatabase,
  input: AskRunQuestionInput,
  deps: RunDeps,
): { question: QuestionRecord; run: RunRecord } {
  return withWriteTransaction(app, () => {
    const question = addQuestion(app, input, deps);
    const run = transitionRun(
      app,
      input.runId,
      {
        to: 'awaiting_answer',
        expectedStateVersion: input.expectedStateVersion,
        reason: 'blocked question asked',
      },
      deps,
    );
    return { question, run };
  });
}

export interface AnswerRunQuestionInput {
  runId: number;
  questionId: number;
  answer: string;
  /** The run's state version the caller read. */
  expectedStateVersion: number;
}

/**
 * Answer a blocking question: awaiting_answer -> executing with the
 * answer recorded once-only (one transaction).
 */
export function answerRunQuestion(
  app: AppDatabase,
  input: AnswerRunQuestionInput,
  deps: RunDeps,
): { question: QuestionRecord; run: RunRecord } {
  return withWriteTransaction(app, () => {
    const question = answerQuestion(app, input.questionId, { answer: input.answer }, deps);
    if (question.runId !== input.runId) {
      throw invalidRunInputError(
        `question ${String(input.questionId)} belongs to run ${String(question.runId)}, not ${String(input.runId)}`,
      );
    }
    const run = transitionRun(
      app,
      input.runId,
      {
        to: 'executing',
        expectedStateVersion: input.expectedStateVersion,
        reason: 'question answered',
      },
      deps,
    );
    return { question, run };
  });
}
