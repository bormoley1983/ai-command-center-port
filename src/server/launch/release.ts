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
import { lstatSync } from 'node:fs';

import type { AppDatabase } from '../db/database.js';
import { assertClaimsAllowed } from '../lifecycle/store.js';

/** Device/inode identity of a directory, or null when it cannot be
 *  observed (absent, unreadable). Used to bind a reservation to the
 *  exact root directory it was acquired against. */
export function rootIdentity(rootPath: string | null | undefined): string | null {
  if (rootPath === undefined || rootPath === null || rootPath === '') {
    return null;
  }
  try {
    const st = lstatSync(rootPath);
    return st.isDirectory() ? `${String(st.dev)}:${String(st.ino)}` : null;
  } catch {
    return null;
  }
}

/** Fail closed: a stored identity of null (failed acquisition)
 *  matches nothing — filesystem-dependent work requires a valid
 *  acquired identity that still matches the current root. */
export function rootIdentityMatches(rootPath: string, stored: string | null): boolean {
  return stored !== null && rootIdentity(rootPath) === stored;
}
import { withWriteTransaction } from '../db/transaction.js';
import { appendEvent } from '../board/events.js';
import {
  getPlanRevision,
  getRun,
  listPlanRevisions,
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

export interface WorkerStepReservation {
  id: number;
  runId: number;
  releaseId: number;
  planRevision: number;
  state: string;
  modeRevision: number | null;
  workspaceRoot: string | null;
  workspaceRootIdentity: string | null;
}

export function getWorkerStepReservation(
  app: AppDatabase,
  releaseId: number,
): WorkerStepReservation | null {
  const row = app
    .statement<{
      id: number;
      run_id: number;
      release_id: number;
      plan_revision: number;
      state: string;
      mode_revision: number | null;
      workspace_root: string | null;
      workspace_root_identity: string | null;
    }>(
      'SELECT id, run_id, release_id, plan_revision, state, mode_revision, workspace_root, workspace_root_identity FROM worker_step_reservations WHERE release_id = ? ORDER BY id DESC LIMIT 1',
    )
    .get(releaseId);
  if (row === undefined) {
    return null;
  }
  return {
    id: row.id,
    runId: row.run_id,
    releaseId: row.release_id,
    planRevision: row.plan_revision,
    modeRevision: row.mode_revision,
    workspaceRoot: row.workspace_root,
    workspaceRootIdentity: row.workspace_root_identity,
    state: row.state,
  };
}

/**
 * Validate a worker step against the server-side reservation bound
 * at release time: when a release exists, it must be `released`, a
 * reservation must exist for it, and it must target the run's
 * current latest plan revision. Returns the reservation, or null
 * for legacy runs with no release (unbound worker step).
 */
export function isWorkerStepBound(app: AppDatabase, runId: number): boolean {
  return getLatestRelease(app, runId) !== null;
}

export function validateWorkerStepReservation(
  app: AppDatabase,
  runId: number,
): WorkerStepReservation | null {
  const release = getLatestRelease(app, runId);
  if (release === null) {
    return null;
  }
  if (release.state !== 'released') {
    return null;
  }
  const reservation = getWorkerStepReservation(app, release.id);
  // Inactive reservations (consumed/settled) never validate: only a
  // still-reserved step bound to this release and run may proceed.
  if (reservation?.runId !== runId || reservation.state !== 'reserved') {
    return null;
  }
  const latest = listPlanRevisions(app, runId).at(-1);
  // Dispatch recheck (start-mode.md:77,94-96): the target revision
  // must still be the frozen, approved one, and no operation of
  // this run may be unresolved (intent/started/failed/recovery).
  // A stale owner, replan, or abandoned effect holds the claim
  // instead of dispatching a second worker.
  if (latest?.revision !== reservation.planRevision || !latest?.frozen) {
    return null;
  }
  const unresolved = app
    .statement<{ n: number }>(
      `SELECT COUNT(*) AS n FROM operations WHERE run_id = ?
       AND status IN ('intent', 'started', 'failed', 'recovery_required')`,
    )
    .get(runId);
  if ((unresolved?.n ?? 0) > 0) {
    return null;
  }
  // Authority recheck at dispatch (start-mode.md:77,94-96): the
  // claim is bound to the mode revision and workspace root that
  // were current at acquisition. A mode switch or workspace move
  // since then holds the claim; the run keeps its checkpoint.
  const project = app
    .statement<{ launch_mode_revision: number; root_path: string }>(
      `SELECT p.launch_mode_revision AS launch_mode_revision, p.root_path AS root_path
       FROM runs r JOIN projects p ON p.id = r.project_id WHERE r.id = ?`,
    )
    .get(runId);
  if (
    project?.launch_mode_revision !== reservation.modeRevision ||
    project?.root_path !== reservation.workspaceRoot
  ) {
    return null;
  }
  // Root identity is part of the shared authority check for every
  // direct worker action: a non-empty root acquired without a
  // valid identity, or whose directory was replaced since
  // acquisition, holds the claim.
  const needsFs =
    (Array.isArray(latest?.readScope) && latest.readScope.length > 0) ||
    (Array.isArray(latest?.steps) &&
      latest.steps.some(
        (s) => Array.isArray(s.checkFiles) && (s.checkFiles as unknown[]).length > 0,
      ));
  if (
    needsFs &&
    reservation.workspaceRoot !== null &&
    reservation.workspaceRoot !== '' &&
    !rootIdentityMatches(reservation.workspaceRoot, reservation.workspaceRootIdentity)
  ) {
    return null;
  }
  return reservation;
}

/** Settle a still-reserved row whose authority was invalidated
 *  after acquisition (mode switch, policy change, root move).
 *  Validation alone would leave it blocking every other run in
 *  the project; settling frees the slot and the run keeps its
 *  checkpoint for a fresh authorization. Returns true when a
 *  stale reservation was settled. */
export function settleStaleReservation(
  app: AppDatabase,
  runId: number,
  releaseId: number,
): boolean {
  const reservation = getWorkerStepReservation(app, releaseId);
  if (reservation?.runId !== runId || reservation?.state !== 'reserved') {
    return false;
  }
  // Only authority invalidation (mode revision or workspace root
  // moved since acquisition) settles the row. Transient holds
  // (unfrozen revision, unresolved operations, non-executing run)
  // keep the reservation so a later valid resume still works.
  const project = app
    .statement<{ launch_mode_revision: number; root_path: string }>(
      `SELECT p.launch_mode_revision AS launch_mode_revision, p.root_path AS root_path
       FROM runs r JOIN projects p ON p.id = r.project_id WHERE r.id = ?`,
    )
    .get(runId);
  const latestSettle = listPlanRevisions(app, runId).at(-1);
  const settleNeedsFs =
    (Array.isArray(latestSettle?.readScope) && latestSettle.readScope.length > 0) ||
    (Array.isArray(latestSettle?.steps) &&
      latestSettle.steps.some(
        (s) => Array.isArray(s.checkFiles) && (s.checkFiles as unknown[]).length > 0,
      ));
  if (
    project?.launch_mode_revision === reservation.modeRevision &&
    project?.root_path === reservation.workspaceRoot &&
    (!settleNeedsFs || rootIdentityMatches(project.root_path, reservation.workspaceRootIdentity))
  ) {
    return false;
  }
  // Atomic hold: all three writes commit together or none do.
  // Only an executing run is rewound to awaiting_plan_approval;
  // a run awaiting a command decision keeps its pending
  // decision (the operator resolves it through the normal
  // route, after which Proceed reauthorizes).
  return withWriteTransaction(app, () => {
    const res = app
      .statement(
        "UPDATE worker_step_reservations SET state = 'settled' WHERE run_id = ? AND release_id = ? AND state = 'reserved'",
      )
      .run(runId, releaseId);
    if (res.changes === 0) {
      return false;
    }
    app
      .statement(
        "UPDATE execution_releases SET state = 'held', mode = 'manual', mode_revision = ? WHERE id = ? AND state = 'released'",
      )
      .run(project!.launch_mode_revision, releaseId);
    app
      .statement(
        "UPDATE runs SET state = 'awaiting_plan_approval', state_version = state_version + 1 WHERE id = ? AND state = 'executing'",
      )
      .run(runId);
    return true;
  });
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
  // Launch ownership is not only 'dispatched': a plan can be committed
  // while the intent is still claimed/sent (dispatcher marks dispatched
  // only after planRun returns) or held/pending. Any non-terminal
  // intent proves launch ownership — treating only 'dispatched' as
  // owned let approval fall through to the legacy executing transition
  // during the claimed window, bypassing the release gate. Absent /
  // terminal intents (failed/superseded) keep the legacy behaviour.
  const intent = app
    .statement<{ mode: string; mode_revision: number }>(
      "SELECT mode, mode_revision FROM planning_intents WHERE run_id = ? AND state IN ('dispatched', 'claimed', 'held', 'pending') ORDER BY id DESC LIMIT 1",
    )
    .get(runId);
  if (intent === undefined) {
    return false;
  }
  // A fresh approval supersedes any older unreleased release for this
  // run (stale revision / stale tab): only the newest release is
  // actionable, and it is bound to the approved revision.
  supersedeReleasesForRun(app, runId, deps, 'replaced-by-newer-approval');
  if (
    app
      .statement('SELECT 1 AS one FROM execution_releases WHERE run_id = ? AND plan_revision = ?')
      .get(runId, planRevision) !== undefined
  ) {
    return true; // duplicate approval path: release already recorded
  }
  // Decide from the project's CURRENT mode/revision, not the intent's
  // snapshot: a YOLO->Manual switch (or re-enable) before approval must
  // not resurrect automatic authority from a stale intent. Only a
  // still-current YOLO authority yields a pending (claimable) release;
  // anything else records an explicit Manual hold bound to the
  // current revision, so Proceed stays available and claims refuse.
  const run = getRun(app, runId);
  const current = run !== undefined ? getLaunchMode(app, run.projectId) : undefined;
  const automatic = current?.mode === 'yolo' && current.revision === intent.mode_revision;
  const mode: 'manual' | 'yolo' = automatic ? 'yolo' : 'manual';
  const modeRevision = current?.revision ?? intent.mode_revision;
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
      modeRevision,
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
        modeRevision,
      },
    },
    { now: deps.now },
  );
  return true;
}

/**
 * Supersede every unreleased (held|pending) release for a run, plain
 * statements only (caller holds the write transaction). Used when a
 * rejection/replan makes the approved revision stale.
 */
export function supersedeReleasesForRun(
  app: AppDatabase,
  runId: number,
  deps: RunDeps,
  reason: string,
): void {
  const rows = app
    .statement<{ id: number }>(
      "SELECT id FROM execution_releases WHERE run_id = ? AND state IN ('held', 'pending')",
    )
    .all(runId);
  for (const row of rows) {
    app
      .statement(
        "UPDATE execution_releases SET state = 'superseded' WHERE id = ? AND state IN ('held', 'pending')",
      )
      .run(row.id);
    appendEvent(
      app,
      {
        type: 'execution.release-superseded',
        actor: deps.actor,
        runId,
        payload: { releaseId: row.id, runId, reason },
      },
      { now: deps.now },
    );
  }
}

/**
 * Mode switch: revoking automatic authority must not strand a run.
 * Switching to Manual converts pending YOLO releases to `held` (same
 * release id, manually releasable by Proceed) instead of superseding
 * them. Switching to YOLO leaves held Manual releases held — re-enabling
 * YOLO never turns a Manual hold into an automatic release.
 */
export function supersedePendingReleases(
  app: AppDatabase,
  projectId: number,
  deps: RunDeps,
  toMode: 'manual' | 'yolo' = 'manual',
): void {
  if (toMode !== 'manual') {
    return;
  }
  const rows = app
    .statement<{ id: number; run_id: number; mode_revision: number }>(
      `SELECT er.id, er.run_id, er.mode_revision FROM execution_releases er JOIN runs r ON r.id = er.run_id
      WHERE r.project_id = ? AND er.state = 'pending' AND er.mode = 'yolo'`,
    )
    .all(projectId);
  // Reauthorize against CURRENT authority: a demoted hold must
  // carry the project's current mode revision, or Proceed would
  // reserve a stale revision that claim validation then rejects
  // (and the reserved row would block other runs in the project).
  const currentRevision = app
    .statement<{ launch_mode_revision: number }>(
      'SELECT launch_mode_revision FROM projects WHERE id = ?',
    )
    .get(projectId)?.launch_mode_revision;
  for (const row of rows) {
    app
      .statement(
        "UPDATE execution_releases SET state = 'held', mode = 'manual', mode_revision = ? WHERE id = ? AND state = 'pending'",
      )
      .run(currentRevision ?? row.mode_revision, row.id);
    appendEvent(
      app,
      {
        type: 'execution.release-held',
        actor: deps.actor,
        runId: row.run_id,
        payload: { releaseId: row.id, runId: row.run_id, reason: 'mode-changed-to-manual' },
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
  | {
      kind: 'resume-worker-step';
      releaseId: number;
      state: string;
      stepId: string;
      expectedApprovalCount: number;
    }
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
    // Recoverable worker work: a released run with no proposal yet may
    // have lost the browser's post-Proceed worker request (tab closed,
    // response lost). Offer the durable, release-bound resume step so
    // reload/restart recovers it instead of stranding the run.
    const release = getLatestRelease(app, runId);
    // Durable hold after authority invalidation: the reservation
    // was settled and the release re-held at current authority, so
    // Proceed (fresh authorization) is the recovery path — not a
    // Resume that would fail validation forever.
    if (release !== null && release.state === 'held') {
      return {
        kind: 'release-approved-step',
        releaseId: release.id,
        release,
        expectedRunVersion: run.stateVersion,
      };
    }
    const hasProposal =
      app.statement('SELECT 1 AS one FROM proposals WHERE run_id = ? LIMIT 1').get(runId) !==
      undefined;
    if (release !== null && release.state === 'released' && !hasProposal) {
      const approvalCount = Number(
        app
          .statement<{ n: number }>('SELECT COUNT(*) AS n FROM command_approvals WHERE run_id = ?')
          .get(runId)!.n,
      );
      return {
        kind: 'resume-worker-step',
        releaseId: release.id,
        state: run.state,
        stepId: workerResumeStepId(runId, release.id, approvalCount, release.generation),
        expectedApprovalCount: approvalCount,
      };
    }
    return { kind: 'inspect-activity', state: run.state };
  }
  return { kind: 'none', state: run.state };
}

/** Server-issued resume step identity, bound to run + release +
 * dispatch generation + command-approval progression. A retry
 * carrying an older identity is a replay of an already-superseded
 * step, never a fresh action — reauthorization bumps the
 * generation, so a delayed pre-move Resume cannot act on the
 * replacement workspace. */
export function workerResumeStepId(
  runId: number,
  releaseId: number,
  approvalCount: number,
  generation = 0,
): string {
  return `resume-step-${String(runId)}-${String(releaseId)}-${String(generation)}-${String(approvalCount)}`;
}

function doRelease(
  app: AppDatabase,
  release: ExecutionRelease,
  expectedRunVersion: number,
  deps: RunDeps,
): { run: RunRecord; duplicate: boolean } {
  // D6c: a persisted host drain stops new release claims before any write.
  assertClaimsAllowed(app);
  const run = getRun(app, release.runId);
  if (run === undefined) {
    throw new Error(`run ${release.runId} not found`);
  }
  if (release.state === 'released' && run.state === 'executing') {
    return { run, duplicate: true };
  }
  // Reauthorization after an authority hold: a held release on an
  // executing run (invalidation during a prompt, decision already
  // resolved) is a fresh authorization, not a duplicate.
  const reauthorizing = release.state === 'held' && run.state === 'executing';
  if (
    (!reauthorizing && run.state !== 'awaiting_plan_approval') ||
    run.stateVersion !== expectedRunVersion
  ) {
    throw new Error(
      `stale run version: expected ${expectedRunVersion}, current ${run.stateVersion} (${run.state})`,
    );
  }
  const plan = getPlanRevision(app, release.runId, release.planRevision);
  if (!plan?.frozen) {
    throw new Error('approved plan revision is not frozen');
  }
  // Bind to the CURRENT latest revision: a release for an older
  // revision (stale tab / reject-replan) must never start work, even
  // with a fresh run version.
  // Capacity: at most one live worker step per run. A second release
  // for the same run must wait for the current reservation to settle
  // rather than stacking concurrent worker authority.
  const liveReservation = app
    .statement<{ id: number }>(
      "SELECT id FROM worker_step_reservations WHERE run_id = ? AND state = 'reserved' LIMIT 1",
    )
    .get(release.runId);
  if (liveReservation !== undefined) {
    throw new Error(
      `run ${release.runId} already has a live worker-step reservation (${liveReservation.id}); release is blocked until it settles`,
    );
  }
  // One worker slot per project: a second run in the same project
  // must hold until the current reservation settles, so two runs
  // never hold concurrent worker authority on one workspace.
  const projectSlot = app
    .statement<{ id: number }>(
      `SELECT wr.id AS id FROM worker_step_reservations wr
       JOIN runs r ON r.id = wr.run_id
       WHERE wr.state = 'reserved' AND r.project_id = ? AND wr.run_id <> ? LIMIT 1`,
    )
    .get(run.projectId, release.runId);
  if (projectSlot !== undefined) {
    throw new Error(
      `project ${run.projectId} already has a live worker-step reservation (${projectSlot.id}); release is held until it settles`,
    );
  }
  const latest = listPlanRevisions(app, release.runId).at(-1);
  if (latest?.revision !== release.planRevision) {
    throw new Error(
      `release ${release.id} targets stale plan revision ${release.planRevision} (latest is ${String(latest?.revision ?? 'none')})`,
    );
  }
  // Acquire the root identity BEFORE claiming: a filesystem-
  // dependent release on an absent/unreadable root holds (the
  // release stays held/pending) instead of reserving NULL, which
  // would match any future directory at the same pathname.
  const workspaceRootForClaim =
    app
      .statement<{ root_path: string }>('SELECT root_path FROM projects WHERE id = ?')
      .get(run.projectId)?.root_path ?? null;
  const acquiredIdentity = rootIdentity(workspaceRootForClaim);
  const needsFs =
    (Array.isArray(plan?.readScope) && plan.readScope.length > 0) ||
    (Array.isArray(plan?.steps) &&
      plan.steps.some(
        (s) => Array.isArray(s.checkFiles) && (s.checkFiles as unknown[]).length > 0,
      ));
  if (
    needsFs &&
    workspaceRootForClaim !== null &&
    workspaceRootForClaim !== '' &&
    acquiredIdentity === null
  ) {
    throw new Error(
      `workspace root ${workspaceRootForClaim} is unavailable; release held until the root exists`,
    );
  }
  const claimed = app
    .statement(
      "UPDATE execution_releases SET state = 'released', released_at = ?, generation = generation + 1 WHERE id = ? AND state IN ('held','pending')",
    )
    .run((deps.now?.() ?? new Date()).toISOString(), release.id);
  if (Number(claimed.changes) !== 1) {
    throw new Error('release was already claimed by another operator');
  }
  // Reauthorize a deliberate Proceed against CURRENT authority:
  // a hold recorded before a mode switch carries a stale revision;
  // reserve (and record) the current project revision instead of
  // minting a reservation claim validation would reject.
  const current = getLaunchMode(app, run.projectId);
  const effectiveModeRevision = release.state === 'held' ? current.revision : release.modeRevision;
  if (effectiveModeRevision !== release.modeRevision) {
    app
      .statement('UPDATE execution_releases SET mode_revision = ? WHERE id = ?')
      .run(effectiveModeRevision, release.id);
  }
  // Reserve the version-bound worker step atomically with the
  // release, BEFORE entering executing: worker endpoints validate
  // against this server-side reservation, never client keys alone.
  const workspaceRoot = workspaceRootForClaim;
  app
    .statement(
      `INSERT INTO worker_step_reservations
         (run_id, release_id, plan_revision, state, created_at, mode_revision, workspace_root, workspace_root_identity)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      release.runId,
      release.id,
      release.planRevision,
      'reserved',
      (deps.now?.() ?? new Date()).toISOString(),
      effectiveModeRevision,
      workspaceRoot,
      acquiredIdentity,
    );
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
  if (reauthorizing) {
    // Already executing (prompt resolved): no executing->executing
    // edge exists. Bump version only, preserving state.
    const bump = app
      .statement(
        'UPDATE runs SET state_version = state_version + 1, updated_at = ? WHERE id = ? AND state = ? AND state_version = ?',
      )
      .run(
        (deps.now?.() ?? new Date()).toISOString(),
        release.runId,
        'executing',
        expectedRunVersion,
      );
    if (Number(bump.changes) !== 1) {
      throw new Error(`stale run version: expected ${expectedRunVersion} (${run.state})`);
    }
    const updated = getRun(app, release.runId);
    if (!updated) {
      throw new Error(`run ${release.runId} not found`);
    }
    return { run: updated, duplicate: false };
  }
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
  runId: number,
  releaseId: number,
  expectedRunVersion: number,
  deps: RunDeps,
): { run: RunRecord; duplicate: boolean } {
  return withWriteTransaction(app, () => {
    const release = getRelease(app, releaseId);
    if (release === null) {
      throw new Error(`release ${releaseId} not found`);
    }
    // Bind to the URL run BEFORE any return or mutation: a release
    // belonging to another run is refused (409) with no state change.
    if (release.runId !== runId) {
      throw new Error(`release ${releaseId} does not belong to run ${runId}`);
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
  runId: number,
  releaseId: number,
  deps: RunDeps,
): { run: RunRecord; duplicate: boolean } | null {
  return withWriteTransaction(app, () => {
    const release = getRelease(app, releaseId);
    if (release?.runId !== runId) {
      return null;
    }
    if (release.state !== 'pending') {
      return null;
    }
    const run = getRun(app, release.runId);
    if (run === undefined) {
      return null;
    }
    const current = getLaunchMode(app, run.projectId);
    if (current.mode !== 'yolo' || current.revision !== release.modeRevision) {
      // Stale automatic authority must not strand the work: demote to a
      // Manual hold (same id) so explicit Proceed remains available.
      app
        .statement(
          "UPDATE execution_releases SET state = 'held', mode = 'manual', mode_revision = ? WHERE id = ? AND state = 'pending'",
        )
        .run(current.revision, release.id);
      appendEvent(
        app,
        {
          type: 'execution.release-held',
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
