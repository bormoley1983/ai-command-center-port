/**
 * Planning dispatcher (P02): claims durable planning intents and runs the
 * existing planRun outside any write transaction. Claim is a short
 * transaction; planning itself is long-lived, so a crash between claim
 * and dispatch leaves a claimed intent the operator can re-run, never a
 * half-written launch. P03 Proceed/release is out of scope here.
 *
 * Invoked only from the explicit Start (POST task-launches) route — no
 * automatic scheduling. A failed planRun releases the intent back to
 * pending so a retry is recoverable; a settings-revision change since
 * the launch was frozen holds the intent instead of planning on stale
 * assignments.
 */
import type { AppDatabase } from '../db/database.js';
import {
  claimNextPlanningIntent,
  getFrozenRequest,
  holdPlanningIntent,
  markPlanningIntentDispatched,
  releasePlanningIntent,
} from './store.js';
import { getRun } from '../runs/store.js';
import { loadProviderSettings } from '../provider/settings.js';
import { planRun, type PlanRunDeps } from '../runs/planner.js';

export interface DispatchResult {
  planningIntentId: number;
  runId: number;
  dispatched: boolean;
  held?: boolean;
}

export async function dispatchNextPlanningIntent(
  app: AppDatabase,
  deps: PlanRunDeps,
): Promise<DispatchResult | null> {
  const intent = claimNextPlanningIntent(app, deps);
  if (intent === null) {
    return null;
  }
  const run = getRun(app, intent.runId);
  const settings = loadProviderSettings(app);
  if (run === undefined || settings === null) {
    // No event for a missing run: events FK-reference runs.
    releasePlanningIntent(app, intent.id, deps, run === undefined ? { withEvent: false } : {});
    return { planningIntentId: intent.id, runId: intent.runId, dispatched: false };
  }
  const frozen = getFrozenRequest(app, intent.taskLaunchId);
  if (
    frozen !== null &&
    typeof frozen.settingsRevision === 'number' &&
    frozen.settingsRevision !== settings.revision
  ) {
    holdPlanningIntent(app, intent.id, deps, 'settings-changed');
    return { planningIntentId: intent.id, runId: intent.runId, dispatched: false, held: true };
  }
  try {
    await planRun(
      app,
      settings,
      {
        runId: run.id,
        expectedStateVersion: run.stateVersion,
        localOnly: frozen?.localOnly === true,
      },
      deps,
    );
  } catch {
    releasePlanningIntent(app, intent.id, deps);
    return { planningIntentId: intent.id, runId: intent.runId, dispatched: false };
  }
  markPlanningIntentDispatched(app, intent.id, deps);
  return { planningIntentId: intent.id, runId: intent.runId, dispatched: true };
}
