/**
 * Launch service (P02 D1b). The single writer for launch-mode, queue
 * placement and the launch transaction.
 *
 * - setLaunchMode: one write transaction; mode revision bumps on every
 *   committed switch. Idempotency is layered by the route (runIdempotent).
 * - createTaskLaunch: called inside the route's idempotency transaction
 *   (nested withWriteTransaction is supported). It composes the existing
 *   transaction-aware createCard/createRun helpers, then writes the frozen
 *   request, event and planning intent in the same unit — exactly one
 *   card/run/intent/history entry per idempotency key.
 * - Single foreground run per card: a non-terminal run (other than a
 *   reusable draft with no pending planning intent) refuses with 409.
 * - Placement-only (Manual, or missing provider setup) saves the card in
 *   Queued with NO planning intent — movement alone never launches.
 * - YOLO eligible queue entries create the planning intent together with
 *   placement; the dispatcher claims it later (see dispatcher.ts).
 */
import { randomUUID } from 'node:crypto';
import { assertClaimsAllowed } from '../lifecycle/store.js';
import type { AppDatabase } from '../db/database.js';
import { withWriteTransaction } from '../db/transaction.js';
import { appendEvent } from '../board/events.js';
import { createCard, getCard } from '../board/cards.js';
import { createRun, getRun, listRunsForCard } from '../runs/store.js';
import { isTerminalRunState } from '../runs/lifecycle.js';
import { loadProviderSettings } from '../provider/settings.js';
import { buildLaunchSettingsSummary, type LaunchSettingsSummary } from './settings-summary.js';
import { supersedePendingReleases } from './release.js';
import {
  foregroundRunConflictError,
  invalidLaunchError,
  launchCardNotFoundError,
  launchProjectNotFoundError,
  staleCardRevisionError,
  staleModeRevisionError,
  staleSettingsRevisionError,
} from './errors.js';

export type LaunchMode = 'manual' | 'yolo';

/** How long a claim is exclusively owned before a crashed dispatch may be reclaimed. */
export const CLAIM_LEASE_MS = 60_000;

export interface LaunchModeRecord {
  projectId: number;
  mode: LaunchMode;
  revision: number;
}

export function getLaunchMode(app: AppDatabase, projectId: number): LaunchModeRecord {
  const row = app
    .statement<{ launch_mode: string; launch_mode_revision: number }>(
      'SELECT launch_mode, launch_mode_revision FROM projects WHERE id = ?',
    )
    .get(projectId);
  if (row === undefined) {
    throw launchProjectNotFoundError(projectId);
  }
  return {
    projectId,
    mode: row.launch_mode === 'yolo' ? 'yolo' : 'manual',
    revision: row.launch_mode_revision,
  };
}

export interface LaunchDeps {
  actor: string;
  now?: () => Date;
}

export function setLaunchMode(
  app: AppDatabase,
  projectId: number,
  input: { mode: LaunchMode; expectedRevision: number },
  deps: LaunchDeps,
): LaunchModeRecord {
  return withWriteTransaction(app, () => {
    const current = getLaunchMode(app, projectId);
    if (input.expectedRevision !== current.revision) {
      throw staleModeRevisionError(input.expectedRevision, current.revision);
    }
    const next = current.revision + 1;
    app
      .statement('UPDATE projects SET launch_mode = ?, launch_mode_revision = ? WHERE id = ?')
      .run(input.mode, next, projectId);
    supersedePendingReleases(app, projectId, deps, input.mode);
    appendEvent(
      app,
      {
        type: 'launch.mode-changed',
        actor: deps.actor,
        payload: { projectId, from: current.mode, to: input.mode, revision: next },
      },
      { now: deps.now },
    );
    return { projectId, mode: input.mode, revision: next };
  });
}

export interface TaskLaunchInput {
  /** Existing card variant. */
  cardId?: number;
  expectedCardRevision?: number;
  /** New card variant. */
  title?: string;
  details?: string;
  goal: string;
  inQueue: boolean;
  /** Explicit launch intent (Start / Create-and-plan / YOLO queue entry). */
  startPlanning: boolean;
  expectedModeRevision: number;
  requestedRoute?: 'local-only' | 'any';
  /** Settings revision from the launch preview; stale values reject. */
  expectedSettingsRevision?: number | null;
}

export interface TaskLaunchReceipt {
  receiptId: string;
  projectId: number;
  cardId: number;
  runId: number;
  mode: LaunchMode;
  modeRevision: number;
  placementOnly: boolean;
  planningIntentId: number | null;
  reason?: string;
  settingsSummary: LaunchSettingsSummary;
  frozenRequest: Record<string, unknown>;
  createdAt: string;
}

export function createTaskLaunch(
  app: AppDatabase,
  projectId: number,
  input: TaskLaunchInput,
  deps: LaunchDeps,
): TaskLaunchReceipt {
  const goal = input.goal.trim();
  if (goal === '') {
    throw invalidLaunchError('goal must not be empty');
  }
  if (input.cardId === undefined && (input.title === undefined || input.title.trim() === '')) {
    throw invalidLaunchError('title is required for a new card');
  }
  if (input.cardId !== undefined && input.expectedCardRevision === undefined) {
    throw invalidLaunchError('expectedCardRevision is required for an existing card');
  }
  const now = (deps.now?.() ?? new Date()).toISOString();

  return withWriteTransaction(app, () => {
    const modeRecord = getLaunchMode(app, projectId);
    if (input.expectedModeRevision !== modeRecord.revision) {
      throw staleModeRevisionError(input.expectedModeRevision, modeRecord.revision);
    }
    const projectRow = app
      .statement<{ git_detected: number }>('SELECT git_detected FROM projects WHERE id = ?')
      .get(projectId);
    let cardId: number;
    if (input.cardId !== undefined) {
      const card = getCard(app, input.cardId);
      if (card?.projectId !== projectId) {
        throw launchCardNotFoundError(input.cardId);
      }
      if (
        input.expectedCardRevision === undefined ||
        card.revision !== input.expectedCardRevision
      ) {
        throw staleCardRevisionError(input.expectedCardRevision ?? -1, card.revision);
      }
      cardId = card.id;
      // Foreground-run rule.
      const runs = listRunsForCard(app, cardId);
      const active = runs.find((r) => !isTerminalRunState(r.state));
      if (active !== undefined) {
        const pendingIntent = app
          .statement<{ id: number }>(
            "SELECT id FROM planning_intents WHERE run_id = ? AND state = 'pending'",
          )
          .get(active.id);
        // A claimed intent is owned by a live or crashed dispatch.
        // Never mint a second intent for the same run: the recorded
        // launch is recoverable only through its own continuation.
        const claimedIntent = app
          .statement<{ id: number }>(
            "SELECT id FROM planning_intents WHERE run_id = ? AND state = 'claimed'",
          )
          .get(active.id);
        if (claimedIntent !== undefined) {
          throw foregroundRunConflictError(cardId, active.id, active.state);
        }
        // An idle draft saved by placement (or by a Start that found the
        // provider unconfigured) is Start-able: reuse it and mint the
        // planning intent now. Only a pending intent or a non-draft
        // active run conflicts.
        const reusable = active.state === 'draft' && pendingIntent === undefined;
        if (!reusable) {
          throw foregroundRunConflictError(cardId, active.id, active.state);
        }
        // Bind the draft to the accepted goal: the planner plans the
        // run's stored goal, so a changed goal must refuse, not silently
        // plan the old one under a new receipt.
        const draftRun = getRun(app, active.id);
        if (draftRun !== undefined && draftRun.goal !== goal) {
          throw invalidLaunchError(
            'goal differs from the saved draft for this card. Save a new placement or Start with the saved goal.',
          );
        }
      }
      if (input.inQueue) {
        const queueOrder =
          (app
            .statement<{ m: number | null }>(
              'SELECT MAX(queue_order) AS m FROM cards WHERE project_id = ? AND in_queue = 1',
            )
            .get(projectId)?.m ?? 0) + 1;
        app
          .statement(
            'UPDATE cards SET in_queue = 1, queue_order = ?, revision = ?, updated_at = ? WHERE id = ?',
          )
          .run(queueOrder, card.revision + 1, now, cardId);
        appendEvent(
          app,
          {
            type: 'launch.placement-saved',
            actor: deps.actor,
            payload: { cardId, projectId, inQueue: true, mode: modeRecord.mode },
          },
          { now: deps.now },
        );
      }
    } else {
      const card = createCard(
        app,
        {
          projectId,
          title: input.title!.trim(),
          details: input.details?.trim() ?? '',
        },
        { actor: deps.actor, now: deps.now },
      );
      cardId = card.id;
      if (input.inQueue) {
        const queueOrder =
          (app
            .statement<{ m: number | null }>(
              'SELECT MAX(queue_order) AS m FROM cards WHERE project_id = ? AND in_queue = 1',
            )
            .get(projectId)?.m ?? 0) + 1;
        app
          .statement('UPDATE cards SET in_queue = 1, queue_order = ? WHERE id = ?')
          .run(queueOrder, cardId);
      }
    }

    // Draft run (new; reusable-draft path above only reaches here when
    // startPlanning is false and the run is already draft — create a new
    // run only when no draft exists, else reuse it).
    const existingDraft = listRunsForCard(app, cardId).find((r) => r.state === 'draft');
    const run = existingDraft ?? createRun(app, { cardId, projectId, goal }, deps);

    const settings = loadProviderSettings(app);
    const summary = buildLaunchSettingsSummary({
      settings,
      gitDetected: projectRow?.git_detected === 1,
      requestedRoute: input.requestedRoute,
    });
    const frozenRequest: Record<string, unknown> = {
      goal,
      projectId,
      cardId,
      runId: run.id,
      mode: modeRecord.mode,
      modeRevision: modeRecord.revision,
      requestedRoute: input.requestedRoute ?? 'any',
      settingsRevision: settings?.revision ?? null,
      workerModel: summary.workerModel,
      reviewerModel: summary.reviewerModel,
      coordinatorModel: summary.coordinatorModel,
      assignment: summary.assignment,
      localOnly: summary.localOnly,
    };

    if (input.startPlanning) {
      // The preview revision is required for planning, and null is a real
      // setup state (no provider configured, revision 0) — never bypassed.
      if (input.expectedSettingsRevision === undefined) {
        throw invalidLaunchError('expectedSettingsRevision is required when starting planning');
      }
      const expected = input.expectedSettingsRevision ?? 0;
      const actual = settings?.revision ?? 0;
      if (expected !== actual) {
        throw staleSettingsRevisionError(expected, actual);
      }
    }
    const placementOnly = !input.startPlanning || settings === null;
    if (
      input.startPlanning &&
      settings !== null &&
      (summary.workerModel === null ||
        summary.reviewerModel === null ||
        summary.coordinatorModel === null)
    ) {
      throw invalidLaunchError(
        `provider assignment incomplete: coordinator=${summary.coordinatorModel ?? 'unresolved'}, worker=${summary.workerModel ?? 'unresolved'}, reviewer=${summary.reviewerModel ?? 'unresolved'}. Configure role assignments before planning.`,
      );
    }
    const receiptId = randomUUID();
    const launchResult = app
      .statement(
        `INSERT INTO task_launches
           (receipt_id, idempotency_key, project_id, card_id, run_id, goal, mode,
            mode_revision, settings_summary_json, frozen_request_json, placement_only, created_at)
         VALUES (?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        receiptId,
        projectId,
        cardId,
        run.id,
        goal,
        modeRecord.mode,
        modeRecord.revision,
        JSON.stringify(summary),
        JSON.stringify(frozenRequest),
        placementOnly ? 1 : 0,
        now,
      );
    const taskLaunchId = Number(launchResult.lastInsertRowid);

    let planningIntentId: number | null = null;
    if (!placementOnly) {
      const intentResult = app
        .statement(
          `INSERT INTO planning_intents (task_launch_id, run_id, mode, mode_revision, state, created_at)
           VALUES (?, ?, ?, ?, 'pending', ?)`,
        )
        .run(taskLaunchId, run.id, modeRecord.mode, modeRecord.revision, now);
      planningIntentId = Number(intentResult.lastInsertRowid);
      appendEvent(
        app,
        {
          type: 'planning.requested',
          actor: deps.actor,
          runId: run.id,
          payload: { runId: run.id, cardId, projectId, planningIntentId, mode: modeRecord.mode },
        },
        { now: deps.now },
      );
    }

    appendEvent(
      app,
      {
        type: placementOnly ? 'launch.placement-saved' : 'launch.requested',
        actor: deps.actor,
        runId: run.id,
        payload: {
          receiptId,
          taskLaunchId,
          runId: run.id,
          cardId,
          projectId,
          mode: modeRecord.mode,
          placementOnly,
          planningIntentId,
          reason:
            placementOnly && settings === null && input.startPlanning
              ? 'provider-not-configured'
              : undefined,
        },
      },
      { now: deps.now },
    );

    return {
      receiptId,
      projectId,
      cardId,
      runId: run.id,
      mode: modeRecord.mode,
      modeRevision: modeRecord.revision,
      placementOnly,
      planningIntentId,
      ...(placementOnly && settings === null && input.startPlanning
        ? { reason: 'provider-not-configured' }
        : {}),
      settingsSummary: summary,
      frozenRequest,
      createdAt: now,
    };
  });
}

export interface PlanningIntentRecord {
  id: number;
  taskLaunchId: number;
  runId: number;
  mode: LaunchMode;
  modeRevision: number;
  state: string;
  createdAt: string;
  claimedAt: string | null;
  dispatchedAt: string | null;
  /** Ownership generation: bumped on every claim; completion/release CAS on it. */
  generation: number;
  /** Send boundary: set immediately before the provider call; non-null means send is uncertain. */
  sentAt: string | null;
}

interface PlanningIntentRow {
  id: number;
  task_launch_id: number;
  run_id: number;
  mode: string;
  mode_revision: number;
  state: string;
  created_at: string;
  claimed_at: string | null;
  dispatched_at: string | null;
  generation: number;
  sent_at: string | null;
}

export function getFrozenRequest(
  app: AppDatabase,
  taskLaunchId: number,
): Record<string, unknown> | null {
  const row = app
    .statement<{ frozen_request_json: string }>(
      'SELECT frozen_request_json FROM task_launches WHERE id = ?',
    )
    .get(taskLaunchId);
  return row === undefined
    ? null
    : (JSON.parse(row.frozen_request_json) as Record<string, unknown>);
}

export function holdPlanningIntent(
  app: AppDatabase,
  planningIntentId: number,
  deps: LaunchDeps,
  reason: string,
  generation?: number,
): void {
  withWriteTransaction(app, () => {
    const where =
      generation === undefined
        ? "id = ? AND state = 'claimed'"
        : "id = ? AND state = 'claimed' AND generation = ?";
    app
      .statement(`UPDATE planning_intents SET state = 'held' WHERE ${where}`)
      .run(...(generation === undefined ? [planningIntentId] : [planningIntentId, generation]));
    appendEvent(
      app,
      { type: 'planning.held', actor: deps.actor, payload: { planningIntentId, reason } },
      { now: deps.now },
    );
  });
}

export function releasePlanningIntent(
  app: AppDatabase,
  planningIntentId: number,
  deps: LaunchDeps,
  opts: { withEvent?: boolean } = {},
  generation?: number,
): void {
  withWriteTransaction(app, () => {
    const where =
      generation === undefined
        ? "id = ? AND state = 'claimed'"
        : "id = ? AND state = 'claimed' AND generation = ?";
    const row = app
      .statement<{ run_id: number }>(
        `UPDATE planning_intents SET state = 'pending', claimed_at = NULL, sent_at = NULL WHERE ${where} RETURNING run_id`,
      )
      .get(...(generation === undefined ? [planningIntentId] : [planningIntentId, generation]));
    if (row !== undefined && opts.withEvent !== false) {
      appendEvent(
        app,
        {
          type: 'planning.released',
          actor: deps.actor,
          runId: row.run_id,
          payload: { planningIntentId, runId: row.run_id },
        },
        { now: deps.now },
      );
    }
  });
}

export function failPlanningIntent(
  app: AppDatabase,
  planningIntentId: number,
  deps: LaunchDeps,
  reason: string,
  generation?: number,
): boolean {
  return withWriteTransaction(app, () => {
    const where =
      generation === undefined
        ? "id = ? AND state = 'claimed'"
        : "id = ? AND state = 'claimed' AND generation = ?";
    const row = app
      .statement<{ run_id: number }>(
        `UPDATE planning_intents SET state = 'failed' WHERE ${where} RETURNING run_id`,
      )
      .get(...(generation === undefined ? [planningIntentId] : [planningIntentId, generation]));
    if (row !== undefined) {
      appendEvent(
        app,
        {
          type: 'planning.failed',
          actor: deps.actor,
          runId: row.run_id,
          payload: { planningIntentId, runId: row.run_id, reason },
        },
        { now: deps.now },
      );
    }
    return row !== undefined;
  });
}
export function supersedePlanningIntent(
  app: AppDatabase,
  planningIntentId: number,
  deps: LaunchDeps,
  reason: string,
): boolean {
  return withWriteTransaction(app, () => {
    // Only unsent intents may be superseded; sent claims keep ownership.
    const row = app
      .statement<{ run_id: number }>(
        `UPDATE planning_intents SET state = 'superseded', claimed_at = NULL WHERE id = ? AND state IN ('pending','claimed') AND sent_at IS NULL RETURNING run_id`,
      )
      .get(planningIntentId);
    if (row !== undefined) {
      appendEvent(
        app,
        {
          type: 'planning.superseded',
          actor: deps.actor,
          runId: row.run_id,
          payload: { planningIntentId, runId: row.run_id, reason },
        },
        { now: deps.now },
      );
    }
    return row !== undefined;
  });
}
export function listPlanningIntents(app: AppDatabase, runId?: number): PlanningIntentRecord[] {
  const rows: PlanningIntentRow[] =
    runId === undefined
      ? app.statement<PlanningIntentRow>('SELECT * FROM planning_intents ORDER BY id').all()
      : app
          .statement<PlanningIntentRow>(
            'SELECT * FROM planning_intents WHERE run_id = ? ORDER BY id',
          )
          .all(runId);
  return rows.map((r: PlanningIntentRow) => ({
    id: r.id,
    taskLaunchId: r.task_launch_id,
    runId: r.run_id,
    mode: r.mode === 'yolo' ? 'yolo' : 'manual',
    modeRevision: r.mode_revision,
    state: r.state,
    createdAt: r.created_at,
    claimedAt: r.claimed_at,
    dispatchedAt: r.dispatched_at,
    generation: r.generation,
    sentAt: r.sent_at,
  }));
}

export function claimNextPlanningIntent(
  app: AppDatabase,
  deps: LaunchDeps,
): PlanningIntentRecord | null {
  const now = (deps.now?.() ?? new Date()).toISOString();
  return withWriteTransaction(app, () => {
    const row = app
      .statement<PlanningIntentRow>(
        "SELECT * FROM planning_intents WHERE state = 'pending' ORDER BY id LIMIT 1",
      )
      .get();
    if (row === undefined) {
      return null;
    }
    // Re-check mode at the ownership boundary: a YOLO intent created under
    // an older mode revision holds if YOLO has since been disabled.
    const projectId = app
      .statement<{ project_id: number }>('SELECT project_id FROM runs WHERE id = ?')
      .get(row.run_id)?.project_id;
    if (projectId !== undefined && row.mode === 'yolo') {
      const current = getLaunchMode(app, projectId);
      if (current.mode !== 'yolo' || current.revision !== row.mode_revision) {
        app.statement("UPDATE planning_intents SET state = 'held' WHERE id = ?").run(row.id);
        appendEvent(
          app,
          {
            type: 'planning.held',
            actor: deps.actor,
            runId: row.run_id,
            payload: { planningIntentId: row.id, runId: row.run_id, reason: 'mode-changed' },
          },
          { now: deps.now },
        );
        return null;
      }
    }
    app
      .statement(
        "UPDATE planning_intents SET state = 'claimed', claimed_at = ?, generation = generation + 1, sent_at = NULL WHERE id = ? AND state = 'pending'",
      )
      .run(now, row.id);
    // Orphaned intents (run deleted out-of-band) cannot append an event
    // (events FK-reference runs); the dispatcher releases them silently.
    const runExists =
      app.statement('SELECT 1 AS one FROM runs WHERE id = ?').get(row.run_id) !== undefined;
    if (runExists) {
      appendEvent(
        app,
        {
          type: 'planning.claimed',
          actor: deps.actor,
          runId: row.run_id,
          payload: { planningIntentId: row.id, runId: row.run_id },
        },
        { now: deps.now },
      );
    }
    return {
      id: row.id,
      taskLaunchId: row.task_launch_id,
      runId: row.run_id,
      mode: 'yolo',
      modeRevision: row.mode_revision,
      state: 'claimed',
      createdAt: row.created_at,
      claimedAt: now,
      dispatchedAt: null,
      generation: row.generation + 1,
      sentAt: null,
    };
  });
}

/**
 * Claim one specific committed intent (not the global oldest pending).
 * Claimed intents can be reclaimed by their owner Start/recovery path;
 * pending intents claim normally. Returns null when the intent is in a
 * terminal state (dispatched/held) or does not exist.
 */
export function claimPlanningIntent(
  app: AppDatabase,
  planningIntentId: number,
  deps: LaunchDeps,
): PlanningIntentRecord | null {
  const now = (deps.now?.() ?? new Date()).toISOString();
  return withWriteTransaction(app, () => {
    // D6c: a persisted host drain stops new planning claims inside the
    // claim transaction, before any state change.
    assertClaimsAllowed(app);
    const row = app
      .statement<PlanningIntentRow>('SELECT * FROM planning_intents WHERE id = ?')
      .get(planningIntentId);
    if (row?.state !== 'pending') {
      // A claimed intent is exclusively owned only while its claim is
      // fresh. A claim older than the lease belongs to a crashed
      // dispatch and may be reclaimed by the explicit recovery path;
      // a fresh claim is never stolen.
      if (row?.state !== 'claimed' || row.claimed_at === null) {
        return null;
      }
      const claimedAtMs = Date.parse(row.claimed_at);
      const nowMs = deps.now !== undefined ? deps.now().getTime() : Date.now();
      if (Number.isNaN(claimedAtMs) || nowMs - claimedAtMs <= CLAIM_LEASE_MS) {
        return null;
      }
    }
    // Sent ownership wins over every other check: a claim past the
    // send boundary may still be completing, so it must never be
    // held or reclaimed here. Only unsent stale claims fall through.
    if (row.state === 'claimed' && row.sent_at !== null) {
      return null;
    }
    // Re-check mode at the ownership boundary: a YOLO intent created
    // under an older mode revision holds if YOLO has since been disabled.
    const projectId = app
      .statement<{ project_id: number }>('SELECT project_id FROM runs WHERE id = ?')
      .get(row.run_id)?.project_id;
    if (projectId !== undefined && row.mode === 'yolo') {
      const current = getLaunchMode(app, projectId);
      if (current.mode !== 'yolo' || current.revision !== row.mode_revision) {
        app.statement("UPDATE planning_intents SET state = 'held' WHERE id = ?").run(row.id);
        const runExists =
          app.statement('SELECT 1 AS one FROM runs WHERE id = ?').get(row.run_id) !== undefined;
        if (runExists) {
          appendEvent(
            app,
            {
              type: 'planning.held',
              actor: deps.actor,
              runId: row.run_id,
              payload: { planningIntentId: row.id, runId: row.run_id, reason: 'mode-changed' },
            },
            { now: deps.now },
          );
        }
        return null;
      }
    }
    const claimed = app
      .statement(
        "UPDATE planning_intents SET state = 'claimed', claimed_at = ?, generation = generation + 1, sent_at = NULL WHERE id = ? AND state IN ('pending', 'claimed')",
      )
      .run(now, row.id);
    if (claimed.changes === 0) {
      return null;
    }
    const runExists =
      app.statement('SELECT 1 AS one FROM runs WHERE id = ?').get(row.run_id) !== undefined;
    if (runExists) {
      appendEvent(
        app,
        {
          type: 'planning.claimed',
          actor: deps.actor,
          runId: row.run_id,
          payload: { planningIntentId: row.id, runId: row.run_id },
        },
        { now: deps.now },
      );
    }
    return {
      id: row.id,
      taskLaunchId: row.task_launch_id,
      runId: row.run_id,
      mode: row.mode as LaunchMode,
      modeRevision: row.mode_revision,
      state: 'claimed',
      createdAt: row.created_at,
      claimedAt: now,
      dispatchedAt: null,
      generation: row.generation + 1,
      sentAt: null,
    };
  });
}

export function getPlanningIntent(
  app: AppDatabase,
  planningIntentId: number,
): PlanningIntentRecord | null {
  const row = app
    .statement<PlanningIntentRow>('SELECT * FROM planning_intents WHERE id = ?')
    .get(planningIntentId);
  return row === undefined
    ? null
    : {
        id: row.id,
        taskLaunchId: row.task_launch_id,
        runId: row.run_id,
        mode: row.mode as LaunchMode,
        modeRevision: row.mode_revision,
        state: row.state as PlanningIntentRecord['state'],
        createdAt: row.created_at,
        claimedAt: row.claimed_at,
        dispatchedAt: row.dispatched_at,
        generation: row.generation,
        sentAt: row.sent_at,
      };
}

/**
 * Record the send boundary for the claiming generation. Returns false
 * when the claim was superseded — the caller must not send.
 */
export function markPlanningIntentSent(
  app: AppDatabase,
  planningIntentId: number,
  generation: number,
  deps: LaunchDeps,
): boolean {
  const now = (deps.now?.() ?? new Date()).toISOString();
  const result = app
    .statement(
      "UPDATE planning_intents SET sent_at = ? WHERE id = ? AND state = 'claimed' AND generation = ?",
    )
    .run(now, planningIntentId, generation);
  return Number(result.changes) === 1;
}

export function markPlanningIntentDispatched(
  app: AppDatabase,
  planningIntentId: number,
  deps: LaunchDeps,
  generation?: number,
): boolean {
  const now = (deps.now?.() ?? new Date()).toISOString();
  let transitionedChanges = 0;
  withWriteTransaction(app, () => {
    const row = app
      .statement<{ run_id: number }>('SELECT run_id FROM planning_intents WHERE id = ?')
      .get(planningIntentId);
    const where =
      generation === undefined
        ? "id = ? AND state = 'claimed'"
        : "id = ? AND state = 'claimed' AND generation = ?";
    const transitioned = app
      .statement(
        `UPDATE planning_intents SET state = 'dispatched', dispatched_at = ? WHERE ${where}`,
      )
      .run(
        ...(generation === undefined
          ? [now, planningIntentId]
          : [now, planningIntentId, generation]),
      );
    transitionedChanges = Number(transitioned.changes);
    if (transitioned.changes > 0 && row !== undefined) {
      appendEvent(
        app,
        {
          type: 'planning.dispatched',
          actor: deps.actor,
          runId: row.run_id,
          payload: { planningIntentId, runId: row.run_id },
        },
        { now: deps.now },
      );
    }
  });
  return transitionedChanges > 0;
}
