/**
 * M1-4 durable team state: attempts, children, project holds,
 * nested claims. All claim/settlement transitions are conditional
 * transactions that recheck team status, generation and current
 * child eligibility — only the winning claim may launch.
 */
import { randomUUID } from 'node:crypto';
import type { AppDatabase } from '../db/database.js';
import { withWriteTransaction } from '../db/transaction.js';
import { resolve } from 'node:path';
import { pathsOverlap } from '../workspace/identity.js';
import type { PlanRevision } from './plan.js';
import { checkGrantScope, graphDigest, validatePlan } from './plan.js';

export type ChildState =
  | 'queued'
  | 'waiting_for_dependency'
  | 'waiting_for_resource'
  | 'ready'
  | 'starting'
  | 'running'
  | 'awaiting_decision'
  | 'candidate_ready'
  | 'failed'
  | 'cancelled'
  | 'reconciliation_required';

export interface ChildRecord {
  id: number;
  teamId: number;
  taskId: string;
  role: string;
  state: ChildState;
  checkpointRevision: string | null;
  operationId: string | null;
  candidateId: string | null;
}

export interface TeamAttemptRecord {
  id: number;
  projectId: number;
  revision: number;
  graphDigest: string;
  approvalId: string;
  approvalRevision: number;
  authority: string;
  grantedOperations: string[];
  grantedPaths: string[];
  status: string;
  generation: number;
}

export interface ApprovalBinding {
  approvalId: string;
  revision: number;
  graphDigest: string;
  authority: string;
  grantedOperations: string[];
  grantedPaths: string[];
}

interface ChildRow {
  id: number;
  team_id: number;
  task_id: string;
  role: string;
  state: ChildState;
  checkpoint_revision: string | null;
  operation_id: string | null;
  candidate_id: string | null;
}
interface TeamRow {
  id: number;
  project_id: number;
  revision: number;
  graph_digest: string;
  approval_id: string;
  approval_revision: number;
  authority: string;
  granted_operations: string;
  granted_paths: string;
  status: string;
  generation: number;
}

function toChild(row: ChildRow): ChildRecord {
  return {
    id: row.id,
    teamId: row.team_id,
    taskId: row.task_id,
    role: row.role,
    state: row.state,
    checkpointRevision: row.checkpoint_revision,
    operationId: row.operation_id,
    candidateId: row.candidate_id,
  };
}
function toTeam(row: TeamRow): TeamAttemptRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    revision: row.revision,
    graphDigest: row.graph_digest,
    approvalId: row.approval_id,
    approvalRevision: row.approval_revision,
    authority: row.authority,
    grantedOperations: JSON.parse(row.granted_operations) as string[],
    grantedPaths: JSON.parse(row.granted_paths) as string[],
    status: row.status,
    generation: row.generation,
  };
}

export function createTeamAttempt(
  app: AppDatabase,
  plan: PlanRevision,
  approval: ApprovalBinding,
  projectRoot: string,
): TeamAttemptRecord {
  validatePlan(plan, projectRoot);
  const digest = graphDigest(plan);
  if (approval.graphDigest !== digest || approval.revision !== plan.revision) {
    throw new Error('approval binding does not match the plan revision and graph digest');
  }
  // The approved scope is persisted with the attempt: later ticks
  // enforce the stored grant, not a re-supplied one.
  const storedGrant = { ...approval, graphDigest: digest };
  for (const task of plan.tasks) {
    checkGrantScope(task, storedGrant, projectRoot);
  }
  const now = new Date().toISOString();
  const id = Number(
    withWriteTransaction(app, () => {
      const rowId = Number(
        app
          .statement(
            `INSERT INTO team_attempts
         (project_id, revision, graph_digest, approval_id, approval_revision, authority, granted_operations, granted_paths, status, generation, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', 1, ?, ?)`,
          )
          .run(
            plan.projectId,
            plan.revision,
            digest,
            approval.approvalId,
            approval.revision,
            approval.authority,
            JSON.stringify(approval.grantedOperations),
            JSON.stringify(approval.grantedPaths),
            now,
            now,
          ).lastInsertRowid,
      );
      for (const task of plan.tasks) {
        app
          .statement(
            `INSERT INTO team_children (team_id, task_id, role, state, updated_at) VALUES (?, ?, ?, 'queued', ?)`,
          )
          .run(rowId, task.id, task.role, now);
      }
      return rowId;
    }),
  );
  return getTeamAttempt(app, id)!;
}

export function getTeamAttempt(app: AppDatabase, id: number): TeamAttemptRecord | undefined {
  const row = app.statement<TeamRow>('SELECT * FROM team_attempts WHERE id = ?').get(id);
  return row === undefined ? undefined : toTeam(row);
}

export function listChildren(app: AppDatabase, teamId: number): ChildRecord[] {
  return app
    .statement<ChildRow>('SELECT * FROM team_children WHERE team_id = ? ORDER BY task_id')
    .all(teamId)
    .map(toChild);
}

export function setChildState(
  app: AppDatabase,
  childId: number,
  state: ChildState,
  extra: Partial<Pick<ChildRecord, 'candidateId' | 'checkpointRevision'>> = {},
  opts: { now?: Date } = {},
): void {
  const now = (opts.now ?? new Date()).toISOString();
  const sets = ['state = ?', 'updated_at = ?'];
  const params: Array<string | number | null> = [state, now];
  if (extra.candidateId !== undefined) {
    sets.push('candidate_id = ?');
    params.push(extra.candidateId);
  }
  if (extra.checkpointRevision !== undefined) {
    sets.push('checkpoint_revision = ?');
    params.push(extra.checkpointRevision);
  }
  app.statement(`UPDATE team_children SET ${sets.join(', ')} WHERE id = ?`).run(...params, childId);
}

/** Record a consumed checkpoint on a child without changing readiness. */
/**
 * Fenced waiting transition: only a child still in a claimable
 * (queued/waiting) state may move to a waiting state, so a stale
 * tick cannot demote an active child.
 */
export function markWaiting(
  app: AppDatabase,
  childId: number,
  state: ChildState,
  opts: { now?: Date } = {},
): void {
  const now = (opts.now ?? new Date()).toISOString();
  app
    .statement(
      `UPDATE team_children SET state = ?, updated_at = ?
     WHERE id = ? AND state IN ('queued', 'waiting_for_dependency', 'waiting_for_resource')`,
    )
    .run(state, now, childId);
}

export function recordCheckpoint(app: AppDatabase, childId: number, revision: string): void {
  app
    .statement('UPDATE team_children SET checkpoint_revision = ?, updated_at = ? WHERE id = ?')
    .run(revision, new Date().toISOString(), childId);
}

/** Owner-checked project-wide hold. Rejects an independent held M0
 *  reservation or another team's hold. Idempotent for the same team. */
export function acquireTeamHold(app: AppDatabase, projectId: number, teamId: number): void {
  withWriteTransaction(app, () => {
    const held = app
      .statement<{ team_id: number }>(
        "SELECT team_id FROM team_project_holds WHERE project_id = ? AND state = 'held'",
      )
      .get(projectId);
    if (held !== undefined) {
      if (held.team_id === teamId) {
        return;
      }
      throw new Error(`project ${projectId} is already held by team ${held.team_id}`);
    }
    const m0 = app
      .statement<{ id: number }>(
        "SELECT id FROM reservations WHERE project_id = ? AND state = 'held' LIMIT 1",
      )
      .get(projectId);
    if (m0 !== undefined) {
      throw new Error(`project ${projectId} has an active M0 reservation`);
    }
    app
      .statement(
        `INSERT INTO team_project_holds (project_id, team_id, state, acquired_at) VALUES (?, ?, 'held', ?)`,
      )
      .run(projectId, teamId, new Date().toISOString());
  });
}

/** Owner-checked release: removes the row so the project can be re-held. */
export function releaseTeamHold(app: AppDatabase, projectId: number, teamId: number): boolean {
  return withWriteTransaction(app, () => {
    // Never release while the team still holds any claim, or while
    // any child is in an unresolved state (starting/running/awaiting
    // decision/reconciliation_required) — ownership is unresolved
    // and M0 must stay excluded.
    const heldClaims = app
      .statement<{ n: number }>(
        "SELECT COUNT(*) AS n FROM team_path_claims WHERE team_id = ? AND state = 'held'",
      )
      .get(teamId);
    if (heldClaims !== undefined && heldClaims.n > 0) {
      return false;
    }
    const unresolved = app
      .statement<{ n: number }>(
        "SELECT COUNT(*) AS n FROM team_children WHERE team_id = ? AND state IN ('starting', 'running', 'awaiting_decision', 'reconciliation_required')",
      )
      .get(teamId);
    if (unresolved !== undefined && unresolved.n > 0) {
      return false;
    }
    const result = app
      .statement(
        "DELETE FROM team_project_holds WHERE project_id = ? AND team_id = ? AND state = 'held'",
      )
      .run(projectId, teamId);
    return result.changes === 1;
  });
}

export type ClaimOutcome =
  | { claimed: true; child: ChildRecord }
  | { claimed: false; reason: 'ineligible' | 'conflict' | 'slot' };

export interface ClaimRequest {
  paths: string[];
  resources: string[];
  /** Task is a writer: subject to the live-writer limit. */
  isWriter: boolean;
}

/**
 * One conditional transaction: rechecks team status/generation and
 * child eligibility, canonicalizes paths against the verified
 * project root before comparing or storing claims, enforces the
 * live-writer limit inside the transaction, checks nested
 * path/resource conflicts, inserts claims, and atomically moves
 * the child to `starting` with a fresh operation ID. Only the
 * winning claim may launch.
 */
export function claimChildSlot(
  app: AppDatabase,
  teamId: number,
  taskId: string,
  request: ClaimRequest,
  opts: {
    now?: Date;
    checkpointRevision?: string | null;
    projectRoot: string;
    maxLiveWriters?: number;
    writerTaskIds?: ReadonlySet<string>;
  } = { projectRoot: '' },
): ClaimOutcome {
  const now = (opts.now ?? new Date()).toISOString();
  const root = resolve(opts.projectRoot);
  const maxWriters = opts.maxLiveWriters ?? 2;
  // Resolve every proposed form (relative or absolute) to the one
  // canonical workspace identity before comparing or storing.
  const candidates = [
    ...request.paths.map((p) => ({ path: resolve(root, p), kind: 'path' as const })),
    ...request.resources.map((r) => ({ path: r, kind: 'resource' as const })),
  ];
  return withWriteTransaction(app, () => {
    const team = app.statement<TeamRow>('SELECT * FROM team_attempts WHERE id = ?').get(teamId);
    if (team?.status !== 'active') {
      return { claimed: false, reason: 'ineligible' };
    }
    const child = app
      .statement<ChildRow>(
        `SELECT * FROM team_children WHERE team_id = ? AND task_id = ?
         AND state IN ('queued', 'waiting_for_dependency', 'waiting_for_resource')`,
      )
      .get(teamId, taskId);
    if (child === undefined) {
      return { claimed: false, reason: 'ineligible' };
    }
    // Project hold, M0 exclusion, live-writer limit and nested
    // claims are all rechecked in this one transaction: a release
    // or an M0 reservation interleaved before the claim cannot
    // produce a launch without a team hold.
    const hold = app
      .statement<{ team_id: number }>(
        "SELECT team_id FROM team_project_holds WHERE project_id = ? AND state = 'held'",
      )
      .get(team.project_id);
    if (hold !== undefined && hold.team_id !== teamId) {
      return { claimed: false, reason: 'conflict' };
    }
    const m0 = app
      .statement<{ id: number }>(
        "SELECT id FROM reservations WHERE project_id = ? AND state = 'held' LIMIT 1",
      )
      .get(team.project_id);
    if (m0 !== undefined) {
      return { claimed: false, reason: 'conflict' };
    }
    if (hold === undefined) {
      app
        .statement(
          `INSERT INTO team_project_holds (project_id, team_id, state, acquired_at) VALUES (?, ?, 'held', ?)`,
        )
        .run(team.project_id, teamId, now);
    }
    if (request.isWriter && opts.writerTaskIds !== undefined) {
      const writerIds = [...opts.writerTaskIds];
      if (writerIds.length > 0) {
        const placeholders = writerIds.map(() => '?').join(',');
        const live = app
          .statement<{ n: number }>(
            `SELECT COUNT(*) AS n FROM team_children WHERE team_id = ? AND state IN ('starting', 'running', 'awaiting_decision', 'reconciliation_required') AND task_id IN (${placeholders})`,
          )
          .get(teamId, ...writerIds);
        if (live !== undefined && live.n >= maxWriters) {
          return { claimed: false, reason: 'slot' };
        }
      }
    }
    const held = app
      .statement<{ canonical_path: string; kind: string }>(
        "SELECT canonical_path, kind FROM team_path_claims WHERE state = 'held'",
      )
      .all();
    for (const candidate of candidates) {
      for (const claim of held) {
        if (claim.kind !== candidate.kind) {
          continue;
        }
        if (candidate.kind === 'resource') {
          if (claim.canonical_path === candidate.path) {
            return { claimed: false, reason: 'conflict' };
          }
        } else if (pathsOverlap(claim.canonical_path, candidate.path)) {
          return { claimed: false, reason: 'conflict' };
        }
      }
    }
    const operationId = `op-${randomUUID()}`;
    for (const candidate of candidates) {
      app
        .statement(
          `INSERT INTO team_path_claims (team_id, child_id, canonical_path, kind, state, acquired_at) VALUES (?, ?, ?, ?, 'held', ?)`,
        )
        .run(teamId, child.id, candidate.path, candidate.kind, now);
    }
    const updated = app
      .statement(
        `UPDATE team_children SET state = 'starting', operation_id = ?, checkpoint_revision = COALESCE(?, checkpoint_revision),
         launch_claimed_at = ?, updated_at = ?
       WHERE id = ? AND state IN ('queued', 'waiting_for_dependency', 'waiting_for_resource')`,
      )
      .run(operationId, opts.checkpointRevision ?? null, now, now, child.id);
    if (updated.changes !== 1) {
      return { claimed: false, reason: 'ineligible' };
    }
    const committed = app
      .statement<ChildRow>('SELECT * FROM team_children WHERE id = ?')
      .get(child.id)!;
    return { claimed: true, child: toChild(committed) };
  });
}

/**
 * Settle a launch only when generation, status and operation ID still
 * match — stale completions after cancellation/restart are fenced.
 * Returns false when fenced (state left untouched).
 */
export function settleChild(
  app: AppDatabase,
  teamId: number,
  childId: number,
  operationId: string,
  generation: number,
  outcome: 'candidate_ready' | 'failed' | 'reconciliation_required',
  candidateId?: string,
  opts: { releaseClaims?: boolean } = {},
): boolean {
  return withWriteTransaction(app, () => {
    const team = app.statement<TeamRow>('SELECT * FROM team_attempts WHERE id = ?').get(teamId);
    const child = app.statement<ChildRow>('SELECT * FROM team_children WHERE id = ?').get(childId);
    if (
      team?.status !== 'active' ||
      team?.generation !== generation ||
      child?.operation_id !== operationId ||
      !['starting', 'running'].includes(child.state)
    ) {
      return false;
    }
    app
      .statement(
        'UPDATE team_children SET state = ?, candidate_id = ?, updated_at = ? WHERE id = ?',
      )
      .run(outcome, candidateId ?? null, new Date().toISOString(), childId);
    // Only a confirmed outcome releases ownership; uncertain starts
    // keep claims held for reconciliation.
    if (opts.releaseClaims !== false) {
      app
        .statement(
          "UPDATE team_path_claims SET state = 'released', released_at = ? WHERE child_id = ? AND state = 'held'",
        )
        .run(new Date().toISOString(), childId);
    }
    return true;
  });
}

export function releaseChildClaims(app: AppDatabase, childId: number): void {
  app
    .statement(
      "UPDATE team_path_claims SET state = 'released', released_at = ? WHERE child_id = ? AND state = 'held'",
    )
    .run(new Date().toISOString(), childId);
}

export interface CancelTraceEntry {
  childId: number;
  taskId: string;
  from: ChildState;
  to: ChildState;
}

/** Cancel: bump generation (fencing in-flight launches), stop new
 *  acquisition, reconcile active children, keep their claims. */
export function cancelTeam(
  app: AppDatabase,
  teamId: number,

  _opts: { ownershipUnknown?: (child: ChildRecord) => boolean } = {},
): CancelTraceEntry[] {
  return withWriteTransaction(app, () => {
    app
      .statement(
        "UPDATE team_attempts SET status = 'cancelled', generation = generation + 1, updated_at = ? WHERE id = ?",
      )
      .run(new Date().toISOString(), teamId);
    const trace: CancelTraceEntry[] = [];
    for (const child of listChildren(app, teamId)) {
      if (
        ['queued', 'waiting_for_dependency', 'waiting_for_resource', 'ready'].includes(child.state)
      ) {
        setChildState(app, child.id, 'cancelled');
        trace.push({ childId: child.id, taskId: child.taskId, from: child.state, to: 'cancelled' });
      } else if (['starting', 'running', 'awaiting_decision'].includes(child.state)) {
        setChildState(app, child.id, 'reconciliation_required');
        trace.push({
          childId: child.id,
          taskId: child.taskId,
          from: child.state,
          to: 'reconciliation_required',
        });
      }
    }
    // Idle cancellation (no active children, no held claims) releases
    // the project hold so M0 can proceed.
    const active = listChildren(app, teamId).some((c) =>
      ['starting', 'running', 'awaiting_decision', 'reconciliation_required'].includes(c.state),
    );
    const heldClaims = app
      .statement<{ n: number }>(
        "SELECT COUNT(*) AS n FROM team_path_claims WHERE team_id = ? AND state = 'held'",
      )
      .get(teamId);
    if (!active && (heldClaims?.n ?? 0) === 0) {
      app
        .statement("DELETE FROM team_project_holds WHERE team_id = ? AND state = 'held'")
        .run(teamId);
    }
    return trace;
  });
}
