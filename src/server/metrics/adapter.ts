/**
 * F5-4 metrics — the durable-state adapter (plan F5-4 slice 7).
 *
 * Reads the durable store into the pure modules' input shapes:
 * - {@link readMetricsInputs}: runs + their `run.transitioned`
 *   transitions + their events + their invocations (with the durable
 *   route model) as {@link ProjectedRunInput}[] for
 *   `projectMetrics`/`applyMetricsFilters`;
 * - {@link readFlowIssueEvents}: the durable `flow_issue.opened` /
 *   `flow_issue.resolved` events (WITH the durable `seq`) as
 *   {@link FlowIssueEventInput}[] for `buildFlowIssueView`;
 * - {@link readRunProjectMap}: run -> project attribution for the
 *   flow-issue project filter.
 *
 * EVIDENCE-ONLY (the M0-10 contract):
 * - Usage is validated at call time (F3) but NOT persisted per
 *   invocation today — every invocation's usage is honestly reported as
 *   `missing` (costs/tokens show UNKNOWN, never zero-as-fact). When a
 *   future slice persists usage, only THIS module changes.
 * - A malformed transition payload (no valid from/to states, malformed
 *   JSON) is skipped, never guessed; an event whose payload is malformed
 *   keeps `payload: undefined` (the slice-3 counters are defensive).
 * - A flow-issue event is attributed to the `run_id` column when
 *   present, else to a numeric `payload.runId`, else SKIPPED (an
 *   unattributable issue is not evidence about a run).
 *
 * OUTCOME evidence: the run's TERMINAL state (isTerminalRunState) is
 * the outcome; a non-terminal run carries `outcome: null` (open runs
 * have no outcome yet — the outcome filter never matches them).
 *
 * Deterministic: rows ordered by the durable sequence (runs by id,
 * events/invocations by their natural order), so re-reading yields
 * deep-equal inputs.
 */
import type { AppDatabase } from '../db/database.js';
import { isTerminalRunState } from '../runs/lifecycle.js';
import { PHASE_BY_STATE, type StateTransition } from './intervals.js';
import type { CountableEvent } from './event-counts.js';
import type { ProjectedInvocation, ProjectedRunInput, ProjectedUsage } from './projection.js';
import type { FlowIssueEventInput } from './flow-issues.js';

/** The valid run-state vocabulary (the intervals module's exhaustive map). */
const RUN_STATES: readonly string[] = Object.keys(PHASE_BY_STATE);

/**
 * The usage record every durable invocation carries TODAY: usage is
 * validated at call time (F3) but not persisted per invocation, so the
 * honest status is `missing` — the views show UNKNOWN, never a
 * fabricated zero.
 */
const MISSING_USAGE: ProjectedUsage = Object.freeze({
  status: 'missing' as const,
  cost: null,
  currency: null,
  promptTokens: null,
  completionTokens: null,
  totalTokens: null,
});

// The events.payload column is TEXT NOT NULL — the only malformed
// shapes are invalid JSON and non-object JSON (arrays/scalars), both
// refused here (no evidence, never guessed).
function parseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null; // malformed JSON: no evidence, never guessed
  }
}

function validState(value: unknown): string | null {
  return typeof value === 'string' && RUN_STATES.includes(value) ? value : null;
}

/**
 * Read every run's durable evidence as projection inputs (runs ordered
 * by id; transitions/events/invocations in durable order).
 */
export function readMetricsInputs(app: AppDatabase): ProjectedRunInput[] {
  interface RunAccumulator {
    runId: string;
    projectId: string;
    createdAt: string;
    outcome: string | null;
    transitions: StateTransition[];
    events: CountableEvent[];
    invocations: ProjectedInvocation[];
  }
  const byRun = new Map<string, RunAccumulator>();

  const runs = app
    .prepare('SELECT id, project_id, created_at, state FROM runs ORDER BY id')
    .all() as Array<{ id: number; project_id: number; created_at: string; state: string }>;
  for (const row of runs) {
    const runId = String(row.id);
    byRun.set(runId, {
      runId,
      projectId: String(row.project_id),
      createdAt: row.created_at,
      // Outcome evidence: the TERMINAL state only; an open run has none.
      outcome: isTerminalRunState(row.state as Parameters<typeof isTerminalRunState>[0])
        ? row.state
        : null,
      transitions: [],
      events: [],
      invocations: [],
    });
  }

  const events = app
    .prepare('SELECT run_id, event_id, type, occurred_at, payload FROM events ORDER BY seq')
    .all() as Array<{
    run_id: number | null;
    event_id: string;
    type: string;
    occurred_at: string;
    payload: string; // TEXT NOT NULL
  }>;
  for (const row of events) {
    if (row.run_id === null) {
      continue; // unattributable events belong to no run's view
    }
    // The events.run_id foreign key (PRAGMA foreign_keys = ON) guarantees
    // a non-null run_id always resolves to a run read above — no orphan
    // branch to guard.
    const run = byRun.get(String(row.run_id))!;
    const payload = parseJsonObject(row.payload);
    if (row.type === 'run.transitioned') {
      const from = validState(payload?.from);
      const to = validState(payload?.to);
      if (from === null || to === null) {
        continue; // malformed transition evidence: skipped, never guessed
      }
      run.transitions.push({
        from: from as StateTransition['from'],
        to: to as StateTransition['to'],
        occurredAt: row.occurred_at,
      });
    }
    run.events.push({
      eventId: row.event_id,
      type: row.type,
      ...(payload === null ? {} : { payload }),
    });
  }

  const invocations = app
    .prepare('SELECT run_id, id, route_model FROM reviewer_invocations ORDER BY id')
    .all() as Array<{ run_id: number; id: string; route_model: string }>;
  for (const row of invocations) {
    // The reviewer_invocations.run_id foreign key guarantees attribution.
    const run = byRun.get(String(row.run_id))!;
    run.invocations.push({
      invocationId: row.id,
      usage: MISSING_USAGE,
      model: row.route_model,
    });
  }

  return [...byRun.values()];
}

/**
 * Read the durable flow-issue events (ordered by the durable `seq`) as
 * view inputs. Attribution: the `run_id` column when present, else a
 * numeric `payload.runId`; an event with neither is unattributable and
 * SKIPPED (it is not evidence about a run).
 */
export function readFlowIssueEvents(app: AppDatabase): FlowIssueEventInput[] {
  const rows = app
    .prepare(
      `SELECT seq, event_id, type, run_id, occurred_at, payload
         FROM events
        WHERE type IN ('flow_issue.opened', 'flow_issue.resolved')
        ORDER BY seq`,
    )
    .all() as Array<{
    seq: number;
    event_id: string;
    type: string;
    run_id: number | null;
    occurred_at: string;
    payload: string; // TEXT NOT NULL
  }>;
  const result: FlowIssueEventInput[] = [];
  for (const row of rows) {
    const payload = parseJsonObject(row.payload);
    if (payload === null) {
      continue; // malformed payload: no evidence, never guessed
    }
    const runId =
      row.run_id !== null
        ? String(row.run_id)
        : typeof payload.runId === 'number' && Number.isSafeInteger(payload.runId)
          ? String(payload.runId)
          : null;
    if (runId === null) {
      continue; // unattributable: skipped
    }
    result.push({
      eventId: row.event_id,
      type: row.type,
      runId,
      occurredAt: row.occurred_at,
      seq: row.seq,
      payload,
    });
  }
  return result;
}

/**
 * The run -> project attribution map (string keys, matching the view
 * layer's run identities).
 */
export function readRunProjectMap(app: AppDatabase): Map<string, string> {
  const rows = app.prepare('SELECT id, project_id FROM runs ORDER BY id').all() as Array<{
    id: number;
    project_id: number;
  }>;
  return new Map(rows.map((row) => [String(row.id), String(row.project_id)]));
}
