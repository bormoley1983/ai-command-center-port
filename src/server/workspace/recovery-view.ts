/**
 * F6-5 — read-only recovery view.
 *
 * Derives the authenticated recovery surface (plan F6-5) from durable
 * state only: in-flight operations and operations already classified by
 * startup reconciliation, with per-path recorded states, plus held
 * reservations and pending approvals. It never mutates files, statuses,
 * reconciliation results or holds, and never exposes raw owner
 * evidence. Unresolved evidence stays visible; no force-success or
 * overwrite action is offered here.
 */
import type { AppDatabase } from '../db/database.js';

export interface RecoveryPathRecord {
  relPath: string;
  recordedState: string;
}

export interface RecoveryOperationRecord {
  operationId: string;
  kind: string;
  runId: number;
  projectId: number;
  status: string;
  reconciliationStatus: string | null;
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

interface PathRow {
  rel_path: string;
  state: string;
}

export function buildRecoveryView(
  app: AppDatabase,
  options: { projectId?: number; now?: () => Date } = {},
): RecoveryView {
  const projectId = options.projectId;
  const rows = app
    .statement<OperationRow>(
      `SELECT id, kind, run_id, project_id, status, reconciliation_status
         FROM operations
        WHERE (status IN ('intent', 'started', 'recovery_required')
               OR reconciliation_status IS NOT NULL)
          ${projectId === undefined ? '' : 'AND project_id = ?'}
        ORDER BY rowid`,
    )
    .all(...(projectId === undefined ? [] : [projectId]));

  const operations: RecoveryOperationRecord[] = rows.map((row) => ({
    operationId: row.id,
    kind: row.kind,
    runId: row.run_id,
    projectId: row.project_id,
    status: row.status,
    reconciliationStatus: row.reconciliation_status,
    paths: app
      .statement<PathRow>(
        'SELECT rel_path, state FROM operation_paths WHERE operation_id = ? ORDER BY id',
      )
      .all(row.id)
      .map((path) => ({ relPath: path.rel_path, recordedState: path.state })),
  }));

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
    operations,
    heldReservations,
    pendingApprovals,
    generatedAt: (options.now?.() ?? new Date()).toISOString(),
  };
}
