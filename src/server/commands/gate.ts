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
import { accessSync, constants, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { AppDatabase } from '../db/database.js';
import { withWriteTransaction } from '../db/transaction.js';
import type { CapabilityReport } from '../capabilities/index.js';
import {
  getRun,
  listDecisions,
  listPlanRevisions,
  recordDecision,
  type DecisionRecord,
} from '../runs/store.js';
import { isTerminalRunState } from '../runs/lifecycle.js';
import type { PlannedCommand } from '../runs/plan-schema.js';
import { runNotFoundError } from '../runs/errors.js';
import type { PathGuard } from '../workspace/path-guard.js';
import { resolveToolPath } from '../workspace/path-guard.js';
import {
  markOperationCompleted,
  markOperationFailed,
  markOperationStarted,
  recordOperationChildIdentity,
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
import { claimCommandGrant } from './grant-claims.js';
import type { ContainmentAdapter, SuspendedStartAdapter } from './containment.js';
import { runCommandProcess, type CommandProcessResult } from './process.js';
import {
  evaluateOperation,
  platformCapabilityRecord,
  resolveEffectiveAccess,
  type AccessPolicy,
  type EffectiveAccess,
  type OperatorCeiling,
  type PlatformCapabilityRecord,
  type Role,
} from '../access/policy.js';
import { hasExpansionReview } from '../access/store.js';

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
  /**
   * The OS-backed containment adapter for contained mode (F4 review
   * #1, P1). Production supplies `getContainmentAdapter()` — undefined
   * in this milestone, so contained mode FAILS CLOSED. Tests inject a
   * verified test double to exercise the contained wiring. An adapter
   * counts only while `verified` is true (a live-verified fact).
   */
  containmentAdapter?: ContainmentAdapter;
  /**
   * The suspended-start adapter for the launch barrier (F4 review #3,
   * P1). Windows launch requires a VERIFIED adapter — production
   * supplies `getSuspendedStartAdapter()` (undefined in this milestone,
   * so Windows launch FAILS CLOSED). Tests inject a verified test
   * double to exercise the launch wiring.
   */
  suspendedStartAdapter?: SuspendedStartAdapter;
  /**
   * Authoritative access-policy inputs (project defaults, task
   * override, operator ceiling, role). When supplied, BOTH the
   * pre-approval display and execution enforcement use these exact
   * inputs — no fixed workspace/full-access defaults. When omitted,
   * legacy contained/unrestricted defaults apply (back-compat only).
   */
  accessPolicyInput?: {
    projectDefaults: AccessPolicy;
    taskOverride?: Partial<AccessPolicy> | null;
    ceiling: OperatorCeiling;
    role?: Role;
    revisionDigest?: string;
  };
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
  ctx: Pick<CommandGateContext, 'capabilities' | 'containmentAdapter'>,
  mode: 'contained' | 'unrestricted',
): ContainmentStatus {
  const required = mode === 'contained' ? CONTAINED_CAPABILITIES : UNRESTRICTED_CAPABILITIES;
  const capabilities: Array<{ id: string; status: string }> = required.map((id) => {
    const found = ctx.capabilities.results.find((result) => result.id === id);
    return { id, status: found?.status ?? 'unproven' };
  });
  // F4 review #1 (P1): contained mode ALSO requires a verified
  // OS-backed containment adapter — spawn/termination/tree-kill
  // capabilities do NOT restrict what a child can access before
  // termination. Reported as a synthetic capability entry so the
  // requirement set is complete in the UI and the refusal reason.
  if (mode === 'contained') {
    capabilities.push({
      id: 'process.containment',
      status: ctx.containmentAdapter?.verified === true ? 'supported' : 'unsupported',
    });
    // Displayed availability must match launch requirements: the same
    // independent boundary claims gateEffectiveAccess enforces.
    const claims = capabilitiesFromReport(ctx, mode);
    for (const [id, value] of [
      ['filesystem-isolation', claims.filesystemIsolation],
      ['network-restriction', claims.networkRestriction],
      ['link-handling', claims.linkHandling],
      ['write-proof', claims.writeProof],
    ] as const) {
      capabilities.push({ id, status: value === 'supported' ? 'supported' : 'unavailable' });
    }
  }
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
// Executable resolution (BEFORE approval — F4 review #2, P1)
// ---------------------------------------------------------------------------

/**
 * Resolve the command's executable to an ABSOLUTE path BEFORE approval:
 * the grant binds the RESOLVED executable — the gate never compares the
 * string that spawn would resolve later (PATH could point somewhere
 * else by launch time; the display shows what will actually run).
 *
 * - Absolute paths and separator-bearing relative paths resolve against
 *   the command's working directory.
 * - A bare name is searched on PATH (+ PATHEXT extensions on Windows).
 * - The candidate must be a REGULAR FILE the OS reports as executable
 *   (POSIX X_OK; Windows has no exec bit — regular-file existence is
 *   what is verifiable there, and a non-executable still fails at
 *   spawn, recorded as a failed operation).
 * - Nothing resolves -> typed 409 (an unresolvable executable is never
 *   approved; the pre-approval display refuses too).
 */
export function resolveCommandExecutable(executable: string, workingDirectory: string): string {
  const trimmed = executable.trim();
  if (trimmed === '') {
    throw commandApprovalRequiredError('command executable must not be empty');
  }
  const candidates: string[] = [];
  const isAbsolute = /^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith('/');
  const hasSeparator = trimmed.includes('/') || trimmed.includes('\\');
  if (isAbsolute || hasSeparator) {
    candidates.push(resolve(workingDirectory, trimmed));
  } else {
    const pathVariable = process.env.PATH ?? process.env.Path ?? '';
    const separator = process.platform === 'win32' ? ';' : ':';
    const extensions =
      process.platform === 'win32'
        ? [
            '',
            ...(process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM')
              .split(';')
              .filter((entry) => entry !== ''),
          ]
        : [''];
    for (const dir of pathVariable.split(separator).filter((entry) => entry !== '')) {
      for (const extension of extensions) {
        candidates.push(join(dir, trimmed + extension));
      }
    }
  }
  for (const candidate of candidates) {
    try {
      const stats = statSync(candidate);
      if (!stats.isFile()) {
        continue;
      }
      if (process.platform !== 'win32') {
        // POSIX: the execute bit is the verifiable identity of an
        // executable. Windows has NO exec bit — CreateProcess's own
        // rules govern executability there (and a non-executable still
        // fails at spawn, recorded as a failed operation); an X_OK
        // probe would wrongly reject legitimate .cmd/.bat/.exe targets.
        accessSync(candidate, constants.X_OK);
      }
      return resolve(candidate);
    } catch {
      continue;
    }
  }
  throw commandApprovalRequiredError(
    `command executable cannot be resolved to a regular executable file: ${executable} ` +
      `(searched the working directory ${workingDirectory} and PATH) — an unresolvable executable is never approved`,
  );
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

/**
 * Find the command in the run's CURRENT approved (frozen) plan revision
 * (F4 review #2, P1): only the LATEST frozen revision governs — a
 * command that exists only in an OLDER frozen revision (superseded by a
 * newer approved plan) is NOT executable. Returns the revision's row id
 * AND its revision number (the number is what command grants bind via
 * `targetPlanRevision`).
 */
export function findPlannedCommand(
  ctx: CommandGateContext,
  commandId: string,
): { command: PlannedCommand; revisionId: number; revisionNumber: number } | undefined {
  const revisions = listPlanRevisions(ctx.app, ctx.runId);
  // Latest frozen revision (the current approved plan).
  let current: (typeof revisions)[number] | undefined;
  for (let index = revisions.length - 1; index >= 0; index -= 1) {
    const revision = revisions[index]!;
    if (revision.frozen) {
      current = revision;
      break;
    }
  }
  if (current === undefined) {
    return undefined;
  }
  const command = current.commands.find((entry) => entry.id === commandId);
  if (command === undefined) {
    return undefined;
  }
  return { command, revisionId: current.id, revisionNumber: current.revision };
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
  /** The RESOLVED absolute executable path (what will actually run). */
  executable: string;
  /** The planned executable string (audit: what the plan carried). */
  plannedExecutable: string;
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
  /** M2 S1/S2: effective-access preview shown before execution. */
  effectiveAccess?: EffectiveAccess;
}

/** Derive each capability claim from the ACTUAL probe results.
 *  The adapter alone never proves filesystem/network/descendant
 *  claims; network restriction has no probe, so it stays
 *  unavailable (honest) unless separately verified evidence is
 *  passed in — which the gate never fabricates. */
export function capabilitiesFromReport(
  ctx: Pick<CommandGateContext, 'capabilities' | 'containmentAdapter'>,
  mode: 'contained' | 'unrestricted',
): PlatformCapabilityRecord {
  const sup = (id: string): boolean =>
    ctx.capabilities.results.some((r) => r.id === id && r.status === 'supported');
  const adapterVerified = mode === 'contained' && ctx.containmentAdapter?.verified === true;
  // Filesystem isolation, network restriction and write proof have
  // no host probe that proves the boundary itself (canonical identity
  // only proves path canonicalization), so only a verified adapter's
  // own independently verified claims can assert them — never the
  // adapter flag alone.
  const claims = adapterVerified ? ctx.containmentAdapter!.verifiedClaims : undefined;
  return platformCapabilityRecord(ctx.capabilities.platform, {
    containmentAdapterVerified: adapterVerified,
    filesystemIsolation: claims?.filesystemIsolation === 'supported' ? 'supported' : 'unavailable',
    networkRestriction: claims?.networkRestriction === 'supported' ? 'supported' : 'unavailable',
    processOwnership:
      sup('process.spawn') && sup('process.termination') ? 'supported' : 'unavailable',
    descendantTermination:
      adapterVerified && sup('process.group-termination') ? 'supported' : 'unavailable',
    linkHandling: sup('fs.symlinks') && sup('fs.reparse-detection') ? 'supported' : 'unavailable',
    writeProof: claims?.writeProof === 'supported' ? 'supported' : 'unavailable',
    evidenceRef: mode === 'unrestricted' ? 'gate:unrestricted-opt-in' : null,
  });
}

/** Build the M2 effective-access view for a gate mode from the live
 *  containment status (the same facts enforcement re-checks). */
export function gateEffectiveAccess(
  ctx: Pick<CommandGateContext, 'capabilities' | 'containmentAdapter' | 'accessPolicyInput'>,
  mode: 'contained' | 'unrestricted',
): EffectiveAccess {
  const capabilities = capabilitiesFromReport(ctx, mode);
  const input = ctx.accessPolicyInput;
  const projectDefaults = input?.projectDefaults ?? {
    accessMode: 'workspace' as const,
    approval: 'request-confirmation' as const,
    containment: 'contained' as const,
  };
  const effective = resolveEffectiveAccess({
    projectDefaults,
    taskOverride:
      input?.taskOverride !== undefined
        ? input.taskOverride
        : mode === 'unrestricted' && projectDefaults.accessMode !== 'read-only'
          ? // Never replace stored read-only project defaults with
            // full-access; expansion of a stored default requires a
            // recorded review (below).
            { accessMode: 'full-access', containment: 'none' }
          : undefined,
    ceiling: input?.ceiling ?? {
      accessMode: 'full-access',
      approval: 'request-confirmation',
      containment: 'none',
      maxAccessMode: 'full-access',
    },
    role: input?.role ?? 'worker',
    revisionDigest: input?.revisionDigest,
    capabilities,
  });
  // No exemption for legacy contexts without stored policy:
  // unrestricted still expands beyond the (synthetic) workspace
  // default, so it requires a recorded review like any expansion.
  // The grant / risk acknowledgment bind the command and mode, not
  // the policy change.
  return effective;
}

/**
 * Resolve the display payload shown BEFORE approval (spec: "Before
 * approval, show the resolved executable, arguments, working
 * directory, containment capability and access effects"). The
 * executable is RESOLVED here (F4 review #2): the user approves the
 * exact resolved payload the grant will bind. Consumed by the F4.7
 * command UI.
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
      `command '${commandId}' is not in the CURRENT approved (frozen) plan revision of run ` +
        `${String(ctx.runId)} — a command in an older, superseded revision is not executable`,
    );
  }
  const workingDirectory = resolveWorkingDirectory(ctx, found.command.workingDirectory);
  const executable = resolveCommandExecutable(found.command.executable, workingDirectory);
  const status = containmentStatus(ctx, mode);
  const accessEffects = [
    `executes ${executable} with ${String(found.command.arguments.length)} argument(s)`,
    `working directory: ${workingDirectory} (inside the run workspace)`,
    'inherits NO credentials (minimal allow-listed environment; provider keys and secrets never reach the child)',
    'output bounded (64 KiB per stream; overflow terminates the process tree)',
    mode === 'contained'
      ? 'OS-backed containment adapter REQUIRED (verified isolation; contained mode fails closed without one) + process tree terminated on timeout/overflow'
      : 'UNRESTRICTED: no workspace containment — explicit opt-in + separate approval + persisted risk acknowledgment; tree-kill NOT guaranteed',
  ];
  return {
    commandId,
    executable,
    plannedExecutable: found.command.executable,
    arguments: [...found.command.arguments],
    workingDirectory,
    plannedWorkingDirectory: found.command.workingDirectory,
    purpose: found.command.purpose ?? null,
    containment: mode,
    accessEffects,
    containmentStatus: status,
    effectiveAccess: gateEffectiveAccess(ctx, mode),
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
 * run + frozen command -> (terminal-state refusal) -> payload
 * resolution (executable resolved BEFORE approval) -> fresh exact-
 * payload grant with NO later denial -> containment fail-closed
 * (verified OS-backed adapter required for contained mode) ->
 * (unrestricted: opt-in + persisted acknowledgment) -> atomic durable
 * operation (intent + SINGLE-USE grant claim) -> owner evidence ->
 * adapter launch -> completed/failed.
 */
export async function executeApprovedCommand(
  ctx: CommandGateContext,
  input: ExecuteCommandInput,
): Promise<CommandExecutionResult> {
  // 1. RUN + frozen planned command. A TERMINAL run (accepted/failed/
  //    cancelled/rejected) never launches: retries start NEW runs
  //    (F4 review #2 — the grant must require the current run state).
  const run = getRun(ctx.app, ctx.runId);
  if (run === undefined) {
    throw runNotFoundError(ctx.runId);
  }
  if (isTerminalRunState(run.state)) {
    throw commandApprovalRequiredError(
      `run ${String(ctx.runId)} is ${run.state} (terminal); commands cannot execute on a terminal run`,
    );
  }
  const found = findPlannedCommand(ctx, input.commandId);
  if (found === undefined) {
    throw commandApprovalRequiredError(
      `command '${input.commandId}' is not in the CURRENT approved (frozen) plan revision of run ` +
        `${String(ctx.runId)} — a command in an older, superseded revision is not executable`,
    );
  }
  const command = found.command;

  // 2. Resolve the payload — the executable is resolved to an absolute
  //    path BEFORE approval (F4 review #2): the grant binds the RESOLVED
  //    executable, never the string spawn would resolve later.
  const mode: 'contained' | 'unrestricted' =
    input.unrestricted === true ? 'unrestricted' : 'contained';
  const workingDirectory = resolveWorkingDirectory(ctx, command.workingDirectory);
  const executable = resolveCommandExecutable(command.executable, workingDirectory);
  const payload: CommandPayload = {
    executable,
    arguments: [...command.arguments],
    workingDirectory,
    effectivePolicy: mode,
  };

  // 3. FRESH EXPLICIT APPROVAL — a recorded, non-superseded grant
  //    binding the EXACT resolved payload AND the current planned
  //    command AND the current approved revision (plan inclusion is not
  //    approval), with NO later denial (F4 review #2).
  const decisions = listDecisions(ctx.app, ctx.runId);
  const grants = decisions.filter(
    (decision) =>
      decision.kind === 'command' &&
      decision.decision === 'grant' &&
      decision.outcome === 'recorded',
  );
  // F4 review #2 (P1): the grant must bind the CURRENT planned command
  // and the CURRENT approved revision — a grant recorded for a
  // different command, or against an older (superseded) revision,
  // never authorizes this launch. Legacy grants without the bindings
  // (command_id NULL) fail closed.
  const matching = grants.filter(
    (decision) =>
      decision.commandId === input.commandId &&
      decision.targetPlanRevision === found.revisionNumber &&
      grantMatchesPayload(decision, payload),
  );
  if (matching.length === 0) {
    if (grants.length > 0) {
      throw commandPayloadMismatchError(
        `the recorded command grant(s) do not bind the exact resolved payload ` +
          `(${executable} ${command.arguments.join(' ')} @ ${workingDirectory}, ${mode}) — ` +
          'a grant for different executable/arguments/working directory/policy never authorizes this command',
      );
    }
    throw commandApprovalRequiredError(
      `command '${executable} ${command.arguments.join(' ')}' requires a fresh explicit ` +
        'approval (grant) bound to its exact payload — plan inclusion is not approval',
    );
  }
  // A LATER denial invalidates the grant: a 'deny' decision recorded
  // AFTER the grant — bound to this payload, or unbound (a recorded
  // generic "no" to command execution; conservative direction) — means
  // the approval is no longer fresh. A re-grant AFTER the denial is
  // valid (the denial is not later than it). "Later" is INSERTION
  // order (rowid), never created_at/id order: timestamps tie under
  // fixed clocks and millisecond collisions, and the UUID primary key
  // orders randomly (same rule as the operations log).
  const laterDenialCount = (grantId: string): number =>
    ctx.app
      .statement<{ n: number }>(
        `SELECT COUNT(*) AS n FROM run_decisions
          WHERE run_id = ? AND kind = 'command' AND decision = 'deny' AND outcome = 'recorded'
            AND rowid > (SELECT rowid FROM run_decisions WHERE id = ?)
            AND (executable IS NULL OR (executable = ? AND arguments_json = ? AND working_directory = ? AND effective_policy = ?))`,
      )
      .get(
        ctx.runId,
        grantId,
        payload.executable,
        JSON.stringify(payload.arguments),
        payload.workingDirectory,
        payload.effectivePolicy,
      )!.n;
  const valid = matching.filter((grant) => laterDenialCount(grant.id) === 0);
  if (valid.length === 0) {
    throw commandApprovalRequiredError(
      `the recorded command grant(s) for this exact payload are invalidated by a later ` +
        'denial — record a fresh explicit approval (a re-grant after the denial is valid)',
    );
  }
  // Pick the LATEST valid grant by INSERTION order (rowid): the
  // listDecisions order ties under equal created_at (fixed clocks /
  // millisecond collisions) and the UUID primary key orders randomly.
  const placeholders = valid.map(() => '?').join(',');
  const latestRow = ctx.app
    .statement<{ id: string }>(
      `SELECT id FROM run_decisions WHERE id IN (${placeholders}) ORDER BY rowid DESC LIMIT 1`,
    )
    .get(...valid.map((grant) => grant.id));
  const grant =
    valid.find((candidate) => candidate.id === latestRow?.id) ?? valid[valid.length - 1]!;

  // 4. CONTAINMENT FAILS CLOSED (F4 review #1: contained mode requires
  //    a VERIFIED OS-backed containment adapter — the process
  //    capabilities alone do not restrict what a child can access).
  const status = containmentStatus(ctx, mode);
  // M2 S1/S2 enforcement boundary: re-evaluate against the effective
  // policy at execution time (preview is not authority). A pause/deny
  // here blocks launch — no silent downgrade.
  const effective = gateEffectiveAccess(ctx, mode);
  const verdict = evaluateOperation(effective, {
    kind: 'command',
    target: `${executable} ${command.arguments.join(' ')}`,
    approved: true,
    explicitOptIn: mode === 'unrestricted',
    grant: { target: `${executable} ${command.arguments.join(' ')}`, kind: 'command' },
    // Expansion authority is a recorded review bound to the exact
    // effective policy — the risk acknowledgment / grant bind the
    // command and mode, not the policy change. Unrestricted expansion
    // is also a recorded review (revocable, current-revision only).
    expansionReviewed: effective.requiresReview
      ? hasExpansionReview(ctx.app, ctx.runId, effective.policy, effective.revisionDigest)
      : true,
  });
  if (verdict.decision !== 'allow') {
    throw commandContainmentUnavailableError(
      `${mode} command unavailable: blocked by effective-access enforcement: ${verdict.reason} — the run pauses`,
    );
  }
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
        decision.commandId === input.commandId &&
        decision.targetPlanRevision === found.revisionNumber &&
        grantMatchesPayload(decision, payload) &&
        decision.reason === acknowledgment,
    );
    if (existing === undefined) {
      // Persist the acknowledgment (auditable decision record bound to
      // the exact payload + command + approved revision) BEFORE the
      // launch.
      recordDecision(
        ctx.app,
        {
          runId: ctx.runId,
          kind: 'command',
          decision: 'accept-risk',
          expectedRunVersion: run.stateVersion,
          reason: acknowledgment,
          targetPlanRevision: found.revisionNumber,
          grant: {
            commandId: input.commandId,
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

  // 6. DURABLE OPERATION — intent + SINGLE-USE GRANT CLAIM, ATOMICALLY
  //    (F4 review #2, P1): the claim is a PRIMARY-KEY insert into
  //    command_grant_claims (migration v10) bound to the current run,
  //    the approved (frozen) revision and the RESOLVED payload digest.
  //    A second launch with the same grant raises a typed 409 INSIDE
  //    this transaction — the refused claim rolls the intent back with
  //    it (no orphaned operation, no consumed grant without a launch).
  const launchToken = randomUUID();
  const operation = withWriteTransaction(ctx.app, () => {
    const recorded = recordOperationIntent(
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
    claimCommandGrant(
      ctx.app,
      {
        decisionId: grant.id,
        operationId: recorded.id,
        runId: ctx.runId,
        planRevisionId: found.revisionId,
        // F4 review #2 (P1): the claim rechecks the binding + validity
        // INSIDE its transaction (command, revision, later denials,
        // run state) — the lookup above is a hint, this is enforcement.
        targetPlanRevision: found.revisionNumber,
        commandId: input.commandId,
        executable: payload.executable,
        arguments: payload.arguments,
        workingDirectory: payload.workingDirectory,
        effectivePolicy: payload.effectivePolicy,
        payloadDigest: payloadDigest(payload),
      },
      { now: ctx.now },
    );
    return recorded;
  });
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

  // 7. LAUNCH (the adapter registers ownership at spawn; the durable
  //    child identity is persisted BEFORE the child is released —
  //    F4 review #3, P1: a failed persist fails the launch CLOSED).
  let processResult: CommandProcessResult;
  try {
    processResult = await runCommandProcess(
      {
        executable: payload.executable,
        args: payload.arguments,
        cwd: workingDirectory,
        ownershipId: operation.id,
        serviceInstance: ctx.serviceInstance,
        mode,
        containmentAdapter: ctx.containmentAdapter,
        onChildSpawned: (child) => {
          recordOperationChildIdentity(ctx.app, operation.id, {
            pid: child.pid ?? -1,
            serviceInstance: ctx.serviceInstance,
            launchToken,
            verifiedAt: ctx.now().toISOString(),
          });
        },
      },
      { now: ctx.now, suspendedStartAdapter: ctx.suspendedStartAdapter },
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
