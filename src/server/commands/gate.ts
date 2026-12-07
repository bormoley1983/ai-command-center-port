/**
 * Command launch gate (F4.4).
 *
 * Technical specification ("Workspace and command policy"): "Commands
 * execute in the proposed workspace. Every command requires fresh,
 * explicit approval, even if the plan included it. Before approval,
 * show the resolved executable, arguments, working directory,
 * containment capability and access effects. Process adapters register
 * ownership before the child-process launch gate is released, use
 * minimal environments, bound output, and require verified ownership
 * for termination. Contained modes fail closed if the advertised
 * capabilities are not available. Unrestricted execution requires
 * explicit opt-in, separate command approval, persisted risk
 * acknowledgment and observed side effects. Modes unavailable on an OS
 * without proven launch/reconcile."
 *
 * M0-04 acceptance: "propose an allowed edit, attempt a scope
 * expansion, reject a command then explicitly approve a different
 * current command. Verify exact payload identity, absence of credential
 * inheritance and clear containment status. Surface a pause when
 * containment is unavailable and exercise a separately granted
 * unrestricted path where supported."
 *
 * Contract:
 *
 * - FRESH EXPLICIT APPROVAL PER COMMAND: a command executes only with
 *   a recorded, non-superseded grant decision (kind 'command',
 *   decision 'grant', outcome 'recorded') whose bindings match the
 *   RESOLVED payload EXACTLY — executable, arguments (deep-equal
 *   array), working directory (canonical identity) and effective
 *   policy ("verify exact payload identity"). A grant for a different
 *   executable/arguments/cwd/policy never authorizes this command
 *   (plan inclusion is NOT approval: "even if the plan included it").
 *   A later deny/supersession invalidates the approval.
 *
 * - DISPLAY BEFORE APPROVAL: resolveCommandDisplay produces the exact
 *   payload the UI shows before the user approves (executable,
 *   arguments, resolved working directory, containment capability
 *   status, access effects).
 *
 * - CONTAINMENT FAILS CLOSED: contained mode requires process.spawn +
 *   process.termination + process.group-termination all `supported`
 *   (the tree kill is what makes a contained command safe to abandon);
 *   anything else is a typed 409 the orchestration turns into a run
 *   pause (M0-04: "Surface a pause when containment is unavailable").
 *
 * - UNRESTRICTED (the escape hatch where containment is unavailable):
 *   explicit per-call opt-in + a grant binding effectivePolicy
 *   'unrestricted' (the SEPARATE command approval) + a PERSISTED risk
 *   acknowledgment (an 'accept-risk' decision record bound to the same
 *   payload — recorded before launch, auditable). Unrestricted mode
 *   requires only spawn+termination (no tree-kill guarantee — that is
 *   the acknowledged risk).
 *
 * - DURABLE OPERATION: kind 'command'; intent (authorized-input
 *   identity = the grant decision + payload digest) -> started (owner
 *   evidence: service instance + launch token — recorded BEFORE the
 *   launch) -> the adapter launches + registers ownership -> completed
 *   (output: exit code/signal/truncation/timeout/pid/containment) or
 *   failed (adapter error). The intent-before-launch ordering is the
 *   port's equivalent of the upstream RunProcess lease (group recorded
 *   on disk before the gate releases) — the durable DB record is the
 *   stronger form.
 *
 * - NO CREDENTIAL INHERITANCE: the adapter's minimal environment is
 *   the enforcement point (process.ts); the gate's access effects
 *   state it for the approval display.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { AppDatabase } from '../db/database.js';
import type { CapabilityReport } from '../capabilities/index.js';
import {
  getRun,
  listDecisions,
  listPlanRevisions,
  recordDecision,
  type DecisionRecord,
} from '../runs/store.js';
import type { PlannedCommand } from '../runs/plan-schema.js';
import { runNotFoundError } from '../runs/errors.js';
import type { PathGuard } from '../workspace/path-guard.js';
import { resolveToolPath } from '../workspace/path-guard.js';
import {
  markOperationCompleted,
  markOperationFailed,
  markOperationStarted,
  recordOperationIntent,
  type OperationRecord,
} from '../workspace/operations.js';
import {
  commandApprovalRequiredError,
  commandContainmentUnavailableError,
  commandExecutionError,
  commandPayloadMismatchError,
  commandRiskAcknowledgmentError,
} from './errors.js';
import { runCommandProcess, type CommandProcessResult } from './process.js';

// ---------------------------------------------------------------------------
// Context + containment status
// ---------------------------------------------------------------------------

export interface CommandGateContext {
  app: AppDatabase;
  /** The run's MATERIALIZED workspace root — commands execute HERE. */
  root: string;
  /** The path identity guard for that root (cwd containment). */
  guard: PathGuard;
  runId: number;
  /** The acting actor (decision/event audit). */
  actor: string;
  now: () => Date;
  /** Server instance identity (ownership evidence). */
  serviceInstance: string;
  /** Capability report (orchestration runs the probes once per session). */
  capabilities: CapabilityReport;
}

/** Capabilities contained mode requires (tree kill included). */
export const CONTAINED_CAPABILITIES = [
  'process.spawn',
  'process.termination',
  'process.group-termination',
] as const;

/** Capabilities unrestricted mode requires (no tree-kill guarantee). */
export const UNRESTRICTED_CAPABILITIES = ['process.spawn', 'process.termination'] as const;

export interface ContainmentStatus {
  mode: 'contained' | 'unrestricted';
  available: boolean;
  reason: string | null;
  capabilities: Array<{ id: string; status: string }>;
}

export function containmentStatus(
  ctx: Pick<CommandGateContext, 'capabilities'>,
  mode: 'contained' | 'unrestricted',
): ContainmentStatus {
  const required = mode === 'contained' ? CONTAINED_CAPABILITIES : UNRESTRICTED_CAPABILITIES;
  const capabilities = required.map((id) => {
    const found = ctx.capabilities.results.find((result) => result.id === id);
    return { id, status: found?.status ?? 'unproven' };
  });
  const missing = capabilities.filter((entry) => entry.status !== 'supported');
  return {
    mode,
    available: missing.length === 0,
    reason:
      missing.length === 0
        ? null
        : `required capabilities not supported: ${missing.map((entry) => `${entry.id}=${entry.status}`).join(', ')}`,
    capabilities,
  };
}

// ---------------------------------------------------------------------------
// Payload resolution
// ---------------------------------------------------------------------------

export interface CommandPayload {
  executable: string;
  arguments: string[];
  /** Canonical absolute working directory (inside the workspace). */
  workingDirectory: string;
  effectivePolicy: 'contained' | 'unrestricted';
}

/** Canonical payload digest ("verify exact payload identity"). */
export function payloadDigest(payload: CommandPayload): string {
  const canonical = JSON.stringify({
    executable: payload.executable,
    arguments: payload.arguments,
    workingDirectory: payload.workingDirectory,
    effectivePolicy: payload.effectivePolicy,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

/** A grant decision authorizes the payload only on EXACT field match. */
function grantMatchesPayload(decision: DecisionRecord, payload: CommandPayload): boolean {
  if (decision.executable !== payload.executable) {
    return false;
  }
  // null/undefined arguments (legacy rows) never match: undefined?.length
  // is undefined, which differs from any payload length.
  if (decision.arguments?.length !== payload.arguments.length) {
    return false;
  }
  if (!decision.arguments.every((argument, index) => argument === payload.arguments[index])) {
    return false;
  }
  if (decision.workingDirectory !== payload.workingDirectory) {
    return false;
  }
  return decision.effectivePolicy === payload.effectivePolicy;
}

/** Find the command in the run's frozen revisions (latest first). */
function findPlannedCommand(
  ctx: CommandGateContext,
  commandId: string,
): { command: PlannedCommand; revisionId: number } | undefined {
  const revisions = listPlanRevisions(ctx.app, ctx.runId);
  for (let index = revisions.length - 1; index >= 0; index -= 1) {
    const revision = revisions[index]!;
    if (!revision.frozen) {
      continue;
    }
    const command = revision.commands.find((entry) => entry.id === commandId);
    if (command !== undefined) {
      return { command, revisionId: revision.id };
    }
  }
  return undefined;
}

/**
 * Resolve the command's working directory inside the MATERIALIZED
 * workspace: the planned workingDirectory is project-root-relative;
 * the workspace is a materialized copy, so the same relative path
 * applies — resolved + containment-verified by the guard.
 */
function resolveWorkingDirectory(ctx: CommandGateContext, planned: string): string {
  const normalized = planned.trim().replace(/\\/g, '/');
  // The workspace root itself: the guard refuses '.' (no components),
  // and the canonical root IS the resolution.
  if (normalized === '' || normalized === '.' || normalized === '/') {
    return ctx.guard.root;
  }
  const result = resolveToolPath(ctx.guard, normalized, {
    mustExist: true,
  });
  if (!result.ok) {
    throw commandApprovalRequiredError(
      `planned working directory '${planned}' is not resolvable inside the run workspace: ${result.detail}`,
    );
  }
  if (!result.isDirectory) {
    throw commandApprovalRequiredError(
      `planned working directory '${planned}' is not a directory inside the run workspace`,
    );
  }
  return result.absPath;
}

// ---------------------------------------------------------------------------
// Display (before approval)
// ---------------------------------------------------------------------------

export interface ResolvedCommandDisplay {
  commandId: string;
  executable: string;
  arguments: string[];
  /** Resolved canonical working directory (inside the workspace). */
  workingDirectory: string;
  /** The planned (project-relative) working directory. */
  plannedWorkingDirectory: string;
  purpose: string | null;
  containment: 'contained' | 'unrestricted';
  /** Human-readable access effects for the approval screen. */
  accessEffects: string[];
  containmentStatus: ContainmentStatus;
}

/**
 * Resolve the display payload shown BEFORE approval (spec: "Before
 * approval, show the resolved executable, arguments, working
 * directory, containment capability and access effects"). Consumed by
 * the F4.7 command UI.
 */
export function resolveCommandDisplay(
  ctx: CommandGateContext,
  commandId: string,
  mode: 'contained' | 'unrestricted' = 'contained',
): ResolvedCommandDisplay {
  const run = getRun(ctx.app, ctx.runId);
  if (run === undefined) {
    throw runNotFoundError(ctx.runId);
  }
  const found = findPlannedCommand(ctx, commandId);
  if (found === undefined) {
    throw commandApprovalRequiredError(
      `command '${commandId}' is not in any approved (frozen) plan revision of run ${String(ctx.runId)}`,
    );
  }
  const workingDirectory = resolveWorkingDirectory(ctx, found.command.workingDirectory);
  const status = containmentStatus(ctx, mode);
  const accessEffects = [
    `executes ${found.command.executable} with ${String(found.command.arguments.length)} argument(s)`,
    `working directory: ${workingDirectory} (inside the run workspace)`,
    'inherits NO credentials (minimal allow-listed environment; provider keys and secrets never reach the child)',
    'output bounded (64 KiB per stream; overflow terminates the process tree)',
    mode === 'contained'
      ? 'process tree terminated on timeout/overflow (verified group kill required — fails closed otherwise)'
      : 'UNRESTRICTED: no workspace containment — explicit opt-in + separate approval + persisted risk acknowledgment; tree-kill NOT guaranteed',
  ];
  return {
    commandId,
    executable: found.command.executable,
    arguments: [...found.command.arguments],
    workingDirectory,
    plannedWorkingDirectory: found.command.workingDirectory,
    purpose: found.command.purpose ?? null,
    containment: mode,
    accessEffects,
    containmentStatus: status,
  };
}

// ---------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------

export interface ExecuteCommandInput {
  commandId: string;
  /** Explicit per-call opt-in for unrestricted mode. */
  unrestricted?: boolean;
  /** Risk acknowledgment text (persisted as an 'accept-risk' decision). */
  riskAcknowledgment?: string;
}

export interface CommandExecutionResult {
  operation: OperationRecord;
  process: CommandProcessResult;
  containment: 'contained' | 'unrestricted';
  authorization: { decisionId: string; effectivePolicy: string };
}

/**
 * Execute an approved command through the full gate:
 * run + frozen command -> payload resolution -> fresh exact-payload
 * grant -> containment fail-closed -> (unrestricted: opt-in +
 * persisted acknowledgment) -> durable operation (intent + owner
 * evidence BEFORE launch) -> adapter launch -> completed/failed.
 */
export async function executeApprovedCommand(
  ctx: CommandGateContext,
  input: ExecuteCommandInput,
): Promise<CommandExecutionResult> {
  // 1. RUN + frozen planned command.
  const run = getRun(ctx.app, ctx.runId);
  if (run === undefined) {
    throw runNotFoundError(ctx.runId);
  }
  const found = findPlannedCommand(ctx, input.commandId);
  if (found === undefined) {
    throw commandApprovalRequiredError(
      `command '${input.commandId}' is not in any approved (frozen) plan revision of run ${String(ctx.runId)}`,
    );
  }
  const command = found.command;

  // 2. Resolve the payload (exact identity basis).
  const mode: 'contained' | 'unrestricted' =
    input.unrestricted === true ? 'unrestricted' : 'contained';
  const workingDirectory = resolveWorkingDirectory(ctx, command.workingDirectory);
  const payload: CommandPayload = {
    executable: command.executable,
    arguments: [...command.arguments],
    workingDirectory,
    effectivePolicy: mode,
  };

  // 3. FRESH EXPLICIT APPROVAL — a recorded, non-superseded grant
  //    binding the EXACT payload (plan inclusion is not approval).
  const decisions = listDecisions(ctx.app, ctx.runId);
  const grants = decisions.filter(
    (decision) =>
      decision.kind === 'command' &&
      decision.decision === 'grant' &&
      decision.outcome === 'recorded',
  );
  const matching = grants.filter((decision) => grantMatchesPayload(decision, payload));
  if (matching.length === 0) {
    if (grants.length > 0) {
      throw commandPayloadMismatchError(
        `the recorded command grant(s) do not bind the exact resolved payload ` +
          `(${command.executable} ${command.arguments.join(' ')} @ ${workingDirectory}, ${mode}) — ` +
          'a grant for different executable/arguments/working directory/policy never authorizes this command',
      );
    }
    throw commandApprovalRequiredError(
      `command '${command.executable} ${command.arguments.join(' ')}' requires a fresh explicit ` +
        'approval (grant) bound to its exact payload — plan inclusion is not approval',
    );
  }
  const grant = matching[matching.length - 1]!;

  // 4. CONTAINMENT FAILS CLOSED.
  const status = containmentStatus(ctx, mode);
  if (!status.available) {
    throw commandContainmentUnavailableError(
      `${mode} command execution is unavailable on this platform: ${status.reason ?? 'capabilities unproven'} — ` +
        'the run pauses (contained mode fails closed)',
    );
  }

  // 5. UNRESTRICTED: persisted risk acknowledgment (before launch).
  if (mode === 'unrestricted') {
    const acknowledgment = (input.riskAcknowledgment ?? '').trim();
    if (acknowledgment === '') {
      throw commandRiskAcknowledgmentError(
        'unrestricted execution requires an explicit risk acknowledgment (persisted before launch)',
      );
    }
    const existing = decisions.find(
      (decision) =>
        decision.kind === 'command' &&
        decision.decision === 'accept-risk' &&
        decision.outcome === 'recorded' &&
        grantMatchesPayload(decision, payload) &&
        decision.reason === acknowledgment,
    );
    if (existing === undefined) {
      // Persist the acknowledgment (auditable decision record bound to
      // the exact payload) BEFORE the launch.
      recordDecision(
        ctx.app,
        {
          runId: ctx.runId,
          kind: 'command',
          decision: 'accept-risk',
          expectedRunVersion: run.stateVersion,
          reason: acknowledgment,
          grant: {
            executable: payload.executable,
            arguments: payload.arguments,
            workingDirectory: payload.workingDirectory,
            effectivePolicy: 'unrestricted',
          },
        },
        { actor: ctx.actor, now: ctx.now },
      );
    }
  }

  // 6. DURABLE OPERATION — intent + owner evidence BEFORE launch.
  const launchToken = randomUUID();
  const operation = recordOperationIntent(
    ctx.app,
    {
      kind: 'command',
      runId: ctx.runId,
      projectId: run.projectId,
      planRevisionId: found.revisionId,
      authorizedInputIdentity: {
        kind: 'command_grant',
        decisionId: grant.id,
        payloadDigest: payloadDigest(payload),
        containment: mode,
      },
    },
    { now: ctx.now },
  );
  markOperationStarted(
    ctx.app,
    operation.id,
    {
      ownerEvidence: {
        kind: 'service_instance',
        serviceInstance: ctx.serviceInstance,
        launchToken,
        serverPid: process.pid,
      },
    },
    { now: ctx.now },
  );

  // 7. LAUNCH (the adapter registers ownership at spawn).
  let processResult: CommandProcessResult;
  try {
    processResult = await runCommandProcess(
      {
        executable: payload.executable,
        args: payload.arguments,
        cwd: workingDirectory,
        ownershipId: operation.id,
        serviceInstance: ctx.serviceInstance,
      },
      { now: ctx.now },
    );
  } catch (error) {
    markOperationFailed(
      ctx.app,
      operation.id,
      {
        output: { error: error instanceof Error ? error.message : String(error) },
        reconciliationStatus: 'failed',
      },
      { now: ctx.now },
    );
    throw commandExecutionError(
      `command launch failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  // 8. COMPLETE the operation with the observed outcome.
  const completed = markOperationCompleted(
    ctx.app,
    operation.id,
    {
      output: {
        exitCode: processResult.exitCode,
        signal: processResult.signal,
        stdoutTruncated: processResult.stdoutTruncated,
        stderrTruncated: processResult.stderrTruncated,
        timedOut: processResult.timedOut,
        killed: processResult.killed,
        pid: processResult.ownership.pid,
        containment: mode,
        payloadDigest: payloadDigest(payload),
      },
      reconciliationStatus: processResult.killed ? 'terminated' : 'observed',
    },
    { now: ctx.now },
  );

  return {
    operation: completed,
    process: processResult,
    containment: mode,
    authorization: { decisionId: grant.id, effectivePolicy: grant.effectivePolicy ?? mode },
  };
}
