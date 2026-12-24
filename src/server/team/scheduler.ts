/**
 * M1-4 scheduler: deterministic, claim-before-side-effect.
 *
 * A tick validates the plan and the approval binding (against both
 * the supplied grant and the stored attempt binding), acquires the
 * project-wide hold, then processes tasks in deterministic task-id
 * order. Dependency readiness requires a validated checkpoint
 * including ALL predecessors. Launches happen only through
 * claimChildSlot (one conditional transaction); the callback
 * receives the committed launch record and settlement is fenced
 * by generation + operation ID. Live writer slots (starting /
 * running) are capped at two; candidate_ready children no longer
 * hold slots or claims.
 */
import { resolve } from 'node:path';
import type { AppDatabase } from '../db/database.js';
import { pathsEqual } from '../workspace/identity.js';
import {
  checkApproval, checkGrantScope, validatePlan,
  type ApprovalGrant, type PlanRevision, type TaskSpec,
} from './plan.js';
import { validateCheckpoint, type CheckpointComposer } from './checkpoint.js';
import {
  acquireTeamHold, cancelTeam as cancelTeamStore, claimChildSlot, getTeamAttempt,
  listChildren, recordCheckpoint, setChildState, settleChild,
  type ChildRecord, type CancelTraceEntry,
} from './store.js';

export interface SchedulerDeps {
  projectRoot: string;
  grant: ApprovalGrant;
  composer: CheckpointComposer;
  writerCapabilitiesSupported: boolean;
  startChild: (task: TaskSpec, child: ChildRecord) => Promise<string>;
  now?: () => Date;
}

export async function schedulerTick(
  app: AppDatabase, plan: PlanRevision, teamId: number, deps: SchedulerDeps,
): Promise<void> {
  validatePlan(plan, deps.projectRoot);
  const team = getTeamAttempt(app, teamId);
  if (team === undefined) throw new Error(`team attempt ${teamId} not found`);
  if (team.status !== 'active') return;
  checkApproval(plan, deps.grant);
  // Stored binding must match the supplied grant exactly.
  if (team.approvalId !== deps.grant.approvalId || team.approvalRevision !== deps.grant.revision
    || team.graphDigest !== deps.grant.graphDigest || team.authority !== deps.grant.authority) {
    throw new Error('supplied grant does not match the stored approval binding');
  }
  // Verified workspace identity: the supplied root must be the
  // registered project root (same canonical identity).
  const project = app.statement<{ root_path: string }>('SELECT root_path FROM projects WHERE id = ?').get(plan.projectId);
  if (project === undefined) throw new Error(`project ${plan.projectId} not found`);
  if (!pathsEqual(resolve(deps.projectRoot), resolve(project.root_path))) {
    throw new Error('project root does not match the registered project identity');
  }
  acquireTeamHold(app, plan.projectId, teamId);
  const nowFn = deps.now ?? (() => new Date());

  const byId = new Map(plan.tasks.map((t) => [t.id, t]));
  let liveWriters = listChildren(app, teamId)
    .filter((c) => ['starting', 'running'].includes(c.state) && byId.get(c.taskId)?.mode === 'writer').length;

  const ordered = [...plan.tasks].sort((a, b) => a.id.localeCompare(b.id));
  for (const task of ordered) {
    const child = listChildren(app, teamId).find((c) => c.taskId === task.id);
    if (child === undefined || ['candidate_ready', 'failed', 'cancelled', 'reconciliation_required',
      'starting', 'running', 'awaiting_decision', 'ready'].includes(child.state)) continue;
    checkGrantScope(task, deps.grant, deps.projectRoot);
    if (task.mode === 'writer' && !deps.writerCapabilitiesSupported) continue; // stays queued

    // Dependency readiness: every predecessor candidate_ready, and
    // a validated checkpoint including all predecessor candidates.
    let checkpointRevision: string | null = null;
    if (task.dependencies.length > 0) {
      const predecessors = task.dependencies.map((id) => listChildren(app, teamId).find((c) => c.taskId === id)!);
      if (predecessors.some((p) => p.state !== 'candidate_ready' || !p.candidateId)) {
        if (child.state !== 'waiting_for_dependency') setChildState(app, child.id, 'waiting_for_dependency', {}, { now: nowFn() });
        continue;
      }
      const input = { teamId, eligibleCandidateIds: predecessors.map((p) => p.candidateId!) };
      const outcome = deps.composer.compose(input);
      if (!validateCheckpoint(outcome, input, input.eligibleCandidateIds)) {
        if (child.state !== 'waiting_for_dependency') setChildState(app, child.id, 'waiting_for_dependency', {}, { now: nowFn() });
        continue;
      }
      checkpointRevision = outcome.revision;
      if (child.checkpointRevision !== checkpointRevision) recordCheckpoint(app, child.id, checkpointRevision);
    }

    if (task.mode === 'writer' && liveWriters >= 2) continue; // waits for a live slot

    const claim = claimChildSlot(app, teamId, task.id, task, { now: nowFn(), checkpointRevision });
    if (!claim.claimed) {
      if (claim.reason === 'conflict' && child.state !== 'waiting_for_resource') {
        setChildState(app, child.id, 'waiting_for_resource', {}, { now: nowFn() });
      }
      continue;
    }
    const committed = claim.child;
    if (task.mode === 'writer') liveWriters += 1;
    const generation = team.generation;
    void deps.startChild(task, committed)
      .then((candidateId) => {
        settleChild(app, teamId, committed.id, committed.operationId!, generation, 'candidate_ready', candidateId);
      })
      .catch(() => {
        settleChild(app, teamId, committed.id, committed.operationId!, generation, 'failed');
      });
  }
}

export function cancelTeam(
  app: AppDatabase, teamId: number,
  opts: { ownershipUnknown?: (child: ChildRecord) => boolean } = {},
): CancelTraceEntry[] {
  return cancelTeamStore(app, teamId, opts);
}
