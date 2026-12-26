/**
 * Planning dispatcher (P02): claims ONE committed planning intent by ID
 * and runs the existing planRun outside any write transaction. Claim is
 * a short transaction; planning itself is long-lived, so a crash between
 * claim and dispatch leaves a claimed intent the operator's Start or
 * recovery path can reclaim — never a half-written launch. P03
 * Proceed/release is out of scope here.
 *
 * Invoked only from explicit Start / duplicate-Start recovery on POST
 * task-launches — never a global oldest-pending sweep, so one project's
 * Start can never consume another project's intent. Provider failures
 * are truthful: a provider-failed outcome releases the intent instead
 * of marking it dispatched; thrown errors release as well. A crash
 * after send may leave a claimed intent; recovery reclaims it by ID.
 */
import type { AppDatabase } from '../db/database.js';
import {
  claimPlanningIntent,
  getFrozenRequest,
  getPlanningIntent,
  holdPlanningIntent,
  markPlanningIntentDispatched,
  releasePlanningIntent,
} from './store.js';
import { getRun } from '../runs/store.js';
import { loadProviderSettings } from '../provider/settings.js';
import { planRun, type PlanRunDeps, type PlanRunOutcomeKind } from '../runs/planner.js';

export interface DispatchResult {
  planningIntentId: number;
  runId: number;
  dispatched: boolean;
  held?: boolean;
  outcome?: PlanRunOutcomeKind | 'already-claimed';
}

export async function dispatchPlanningIntent(
  app: AppDatabase,
  planningIntentId: number,
  deps: PlanRunDeps,
): Promise<DispatchResult | null> {
  const intent = claimPlanningIntent(app, planningIntentId, deps);
  if (intent === null) {
    // Exclusive ownership: an already-claimed intent belongs to an
    // in-flight (or crashed) dispatch — never steal it or release it.
    // Held/terminal/missing intents have no dispatch to recover here.
    const existing = getPlanningIntent(app, planningIntentId);
    if (existing?.state === 'held') {
      return {
        planningIntentId: existing.id,
        runId: existing.runId,
        dispatched: false,
        held: true,
      };
    }
    if (existing?.state === 'claimed') {
      return {
        planningIntentId: existing.id,
        runId: existing.runId,
        dispatched: false,
        outcome: 'already-claimed',
      };
    }
    return null;
  }
  const run = getRun(app, intent.runId);
  const settings = loadProviderSettings(app);
  if (run === undefined || settings === null) {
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
  let outcome: PlanRunOutcomeKind;
  try {
    ({ outcome } = await planRun(
      app,
      settings,
      {
        runId: run.id,
        expectedStateVersion: run.stateVersion,
        localOnly: frozen?.localOnly === true,
      },
      deps,
    ));
  } catch {
    releasePlanningIntent(app, intent.id, deps);
    return { planningIntentId: intent.id, runId: intent.runId, dispatched: false };
  }
  if (outcome !== 'plan-submitted') {
    releasePlanningIntent(app, intent.id, deps);
    return { planningIntentId: intent.id, runId: intent.runId, dispatched: false, outcome };
  }
  markPlanningIntentDispatched(app, intent.id, deps);
  return { planningIntentId: intent.id, runId: intent.runId, dispatched: true, outcome };
}
