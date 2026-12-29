/**
 * P06 D1d — verified single-worker application service.
 *
 * Single entry point that binds the existing F6-1 intent writer and F6-2
 * guarded engine to the ADR 0014 enablement gate:
 * - `assessApplicationSupport` consults ONLY the production backend
 *   registry (`getApplyBackend()`). A capability probe — stale or fresh,
 *   positive or not — is never consulted and never authorizes anything;
 *   it is accepted only so callers can prove it is ignored.
 * - `requestApplicationIntent` refuses BEFORE `applyIntent` (so no
 *   decision, intent or journal row is created) when no backend is
 *   supported. `applyIntent` itself re-validates reviewer invocation,
 *   digest, user identity (route actor), plan, grants, workspace
 *   identity, ownership/reservation, expected originals (preflight)
 *   and proposal bytes inside one transaction.
 * - `executeApplication` re-checks support at the mutation boundary
 *   (delegating to `applyOperation`, which re-checks preconditions and
 *   identity at each syscall boundary) and enforces one writer per
 *   operation with an in-process lock on top of the engine's durable
 *   status checks.
 * - `recoverApplication` reconciles (classify) before any rollback and
 *   rolls back only via `rollbackOperation`, which restores only paths
 *   still proven to contain owned postimages and holds ambiguous paths.
 * - `applicationOutcome` maps evidence to the five presentation
 *   outcomes; Git state is passed through separately and is never
 *   inferred from proposal verification.
 *
 * Injected `backend` deps are a test-only seam (fixture backends), never
 * used by production routes.
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AppDatabase } from '../db/database.js';
import {
  applyOperation,
  getApplyBackend,
  rollbackOperation,
  type ApplyBackend,
  type ApplyOperationDeps,
} from '../workspace/apply.js';
import {
  checkpointOperationPath,
  getOperation,
  holdCompletedOperationForRecovery,
  listOperationPaths,
  listOperationPlans,
  markOperationRecoveryRequired,
  type OperationPathRecord,
} from '../workspace/operations.js';
import {
  applyBackendUnavailableError,
  invalidOperationError,
  recoveryRequiredError,
} from '../workspace/errors.js';
import { getProject } from '../workspace/registration.js';
import { getRun } from './store.js';
import { listProposalOperations, listProposals } from '../proposals/store.js';
import { getReservation } from '../workspace/reservations.js';
import { canonicalizePath } from '../workspace/identity.js';
import {
  applyIntent,
  type ApplyIntentDeps,
  type ApplyIntentInput,
  type ApplyIntentResult,
} from './apply-intent.js';

export interface ApplicationSupport {
  available: boolean;
  backendId: string | null;
  reason: string;
}

export interface ApplicationDeps extends ApplyIntentDeps {
  backend?: ApplyBackend;
  /** Ignored by design: probes never authorize application. */
  probeSupported?: boolean;
}

const UNAVAILABLE_REASON =
  'no identity-preserving mutation backend has been demonstrated on this runtime (ADR 0014); production writes are disabled';

export function assessApplicationSupport(
  deps: Pick<ApplicationDeps, 'backend'> = {},
): ApplicationSupport {
  const backend = deps.backend ?? getApplyBackend();
  if (backend === null) {
    return { available: false, backendId: null, reason: UNAVAILABLE_REASON };
  }
  return { available: true, backendId: backend.id, reason: `backend ${backend.id} is supported` };
}

function requireSupported(deps: Pick<ApplicationDeps, 'backend'>): ApplyBackend {
  const backend = deps.backend ?? getApplyBackend();
  if (backend === null) {
    throw applyBackendUnavailableError(UNAVAILABLE_REASON);
  }
  return backend;
}

export function requestApplicationIntent(
  app: AppDatabase,
  input: ApplyIntentInput,
  deps: ApplicationDeps,
): ApplyIntentResult {
  requireSupported(deps); // before consent creates any durable intent
  return applyIntent(app, input, deps);
}

/**
 * Re-check at the mutation boundary that the consent which created the
 * intent is still valid: run and project exist, decision and reviewed
 * digest are journaled, the reviewed proposal digest still matches a
 * proposal for this run, a plan exists, and the ownership reservation is
 * still held. Any change invalidates execution (zero writes).
 */
export function verifyExecutionAuthorization(app: AppDatabase, operationId: string): void {
  const operation = getOperation(app, operationId);
  if (operation.kind !== 'file_apply') {
    throw invalidOperationError(
      `operation ${operationId} kind ${operation.kind} is not file_apply`,
    );
  }
  if (operation.decisionId === null || operation.proposalDigest === null) {
    throw invalidOperationError(
      `operation ${operationId} lacks a consent decision or reviewed proposal digest`,
    );
  }
  if (
    getRun(app, operation.runId) === undefined ||
    getProject(app, operation.projectId) === undefined
  ) {
    throw invalidOperationError(`operation ${operationId} is not bound to an existing run/project`);
  }
  if (listOperationPlans(app, operationId).length === 0) {
    throw invalidOperationError(`operation ${operationId} has no recorded apply plan`);
  }
  // The intent's recorded bindings must match the live records exactly:
  // the same reservation id (still held), the same plan revision, the
  // same accepted proposal (current review), and the same decision.
  // Any historical match for the run/project is insufficient.
  if (operation.reservationId === null || operation.planRevisionId === null) {
    throw invalidOperationError(
      `operation ${operationId} lacks reservation or plan-revision binding`,
    );
  }
  let identity: Record<string, unknown> = {};
  try {
    identity =
      operation.authorizedInputIdentity === null
        ? {}
        : (JSON.parse(operation.authorizedInputIdentity) as Record<string, unknown>);
  } catch {
    identity = {};
  }
  if (
    identity.reservationId !== operation.reservationId ||
    identity.planRevisionId !== operation.planRevisionId ||
    identity.decisionId !== operation.decisionId ||
    typeof identity.policyDigest !== 'string' ||
    identity.policyDigest.length === 0 ||
    identity.verifiedReviewId === null ||
    identity.verifiedReviewId === undefined
  ) {
    throw invalidOperationError(
      `operation ${operationId} authorized-input identity does not match its recorded bindings`,
    );
  }
  let reservation;
  try {
    reservation = getReservation(app, operation.reservationId);
  } catch {
    throw invalidOperationError(
      `operation ${operationId} recorded reservation ${operation.reservationId} is missing`,
    );
  }
  if (
    reservation.state !== 'held' ||
    reservation.runId !== operation.runId ||
    reservation.projectId !== operation.projectId
  ) {
    throw invalidOperationError(
      `operation ${operationId} recorded reservation is not held for this run/project`,
    );
  }
  const proposal = listProposals(app, { runId: operation.runId }).find(
    (candidate) =>
      candidate.proposalDigest === operation.proposalDigest &&
      candidate.planRevisionId === operation.planRevisionId,
  );
  if (
    proposal === undefined ||
    proposal.status !== 'accepted' ||
    proposal.projectId !== operation.projectId ||
    identity.proposalId !== proposal.id
  ) {
    throw invalidOperationError(
      `operation ${operationId} digest no longer matches the accepted reviewed proposal for this plan revision`,
    );
  }
}

function liveDigest(rootDir: string, relPath: string): string | null {
  const abs = join(rootDir, relPath);
  try {
    if (!lstatSync(abs).isFile()) {
      return null;
    }
    return createHash('sha256').update(readFileSync(abs)).digest('hex');
  } catch {
    return null;
  }
}

/**
 * Reconcile live evidence before retry or rollback: a path journaled
 * `pending` whose live bytes already equal the expected postimage was
 * written but never checkpointed (crash window). Hold it ambiguous and
 * refuse, rather than retrying over it or rolling back blind.
 */
function reconcileUncheckpointedPostimages(app: AppDatabase, operationId: string): void {
  const operation = getOperation(app, operationId);
  const rootDir = canonicalizePath(getProject(app, operation.projectId)!.rootPath);
  for (const plan of listOperationPlans(app, operationId)) {
    if (plan.state !== 'pending' || plan.expectedPostimageDigest === null) {
      continue;
    }
    if (liveDigest(rootDir, plan.relPath) === plan.expectedPostimageDigest) {
      if (operation.status === 'started') {
        checkpointOperationPath(app, operationId, plan.relPath, { state: 'uncertain' });
        markOperationRecoveryRequired(app, operationId, { reason: 'uncheckpointed postimage' });
      }
      throw recoveryRequiredError(
        operationId,
        `operation ${operationId} path ${plan.relPath} already contains the postimage but is uncheckpointed; recovery required`,
      );
    }
  }
}

/** Final aggregate verification: exact postimages and required absences. */
function verifyFinalPostimages(app: AppDatabase, operationId: string): void {
  const operation = getOperation(app, operationId);
  const rootDir = canonicalizePath(getProject(app, operation.projectId)!.rootPath);
  for (const plan of listOperationPlans(app, operationId)) {
    if (plan.operationType === 'delete' && !existsSync(join(rootDir, plan.relPath))) {
      continue; // required absence verified
    }
    if (plan.sourceRelPath !== null && existsSync(join(rootDir, plan.sourceRelPath))) {
      throw recoveryRequiredError(
        operationId,
        `operation ${operationId} move source ${plan.sourceRelPath} still present after apply`,
      );
    }
    if (
      plan.expectedPostimageDigest === null ||
      liveDigest(rootDir, plan.relPath) !== plan.expectedPostimageDigest
    ) {
      if (operation.status === 'started') {
        markOperationRecoveryRequired(app, operationId, {
          reason: 'postimage mismatch after apply',
        });
      } else if (operation.status === 'completed') {
        checkpointOperationPath(app, operationId, plan.relPath, { state: 'uncertain' });
        holdCompletedOperationForRecovery(app, operationId);
      }
      throw recoveryRequiredError(
        operationId,
        `operation ${operationId} path ${plan.relPath} postimage does not verify after apply`,
      );
    }
  }
}

const activeWriters = new Set<string>();

export function executeApplication(
  app: AppDatabase,
  operationId: string,
  deps: ApplyOperationDeps & Pick<ApplicationDeps, 'backend'> = {},
): ReturnType<typeof applyOperation> {
  const backend = requireSupported(deps);
  if (activeWriters.has(operationId)) {
    throw invalidOperationError(`operation ${operationId} already has an active writer`);
  }
  activeWriters.add(operationId);
  try {
    verifyExecutionAuthorization(app, operationId);
    reconcileUncheckpointedPostimages(app, operationId);
    const result = applyOperation(app, operationId, { ...deps, backend });
    verifyFinalPostimages(app, operationId);
    return result;
  } finally {
    activeWriters.delete(operationId);
  }
}

export function recoverApplication(
  app: AppDatabase,
  operationId: string,
  deps: ApplyOperationDeps & Pick<ApplicationDeps, 'backend'> = {},
): ReturnType<typeof rollbackOperation> {
  const backend = requireSupported(deps);
  // Reconcile-before-retry: only started/recovery_required operations
  // reach rollbackOperation, which re-proves each postimage before
  // restoring it; ambiguous paths are held (uncertain), never clobbered.
  const operation = getOperation(app, operationId);
  if (operation.status !== 'started' && operation.status !== 'recovery_required') {
    throw invalidOperationError(
      `operation ${operationId} is ${operation.status}; recovery requires started or recovery_required`,
    );
  }
  if (activeWriters.has(operationId)) {
    throw invalidOperationError(`operation ${operationId} already has an active writer`);
  }
  activeWriters.add(operationId);
  try {
    // Reconcile before any restore: a pending path whose live evidence
    // matches the expected effect (postimage bytes, or required absence
    // for a delete) may have been written/deleted by anyone after the
    // preimage was staged. Matching bytes alone are not ownership
    // proof, so hold it uncertain and never restore over it. Only
    // paths the engine checkpointed completed carry witnessed identity.
    const rootDir = canonicalizePath(getProject(app, operation.projectId)!.rootPath);
    for (const plan of listOperationPlans(app, operationId)) {
      if (plan.state !== 'pending') {
        continue;
      }
      const matchesEffect =
        plan.operationType === 'delete'
          ? !existsSync(join(rootDir, plan.relPath))
          : plan.expectedPostimageDigest !== null &&
            liveDigest(rootDir, plan.relPath) === plan.expectedPostimageDigest;
      if (matchesEffect) {
        checkpointOperationPath(app, operationId, plan.relPath, { state: 'uncertain' });
      }
    }
    return rollbackOperation(app, operationId, { ...deps, backend });
  } finally {
    activeWriters.delete(operationId);
  }
}

export interface JournalPathSummary {
  relPath: string;
  state: OperationPathRecord['state'];
}

export function journalSummary(app: AppDatabase, operationId: string): JournalPathSummary[] {
  return listOperationPaths(app, operationId).map((p) => ({ relPath: p.relPath, state: p.state }));
}

export type ApplicationOutcome =
  'Analysis accepted' | 'Changes verified' | 'Rejected' | 'No write support' | 'Recovery needed';

export interface ApplicationOutcomeInput {
  supportAvailable: boolean;
  operationStatus: string | null;
  journalStates: readonly string[];
  rejected?: boolean;
  analysisAccepted?: boolean;
  /** When known, the journal must contain exactly this many paths. */
  expectedPathCount?: number;
}

export function applicationOutcome(input: ApplicationOutcomeInput): ApplicationOutcome {
  if (input.rejected === true) {
    return 'Rejected';
  }
  // Unresolved evidence outranks every other presentation, including a
  // now-unsupported runtime: recovery must stay visible.
  if (
    input.operationStatus === 'recovery_required' ||
    input.journalStates.some(
      (s) => s === 'uncertain' || s === 'recovery_required' || s === 'pending',
    )
  ) {
    return 'Recovery needed';
  }
  if (!input.supportAvailable) {
    return 'No write support';
  }
  if (
    input.operationStatus === 'completed' &&
    input.journalStates.length > 0 &&
    (input.expectedPathCount === undefined ||
      input.journalStates.length === input.expectedPathCount) &&
    input.journalStates.every((s) => s === 'completed' || s === 'unchanged')
  ) {
    return 'Changes verified';
  }
  if (input.analysisAccepted === true) {
    return 'Analysis accepted';
  }
  return 'Recovery needed';
}

/** Git state is reported separately from proposal verification. */
export function presentOutcome(
  outcome: ApplicationOutcome,
  gitState: string | null,
): { outcome: ApplicationOutcome; gitState: string | null } {
  return { outcome, gitState };
}

/** Production caller surface: durable journal evidence + outcome, Git state separate. */
export function getOperationJournal(
  app: AppDatabase,
  operationId: string,
): {
  operationId: string;
  status: string;
  paths: JournalPathSummary[];
  outcome: ApplicationOutcome;
  gitState: string | null;
} {
  const operation = getOperation(app, operationId);
  const plans = listOperationPlans(app, operationId);
  const paths = plans.map((p) => ({
    relPath: p.relPath,
    state: p.state,
  }));
  // Expected membership comes from the independently recorded accepted
  // proposal, not from the journal rows being evaluated: a journal
  // missing a path must fail membership, not pass vacuously.
  let expectedPathCount: number | undefined = plans.length || undefined;
  const proposal = operation.proposalDigest
    ? listProposals(app, { runId: operation.runId }).find(
        (candidate) => candidate.proposalDigest === operation.proposalDigest,
      )
    : undefined;
  if (proposal !== undefined) {
    expectedPathCount = listProposalOperations(app, proposal.id).length;
  }
  const outcome = applicationOutcome({
    supportAvailable: getApplyBackend() !== null,
    operationStatus: operation.status,
    journalStates: paths.map((p) => p.state),
    expectedPathCount,
  });
  return {
    operationId,
    status: operation.status,
    paths,
    outcome,
    gitState: gitStateForProject(app, operation.projectId),
  };
}

/** Original Git evidence, reported separately from verification. */
function gitStateForProject(app: AppDatabase, projectId: number): string | null {
  const project = getProject(app, projectId);
  if (project === undefined) {
    return null;
  }
  try {
    const out = execFileSync(
      'git',
      ['-C', canonicalizePath(project.rootPath), 'status', '--porcelain', '--short'],
      { encoding: 'utf8' },
    );
    return out.trim() === '' ? 'clean' : 'dirty';
  } catch {
    return null;
  }
}
