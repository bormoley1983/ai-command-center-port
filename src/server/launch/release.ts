/**
 * Approved-work release (P03). Approval of a launch-owned run freezes
 * the plan but does NOT start the worker: it records a durable
 * execution release. Manual releases are `held` until an explicit
 * Proceed; YOLO releases are `pending` and may be released only by
 * claimRelease, which re-checks the project's current mode and mode
 * revision at claim time (automatic dispatch stays disabled outside
 * that checked claim). Legacy runs with no planning intent keep the
 * historic approve -> executing behaviour.
 */
import type { AppDatabase } from '../db/database.js';
import { withWriteTransaction } from '../db/transaction.js';
import { appendEvent } from '../board/events.js';
import {
  getPlanRevision,
  getRun,
  transitionRun,
  type RunDeps,
  type RunRecord,
} from '../runs/store.js';
import { getLaunchMode } from './store.js';

export type ReleaseState = 'held' | 'pending' | 'released' | 'superseded';

export interface ExecutionRelease {
  id: number;
  runId: number;
  planRevision: number;
  decisionId: string | null;
  mode: 'manual' | 'yolo';
  modeRevision: number;
  state: ReleaseState;
  generation: number;
  createdAt: string;
  releasedAt: string | null;
}

interface Row {
  id: number;
  run_id: number;
  plan_revision: number;
  decision_id: string | null;
  mode: string;
  mode_revision: number;
  state: string;
  generation: number;
  created_at: string;
  released_at: string | null;
}

function toRelease(r: Row): ExecutionRelease {
  return {
    id: r.id,
    runId: r.run_id,
    planRevision: r.plan_revision,
    decisionId: r.decision_id,
    mode: r.mode === 'yolo' ? 'yolo' : 'manual',
    modeRevision: r.mode_revision,
    state: r.state as ReleaseState,
    generation: r.generation,
    createdAt: r.created_at,
    releasedAt: r.released_at,
  };
}

export function getRelease(app: AppDatabase, id: number): ExecutionRelease | null {
  const row = app.statement<Row>('SELECT * FROM execution_releases WHERE id = ?').get(id);
  return row === undefined ? null : toRelease(row);
}

export function getLatestRelease(app: AppDatabase, runId: number): ExecutionRelease | null {
  const row = app
    .statement<Row>('SELECT * FROM execution_releases WHERE run_id = ? ORDER BY id DESC LIMIT 1')
    .get(runId);
  return row === undefined ? null : toRelease(row);
}

/**
 * Called inside applyDecision's transaction after freezing an approved
 * plan. Returns true when a launch-owned release was recorded (caller
 * must not transition to executing). Plain statements only: the
 * caller already holds the write transaction.
 */
export function recordApprovedRelease(
  app: AppDatabase,
  runId: number,
  planRevision: number,
  decisionId: string,
  deps: RunDeps,
): boolean {
  const intent = app
    .statement<{ mode: string; mode_revision: number }>(
      "SELECT mode, mode_revision FROM planning_intents WHERE run_id = ? AND state = 'dispatched' ORDER BY id DESC LIMIT 1",
    )
    .get(runId);
  if (intent === undefined) {
    return false;
  }
  if (
    app
      .statement('SELECT 1 AS one FROM execution_releases WHERE run_id = ? AND plan_revision = ?')
      .get(runId, planRevision) !== undefined
  ) {
    return true; // duplicate approval path: release already recorded
  }
  const mode = intent.mode === 'yolo' ? 'yolo' : 'manual';
  const now = (deps.now?.() ?? new Date()).toISOString();
  const res = app
    .statement(
      `INSERT INTO execution_releases (run_id, plan_revision, decision_id, mode, mode_revision, state, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      runId,
      planRevision,
      decisionId,
      mode,
      intent.mode_revision,
      mode === 'yolo' ? 'pending' : 'held',
      now,
    );
  appendEvent(
    app,
    {
      type: 'execution.release-recorded',
      actor: deps.actor,
      runId,
      payload: {
        releaseId: Number(res.lastInsertRowid),
        runId,
        planRevision,
        mode,
        modeRevision: intent.mode_revision,
      },
    },
    { now: deps.now },
  );
  return true;
}

/** Supersede unclaimed automatic (pending YOLO) releases for a project after a mode switch. */
export function supersedePendingReleases(app: AppDatabase, projectId: number, deps: RunDeps): void {
  const rows = app
    .statement<{ id: number; run_id: number }>(
      `SELECT er.id, er.run_id FROM execution_releases er JOIN runs r ON r.id = er.run_id
      WHERE r.project_id = ? AND er.state = 'pending' AND er.mode = 'yolo'`,
    )
    .all(projectId);
  for (const row of rows) {
    app
      .statement(
        "UPDATE execution_releases SET state = 'superseded' WHERE id = ? AND state = 'pending'",
      )
      .run(row.id);
    appendEvent(
      app,
      {
        type: 'execution.release-superseded',
        actor: deps.actor,
        runId: row.run_id,
        payload: { releaseId: row.id, runId: row.run_id, reason: 'mode-changed' },
      },
      { now: deps.now },
    );
  }
}

export type NextAction =
  | {
      kind: 'release-approved-step';
      releaseId: number;
      release: ExecutionRelease;
      expectedRunVersion: number;
    }
  | { kind: 'open-decision'; state: string }
  | { kind: 'inspect-resume'; state: string }
  | { kind: 'inspect-result'; state: string }
  | { kind: 'inspect-activity'; state: string }
  | { kind: 'none'; state: string };

export function getNextAction(app: AppDatabase, runId: number): NextAction {
  const run = getRun(app, runId);
  if (run === undefined) {
    throw new Error(`run ${runId} not found`);
  }
  if (run.state === 'awaiting_plan_approval') {
    const release = getLatestRelease(app, runId);
    if (release !== null && (release.state === 'held' || release.state === 'pending')) {
      return {
        kind: 'release-approved-step',
        releaseId: release.id,
        release,
        expectedRunVersion: run.stateVersion,
      };
    }
    return { kind: 'open-decision', state: run.state };
  }
  if (run.state === 'awaiting_answer' || run.state === 'awaiting_command_approval') {
    return { kind: 'open-decision', state: run.state };
  }
  if (run.state === 'paused') {
    return { kind: 'inspect-resume', state: run.state };
  }
  if (run.state === 'awaiting_acceptance' || run.state === 'reviewing') {
    return { kind: 'inspect-result', state: run.state };
  }
  if (run.state === 'executing') {
    return { kind: 'inspect-activity', state: run.state };
  }
  return { kind: 'none', state: run.state };
}

function doRelease(
  app: AppDatabase,
  release: ExecutionRelease,
  expectedRunVersion: number,
  deps: RunDeps,
): { run: RunRecord; duplicate: boolean } {
  const run = getRun(app, release.runId);
  if (run === undefined) {
    throw new Error(`run ${release.runId} not found`);
  }
  if (release.state === 'released' && run.state === 'executing') {
    return { run, duplicate: true };
  }
  if (run.state !== 'awaiting_plan_approval' || run.stateVersion !== expectedRunVersion) {
    throw new Error(
      `stale run version: expected ${expectedRunVersion}, current ${run.stateVersion} (${run.state})`,
    );
  }
  const plan = getPlanRevision(app, release.runId, release.planRevision);
  if (!plan?.frozen) {
    throw new Error('approved plan revision is not frozen');
  }
  const claimed = app
    .statement(
      "UPDATE execution_releases SET state = 'released', released_at = ?, generation = generation + 1 WHERE id = ? AND state IN ('held','pending')",
    )
    .run((deps.now?.() ?? new Date()).toISOString(), release.id);
  if (Number(claimed.changes) !== 1) {
    throw new Error('release was already claimed by another operator');
  }
  appendEvent(
    app,
    {
      type: 'execution.release-released',
      actor: deps.actor,
      runId: release.runId,
      payload: { releaseId: release.id, runId: release.runId, planRevision: release.planRevision },
    },
    { now: deps.now },
  );
  const updated = transitionRun(
    app,
    release.runId,
    {
      to: 'executing',
      expectedStateVersion: expectedRunVersion,
      reason: `approved plan revision ${release.planRevision} released`,
    },
    deps,
  );
  return { run: updated, duplicate: false };
}

/** Explicit operator Proceed (Manual or pre-switch held release). */
export function proceedRelease(
  app: AppDatabase,
  releaseId: number,
  expectedRunVersion: number,
  deps: RunDeps,
): { run: RunRecord; duplicate: boolean } {
  return withWriteTransaction(app, () => {
    const release = getRelease(app, releaseId);
    if (release === null) {
      throw new Error(`release ${releaseId} not found`);
    }
    if (release.state !== 'held' && release.state !== 'pending' && release.state !== 'released') {
      throw new Error(`release ${releaseId} is ${release.state} and cannot proceed`);
    }
    return doRelease(app, release, expectedRunVersion, deps);
  });
}

/** Automatic claim (YOLO only): re-checks current mode + revision at claim time. Returns null when held/superseded. */
export function claimRelease(
  app: AppDatabase,
  releaseId: number,
  deps: RunDeps,
): { run: RunRecord; duplicate: boolean } | null {
  return withWriteTransaction(app, () => {
    const release = getRelease(app, releaseId);
    if (release?.state !== 'pending') {
      return null;
    }
    const run = getRun(app, release.runId);
    if (run === undefined) {
      return null;
    }
    const current = getLaunchMode(app, run.projectId);
    if (current.mode !== 'yolo' || current.revision !== release.modeRevision) {
      app
        .statement(
          "UPDATE execution_releases SET state = 'superseded' WHERE id = ? AND state = 'pending'",
        )
        .run(release.id);
      appendEvent(
        app,
        {
          type: 'execution.release-superseded',
          actor: deps.actor,
          runId: run.id,
          payload: { releaseId: release.id, runId: run.id, reason: 'mode-revision-mismatch' },
        },
        { now: deps.now },
      );
      return null;
    }
    return doRelease(app, release, run.stateVersion, deps);
  });
}
