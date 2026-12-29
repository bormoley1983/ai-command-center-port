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
import type { AppDatabase } from '../db/database.js';
import {
  applyOperation,
  getApplyBackend,
  rollbackOperation,
  type ApplyBackend,
  type ApplyOperationDeps,
} from '../workspace/apply.js';
import {
  getOperation,
  listOperationPaths,
  type OperationPathRecord,
} from '../workspace/operations.js';
import { applyBackendUnavailableError, invalidOperationError } from '../workspace/errors.js';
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
    return applyOperation(app, operationId, { ...deps, backend });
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
  return rollbackOperation(app, operationId, { ...deps, backend });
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
}

export function applicationOutcome(input: ApplicationOutcomeInput): ApplicationOutcome {
  if (input.rejected === true) {
    return 'Rejected';
  }
  if (!input.supportAvailable) {
    return 'No write support';
  }
  if (
    input.operationStatus === 'recovery_required' ||
    input.journalStates.some((s) => s === 'uncertain' || s === 'recovery_required')
  ) {
    return 'Recovery needed';
  }
  if (
    input.operationStatus === 'completed' &&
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
