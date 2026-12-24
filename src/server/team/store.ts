/**
 * M1-4 durable team store: attempts, children with persisted
 * readiness, launch claims, project-wide holds and nested
 * path/resource claims. All mutations run inside write
 * transactions so a claim and its state change commit together.
 */
import { randomUUID } from 'node:crypto';
import type { AppDatabase } from '../db/database.js';
import { withWriteTransaction } from '../db/transaction.js';
import { canonicalPath, pathOverlaps, type PlanRevision, type TaskSpec } from './plan.js';

export type ChildState =
  | 'queued' | 'waiting_for_dependency' | 'waiting_for_resource' | 'ready'
  | 'starting' | 'running' | 'awaiting_decision' | 'candidate_ready'
  | 'failed' | 'cancelled' | 'reconciliation_required';

export interface TeamAttemptRecord {
  id: number;
  projectId: number;
  revision: number;
  graphDigest: string;
  approvalId: string;
  status: string;
  generation: number;
  createdAt: string;
  updatedAt: string;
}

export interface ChildRecord {
  id: number;
  teamId: number;
  taskId: string;
  role: string;
  state: ChildState;
  checkpointRevision: string | null;
  operationId: string | null;
  launchClaimedAt: string | null;
  candidateId: string | null;
  updatedAt: string;
}

export interface TeamDeps { now?: () => Date }

export function createTeamAttempt(
  app: AppDatabase,
  plan: PlanRevision,
  digest: string,
  deps: TeamDeps = {},
): TeamAttemptRecord {
  const now = (deps.now?.() ?? new Date()).toISOString();
  return withWriteTransaction(app, () => {
    const id = Number(app
      .statement(
        `INSERT INTO team_attempts (project_id, revision, graph_digest, approval_id, status, generation, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'active', 1, ?, ?)`,
      )
      .run(plan.projectId, plan.revision, digest, plan.teamAttemptId, now, now).lastInsertRowid);
    for (const task of plan.tasks) {
      app.statement(
        `INSERT INTO team_children (team_id, task_id, role, state, updated_at) VALUES (?, ?, ?, 'queued', ?)`,
      ).run(id, task.id, task.role, now);
    }
    return getTeamAttempt(app, id);
  });
}

export function getTeamAttempt(app: AppDatabase, id: number): TeamAttemptRecord {
  const row = app.statement<Record<string, unknown>>(
    'SELECT * FROM team_attempts WHERE id = ?',
  ).get(id);
  if (row === undefined) throw new Error(`team attempt ${String(id)} not found`);
  return {
    id: row.id as number, projectId: row.project_id as number,
    revision: row.revision as number, graphDigest: row.graph_digest as string,
    approvalId: row.approval_id as string, status: row.status as string,
    generation: row.generation as number, createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
  };
}

export function listChildren(app: AppDatabase, teamId: number): ChildRecord[] {
  return app
    .statement<Record<string, unknown>>(
      'SELECT * FROM team_children WHERE team_id = ? ORDER BY id',
    )
    .all(teamId)
    .map((row) => ({
      id: row.id as number, teamId: row.team_id as number, taskId: row.task_id as string,
      role: row.role as string, state: row.state as ChildState,
      checkpointRevision: (row.checkpoint_revision as string | null) ?? null,
      operationId: (row.operation_id as string | null) ?? null,
      launchClaimedAt: (row.launch_claimed_at as string | null) ?? null,
      candidateId: (row.candidate_id as string | null) ?? null,
      updatedAt: row.updated_at as string,
    }));
}

export function setChildState(
  app: AppDatabase, childId: number, state: ChildState,
  extra: Partial<Pick<ChildRecord, 'checkpointRevision' | 'operationId' | 'launchClaimedAt' | 'candidateId'>> = {},
  deps: TeamDeps = {},
): void {
  const now = (deps.now?.() ?? new Date()).toISOString();
  withWriteTransaction(app, () => {
    app.statement(
      `UPDATE team_children SET state = ?, checkpoint_revision = COALESCE(?, checkpoint_revision),
         operation_id = COALESCE(?, operation_id), launch_claimed_at = COALESCE(?, launch_claimed_at),
         candidate_id = COALESCE(?, candidate_id), updated_at = ? WHERE id = ?`,
    ).run(state, extra.checkpointRevision ?? null, extra.operationId ?? null,
      extra.launchClaimedAt ?? null, extra.candidateId ?? null, now, childId);
  });
}

export function setTeamStatus(app: AppDatabase, teamId: number, status: string): void {
  const now = new Date().toISOString();
  withWriteTransaction(app, () => {
    app.statement('UPDATE team_attempts SET status = ?, updated_at = ? WHERE id = ?').run(status, now, teamId);
  });
}

/**
 * Acquire the project-wide team hold in one transaction. Fails when
 * another team holds the project or an independent M0 reservation is
 * held for it — a separate writer cannot enter while the team owns
 * the project (and vice versa at claim time).
 */
export function acquireTeamHold(
  app: AppDatabase, projectId: number, teamId: number, deps: TeamDeps = {},
): void {
  const now = (deps.now?.() ?? new Date()).toISOString();
  withWriteTransaction(app, () => {
    const existing = app
      .statement<{ team_id: number }>("SELECT team_id FROM team_project_holds WHERE project_id = ? AND state = 'held'")
      .get(projectId);
    if (existing !== undefined && existing.team_id !== teamId) {
      throw new Error(`project ${String(projectId)} is already held by team ${String(existing.team_id)}`);
    }
    if (existing !== undefined) return; // idempotent for the same team
    const m0 = app
      .statement<{ id: number }>("SELECT id FROM reservations WHERE project_id = ? AND state = 'held' LIMIT 1")
      .get(projectId);
    if (m0 !== undefined) {
      throw new Error(`project ${String(projectId)} has an independent M0 reservation (id ${String(m0.id)})`);
    }
    app.statement(
      `INSERT INTO team_project_holds (project_id, team_id, state, acquired_at) VALUES (?, ?, 'held', ?)`,
    ).run(projectId, teamId, now);
  });
}

export function releaseTeamHold(app: AppDatabase, projectId: number): void {
  withWriteTransaction(app, () => {
    app.statement("UPDATE team_project_holds SET state = 'released', released_at = ? WHERE project_id = ? AND state = 'held'")
      .run(new Date().toISOString(), projectId);
  });
}

/**
 * Take-or-wait claim for nested path/resource claims. Granted only
 * when no held claim from a different child overlaps (path ancestor
 * relation or same resource name). Deterministic: callers claim in
 * task-id order; losers wait (no grant, no state change).
 */
export function claimPaths(
  app: AppDatabase, teamId: number, childId: number, task: TaskSpec, projectRoot: string,
): boolean {
  const now = new Date().toISOString();
  return withWriteTransaction(app, () => {
    const held = app.statement<{ child_id: number; canonical_path: string; kind: string }>(
      "SELECT child_id, canonical_path, kind FROM team_path_claims WHERE team_id = ? AND state = 'held'",
    ).all(teamId);
    for (const claim of task.paths) {
      const abs = canonicalPath(projectRoot, claim);
      if (held.some((h) => h.child_id !== childId && h.kind === 'path' && pathOverlaps(h.canonical_path, abs))) {
        return false;
      }
    }
    for (const resource of task.resources) {
      if (held.some((h) => h.child_id !== childId && h.kind === 'resource' && h.canonical_path === resource)) {
        return false;
      }
    }
    for (const claim of task.paths) {
      app.statement(
        `INSERT INTO team_path_claims (team_id, child_id, canonical_path, kind, state, acquired_at) VALUES (?, ?, ?, 'path', 'held', ?)`,
      ).run(teamId, childId, canonicalPath(projectRoot, claim), now);
    }
    for (const resource of task.resources) {
      app.statement(
        `INSERT INTO team_path_claims (team_id, child_id, canonical_path, kind, state, acquired_at) VALUES (?, ?, ?, 'resource', 'held', ?)`,
      ).run(teamId, childId, resource, now);
    }
    return true;
  });
}

export function releaseChildClaims(app: AppDatabase, childId: number): void {
  withWriteTransaction(app, () => {
    app.statement("UPDATE team_path_claims SET state = 'released', released_at = ? WHERE child_id = ? AND state = 'held'")
      .run(new Date().toISOString(), childId);
  });
}

export function newOperationId(): string {
  return `op-${randomUUID()}`;
}
