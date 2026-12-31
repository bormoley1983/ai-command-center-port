/**
 * M1-4 scheduler: deterministic, claim-before-side-effect.
 *
 * A tick validates the plan and the approval binding (against both
 * the supplied grant and the stored attempt binding, including the
 * immutable approved operation/path scopes), verifies the workspace
 * identity, then processes tasks in deterministic task-id order.
 * Dependency readiness requires a validated checkpoint including
 * ALL predecessors (exact candidate set). The project hold is
 * acquired lazily, only when a claim is about to be attempted, so
 * a team that launches nothing never blocks M0. Launches happen
 * only through claimChildSlot (one conditional transaction with
 * the live-writer limit enforced inside it); the callback receives
 * the committed launch record and settlement is fenced by
 * generation + operation ID. A rejected launch is uncertain by
 * default: claims are retained and the child moves to
 * reconciliation_required; only a confirmed prelaunch failure
 * settles as failed and releases ownership.
 */
import { resolve } from 'node:path';
import type { AppDatabase } from '../db/database.js';
import { isDraining } from '../lifecycle/store.js';
import { pathsEqual } from '../workspace/identity.js';
import {
  checkApproval,
  checkGrantScope,
  validatePlan,
  type ApprovalGrant,
  type PlanRevision,
  type TaskSpec,
} from './plan.js';
import { validateCheckpoint, type CheckpointComposer } from './checkpoint.js';
import {
  cancelTeam as cancelTeamStore,
  claimChildSlot,
  getTeamAttempt,
  listChildren,
  markWaiting,
  settleChild,
  type ChildRecord,
  type CancelTraceEntry,
} from './store.js';

export interface SchedulerDeps {
  projectRoot: string;
  grant: ApprovalGrant;
  composer: CheckpointComposer;
  writerCapabilitiesSupported: boolean;
  startChild: (task: TaskSpec, child: ChildRecord) => Promise<string>;
  /** Classify a rejected launch: confirmed prelaunch failure, or
   *  uncertain (default). Uncertain launches keep claims held. */
  onLaunchError?: (
    task: TaskSpec,
    child: ChildRecord,
    error: unknown,
  ) => 'confirmed_prelaunch' | 'uncertain';
  now?: () => Date;
}

function sameSet(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((x) => b.includes(x));
}

export async function schedulerTick(
  app: AppDatabase,
  plan: PlanRevision,
  teamId: number,
  deps: SchedulerDeps,
): Promise<void> {
  // D6c: a persisted host drain stops new claims at the entry point.
  if (isDraining(app)) {
    return;
  }
  validatePlan(plan, deps.projectRoot);
  const team = getTeamAttempt(app, teamId);
  if (team === undefined) {
    throw new Error(`team attempt ${teamId} not found`);
  }
  if (team.status !== 'active') {
    return;
  }
  checkApproval(plan, deps.grant);
  // Stored binding must match the supplied grant exactly, including
  // the immutable approved scopes persisted at attempt creation.
  if (
    team.approvalId !== deps.grant.approvalId ||
    team.approvalRevision !== deps.grant.revision ||
    team.graphDigest !== deps.grant.graphDigest ||
    team.authority !== deps.grant.authority ||
    !sameSet(team.grantedOperations, deps.grant.grantedOperations) ||
    !sameSet(team.grantedPaths, deps.grant.grantedPaths)
  ) {
    throw new Error('supplied grant does not match the stored approval binding');
  }
  const storedGrant: ApprovalGrant = {
    approvalId: team.approvalId,
    revision: team.approvalRevision,
    graphDigest: team.graphDigest,
    authority: team.authority,
    grantedOperations: team.grantedOperations,
    grantedPaths: team.grantedPaths,
  };
  // Verified workspace identity: the supplied root must be the
  // registered project root (same canonical identity).
  const project = app
    .statement<{ root_path: string }>('SELECT root_path FROM projects WHERE id = ?')
    .get(plan.projectId);
  if (project === undefined) {
    throw new Error(`project ${plan.projectId} not found`);
  }
  if (!pathsEqual(resolve(deps.projectRoot), resolve(project.root_path))) {
    throw new Error('project root does not match the registered project identity');
  }
  const nowFn = deps.now ?? ((): Date => new Date());
  const writerTaskIds = new Set(plan.tasks.filter((t) => t.mode === 'writer').map((t) => t.id));

  const ordered = [...plan.tasks].sort((a, b) => a.id.localeCompare(b.id));
  for (const task of ordered) {
    const child = listChildren(app, teamId).find((c) => c.taskId === task.id);
    if (
      child === undefined ||
      [
        'candidate_ready',
        'failed',
        'cancelled',
        'reconciliation_required',
        'starting',
        'running',
        'awaiting_decision',
        'ready',
      ].includes(child.state)
    ) {
      continue;
    }
    checkGrantScope(task, storedGrant, deps.projectRoot);
    if (task.mode === 'writer' && !deps.writerCapabilitiesSupported) {
      continue;
    } // stays queued

    let checkpointRevision: string | null = null;
    if (task.dependencies.length > 0) {
      const predecessors = task.dependencies.map((id) =>
        listChildren(app, teamId).find((c) => c.taskId === id)!,
      );
      if (predecessors.some((p) => p.state !== 'candidate_ready' || !p.candidateId)) {
        markWaiting(app, child.id, 'waiting_for_dependency', { now: nowFn() });
        continue;
      }
      const input = { teamId, eligibleCandidateIds: predecessors.map((p) => p.candidateId!) };
      const outcome = deps.composer.compose(input);
      if (!validateCheckpoint(outcome, input, input.eligibleCandidateIds)) {
        markWaiting(app, child.id, 'waiting_for_dependency', { now: nowFn() });
        continue;
      }
      // The winning revision is recorded atomically with the claim
      // below; a losing tick must not overwrite a recorded revision.
      checkpointRevision = outcome.revision;
    }

    const claim = claimChildSlot(
      app,
      teamId,
      task.id,
      {
        paths: task.paths,
        resources: task.resources,
        isWriter: task.mode === 'writer',
      },
      { now: nowFn(), checkpointRevision, projectRoot: deps.projectRoot, writerTaskIds },
    );
    if (!claim.claimed) {
      if (claim.reason === 'conflict') {
        markWaiting(app, child.id, 'waiting_for_resource', { now: nowFn() });
      }
      continue; // 'slot' (writer cap) or 'ineligible': leave state as-is
    }
    const committed = claim.child;
    const generation = team.generation;
    void deps
      .startChild(task, committed)
      .then((candidateId) => {
        settleChild(
          app,
          teamId,
          committed.id,
          committed.operationId!,
          generation,
          'candidate_ready',
          candidateId,
        );
      })
      .catch((error: unknown) => {
        const classification = deps.onLaunchError?.(task, committed, error) ?? 'uncertain';
        if (classification === 'confirmed_prelaunch') {
          settleChild(app, teamId, committed.id, committed.operationId!, generation, 'failed');
        } else {
          settleChild(
            app,
            teamId,
            committed.id,
            committed.operationId!,
            generation,
            'reconciliation_required',
            undefined,
            { releaseClaims: false },
          );
        }
      });
  }
}

export function cancelTeam(
  app: AppDatabase,
  teamId: number,
  opts: { ownershipUnknown?: (child: ChildRecord) => boolean } = {},
): CancelTraceEntry[] {
  return cancelTeamStore(app, teamId, opts);
}
