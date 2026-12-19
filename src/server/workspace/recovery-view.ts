/**
 * F6-5 — read-only recovery view.
 *
 * Derives the authenticated recovery surface (plan F6-5) from durable
 * state plus a live, read-only re-derivation of the same classifications
 * startup reconciliation recorded: per-path confirmed-preimage /
 * confirmed-postimage / uncertain, the operation classification, the
 * sanitized child-process ownership verdict, the pause/resume
 * disposition and the safe next steps. It never mutates files, statuses,
 * reconciliation results or holds, and never exposes raw owner
 * evidence. In-flight operations AND failed/reconciled operations with
 * unresolved evidence (the `hasUnresolvedEvidence` predicate, matching
 * conflicts.ts) are surfaced, so a terminal status never hides open
 * evidence. Unresolved evidence stays visible; no force-success or
 * overwrite action is offered here.
 */
import type { AppDatabase } from '../db/database.js';
import { blocksConflictingWork, hasUnresolvedEvidence } from './conflicts.js';
import { listOperationPlans, type OperationPathState, type OperationStatus } from './operations.js';
import { getProject } from './registration.js';
import {
  classifyOperation,
  classifyPath,
  classifyProcessOwnership,
  PAUSING_CLASSIFICATIONS,
  readLiveIdentity,
  safeNextStepsFor,
  type OperationClassification,
  type PathClassification,
  type ProcessOwnershipClassification,
} from './reconciliation.js';

export interface RecoveryPathRecord {
  relPath: string;
  recordedState: OperationPathState;
  classification: PathClassification;
  evidence: string;
}

export type RecoveryDisposition = 'paused' | 'resumable' | 'applied-verify';

export interface RecoveryOperationRecord {
  operationId: string;
  kind: string;
  runId: number;
  projectId: number;
  status: string;
  reconciliationStatus: string | null;
  classification: OperationClassification;
  disposition: RecoveryDisposition;
  processOwnership: ProcessOwnershipClassification;
  safeNextSteps: string[];
  blocksConflictingWork: boolean;
  hasUnresolvedEvidence: boolean;
  paths: RecoveryPathRecord[];
}

export interface RecoveryView {
  operations: RecoveryOperationRecord[];
  heldReservations: number;
  pendingApprovals: number;
  generatedAt: string;
}

interface OperationRow {
  id: string;
  kind: string;
  run_id: number;
  project_id: number;
  status: string;
  reconciliation_status: string | null;
}

function describeOperation(app: AppDatabase, row: OperationRow): RecoveryOperationRecord {
  const rootPath = getProject(app, row.project_id)?.rootPath;
  const reconciliations = listOperationPlans(app, row.id).map((plan) => {
    let current;
    try {
      if (rootPath === undefined) {
        throw new Error(`project root unresolved for project ${row.project_id}`);
      }
      current = readLiveIdentity(rootPath, plan.relPath);
    } catch {
      // Any read failure (oversized, I/O) is conservative uncertainty.
      return {
        relPath: plan.relPath,
        recordedState: plan.state,
        classification: 'uncertain' as const,
        evidence: 'identity read failed; state unverifiable',
      };
    }
    const { classification, evidence } = classifyPath(plan, current);
    return { relPath: plan.relPath, recordedState: plan.state, classification, evidence };
  });
  const paths: RecoveryPathRecord[] = reconciliations;

  const classification = classifyOperation(row.status as OperationStatus, paths);
  const ownership = classifyProcessOwnership(app, row.id);
  const childCapable = row.kind !== 'file_apply';
  const pausing =
    PAUSING_CLASSIFICATIONS.includes(classification) ||
    ownership === 'live-unowned-reused-pid' ||
    (childCapable && ownership === 'unknown');
  // Disposition derives from LIFECYCLE, not file evidence alone: only
  // an in-flight operation may be resumable. A terminal operation
  // (failed / reconciled / completed) is never a replay candidate,
  // even when its live paths happen to verify as preimage — and a row
  // carrying unresolved evidence is never presented as resumable.
  const inFlight = ['intent', 'started', 'recovery_required'].includes(row.status);
  // Durable unresolved evidence constrains disposition independently
  // of live file evidence: e.g. a recovery_required operation is
  // unresolved by definition, even when every live path matches its
  // recorded preimage.
  const unresolved = hasUnresolvedEvidence(app, row.id);
  const disposition: RecoveryDisposition = !inFlight
    ? classification === 'postimage-verified'
      ? 'applied-verify'
      : 'paused'
    : pausing || unresolved
      ? 'paused'
      : classification === 'postimage-verified'
        ? 'applied-verify'
        : 'resumable';
  return {
    operationId: row.id,
    kind: row.kind,
    runId: row.run_id,
    projectId: row.project_id,
    status: row.status,
    reconciliationStatus: row.reconciliation_status,
    classification,
    disposition,
    processOwnership: ownership,
    safeNextSteps: safeNextStepsFor(
      classification,
      ownership,
      disposition === 'paused',
      !inFlight,
      unresolved,
    ),
    blocksConflictingWork: blocksConflictingWork(app, row.id),
    hasUnresolvedEvidence: unresolved,
    paths,
  };
}

export function buildRecoveryView(
  app: AppDatabase,
  options: { projectId?: number; now?: () => Date } = {},
): RecoveryView {
  const projectId = options.projectId;
  const candidates = app
    .statement<OperationRow>(
      `SELECT id, kind, run_id, project_id, status, reconciliation_status
         FROM operations
        WHERE status IN ('intent', 'started', 'recovery_required', 'failed', 'reconciled', 'completed')
          ${projectId === undefined ? '' : 'AND project_id = ?'}
        ORDER BY rowid`,
    )
    .all(...(projectId === undefined ? [] : [projectId]));

  // Keep in-flight and already-classified operations, plus failed /
  // reconciled operations whose path evidence is still unresolved —
  // a terminal status must never hide open evidence.
  const rows = candidates.filter(
    (row) =>
      row.status === 'intent' ||
      row.status === 'started' ||
      row.status === 'recovery_required' ||
      row.reconciliation_status !== null ||
      hasUnresolvedEvidence(app, row.id),
  );

  const heldReservations = Number(
    app
      .statement<{ count: number }>(
        `SELECT COUNT(*) AS count FROM reservations WHERE state = 'held'
          ${projectId === undefined ? '' : 'AND project_id = ?'}`,
      )
      .get(...(projectId === undefined ? [] : [projectId]))!.count,
  );

  const pendingApprovals = Number(
    app
      .statement<{ count: number }>(
        `SELECT COUNT(*) AS count FROM command_approvals ca JOIN runs r ON r.id = ca.run_id
          WHERE ca.status = 'pending'
          ${projectId === undefined ? '' : 'AND r.project_id = ?'}`,
      )
      .get(...(projectId === undefined ? [] : [projectId]))!.count,
  );

  return {
    operations: rows.map((row) => describeOperation(app, row)),
    heldReservations,
    pendingApprovals,
    generatedAt: (options.now?.() ?? new Date()).toISOString(),
  };
}
