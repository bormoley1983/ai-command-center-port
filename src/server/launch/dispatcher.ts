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
 * of marking it dispatched. The send boundary is persisted before the
 * provider call and completion/release are fenced by ownership
 * generation; a thrown error or crash after send holds the claim for
 * reconciliation rather than risking a duplicate send.
 */
import type { AppDatabase } from '../db/database.js';
import {
  claimPlanningIntent,
  getFrozenRequest,
  getPlanningIntent,
  holdPlanningIntent,
  markPlanningIntentDispatched,
  failPlanningIntent,
  markPlanningIntentSent,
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
  outcome?: PlanRunOutcomeKind | 'already-claimed' | 'uncertain';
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
      // A sent claim's outcome is uncertain — never retry the send;
      // a fresh unsent claim belongs to an in-flight dispatch.
      return {
        planningIntentId: existing.id,
        runId: existing.runId,
        dispatched: false,
        outcome: existing.sentAt !== null ? 'uncertain' : 'already-claimed',
      };
    }
    return null;
  }
  const run = getRun(app, intent.runId);
  const settings = loadProviderSettings(app);
  if (run === undefined || settings === null) {
    releasePlanningIntent(
      app,
      intent.id,
      deps,
      run === undefined ? { withEvent: false } : {},
      intent.generation,
    );
    return { planningIntentId: intent.id, runId: intent.runId, dispatched: false };
  }
  const frozen = getFrozenRequest(app, intent.taskLaunchId);
  if (
    frozen !== null &&
    typeof frozen.settingsRevision === 'number' &&
    frozen.settingsRevision !== settings.revision
  ) {
    holdPlanningIntent(app, intent.id, deps, 'settings-changed', intent.generation);
    return { planningIntentId: intent.id, runId: intent.runId, dispatched: false, held: true };
  }
  // Send boundary: persist that this generation is about to call the
  // provider, before the call. A superseded claim stops here — no send.
  if (!markPlanningIntentSent(app, intent.id, intent.generation, deps)) {
    return {
      planningIntentId: intent.id,
      runId: intent.runId,
      dispatched: false,
      outcome: 'already-claimed',
    };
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
    // The provider call may have been sent before the failure; hold the
    // claim for reconciliation instead of releasing it for a duplicate.
    return {
      planningIntentId: intent.id,
      runId: intent.runId,
      dispatched: false,
      outcome: 'uncertain',
    };
  }
  if (outcome !== 'plan-submitted') {
    // Terminal provider failure: finalize the intent as failed rather
    // than releasing it to pending for a spurious Continue claim.
    failPlanningIntent(app, intent.id, deps, outcome, intent.generation);
    return { planningIntentId: intent.id, runId: intent.runId, dispatched: false, outcome };
  }
  if (!markPlanningIntentDispatched(app, intent.id, deps, intent.generation)) {
    return {
      planningIntentId: intent.id,
      runId: intent.runId,
      dispatched: false,
      outcome: 'already-claimed',
    };
  }
  return { planningIntentId: intent.id, runId: intent.runId, dispatched: true, outcome };
}
