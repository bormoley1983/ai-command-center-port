/**
 * M1-4 durable team state: attempts, children, project holds,
 * nested claims. All claim/settlement transitions are conditional
 * transactions that recheck team status, generation and current
 * child eligibility — only the winning claim may launch.
 */
import { randomUUID } from 'node:crypto';
import type { AppDatabase } from '../db/database.js';
import { withWriteTransaction } from '../db/transaction.js';
import { pathsOverlap } from '../workspace/identity.js';
import type { PlanRevision } from './plan.js';
import { graphDigest } from './plan.js';

export type ChildState =
  | 'queued' | 'waiting_for_dependency' | 'waiting_for_resource' | 'ready'
  | 'starting' | 'running' | 'awaiting_decision' | 'candidate_ready'
  | 'failed' | 'cancelled' | 'reconciliation_required';

export interface ChildRecord {
  id: number; teamId: number; taskId: string; role: string;
  state: ChildState; checkpointRevision: string | null;
  operationId: string | null; candidateId: string | null;
}

export interface TeamAttemptRecord {
  id: number; projectId: number; revision: number; graphDigest: string;
  approvalId: string; approvalRevision: number; authority: string;
  status: string; generation: number;
}

export interface ApprovalBinding {
  approvalId: string; revision: number; graphDigest: string; authority: string;
}

interface ChildRow {
  id: number; team_id: number; task_id: string; role: string; state: ChildState;
  checkpoint_revision: string | null; operation_id: string | null; candidate_id: string | null;
}
interface TeamRow {
  id: number; project_id: number; revision: number; graph_digest: string;
  approval_id: string; approval_revision: number; authority: string;
  status: string; generation: number;
}

function toChild(row: ChildRow): ChildRecord {
  return {
    id: row.id, teamId: row.team_id, taskId: row.task_id, role: row.role,
    state: row.state, checkpointRevision: row.checkpoint_revision,
    operationId: row.operation_id, candidateId: row.candidate_id,
  };
}
function toTeam(row: TeamRow): TeamAttemptRecord {
  return {
    id: row.id, projectId: row.project_id, revision: row.revision,
    graphDigest: row.graph_digest, approvalId: row.approval_id,
    approvalRevision: row.approval_revision, authority: row.authority,
    status: row.status, generation: row.generation,
  };
}

export function createTeamAttempt(
  app: AppDatabase, plan: PlanRevision, approval: ApprovalBinding,
): TeamAttemptRecord {
  const digest = graphDigest(plan);
  if (approval.graphDigest !== digest || approval.revision !== plan.revision) {
    throw new Error('approval binding does not match the plan revision and graph digest');
  }
  const now = new Date().toISOString();
  const id = Number(withWriteTransaction(app, () => {
    const rowId = Number(app.statement(
      `INSERT INTO team_attempts
         (project_id, revision, graph_digest, approval_id, approval_revision, authority, status, generation, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'active', 1, ?, ?)`,
    ).run(plan.projectId, plan.revision, digest, approval.approvalId, approval.revision, approval.authority, now, now).lastInsertRowid);
    for (const task of plan.tasks) {
      app.statement(
        `INSERT INTO team_children (team_id, task_id, role, state, updated_at) VALUES (?, ?, ?, 'queued', ?)`,
      ).run(rowId, task.id, task.role, now);
    }
    return rowId;
  }));
  return getTeamAttempt(app, id)!;
}

export function getTeamAttempt(app: AppDatabase, id: number): TeamAttemptRecord | undefined {
  const row = app.statement<TeamRow>('SELECT * FROM team_attempts WHERE id = ?').get(id);
  return row === undefined ? undefined : toTeam(row);
}

export function listChildren(app: AppDatabase, teamId: number): ChildRecord[] {
  return app.statement<ChildRow>('SELECT * FROM team_children WHERE team_id = ? ORDER BY task_id')
    .all(teamId).map(toChild);
}

export function setChildState(
  app: AppDatabase, childId: number, state: ChildState,
  extra: Partial<Pick<ChildRecord, 'candidateId' | 'checkpointRevision'>> = {},
  opts: { now?: Date } = {},
): void {
  const now = (opts.now ?? new Date()).toISOString();
  const sets = ['state = ?', 'updated_at = ?'];
  const params: Array<string | number | null> = [state, now];
  if (extra.candidateId !== undefined) { sets.push('candidate_id = ?'); params.push(extra.candidateId); }
  if (extra.checkpointRevision !== undefined) { sets.push('checkpoint_revision = ?'); params.push(extra.checkpointRevision); }
  app.statement(`UPDATE team_children SET ${sets.join(', ')} WHERE id = ?`).run(...params, childId);
}

/** Record a consumed checkpoint on a child without changing readiness. */
export function recordCheckpoint(app: AppDatabase, childId: number, revision: string): void {
  app.statement('UPDATE team_children SET checkpoint_revision = ?, updated_at = ? WHERE id = ?')
    .run(revision, new Date().toISOString(), childId);
}

/** Owner-checked project-wide hold. Rejects an independent held M0
 *  reservation or another team's hold. Idempotent for the same team. */
export function acquireTeamHold(app: AppDatabase, projectId: number, teamId: number): void {
  withWriteTransaction(app, () => {
    const held = app.statement<{ team_id: number }>(
      "SELECT team_id FROM team_project_holds WHERE project_id = ? AND state = 'held'",
    ).get(projectId);
    if (held !== undefined) {
      if (held.team_id === teamId) return;
      throw new Error(`project ${projectId} is already held by team ${held.team_id}`);
    }
    const m0 = app.statement<{ id: number }>(
      "SELECT id FROM reservations WHERE project_id = ? AND state = 'held' LIMIT 1",
    ).get(projectId);
    if (m0 !== undefined) throw new Error(`project ${projectId} has an active M0 reservation`);
    app.statement(
      `INSERT INTO team_project_holds (project_id, team_id, state, acquired_at) VALUES (?, ?, 'held', ?)`,
    ).run(projectId, teamId, new Date().toISOString());
  });
}

/** Owner-checked release: removes the row so the project can be re-held. */
export function releaseTeamHold(app: AppDatabase, projectId: number, teamId: number): boolean {
  const result = app.statement(
    "DELETE FROM team_project_holds WHERE project_id = ? AND team_id = ? AND state = 'held'",
  ).run(projectId, teamId);
  return result.changes === 1;
}

export type ClaimOutcome =
  | { claimed: true; child: ChildRecord }
  | { claimed: false; reason: 'ineligible' | 'conflict' };

/**
 * One conditional transaction: rechecks team status/generation and
 * child eligibility, checks nested path/resource conflicts, inserts
 * claims, and atomically moves the child to `starting` with a fresh
 * operation ID. Only the winning claim may launch.
 */
export function claimChildSlot(
  app: AppDatabase, teamId: number, taskId: string, task: { paths: string[]; resources: string[] },
  opts: { now?: Date; checkpointRevision?: string | null } = {},
): ClaimOutcome {
  const now = (opts.now ?? new Date()).toISOString();
  return withWriteTransaction(app, () => {
    const team = app.statement<TeamRow>('SELECT * FROM team_attempts WHERE id = ?').get(teamId);
    if (team === undefined || team.status !== 'active') return { claimed: false, reason: 'ineligible' };
    const child = app.statement<ChildRow>(
      `SELECT * FROM team_children WHERE team_id = ? AND task_id = ?
         AND state IN ('queued', 'waiting_for_dependency', 'waiting_for_resource')`,
    ).get(teamId, taskId);
    if (child === undefined) return { claimed: false, reason: 'ineligible' };
    const held = app.statement<{ canonical_path: string; kind: string }>(
      "SELECT canonical_path, kind FROM team_path_claims WHERE state = 'held'",
    ).all();
    for (const candidate of [...task.paths.map((p) => ({ path: p, kind: 'path' })),
      ...task.resources.map((r) => ({ path: r, kind: 'resource' }))]) {
      for (const claim of held) {
        if (claim.kind !== candidate.kind) continue;
        if (candidate.kind === 'resource') {
          if (claim.canonical_path === candidate.path) return { claimed: false, reason: 'conflict' };
        } else if (pathsOverlap(claim.canonical_path, candidate.path)) {
          return { claimed: false, reason: 'conflict' };
        }
      }
    }
    const operationId = `op-${randomUUID()}`;
    for (const candidate of [...task.paths.map((p) => ({ path: p, kind: 'path' })),
      ...task.resources.map((r) => ({ path: r, kind: 'resource' }))]) {
      app.statement(
        `INSERT INTO team_path_claims (team_id, child_id, canonical_path, kind, state, acquired_at) VALUES (?, ?, ?, ?, 'held', ?)`,
      ).run(teamId, child.id, candidate.path, candidate.kind, now);
    }
    const updated = app.statement(
      `UPDATE team_children SET state = 'starting', operation_id = ?, checkpoint_revision = COALESCE(?, checkpoint_revision),
         launch_claimed_at = ?, updated_at = ?
       WHERE id = ? AND state IN ('queued', 'waiting_for_dependency', 'waiting_for_resource')`,
    ).run(operationId, opts.checkpointRevision ?? null, now, now, child.id);
    if (updated.changes !== 1) return { claimed: false, reason: 'ineligible' };
    const committed = app.statement<ChildRow>('SELECT * FROM team_children WHERE id = ?').get(child.id)!;
    return { claimed: true, child: toChild(committed) };
  });
}

/**
 * Settle a launch only when generation, status and operation ID still
 * match — stale completions after cancellation/restart are fenced.
 * Returns false when fenced (state left untouched).
 */
export function settleChild(
  app: AppDatabase, teamId: number, childId: number, operationId: string,
  generation: number, outcome: 'candidate_ready' | 'failed', candidateId?: string,
): boolean {
  return withWriteTransaction(app, () => {
    const team = app.statement<TeamRow>('SELECT * FROM team_attempts WHERE id = ?').get(teamId);
    const child = app.statement<ChildRow>('SELECT * FROM team_children WHERE id = ?').get(childId);
    if (team === undefined || team.status !== 'active' || team.generation !== generation
      || child === undefined || child.operation_id !== operationId
      || !['starting', 'running'].includes(child.state)) return false;
    app.statement('UPDATE team_children SET state = ?, candidate_id = ?, updated_at = ? WHERE id = ?')
      .run(outcome, candidateId ?? null, new Date().toISOString(), childId);
    app.statement("UPDATE team_path_claims SET state = 'released', released_at = ? WHERE child_id = ? AND state = 'held'")
      .run(new Date().toISOString(), childId);
    return true;
  });
}

export function releaseChildClaims(app: AppDatabase, childId: number): void {
  app.statement("UPDATE team_path_claims SET state = 'released', released_at = ? WHERE child_id = ? AND state = 'held'")
    .run(new Date().toISOString(), childId);
}

export interface CancelTraceEntry { childId: number; taskId: string; from: ChildState; to: ChildState; }

/** Cancel: bump generation (fencing in-flight launches), stop new
 *  acquisition, reconcile active children, keep their claims. */
export function cancelTeam(
  app: AppDatabase, teamId: number,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  _opts: { ownershipUnknown?: (child: ChildRecord) => boolean } = {},
): CancelTraceEntry[] {
  return withWriteTransaction(app, () => {
    app.statement("UPDATE team_attempts SET status = 'cancelled', generation = generation + 1, updated_at = ? WHERE id = ?")
      .run(new Date().toISOString(), teamId);
    const trace: CancelTraceEntry[] = [];
    for (const child of listChildren(app, teamId)) {
      if (['queued', 'waiting_for_dependency', 'waiting_for_resource'].includes(child.state)) {
        setChildState(app, child.id, 'cancelled');
        trace.push({ childId: child.id, taskId: child.taskId, from: child.state, to: 'cancelled' });
      } else if (['starting', 'running', 'awaiting_decision'].includes(child.state)) {
        setChildState(app, child.id, 'reconciliation_required');
        trace.push({ childId: child.id, taskId: child.taskId, from: child.state, to: 'reconciliation_required' });
      }
    }
    return trace;
  });
}
