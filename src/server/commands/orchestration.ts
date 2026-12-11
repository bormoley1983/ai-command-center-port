/**
 * Command approval/execution orchestration (F4.6a, M0-04).
 *
 * The F4.4 command gate (gate.ts) is complete and self-contained; this
 * module supplies the orchestration around it that was missing:
 *
 * - `ensureRunWorkspace` provisions the run's MATERIALIZED workspace
 *   (capture -> materialize -> record, F4.2) once per run and tracks it
 *   through the snapshot operation. The gate executes commands HERE —
 *   "Commands execute in the proposal workspace" (technical spec).
 * - `buildCommandGateContext` assembles the CommandGateContext (workspace
 *   + guard + capability probes + OS adapters). Production adapters come
 *   from getContainmentAdapter()/getSuspendedStartAdapter() — both
 *   undefined in this milestone, so contained mode and Windows launch
 *   FAIL CLOSED (F4 review #1/#3, P1). Tests inject verified doubles.
 * - `requestCommandApproval` is the command-request trigger: validates
 *   the command against the CURRENT frozen plan, resolves the pre-approval
 *   display (executable/arguments/cwd/containment/access effects), and
 *   transitions executing -> awaiting_command_approval.
 * - `executeRunCommand` is the post-grant execution: builds the gate
 *   context and calls executeApprovedCommand, which enforces the fresh
 *   exact-payload grant, the single-use claim, containment fail-closed,
 *   and the durable operation.
 *
 * The grant/deny DECISION recording and the awaiting_command_approval
 * blocker resolution live in applyDecision (runs/planner.ts) + the
 * decisions route — unchanged here.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { AppDatabase } from '../db/database.js';
import { withWriteTransaction } from '../db/transaction.js';
import { getProject } from '../workspace/registration.js';
import { projectNotFoundError } from '../board/errors.js';
import { captureBaseline, materializeBaseline, recordSnapshot } from '../workspace/snapshot.js';
import { listOperations } from '../workspace/operations.js';
import { createPathGuard } from '../workspace/path-guard.js';
import {
  assembleProposal,
  listProposalOperations,
  listProposals,
  recordReview,
  reviewLimitReached,
  transitionProposal,
  REVIEW_CYCLE_LIMIT,
  type ProposalRecord,
  type ReviewOutcome,
  type ReviewRecord,
} from '../proposals/store.js';
import { invalidProposalError, proposalConflictError } from '../proposals/errors.js';
import type { RunState } from '../runs/lifecycle.js';
import {
  getRun,
  listCommandApprovals,
  listIncompleteRevisionCommands,
  listPlanRevisions,
  listReapprovalRequiredCommandIds,
  recordCommandApproval,
  transitionRun,
  type PlanRevisionRecord,
  type RunRecord,
} from '../runs/store.js';
import { invalidRunInputError, runNotFoundError } from '../runs/errors.js';
import { runCapabilityProbes, type CapabilityReport } from '../capabilities/index.js';
import { getContainmentAdapter, getSuspendedStartAdapter } from './containment.js';
import type { ContainmentAdapter, SuspendedStartAdapter } from './containment.js';
import {
  resolveCommandDisplay,
  executeApprovedCommand,
  type CommandGateContext,
  type CommandExecutionResult,
  type ResolvedCommandDisplay,
} from './gate.js';

export interface CommandOrchestrationDeps {
  /** Base directory under which per-run workspaces are materialized. */
  workspaceRoot: string;
  /** Who performs the mutation (recorded on events/decisions). */
  actor: string;
  /** Injectable clock (tests). */
  now?: () => Date;
  /** Server instance identity (ownership evidence). */
  serviceInstance?: string;
  /**
   * Injected capability report (tests, or a session-level cache). When
   * omitted, the platform probes run once per process and are cached.
   */
  capabilities?: CapabilityReport;
  /** Injected containment adapter (tests); default getContainmentAdapter(). */
  containmentAdapter?: ContainmentAdapter;
  /** Injected suspended-start adapter (tests); default getSuspendedStartAdapter(). */
  suspendedStartAdapter?: SuspendedStartAdapter;
}

export interface RunWorkspace {
  /** The materialized workspace root — commands execute here. */
  root: string;
  mode: 'worktree' | 'copy';
  /** The snapshot operation that recorded this workspace. */
  operationId: string;
}

/**
 * Once-per-session capability cache ("orchestration runs the probes once
 * per session" — CommandGateContext.capabilities). The filesystem probes
 * are volume-scoped; the first workspace's root seeds the cache.
 */
let sessionCapabilities: CapabilityReport | undefined;

async function getSessionCapabilities(probeDir: string): Promise<CapabilityReport> {
  sessionCapabilities ??= await runCapabilityProbes({ probeDir });
  return sessionCapabilities;
}

/** Default clock when none is injected (explicit return type for lint). */
function defaultNow(): Date {
  return new Date();
}

/** Test hook: clear the once-per-session capability cache. */
export function resetCommandOrchestrationCache(): void {
  sessionCapabilities = undefined;
}

/**
 * Test hook: pre-seed the once-per-session capability cache so a test can
 * exercise the cached path of `getSessionCapabilities` WITHOUT running the
 * real platform probes (the probes themselves are covered by the
 * capabilities suite). Pass `undefined` to force the probe path.
 */
export function seedCommandOrchestrationCapabilities(report: CapabilityReport | undefined): void {
  sessionCapabilities = report;
}

/**
 * Locate the run's existing materialized workspace: the latest recorded
 * snapshot operation's output path (recordSnapshot stores
 * { mode, path, ... }). Returns undefined when the run has no snapshot
 * operation or none carries a usable path.
 */
function findRunWorkspace(app: AppDatabase, runId: number): RunWorkspace | undefined {
  const snapshots = listOperations(app, { runId }).filter(
    (operation) => operation.kind === 'snapshot',
  );
  for (let index = snapshots.length - 1; index >= 0; index -= 1) {
    const operation = snapshots[index]!;
    if (operation.output === null) {
      continue;
    }
    try {
      const output = JSON.parse(operation.output) as { path?: unknown; mode?: unknown };
      if (typeof output.path === 'string') {
        return {
          root: output.path,
          mode: output.mode === 'worktree' ? 'worktree' : 'copy',
          operationId: operation.id,
        };
      }
    } catch {
      // A malformed output is not a usable workspace; keep looking.
    }
  }
  return undefined;
}

/**
 * Provision the run's materialized workspace ONCE (capture the project
 * baseline -> materialize a private detached worktree, or a reported
 * private copy -> record it as a durable snapshot operation). An existing
 * intact workspace is reused (the snapshot operation tracks its path); a
 * workspace whose directory vanished (cleanup) is re-provisioned.
 */
export function ensureRunWorkspace(
  app: AppDatabase,
  runId: number,
  deps: CommandOrchestrationDeps,
): RunWorkspace {
  const run = getRun(app, runId);
  if (run === undefined) {
    throw runNotFoundError(runId);
  }
  const project = getProject(app, run.projectId);
  if (project === undefined) {
    throw projectNotFoundError(run.projectId);
  }
  const existing = findRunWorkspace(app, runId);
  if (existing !== undefined && existsSync(existing.root)) {
    return existing;
  }
  const captured = captureBaseline(
    project.rootPath,
    deps.now === undefined ? {} : { now: deps.now },
  );
  const targetDir = join(deps.workspaceRoot, `run-${String(runId)}`);
  const materialized = materializeBaseline(project.rootPath, captured.entries, {
    targetDir,
    gitDetected: project.gitDetected,
  });
  const operation = recordSnapshot(
    app,
    {
      runId,
      projectId: run.projectId,
      entries: captured.entries,
      capturedAt: captured.capturedAt,
      mode: materialized.mode,
      path: materialized.path,
      ...(materialized.gitReason !== undefined ? { gitReason: materialized.gitReason } : {}),
    },
    deps.now === undefined ? {} : { now: deps.now },
  );
  return { root: materialized.path, mode: materialized.mode, operationId: operation.id };
}

/**
 * Assemble the CommandGateContext for a run: the materialized workspace
 * (provisioned on demand) + its path guard + the platform capability
 * report + the OS adapters (fail-closed when unverified/absent).
 */
export async function buildCommandGateContext(
  app: AppDatabase,
  runId: number,
  deps: CommandOrchestrationDeps,
): Promise<CommandGateContext> {
  const run = getRun(app, runId);
  if (run === undefined) {
    throw runNotFoundError(runId);
  }
  const workspace = ensureRunWorkspace(app, runId, deps);
  const capabilities = deps.capabilities ?? (await getSessionCapabilities(workspace.root));
  return {
    app,
    root: workspace.root,
    guard: createPathGuard(workspace.root),
    runId,
    actor: deps.actor,
    now: deps.now ?? defaultNow,
    serviceInstance: deps.serviceInstance ?? `service-${String(process.pid)}`,
    capabilities,
    containmentAdapter: deps.containmentAdapter ?? getContainmentAdapter(),
    suspendedStartAdapter: deps.suspendedStartAdapter ?? getSuspendedStartAdapter(),
  };
}

export interface CommandApprovalRequest {
  /** The pre-approval display the UI shows (resolved payload + containment). */
  display: ResolvedCommandDisplay;
  /** The run AFTER the awaiting_command_approval transition. */
  run: RunRecord;
}

/**
 * The run's CURRENT approved (frozen) plan revision — the latest frozen
 * revision in revision order — or undefined when the run has none. This
 * is the plan the command walk + the proposal gate operate against; both
 * bind to its `revision` NUMBER so approvals/decisions are revision-
 * scoped (F4 review finding #4).
 */
function currentFrozenRevision(app: AppDatabase, runId: number): PlanRevisionRecord | undefined {
  const revisions = listPlanRevisions(app, runId);
  for (let index = revisions.length - 1; index >= 0; index -= 1) {
    const revision = revisions[index]!;
    if (revision.frozen) {
      return revision;
    }
  }
  return undefined;
}

/**
 * Command-request trigger: validate the command against the CURRENT
 * frozen plan + resolve the pre-approval display (the executable is
 * resolved BEFORE approval — F4 review #2), then transition
 * executing -> awaiting_command_approval. Typed refusals (unknown
 * command, unresolvable executable, bad working directory) are raised
 * BEFORE any state change; the transition table refuses any source state
 * other than `executing`, and the expected-version check refuses stale
 * requests.
 */
export async function requestCommandApproval(
  app: AppDatabase,
  runId: number,
  commandId: string,
  input: { expectedStateVersion: number },
  deps: CommandOrchestrationDeps,
): Promise<CommandApprovalRequest> {
  const ctx = await buildCommandGateContext(app, runId, deps);
  const display = resolveCommandDisplay(ctx, commandId, 'contained');
  const runDeps = { actor: deps.actor, ...(deps.now === undefined ? {} : { now: deps.now }) };
  // The transition AND the pending-approval record share ONE transaction:
  // the run never sits in awaiting_command_approval without the display the
  // UI needs (Gap 2), and a stale/illegal transition leaves no record
  // behind (all-or-nothing).
  const run = withWriteTransaction(app, () => {
    const transitioned = transitionRun(
      app,
      runId,
      {
        to: 'awaiting_command_approval',
        expectedStateVersion: input.expectedStateVersion,
        reason: `command approval requested: ${commandId}`,
      },
      runDeps,
    );
    // Bind the approval to the CURRENT frozen revision (F4 review finding
    // #4, migration v13): a revised plan that reuses this command id gets
    // a FRESH approval instead of inheriting an older revision's decision.
    // Undefined only when the run has no frozen revision (the transition
    // above already requires a valid command against the current plan).
    const current = currentFrozenRevision(app, runId);
    recordCommandApproval(
      app,
      {
        runId,
        commandId,
        display,
        ...(current === undefined ? {} : { targetPlanRevision: current.revision }),
      },
      runDeps,
    );
    return transitioned;
  });
  return { display, run };
}

export interface NextCommandApprovalResult {
  /** True when an approval was requested for a planned command. */
  requested: boolean;
  /** The commandId that was requested (present when requested === true). */
  commandId?: string;
  /** The approval request (display + post-transition run), when requested. */
  approval?: CommandApprovalRequest;
}

/**
 * The worker loop's command step (Gap 3 / F4.6b): walk the run's APPROVED
 * (frozen) plan commands IN ORDER and request approval for the first one
 * that is not yet resolved (granted/denied). This is the trigger that moves
 * a run from `executing` into `awaiting_command_approval` — producing the
 * pending display the CommandApprovals UI consumes (Gap 2) — and nothing
 * called `requestCommandApproval` before this module.
 *
 * Only meaningful while the run is `executing`: every other state has no
 * command step to take (a pending approval lives in
 * `awaiting_command_approval`; a finished plan is in `reviewing`+). When
 * every planned command is already resolved — or the plan carries none —
 * nothing is requested (`requested: false`); the caller then advances the
 * run (e.g. assembles the proposal, `executing -> reviewing`).
 *
 * The request goes through `requestCommandApproval`, so the display +
 * containmentStatus are resolved + persisted exactly as the approval route
 * does (fail closed, M0-04). Execution stays a separate concern (the
 * post-grant surface / worker). A granted command is normally skipped, but a
 * grant that was single-use claimed by a FAILED or INTERRUPTED attempt is
 * NOT a completed execution (Codex P2 round 3) — the walk re-requests a
 * fresh approval for it so the recovery path (fresh approval -> clean
 * execution, or a denial) stays reachable instead of dead-locking.
 */
export async function requestNextCommandApproval(
  app: AppDatabase,
  runId: number,
  deps: CommandOrchestrationDeps,
): Promise<NextCommandApprovalResult> {
  const run = getRun(app, runId);
  if (run === undefined) {
    throw runNotFoundError(runId);
  }
  if (run.state !== 'executing') {
    throw invalidRunInputError(
      `the worker command step requires the run to be in executing (got ${run.state})`,
    );
  }
  // The latest frozen revision is the current approved plan (the same walk
  // the gate's findPlannedCommand uses).
  const current = currentFrozenRevision(app, runId);
  if (current === undefined) {
    throw invalidRunInputError(
      `run ${String(runId)} has no approved (frozen) plan revision; commands cannot be requested`,
    );
  }
  // Commands already resolved (granted/denied) FOR THIS REVISION are
  // skipped; the first unresolved command in plan order is the next to
  // request. Revision-scoped (F4 review finding #4): a revised plan that
  // reuses a command id is never suppressed by an older revision's
  // decision — approvals are bound to the revision they were requested
  // for (command_approvals.target_plan_revision, migration v13).
  const resolved = new Set(
    listCommandApprovals(app, runId)
      .filter(
        (approval) =>
          (approval.status === 'granted' || approval.status === 'denied') &&
          approval.targetPlanRevision === current.revision,
      )
      .map((approval) => approval.commandId),
  );
  // Codex P2 (round 3): a grant that was single-use claimed by a FAILED or
  // INTERRUPTED attempt is NOT a completed execution — the Execute control
  // is gone (the claim consumed it) and the proposal gate still blocks, so
  // the command would dead-lock (no Execute control, the walk skips it, the
  // gate refuses the proposal). Re-request a FRESH approval for it so the
  // recovery path (fresh approval -> clean execution, or a denial) is
  // reachable through the normal worker flow. The store read excludes a
  // command that already has a fresh unclaimed/clean grant or a denial, so
  // this never re-requests a command that is already awaiting execution or
  // definitively resolved.
  const reapprovalRequired = new Set(
    listReapprovalRequiredCommandIds(app, runId, current.revision),
  );
  const next = current.commands.find(
    (command) => !resolved.has(command.id) || reapprovalRequired.has(command.id),
  );
  if (next === undefined) {
    return { requested: false };
  }
  const approval = await requestCommandApproval(
    app,
    runId,
    next.id,
    { expectedStateVersion: run.stateVersion },
    deps,
  );
  return { requested: true, commandId: next.id, approval };
}

/**
 * Post-grant execution: build the gate context and run the command
 * through executeApprovedCommand. The gate enforces the fresh exact-
 * payload grant (recorded via the decisions route), the single-use
 * claim, containment fail-closed, and the durable operation — a command
 * without a valid grant is refused here (typed 409), never launched.
 */
export async function executeRunCommand(
  app: AppDatabase,
  runId: number,
  commandId: string,
  input: { unrestricted?: boolean; riskAcknowledgment?: string } = {},
  deps: CommandOrchestrationDeps,
): Promise<CommandExecutionResult> {
  const ctx = await buildCommandGateContext(app, runId, deps);
  return executeApprovedCommand(ctx, {
    commandId,
    ...(input.unrestricted !== undefined ? { unrestricted: input.unrestricted } : {}),
    ...(input.riskAcknowledgment !== undefined
      ? { riskAcknowledgment: input.riskAcknowledgment }
      : {}),
  });
}

export interface ProposalSubmissionDeps {
  /** Who performs the mutation (recorded on the transition event). */
  actor: string;
  /** Injectable clock (tests). */
  now?: () => Date;
}

export interface ProposalSubmissionResult {
  /** The assembled proposal (status 'proposed'). */
  proposal: ProposalRecord;
  /** The run AFTER the executing -> reviewing transition. */
  run: RunRecord;
}

/**
 * The worker loop's proposal-submission step (F4.6b): the "worker
 * finished" transition. Assembles the run's proposal from its latest
 * APPROVED (frozen) plan revision and moves the run executing ->
 * reviewing — the lifecycle edge labelled "proposal submitted / worker
 * finished". This is the first orchestrator on top of the proposals data
 * layer (assembleProposal previously had no caller outside its own store
 * + tests).
 *
 * Atomic: the proposal assembly AND the run transition share ONE
 * transaction (withWriteTransaction nests), so a run never sits in
 * reviewing without its proposal and a failed transition leaves no
 * orphaned proposal behind.
 *
 * Only valid while the run is `executing`. `analysisResult` is REQUIRED
 * for an analysis-only run (an empty patch records the outcome without
 * entering file application) — assembleProposal enforces that; a run
 * with authorized file-operation intents needs none.
 *
 * The command completion condition IS enforced here (F4 review finding
 * #2, P1): every command of the current frozen revision must be denied or
 * executed with its outcome recorded before a proposal may be assembled —
 * a grant alone is insufficient, closing the plan-approval -> proposal ->
 * review -> acceptance bypass that skipped the planned commands. Proposal
 * APPLICATION still happens later at `applying` — containment/execution
 * semantics are unchanged.
 */
export function submitRunProposal(
  app: AppDatabase,
  runId: number,
  input: { analysisResult?: unknown } = {},
  deps: ProposalSubmissionDeps,
): ProposalSubmissionResult {
  return withWriteTransaction(app, () => {
    const run = getRun(app, runId);
    if (run === undefined) {
      throw runNotFoundError(runId);
    }
    if (run.state !== 'executing') {
      throw invalidRunInputError(
        `the worker proposal step requires the run to be in executing (got ${run.state})`,
      );
    }
    // F4 review finding #2 (P1): the SERVER enforces the command
    // completion condition before the worker may assemble a proposal.
    // Every command of the CURRENT frozen revision must be denied or
    // executed with its outcome recorded — a grant alone is insufficient
    // (a pending/unapproved command blocks too). This closes the bypass
    // where a caller went plan-approval -> proposal -> review ->
    // acceptance, skipping the planned commands. Revision-scoped (via
    // listIncompleteRevisionCommands), so a revised plan's commands
    // cannot be satisfied by an older revision's denial/execution.
    const current = currentFrozenRevision(app, runId);
    if (current !== undefined && current.commands.length > 0) {
      const incomplete = listIncompleteRevisionCommands(
        app,
        runId,
        current.revision,
        current.commands.map((command) => command.id),
      );
      if (incomplete.length > 0) {
        throw invalidRunInputError(
          `run ${String(runId)} cannot submit its proposal: ${String(incomplete.length)} planned command(s) ` +
            `are not denied or executed with a recorded outcome (${incomplete.join(', ')}); ` +
            'resolve every command of the current plan revision first — a grant alone is insufficient',
        );
      }
    }
    const proposal = assembleProposal(
      app,
      {
        runId,
        ...(input.analysisResult === undefined ? {} : { analysisResult: input.analysisResult }),
      },
      deps.now === undefined ? {} : { now: deps.now },
    );
    const transitioned = transitionRun(
      app,
      runId,
      { to: 'reviewing', expectedStateVersion: run.stateVersion, reason: 'proposal submitted' },
      { actor: deps.actor, ...(deps.now === undefined ? {} : { now: deps.now }) },
    );
    return { proposal, run: transitioned };
  });
}

export interface RunReviewInput {
  /** The reviewing model/agent identity (non-empty). */
  reviewerModel: string;
  /** Optional invocation ID (ties the review to a specific worker run). */
  reviewerInvocationId?: string;
  /** approved | changes_requested | rejected. */
  outcome: ReviewOutcome;
  /** Findings (each: non-empty severity + message; empty = clean approval). */
  findings: Array<{ severity: string; message: string; evidenceRef?: string }>;
  /** Check IDs the reviewer observed (must belong to the proposal). */
  observedCheckIds: number[];
  /** Optional reviewer limitations. */
  limitations?: unknown;
  /** Optional suggested corrections. */
  suggestedCorrections?: unknown;
}

export interface RunReviewResult {
  /** The recorded review. */
  review: ReviewRecord;
  /** The run AFTER the review transition. */
  run: RunRecord;
  /** The proposal that was reviewed. */
  proposal: ProposalRecord;
}

/**
 * The worker loop's review step: a run in `reviewing` gets its latest
 * proposal reviewed (recordReview) + the run advances on the lifecycle's
 * `reviewing` edges. The proposal's OWN status is transitioned alongside
 * (transitionProposal), and the review-cycle budget is consumed here:
 *
 * - approved -> the run advances to awaiting_acceptance (the proposal is
 *   left as-is; acceptance is a separate step).
 * - changes_requested -> the proposal moves under_review -> changes_requested
 *   (CONSUMING one unit of the run's cycle budget). Below the cap the run
 *   returns to executing (the fix cycle); AT the cap (REVIEW_CYCLE_LIMIT)
 *   the run PAUSES instead of looping.
 * - rejected -> the proposal is marked rejected + the run PAUSES.
 *
 * The pause is the fail-closed, conservative resolution of the
 * rejection/pause flow: BOTH the `rejected` outcome and cycle-cap
 * exhaustion use the EXISTING `reviewing -> paused` lifecycle edge with
 * resumeState=awaiting_plan_approval — a human resumes into plan revision
 * via the resume route (which transitions to the RECORDED resume state).
 * No lifecycle-table change is needed (`reviewing -> paused` already
 * exists for "review-cycle cap / reviewer outage"); the terminal `rejected`
 * run state stays reachable only from the plan-approval / acceptance edges
 * (the orchestrator does not guess a new terminal `reviewing` edge).
 *
 * Atomic: the review record + the proposal transitions + the run
 * transition share one transaction.
 */
export function recordRunReview(
  app: AppDatabase,
  runId: number,
  input: RunReviewInput,
  deps: ProposalSubmissionDeps,
): RunReviewResult {
  return withWriteTransaction(app, () => {
    const run = getRun(app, runId);
    if (run === undefined) {
      throw runNotFoundError(runId);
    }
    if (run.state !== 'reviewing') {
      throw invalidRunInputError(
        `the review step requires the run to be in reviewing (got ${run.state})`,
      );
    }
    // The run's latest proposal is the artifact under review.
    const proposals = listProposals(app, { runId });
    const proposal = proposals[proposals.length - 1];
    if (proposal === undefined) {
      throw invalidRunInputError(`run ${String(runId)} is reviewing but has no proposal to review`);
    }
    const review = recordReview(
      app,
      {
        proposalId: proposal.id,
        reviewerModel: input.reviewerModel,
        ...(input.reviewerInvocationId === undefined
          ? {}
          : { reviewerInvocationId: input.reviewerInvocationId }),
        outcome: input.outcome,
        findings: input.findings,
        observedCheckIds: input.observedCheckIds,
        ...(input.limitations === undefined ? {} : { limitations: input.limitations }),
        ...(input.suggestedCorrections === undefined
          ? {}
          : { suggestedCorrections: input.suggestedCorrections }),
      },
      deps.now === undefined ? {} : { now: deps.now },
    );
    const proposalDeps = deps.now === undefined ? {} : { now: deps.now };
    // Outcome -> the run's next state (+ the proposal's own status + the
    // cycle budget). A `paused` outcome carries the recorded resume target.
    let to: RunState;
    let reason: string;
    let resumeState: RunState | undefined;
    if (input.outcome === 'approved') {
      to = 'awaiting_acceptance';
      reason = 'review approved';
    } else if (input.outcome === 'rejected') {
      // The reviewer rejected the proposal outright: mark the proposal
      // rejected + PAUSE the run for human intervention (fail closed —
      // never auto-continue, never guess a terminal `reviewing -> rejected`
      // edge). Resume goes to plan revision.
      transitionProposal(app, proposal.id, { to: 'rejected' }, proposalDeps);
      to = 'paused';
      reason = 'review rejected — paused for human intervention';
      resumeState = 'awaiting_plan_approval';
    } else {
      // changes_requested: the review happened (the proposal is under
      // review), then the cycle budget is consumed. REVIEW_CYCLE_LIMIT (4)
      // is the total number of changes_requested transitions the run may
      // make: the data layer's transitionProposal refuses changes_requested
      // once consumed >= LIMIT, so FOUR fix cycles execute and the request
      // AFTER the cap pauses here. The pre-check mirrors that refusal —
      // both run inside one transaction, so the budget cannot move between
      // them — converting the would-be 409 into the pause. Below the cap
      // the run returns to executing (the fix cycle).
      transitionProposal(app, proposal.id, { to: 'under_review' }, proposalDeps);
      if (reviewLimitReached(app, proposal.id)) {
        to = 'paused';
        reason = `review-cycle budget exhausted (${String(REVIEW_CYCLE_LIMIT)} fix cycles) — paused for human intervention`;
        resumeState = 'awaiting_plan_approval';
      } else {
        transitionProposal(app, proposal.id, { to: 'changes_requested' }, proposalDeps);
        to = 'executing';
        reason = 'review changes_requested (fix cycle)';
      }
    }
    const transitioned = transitionRun(
      app,
      runId,
      {
        to,
        expectedStateVersion: run.stateVersion,
        reason,
        ...(resumeState === undefined ? {} : { resumeState }),
      },
      { actor: deps.actor, ...(deps.now === undefined ? {} : { now: deps.now }) },
    );
    return { review, run: transitioned, proposal };
  });
}

export interface RunAcceptanceInput {
  /**
   * The proposal digest the user is accepting — binds acceptance to the
   * exact proposal they reviewed (lifecycle: "acceptance bound to the
   * proposal digest"). A mismatch means the proposal changed since review
   * (or the wrong digest was supplied) and is refused, never guessed.
   */
  proposalDigest: string;
}

export interface RunAcceptanceResult {
  /** The run AFTER the awaiting_acceptance -> accepted transition. */
  run: RunRecord;
  /** The proposal that was accepted. */
  proposal: ProposalRecord;
}

/**
 * The worker lifecycle's acceptance step — the ANALYSIS-ONLY path. A run
 * in `awaiting_acceptance` whose proposal carries NO file operations is
 * accepted straight to the terminal `accepted` state (lifecycle:
 * "analysis-only acceptance (no file application)"). Acceptance is bound
 * to the proposal digest, so a stale/changed proposal is refused.
 *
 * This is deliberately the SAFE half of the acceptance/application
 * stretch: it performs NO file I/O. The patch path
 * (`awaiting_acceptance -> applying -> accepted` — apply the proposal's
 * file operations to the project, verify, roll back on failure) is a
 * separate, larger build; a proposal that DOES carry file operations is
 * refused here (fail closed) rather than accepted with its patch
 * unapplied.
 *
 * Atomic: the digest check + the run transition share one transaction.
 */
export function acceptRunProposal(
  app: AppDatabase,
  runId: number,
  input: RunAcceptanceInput,
  deps: ProposalSubmissionDeps,
): RunAcceptanceResult {
  return withWriteTransaction(app, () => {
    const run = getRun(app, runId);
    if (run === undefined) {
      throw runNotFoundError(runId);
    }
    if (run.state !== 'awaiting_acceptance') {
      throw invalidRunInputError(
        `the acceptance step requires the run to be in awaiting_acceptance (got ${run.state})`,
      );
    }
    // The run's latest proposal is the artifact being accepted.
    const proposals = listProposals(app, { runId });
    const proposal = proposals[proposals.length - 1];
    if (proposal === undefined) {
      throw invalidRunInputError(
        `run ${String(runId)} is awaiting_acceptance but has no proposal to accept`,
      );
    }
    // Bind acceptance to the exact proposal digest the user reviewed.
    if (input.proposalDigest !== proposal.proposalDigest) {
      throw proposalConflictError(
        `acceptance is bound to proposal digest ${input.proposalDigest}, but the run's current proposal digest is ${proposal.proposalDigest} — re-review the current proposal`,
      );
    }
    // Analysis-only: the proposal must carry NO file operations. The patch
    // path (applying file operations to the project) is a separate build;
    // failing closed here keeps an unapplied patch from being "accepted".
    const operations = listProposalOperations(app, proposal.id);
    if (operations.length > 0) {
      throw invalidProposalError(
        `run ${String(runId)}'s proposal carries ${String(operations.length)} file operation(s); patch application is not implemented yet — only analysis-only proposals can be accepted at this stage`,
      );
    }
    // Transition the proposal to `accepted` alongside the run (F4
    // review finding #5): an accepted run must not leave a `proposed`
    // (or `under_review`) proposal in its durable history / detail API.
    // Both source states allow `accepted` in the proposal status
    // vocabulary, so the transition is valid; transitionProposal
    // re-validates (fail closed) if the state is somehow unexpected.
    const proposalDeps = deps.now === undefined ? {} : { now: deps.now };
    const acceptedProposal = transitionProposal(app, proposal.id, { to: 'accepted' }, proposalDeps);
    const transitioned = transitionRun(
      app,
      runId,
      {
        to: 'accepted',
        expectedStateVersion: run.stateVersion,
        reason: 'analysis-only acceptance (no file application)',
      },
      { actor: deps.actor, ...(deps.now === undefined ? {} : { now: deps.now }) },
    );
    return { run: transitioned, proposal: acceptedProposal };
  });
}
