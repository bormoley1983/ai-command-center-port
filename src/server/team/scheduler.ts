/**
 * M1-4 scheduler: deterministic, claim-before-side-effect ticks.
 *
 * A tick acquires the project-wide team hold before any writer
 * starts, then walks children in task-id order: dependency
 * satisfaction via a checkpoint that includes ALL predecessors,
 * grant-scope and capability gates, a take-or-wait nested claim,
 * and only then a durable launch claim (operation ID + state)
 * before the start callback runs. Concurrent ticks cannot double
 * start: a claimed child is never re-claimed. Cancellation stops
 * new acquisitions and reconciles active children; unknown
 * ownership pauses the child in reconciliation_required and keeps
 * its claims.
 */
import type { AppDatabase } from '../db/database.js';
import { checkGrantScope, graphDigest, validatePlan, type ApprovalGrant, type PlanRevision, type TaskSpec } from './plan.js';
import { newOperationId, acquireTeamHold, claimPaths, getTeamAttempt, listChildren, releaseChildClaims, setChildState, setTeamStatus, type ChildRecord } from './store.js';
import type { CheckpointComposer } from './checkpoint.js';

export interface SchedulerDeps {
  projectRoot: string;
  grant: ApprovalGrant;
  composer: CheckpointComposer;
  /** Side effect: starts the child. Returns its candidate ID. */
  startChild: (task: TaskSpec, child: ChildRecord) => Promise<string>;
  /** True only when OS + operation set pass capability evidence. */
  writerCapabilitiesSupported: boolean;
  /** True when ownership/outcome of an active child is uncertain. */
  ownershipUnknown?: (child: ChildRecord) => boolean;
  now?: () => Date;
}

export interface TraceEntry {
  taskId: string;
  from: string;
  to: string;
  reason: string;
}

const MAX_WRITERS = 2;

export async function schedulerTick(
  app: AppDatabase, plan: PlanRevision, teamId: number, deps: SchedulerDeps,
): Promise<TraceEntry[]> {
  const trace: TraceEntry[] = [];
  const attempt = getTeamAttempt(app, teamId);
  if (attempt.status === 'cancelled') {
    return reconcileCancelled(app, teamId, deps, trace);
  }
  // Validate and bind approval before any side effect.
  validatePlan(plan, deps.projectRoot);
  if (attempt.graphDigest !== graphDigest(plan)) {
    throw new Error('plan graph digest does not match the persisted team attempt');
  }
  // The team holds the project-wide reservation before writers.
  acquireTeamHold(app, plan.projectId, teamId, { now: deps.now });

  const byTaskId = new Map(plan.tasks.map((t) => [t.id, t]));
  const children = listChildren(app, teamId);
  const childByTaskId = new Map(children.map((c) => [c.taskId, c]));
  let runningWriters = children.filter(
    (c) => (c.state === 'starting' || c.state === 'running') && byTaskId.get(c.taskId)?.mode === 'writer',
  ).length;

  for (const task of [...plan.tasks].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    const child = childByTaskId.get(task.id);
    if (child === undefined) continue;
    if (!['queued', 'waiting_for_dependency', 'waiting_for_resource', 'ready'].includes(child.state)) {
      continue; // claimed / terminal / reconciliation states never re-start
    }
    const move = (to: ChildRecord['state'], reason: string): void => {
      if (child.state !== to) {
        trace.push({ taskId: task.id, from: child.state, to, reason });
        setChildState(app, child.id, to, {}, { now: deps.now });
      }
    };

    // Dependencies: only a checkpoint including ALL predecessors.
    const depChildren = task.dependencies.map((id) => childByTaskId.get(id)).filter((c) => c !== undefined);
    if (task.dependencies.length > 0) {
      if (depChildren.some((d) => d.state !== 'candidate_ready' || d.candidateId === null)) {
        move('waiting_for_dependency', 'predecessor not candidate_ready');
        continue;
      }
      const result = deps.composer.compose({
        teamId,
        eligibleCandidateIds: depChildren.map((d) => d.candidateId!).sort(),
      });
      if (result.status === 'blocked') {
        move('waiting_for_dependency', `checkpoint blocked: ${result.reason}`);
        continue;
      }
      if (!depChildren.every((d) => result.checkpoint.includes.includes(d.candidateId!))) {
        move('waiting_for_dependency', 'checkpoint does not include all predecessors');
        continue;
      }
      setChildState(app, child.id, child.state, { checkpointRevision: result.checkpoint.revision }, { now: deps.now });
    }

    try {
      checkGrantScope(task, deps.grant, deps.projectRoot);
    } catch (error) {
      move('failed', `grant scope: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    if (task.mode === 'writer' && !deps.writerCapabilitiesSupported) {
      move('queued', 'writer mode unavailable: missing capability evidence');
      continue;
    }
    if (task.mode === 'writer' && runningWriters >= MAX_WRITERS) {
      move('waiting_for_resource', 'writer slot limit reached');
      continue;
    }
    if (!claimPaths(app, teamId, child.id, task, deps.projectRoot)) {
      move('waiting_for_resource', 'overlapping path or shared resource held');
      continue;
    }
    // Durable launch claim BEFORE any process/agent side effect.
    const operationId = newOperationId();
    setChildState(app, child.id, 'starting', {
      operationId, launchClaimedAt: (deps.now?.() ?? new Date()).toISOString(),
    }, { now: deps.now });
    trace.push({ taskId: task.id, from: child.state, to: 'starting', reason: `launch claim ${operationId}` });
    try {
      const candidateId = await deps.startChild(task, child);
      setChildState(app, child.id, 'candidate_ready', { candidateId }, { now: deps.now });
      // Refresh the snapshot entry so a dependent processed later in
      // this same tick sees the candidate_ready state.
      childByTaskId.set(task.id, listChildren(app, teamId).find((c) => c.id === child.id)!);
      if (task.mode === 'writer') runningWriters += 1;
    } catch (error) {
      setChildState(app, child.id, 'failed', {}, { now: deps.now });
      releaseChildClaims(app, child.id);
      trace.push({ taskId: task.id, from: 'starting', to: 'failed', reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return trace;
}

export function cancelTeam(
  app: AppDatabase, teamId: number, deps: Pick<SchedulerDeps, 'ownershipUnknown'>,
): TraceEntry[] {
  setTeamStatus(app, teamId, 'cancelled');
  return reconcileCancelled(app, teamId, deps, []);
}

function reconcileCancelled(
  app: AppDatabase, teamId: number, deps: Pick<SchedulerDeps, 'ownershipUnknown'>, trace: TraceEntry[],
): TraceEntry[] {
  for (const child of listChildren(app, teamId)) {
    if (child.state === 'running' || child.state === 'starting') {
      if (deps.ownershipUnknown?.(child) === true) {
        trace.push({ taskId: child.taskId, from: child.state, to: 'reconciliation_required', reason: 'unknown ownership after cancellation' });
        setChildState(app, child.id, 'reconciliation_required');
        // Claims are KEPT: affected paths stay reserved while uncertain.
      } else {
        trace.push({ taskId: child.taskId, from: child.state, to: 'cancelled', reason: 'cancelled' });
        setChildState(app, child.id, 'cancelled');
        releaseChildClaims(app, child.id);
      }
    } else if (['queued', 'waiting_for_dependency', 'waiting_for_resource', 'ready'].includes(child.state)) {
      trace.push({ taskId: child.taskId, from: child.state, to: 'cancelled', reason: 'cancelled before start' });
      setChildState(app, child.id, 'cancelled');
    }
  }
  return trace;
}
