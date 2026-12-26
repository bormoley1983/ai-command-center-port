/**
 * Planning dispatcher (P02): claims durable planning intents and runs the
 * existing planRun outside any write transaction. Claim is a short
 * transaction; planning itself is long-lived, so a crash between claim
 * and dispatch leaves a claimed intent the operator can re-run, never a
 * half-written launch. P03 Proceed/release is out of scope here.
 */
import type { AppDatabase } from '../db/database.js';
import { claimNextPlanningIntent, markPlanningIntentDispatched } from './store.js';
import { getRun } from '../runs/store.js';
import { loadProviderSettings } from '../provider/settings.js';
import { planRun, type PlanRunDeps } from '../runs/planner.js';

export interface DispatchResult {
  planningIntentId: number;
  runId: number;
  dispatched: boolean;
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
    return { planningIntentId: intent.id, runId: intent.runId, dispatched: false };
  }
  try {
    await planRun(app, settings, { runId: run.id, expectedStateVersion: run.stateVersion }, deps);
  } catch {
    return { planningIntentId: intent.id, runId: intent.runId, dispatched: false };
  }
  markPlanningIntentDispatched(app, intent.id, deps);
  return { planningIntentId: intent.id, runId: intent.runId, dispatched: true };
}
