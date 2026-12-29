/**
 * Client-side runs API (F3.5).
 *
 * Typed fetch wrappers around the /api/v1 runs endpoints
 * (src/server/routes/runs.ts), following the board-api.ts contract:
 *
 * - reads return parsed payloads and THROW BoardApiError on failure
 *   (components catch -> error strip, K8);
 * - mutations send the double-submit CSRF header and an idempotency key
 *   (K4: the CALLER owns the key so a retry re-sends the SAME key);
 * - network-level failures become BoardApiError with retryable=true and
 *   the UNREACHABLE message, so busy states never stick.
 *
 * Redaction-hazard note: the header object is built with bracket
 * assignment for 'idempotency-key' (board-api.ts incident) — do not
 * "simplify" it.
 */
import { BoardApiError } from './board-api.js';
import { readCsrfToken, UNREACHABLE_MESSAGE } from './auth.js';

/** Mirrors the server run lifecycle vocabulary (runs/lifecycle.ts). */
export type RunState =
  | 'draft'
  | 'planning'
  | 'awaiting_plan_approval'
  | 'executing'
  | 'reviewing'
  | 'awaiting_acceptance'
  | 'applying'
  | 'accepted'
  | 'awaiting_command_approval'
  | 'awaiting_answer'
  | 'paused'
  | 'conflicted'
  | 'recovery_required'
  | 'failed'
  | 'cancelled'
  | 'rejected';

export interface RunRecord {
  id: number;
  cardId: number;
  projectId: number;
  goal: string;
  state: RunState;
  stateVersion: number;
  resumeState: RunState | null;
  resumeReason: string | null;
  createdAt: string;
  updatedAt: string;
  /**
   * The durable COUNTED continuation budget (F5-2, ADR 0008): each
   * explicit `continue` cycle decision adds one unit; the effective
   * review-cycle budget is the base limit (4) + this counter.
   */
  cycleExtension: number;
}

/** One plan step (the U3-adapted WritePlan entry; server shape). */
export interface RunPlanStep {
  kind: string;
  changes: Array<{ operation: string; path: string; destination?: string | null }>;
  dependencies: string[];
  checkResources: string[];
  checkFiles: string[];
  checks: string;
  reason: string;
}

export interface RunPlanCommand {
  id: string;
  executable: string;
  arguments: string[];
  workingDirectory: string;
  purpose?: string;
}

export interface PlanRevisionRecord {
  id: number;
  runId: number;
  revision: number;
  schemaVersion: number;
  goal: string;
  steps: RunPlanStep[];
  roleAssignments: { coordinator: string; worker: string; reviewer: string };
  readScope: string[];
  commands: RunPlanCommand[];
  createdAt: string;
  frozen: boolean;
  frozenAt: string | null;
}

export interface RunQuestionRecord {
  id: number;
  runId: number;
  planRevisionId: number;
  question: string;
  askedAt: string;
  answeredAt: string | null;
  answer: string | null;
  state: 'open' | 'answered' | 'superseded';
}

export interface RunDecisionRecord {
  id: string;
  runId: number;
  actor: string;
  kind: string;
  decision: string;
  targetPlanRevision: number | null;
  targetDigest: string | null;
  expectedRunVersion: number;
  reason: string | null;
  createdAt: string;
  outcome: string;
  executable: string | null;
  arguments: string[] | null;
  workingDirectory: string | null;
  effectivePolicy: string | null;
}

export interface RunDetail {
  run: RunRecord;
  planRevisions: PlanRevisionRecord[];
  questions: RunQuestionRecord[];
  decisions: RunDecisionRecord[];
  /**
   * The reason the run entered `failed` (persisted on the transition
   * event — F3 review P3): reopening a failed run recovers the
   * actionable provider error. Null when the run never failed.
   */
  failureReason: string | null;
  /**
   * The pending command display (F4.7a Gap 2): the resolved executable /
   * arguments / working directory + the containmentStatus probed at
   * request time. Present ONLY while the run is in
   * `awaiting_command_approval` (the server omits it otherwise); the
   * CommandApprovals UI renders it with no extra call and no re-trigger
   * risk.
   */
  pendingCommand?: CommandApprovalRecord;
  /**
   * The GRANTED-but-not-yet-executed commands (F4 post-grant Execute
   * surface): command approvals resolved to `granted` whose single-use
   * grant claim is unconsumed. Present ONLY while the run is `executing`
   * (the server omits it otherwise); the PendingExecution UI renders an
   * Execute control per command. The gate stays authoritative at execute
   * time — this list is a UI affordance, not a re-verification.
   */
  pendingExecution?: CommandApprovalRecord[];
  /**
   * P2-1: the run is paused at an ACTIVE cycle-cap pause (the server's
   * shared P1-1 classification). The client withholds the generic Resume
   * control for such a pause even while the confirmation fetch is pending
   * or failing — a cap pause exits only through a counted, digest-bound
   * cycle decision (ADR 0008).
   */
  cycleCapPause: boolean;
  /**
   * The fix-cycle delivery context (F5-2): present while the run's
   * LATEST proposal carries a VERIFIED changes_requested review — the
   * full findings + limitations + suggested corrections, the failed /
   * skipped recorded checks, the CURRENT proposal's operations (the
   * relevant diff) and the cycle state. Scoped to the current proposal
   * only (no scope escalation). Omitted otherwise.
   */
  fixCycle?: FixCycleContext;
  nextAction?: {
    kind: string;
    releaseId?: number;
    expectedRunVersion?: number;
    state?: string;
    stepId?: string;
    expectedApprovalCount?: number;
  };
}

// --- F5-2 cycle-cap options + fix-cycle delivery ----------------------------

/** One recorded check as the confirmation shows it (server shape). */
export interface CycleCheckRecord {
  id: number;
  proposalId: string;
  checkKind: string;
  operationId: string | null;
  observedStatus: string;
  observedDetail: string | null;
  source: string;
  createdAt: string;
}

/** The review summary inside the cycle-cap confirmation (server shape). */
export interface CycleCapReviewSummary {
  id: number;
  outcome: string;
  verified: boolean;
  findings: Array<{ severity: string; message: string; evidenceRef?: string }> | null;
  limitations: string | null;
  suggestedCorrections: string | null;
}

/** The cycle-cap confirmation content (server: cycle-decisions.ts). */
export interface CycleCapOptions {
  available: boolean;
  reason?: string;
  runId?: number;
  runState?: RunState;
  /**
   * P2-2: the run's state version AT THIS CONFIRMATION. Consent and the
   * mutation bind to the confirmation's own version — a refreshed
   * confirmation for a different pause carries a different version,
   * which invalidates an older consent.
   */
  runStateVersion?: number;
  proposal?: { id: string; status: string; proposalDigest: string };
  consumed?: number;
  baseBudget?: number;
  cycleExtension?: number;
  effectiveBudget?: number;
  flowIssue?: { id: number; type: string; status: string } | null;
  review?: CycleCapReviewSummary | null;
  failedChecks?: CycleCheckRecord[];
  skippedChecks?: CycleCheckRecord[];
  decisions?: RunDecisionRecord[];
}

/** The fix-cycle delivery context on the run detail (server shape). */
export interface FixCycleContext {
  proposalId: string;
  proposalDigest: string;
  reviewId: number;
  reviewerModel: string;
  findings: Array<{ severity: string; message: string; evidenceRef?: string }> | null;
  limitations: string | null;
  suggestedCorrections: string | null;
  failedChecks: CycleCheckRecord[];
  skippedChecks: CycleCheckRecord[];
  operations: Array<{
    relPath: string;
    baseIdentity: string | null;
    proposedIdentity: string | null;
  }>;
  consumed: number;
  effectiveBudget: number;
}

/** The three cycle-cap options (ADR 0008; server: CYCLE_DECISIONS). */
export type CycleDecision = 'continue' | 'reject' | 'accept-unresolved';

export interface CycleDecisionInput {
  decision: CycleDecision;
  /** The CURRENT proposal digest the decision is bound to. */
  targetDigest: string;
  expectedRunVersion: number;
  /** Recorded on the decision (the consent path persists the consent). */
  reason?: string;
}

export interface CycleDecisionOutcome {
  decision: RunDecisionRecord;
  run: RunRecord;
  transition: { from: RunState; to: RunState } | null;
  duplicate: boolean;
}

/** The planner flow outcome (provider failures are outcomes, not throws). */
export interface PlanOutcome {
  outcome: 'plan-submitted' | 'provider-failed';
  run: RunRecord;
  planRevision?: PlanRevisionRecord;
  providerFailure?: string;
  roleCall?: { role: string; alias: string; usageStatus: string };
  duplicate: boolean;
}

/**
 * Command-grant bindings (mirrors the server's `CommandGrantBindings`):
 * a grant binds the EXACT planned command it authorizes — the gate
 * re-validates these bindings against the payload at execute time, so a
 * grant recorded for one command never authorizes a different one.
 */
export interface CommandGrantBindings {
  commandId: string;
  executable: string;
  arguments: string[];
  workingDirectory: string;
  effectivePolicy: string;
}

export interface DecisionInput {
  kind: 'plan' | 'command' | 'acceptance';
  decision: string;
  expectedRunVersion: number;
  targetPlanRevision?: number;
  targetDigest?: string;
  reason?: string;
  /** Required for a command `grant`; binds the grant to the exact command. */
  grant?: CommandGrantBindings;
}

export interface DecisionOutcome {
  decision: RunDecisionRecord;
  run: RunRecord;
  transition: { from: RunState; to: RunState } | null;
  duplicate: boolean;
}

async function readError(response: Response): Promise<BoardApiError> {
  let body: { code?: string; message?: string; correlationId?: string; retryable?: boolean } = {};
  try {
    body = (await response.json()) as typeof body;
  } catch {
    // Non-JSON error body: keep the status-derived code.
  }
  return new BoardApiError(
    response.status,
    body.code ?? `http_${String(response.status)}`,
    body.message ?? `API returned ${String(response.status)}`,
    body.correlationId,
    body.retryable ?? false,
    body,
  );
}

async function request<T>(url: string, init: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, { cache: 'no-store', credentials: 'same-origin', ...init });
  } catch {
    throw new BoardApiError(0, 'unreachable', UNREACHABLE_MESSAGE, undefined, true);
  }
  if (!response.ok) {
    throw await readError(response);
  }
  return (await response.json()) as T;
}

/** Mutation request: CSRF header + caller-owned idempotency key (bracket
 * assignment — redaction hazard noted above). */
async function mutate<T>(url: string, key: string, body: unknown): Promise<T> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'x-csrf-token': readCsrfToken() ?? '',
  };
  headers['idempotency-key'] = key;
  return request<T>(url, { method: 'POST', headers, body: JSON.stringify(body) });
}

// --- Reads ----------------------------------------------------------------

export function listRuns(cardId: number): Promise<{ runs: RunRecord[] }> {
  return request(`/api/v1/runs?cardId=${String(cardId)}`, { method: 'GET' });
}

export function proceedRun(
  runId: number,
  releaseId: number,
  expectedRunVersion: number,
): Promise<{ ok: boolean; data: { run: RunRecord; duplicate: boolean }; duplicate: boolean }> {
  return mutate(
    `/api/v1/runs/${String(runId)}/proceed`,
    `proceed-${String(runId)}-${String(releaseId)}-${String(expectedRunVersion)}`,
    { releaseId, expectedRunVersion },
  );
}

/**
 * First worker step after Proceed: request approval for the next
 * unresolved command in the approved plan (POST worker/commands/
 * approval). The deterministic idempotency key binds the step to the
 * release that authorized it, so duplicate Proceed/refresh retries
 * replay the same ledger entry instead of invoking the worker twice.
 * Never called before Proceed — no worker progress before release.
 */
export async function requestWorkerStep(
  runId: number,
  releaseId: number,
): Promise<{ ok: boolean; duplicate: boolean }> {
  const approval = await mutate<{ ok: boolean; duplicate: boolean; requested?: boolean }>(
    `/api/v1/runs/${String(runId)}/worker/commands/approval`,
    `worker-step-${String(runId)}-${String(releaseId)}`,
    {},
  );
  // Command-free path: when no command approval is pending, the
  // eligible service-owned step is assembling the proposal from the
  // frozen approved plan (executing -> reviewing). Deterministic
  // release-bound key makes duplicate retries replay, not re-invoke.
  if (approval.requested === false) {
    // No fabricated analysisResult: the server owns the empty-patch
    // gate; an analysis-only run surfaces its error honestly.
    return mutate(
      `/api/v1/runs/${String(runId)}/worker/proposal`,
      `worker-proposal-${String(runId)}-${String(releaseId)}`,
      {},
    );
  }
  return approval;
}

/** Progression-aware resume via the server-owned resume-step endpoint.
 * Passes the server-issued stepId/expectedApprovalCount from
 * nextAction so a delayed retry is replayed, not advanced. */
export async function resumeWorkerStep(
  runId: number,
  releaseId: number,
  stepId?: string,
  expectedApprovalCount?: number,
): Promise<{ ok: boolean; duplicate: boolean }> {
  return mutate(
    `/api/v1/runs/${String(runId)}/worker/resume-step`,
    `worker-resume-${String(runId)}-${String(releaseId)}-${String(expectedApprovalCount ?? 0)}`,
    { releaseId, stepId, approvalCount: expectedApprovalCount },
  );
}

export interface ReviewSurface {
  runId: number;
  state: RunState;
  stateVersion: number;
  revisions: Array<{ revision: number; frozen: boolean; superseded: boolean; goal: string }>;
  latestProposal: {
    id: string;
    status: string;
    proposalDigest: string;
    analysisOnly: boolean;
    operations: Array<{
      relPath: string;
      baseIdentity: string | null;
      proposedIdentity: string | null;
    }>;
    checks: CycleCheckRecord[];
    reviews: Array<{
      id: number;
      outcome: string;
      verified: boolean;
      findings: string;
      limitations: string | null;
    }>;
    verifiedApproved: boolean;
    snapshotOperationId: string | null;
  } | null;
  proposals: Array<{
    id: string;
    status: string;
    proposalDigest: string;
    analysisResult: string | null;
    analysisOnly: boolean;
    operations: Array<{
      id: number;
      operationId: string;
      relPath: string;
      baseIdentity: string | null;
      proposedIdentity: string | null;
    }>;
    checks: CycleCheckRecord[];
    reviews: Array<{
      id: number;
      outcome: string;
      verified: boolean;
      findings: string;
      limitations: string | null;
    }>;
  }>;
  openQuestions: RunQuestionRecord[];
  cycle: { consumed: number; effectiveBudget: number; exhausted: boolean };
  reviewerAvailable: boolean;
  reviewerStatus: {
    state: 'available' | 'active' | 'scheduled_retry' | 'outage';
    attemptNumber: number | null;
    nextAttemptAt: number | null;
    failureCode: string | null;
    outageReason: string | null;
    priorFailures: Array<{
      invocationId: string;
      failureCode: string | null;
      terminalAt: string | null;
    }>;
    authorizedAlternatives: string[];
  };
  receipts: { decisions: RunDecisionRecord[]; checks: CycleCheckRecord[] };
  eligibleActions: string[];
  readLink: string;
}

export function getReviewSurface(
  runId: number,
  expectedStateVersion?: number,
): Promise<ReviewSurface> {
  const q =
    expectedStateVersion === undefined
      ? ''
      : `?expectedStateVersion=${String(expectedStateVersion)}`;
  return request(`/api/v1/runs/${String(runId)}/review${q}`, { method: 'GET' });
}

export interface ApplicationSupport {
  available: boolean;
  backendId: string | null;
  reason: string;
}

export function getApplicationSupport(): Promise<ApplicationSupport> {
  return request('/api/v1/runs/application-support', { method: 'GET' });
}

export interface OperationJournal {
  operationId: string;
  status: string;
  paths: { relPath: string; state: string }[];
  outcome: string;
  gitState: string | null;
}

export function getOperationJournal(operationId: string): Promise<OperationJournal> {
  return request(`/api/v1/operations/${encodeURIComponent(operationId)}/journal`, {
    method: 'GET',
  });
}

export function dispatchReview(key: string, runId: number): Promise<unknown> {
  return mutate(`/api/v1/runs/${String(runId)}/review`, key, {});
}

export function acceptAnalysis(
  key: string,
  runId: number,
  proposalDigest: string,
): Promise<{ run: RunRecord }> {
  return mutate(`/api/v1/runs/${String(runId)}/acceptance`, key, { proposalDigest });
}

export function getRun(runId: number): Promise<RunDetail> {
  return request(`/api/v1/runs/${String(runId)}`, { method: 'GET' });
}

/** The cycle-cap confirmation content for a run (F5-2; read-only). */
export function getCycleCap(runId: number): Promise<CycleCapOptions> {
  return request(`/api/v1/runs/${String(runId)}/cycle-cap`, { method: 'GET' });
}

/**
 * The bounded, revision-scoped fix-cycle diff (F5-2 review round 1
 * P2-3): the relevant diff the worker handoff delivers with the
 * findings. `available: false` + `reason` when no fix cycle is pending.
 */
export function getFixCycleDiff(runId: number): Promise<FixCycleDiff> {
  return request(`/api/v1/runs/${String(runId)}/fix-cycle/diff`, { method: 'GET' });
}

/** One bounded diff entry (server: workspace/fix-diff.ts). */
export interface FixDiffEntry {
  relPath: string;
  ordinal: number;
  baseAvailable: boolean;
  proposedAvailable: boolean;
  baseContent: string | null;
  proposedContent: string | null;
  diff: string | null;
  diffTruncated: boolean;
}

export interface FixCycleDiff {
  available: boolean;
  reason?: string;
  proposalId?: string;
  proposalDigest?: string;
  reviewId?: number;
  entries?: FixDiffEntry[];
  /**
   * The proposal-level work bound marker (server: routes/runs.ts): true
   * when the bound proposal had more operations than the delivery bound
   * (FIX_DIFF_MAX_OPERATIONS) and the entries are capped.
   */
  entriesTruncated?: boolean;
}

/** Apply one of the three cycle-cap options (F5-2; caller owns the key). */
export function applyCycleDecision(
  key: string,
  runId: number,
  input: CycleDecisionInput,
): Promise<CycleDecisionOutcome> {
  return mutate(`/api/v1/runs/${String(runId)}/cycle-decisions`, key, input);
}

// --- Mutations (caller owns the idempotency key) ----------------------------

export function createRun(
  key: string,
  input: { cardId: number; projectId: number; goal: string },
): Promise<{ run: RunRecord; duplicate: boolean }> {
  return mutate('/api/v1/runs', key, input);
}

export function planRun(
  key: string,
  runId: number,
  input: { expectedStateVersion: number; localOnly?: boolean },
): Promise<PlanOutcome> {
  return mutate(`/api/v1/runs/${String(runId)}/plan`, key, input);
}

export function decide(key: string, runId: number, input: DecisionInput): Promise<DecisionOutcome> {
  return mutate(`/api/v1/runs/${String(runId)}/decisions`, key, input);
}

export function askQuestion(
  key: string,
  runId: number,
  input: { planRevisionId: number; question: string; expectedStateVersion: number },
): Promise<{ question: RunQuestionRecord; run: RunRecord; duplicate: boolean }> {
  return mutate(`/api/v1/runs/${String(runId)}/questions`, key, input);
}

export function answerQuestion(
  key: string,
  runId: number,
  questionId: number,
  input: { answer: string; expectedStateVersion: number },
): Promise<{ question: RunQuestionRecord; run: RunRecord; duplicate: boolean }> {
  return mutate(`/api/v1/runs/${String(runId)}/questions/${String(questionId)}/answer`, key, input);
}

export function cancelRun(
  key: string,
  runId: number,
  input: { expectedStateVersion: number; reason?: string },
): Promise<{ run: RunRecord; duplicate: boolean }> {
  return mutate(`/api/v1/runs/${String(runId)}/cancel`, key, input);
}

export function resumeRun(
  key: string,
  runId: number,
  input: { expectedStateVersion: number },
): Promise<{ run: RunRecord; duplicate: boolean }> {
  return mutate(`/api/v1/runs/${String(runId)}/resume`, key, input);
}

// --- Command approval & execution (F4.6d) ---------------------------------

/** Containment availability for a command (server: gate.ts ContainmentStatus). */
export interface ContainmentStatus {
  mode: 'contained' | 'unrestricted';
  available: boolean;
  reason: string | null;
  capabilities: Array<{ id: string; status: string }>;
}

/** The resolved pre-approval command display (server: gate.ts). */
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
  /** M2 S1/S2 effective-access preview (requested/effective/verified).
   *  Absent on legacy displays — UI falls back to containment status. */
  effectiveAccess?: {
    status: 'ready' | 'paused' | 'refused';
    policy: { accessMode: string; approval: string; containment: string };
    requiresReview: boolean;
    reasons: string[];
    summary: { requested: string; effective: string; verifiedOnThisMachine: string };
  };
}

/**
 * The pending command-approval record (server: store.ts
 * CommandApprovalRecord, migration v12). The run detail exposes this
 * while the run awaits command approval; `display` is the snapshot the
 * operator approved — NOT a re-resolution — so what is shown is what was
 * resolved at request time.
 */
export interface CommandApprovalRecord {
  id: number;
  runId: number;
  commandId: string;
  status: 'pending' | 'granted' | 'denied' | 'superseded';
  display: ResolvedCommandDisplay;
  requestedAt: string;
  resolvedAt: string | null;
}

/** The command-request trigger response (server route: display + run + duplicate). */
export interface CommandApprovalRequest {
  display: ResolvedCommandDisplay;
  run: RunRecord;
  duplicate: boolean;
}

/** The governed process outcome (server: process.ts CommandProcessResult). */
export interface CommandProcessResult {
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  timedOut: boolean;
  killed: boolean;
  ownership: string;
}

/** Client-side operation summary (a subset of the server OperationRecord). */
export interface CommandOperation {
  id: string;
  kind: string;
  status: string;
}

/** The post-grant execution result (server: gate.ts CommandExecutionResult). */
export interface CommandExecutionResult {
  operation: CommandOperation;
  process: CommandProcessResult;
  containment: 'contained' | 'unrestricted';
  authorization: { decisionId: string; effectivePolicy: string };
  duplicate: boolean;
}

/**
 * Request command approval: resolves the pre-approval display + moves the
 * executing run to awaiting_command_approval (server: F4.6a orchestration).
 */
export function requestCommandApproval(
  key: string,
  runId: number,
  commandId: string,
  input: { expectedStateVersion: number },
): Promise<CommandApprovalRequest> {
  return mutate(`/api/v1/runs/${String(runId)}/commands/${commandId}/approval`, key, input);
}

/**
 * Execute an approved command through the gate (server: F4.6d route).
 * Contained mode fails closed without a verified containment adapter; the
 * unrestricted path requires an explicit opt-in + risk acknowledgment.
 */
export function executeCommand(
  key: string,
  runId: number,
  commandId: string,
  input: { unrestricted?: boolean; riskAcknowledgment?: string },
): Promise<CommandExecutionResult> {
  return mutate(`/api/v1/runs/${String(runId)}/commands/${commandId}/execute`, key, input);
}
