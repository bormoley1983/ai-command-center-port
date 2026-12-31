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
import { withReadTransaction } from '../db/transaction.js';
import { isTerminalRunState } from '../runs/lifecycle.js';
import { PHASE_BY_STATE, type StateTransition } from './intervals.js';
import type { CountableEvent } from './event-counts.js';
import type {
  ProjectedInvocation,
  ProjectedRunInput,
  ProjectedUsage,
  RetryWait,
} from './projection.js';
import type { FlowIssueEventInput } from './flow-issues.js';

/** The valid run-state vocabulary (the intervals module's exhaustive map). */
const RUN_STATES: readonly string[] = Object.keys(PHASE_BY_STATE);

/**
 * The usage record for invocations with NO durable usage evidence (no
 * invocation_usage row — every invocation settled before version 27, or
 * a producer that reported nothing): the honest status is `missing` —
 * the views show UNKNOWN, never a fabricated zero.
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

interface UsageRow {
  invocation_id: string;
  status: 'recorded' | 'missing' | 'invalid';
  prompt_tokens: number | null;
  completion_tokens: number | null;
  total_tokens: number | null;
  cost: number | null;
  currency: string | null;
  recorded_at?: string;
}

/**
 * Map a durable usage row to the slice-4 cost-record vocabulary:
 * 'recorded' -> 'reported' with the validated values (each individually
 * null when the provider did not report that field); 'invalid' ->
 * 'invalid-cost' (invalid evidence is never stored as data); 'missing'
 * or NO ROW (legacy invocations settled before version 27) -> 'missing'
 * (unknown, never zero-as-fact).
 */
function usageFromRow(row: UsageRow | undefined): ProjectedUsage {
  if (row === undefined || row.status === 'missing') {
    return MISSING_USAGE;
  }
  const receipt = row.recorded_at ? { recordedAt: row.recorded_at } : {};
  if (row.status === 'invalid') {
    return {
      status: 'invalid-cost',
      cost: null,
      currency: null,
      promptTokens: null,
      completionTokens: null,
      totalTokens: null,
      ...receipt,
    };
  }
  return {
    status: 'reported',
    cost: row.cost,
    currency: row.currency,
    promptTokens: row.prompt_tokens,
    completionTokens: row.completion_tokens,
    totalTokens: row.total_tokens,
    ...receipt,
  };
}

interface ScheduleRow {
  id: number;
  run_id: number;
  status: 'scheduled' | 'dispatched' | 'settled' | 'cancelled' | 'expired';
  created_at: string;
  updated_at: string;
  settled_at: string | null;
}

/**
 * Derive a bounded retry-wait window from one durable schedule row
 * (slice-7 round-1 P2-1: the persisted retry schedule's backoff is
 * excluded from review active time, per ADR 0009 rule 4). The window
 * starts when the retry was scheduled (`created_at`); its end follows
 * the round-2 P2 rule — the DISPATCH boundary is authoritative:
 * - dispatched (the durable `reviewer.retry.dispatched` event, keyed by
 *   schedule ID, exists): bounded at the event's `occurred_at` — the
 *   retry's own execution afterwards is ACTIVE reviewer work, and
 *   settling or a later `updated_at` write (the invocation-link update)
 *   must NEVER move the boundary;
 * - 'scheduled' (PENDING, never dispatched): still open — excludes
 *   review activity up to `now` (the slice-5 open-wait semantics);
 * - ended BEFORE dispatch (cancelled/expired/settled with no dispatch
 *   event): bounded at `settled_at`.
 */
function retryWaitFromSchedule(row: ScheduleRow, dispatchedAt: string | null): RetryWait {
  if (dispatchedAt !== null) {
    return { startedAt: row.created_at, endedAt: dispatchedAt };
  }
  if (row.status === 'scheduled') {
    return { startedAt: row.created_at, endedAt: null };
  }
  return { startedAt: row.created_at, endedAt: row.settled_at };
}

/**
 * Read every run's durable evidence as projection inputs. The evidence
 * reads (runs, events, invocations, usage, retry schedules) run inside
 * ONE read transaction (`withReadTransaction`): in WAL mode every SELECT
 * then sees the SAME consistent snapshot, so a concurrent commit can
 * never mix a stale run with later evidence (slice-7 round-1 P2-3).
 * Runs ordered by id; transitions/events/invocations in durable order.
 */
export function readMetricsInputs(app: AppDatabase): ProjectedRunInput[] {
  return withReadTransaction(app, () => readMetricsSnapshot(app));
}

function readMetricsSnapshot(app: AppDatabase): ProjectedRunInput[] {
  interface RunAccumulator {
    runId: string;
    projectId: string;
    createdAt: string;
    outcome: string | null;
    transitions: StateTransition[];
    events: CountableEvent[];
    invocations: ProjectedInvocation[];
    retryWaits: RetryWait[];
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
      retryWaits: [],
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
    .prepare(
      'SELECT run_id, id, route_model, role, service_instance, dispatched_at, terminal_at FROM reviewer_invocations ORDER BY id',
    )
    .all() as Array<{
    run_id: number;
    id: string;
    route_model: string;
    role: string;
    service_instance: string;
    dispatched_at: string;
    terminal_at: string | null;
  }>;
  // The validated per-invocation usage (version 27+); the absence of a
  // row is the legacy `missing` verdict (unknown, never zero-as-fact).
  const usageRows = new Map<string, UsageRow>(
    (
      app
        .prepare(
          `SELECT invocation_id, status, prompt_tokens, completion_tokens, total_tokens, cost, currency, recorded_at
             FROM invocation_usage`,
        )
        .all() as unknown as UsageRow[]
    ).map((row) => [row.invocation_id, row]),
  );
  for (const row of invocations) {
    // The reviewer_invocations.run_id foreign key guarantees attribution.
    const run = byRun.get(String(row.run_id))!;
    run.invocations.push({
      invocationId: row.id,
      usage: usageFromRow(usageRows.get(row.id)),
      model: row.route_model,
      agent: row.role,
      service: row.service_instance,
      startedAt: row.dispatched_at,
      endedAt: row.terminal_at,
    });
  }

  // D6b worker-inclusive projection: worker handoff invocations are
  // first-class evidence (hidden results / recovered invocations still
  // count; usage from worker_handoff_usage, missing when no row).
  const handoffs = app
    .prepare(
      `SELECT h.id, h.run_id, h.route_model, h.role, h.service_instance,
              h.dispatched_at, h.terminal_at, u.status AS usage_status,
              u.prompt_tokens, u.completion_tokens, u.total_tokens, u.cost, u.currency, u.recorded_at
         FROM worker_handoffs h
         LEFT JOIN worker_handoff_usage u ON u.handoff_id = h.id
         ORDER BY h.rowid`,
    )
    .all() as Array<{
    id: string;
    run_id: number;
    route_model: string;
    role: string;
    service_instance: string;
    dispatched_at: string;
    terminal_at: string | null;
    usage_status: string | null;
    prompt_tokens: number | null;
    completion_tokens: number | null;
    total_tokens: number | null;
    cost: number | null;
    currency: string | null;
    recorded_at: string | null;
  }>;
  for (const row of handoffs) {
    const run = byRun.get(String(row.run_id));
    if (run === undefined) {
      continue;
    }
    const usage: ProjectedUsage =
      row.usage_status === 'recorded'
        ? {
            status: 'reported',
            cost: row.cost,
            currency: row.currency,
            promptTokens: row.prompt_tokens,
            completionTokens: row.completion_tokens,
            totalTokens: row.total_tokens,
            ...(row.recorded_at ? { recordedAt: row.recorded_at } : {}),
          }
        : row.usage_status === 'invalid'
          ? {
              status: 'invalid-cost',
              cost: null,
              currency: null,
              promptTokens: null,
              completionTokens: null,
              totalTokens: null,
              ...(row.recorded_at ? { recordedAt: row.recorded_at } : {}),
            }
          : MISSING_USAGE;
    run.invocations.push({
      invocationId: row.id,
      usage,
      model: row.route_model,
      agent: row.role,
      service: row.service_instance,
      startedAt: row.dispatched_at,
      endedAt: row.terminal_at,
    });
  }

  // Persisted retry/outage-backoff schedules -> bounded wait windows
  // (slice 5 excludes them from the REVIEW phase's active time). The
  // dispatch boundary comes from the durable `reviewer.retry.dispatched`
  // event keyed by schedule ID (round-2 P2: `updated_at` is mutable and
  // `settled_at` would swallow the retry's active execution time).
  const dispatchedAt = new Map<number, string>();
  const dispatchedEvents = app
    .prepare(
      `SELECT occurred_at, payload FROM events WHERE type = 'reviewer.retry.dispatched' ORDER BY seq`,
    )
    .all() as unknown as Array<{ occurred_at: string; payload: string }>;
  for (const row of dispatchedEvents) {
    const payload = parseJsonObject(row.payload);
    const scheduleId = payload?.scheduleId;
    if (
      typeof scheduleId === 'number' &&
      Number.isSafeInteger(scheduleId) &&
      !dispatchedAt.has(scheduleId)
    ) {
      dispatchedAt.set(scheduleId, row.occurred_at);
    }
  }
  const schedules = app
    .prepare(
      'SELECT id, run_id, status, created_at, updated_at, settled_at FROM reviewer_retry_schedule ORDER BY id',
    )
    .all() as unknown as ScheduleRow[];
  for (const row of schedules) {
    const run = byRun.get(String(row.run_id));
    if (run === undefined) {
      continue; // FK-guaranteed unreachable; defensive symmetry
    }
    run.retryWaits.push(retryWaitFromSchedule(row, dispatchedAt.get(row.id) ?? null));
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

/**
 * The flow-issue route's evidence in ONE consistent snapshot (events +
 * the run->project attribution read together — a concurrent commit can
 * never attribute a row against a stale run set).
 */
export function readFlowIssueSnapshot(app: AppDatabase): {
  events: FlowIssueEventInput[];
  runProject: Map<string, string>;
} {
  return withReadTransaction(app, () => ({
    events: readFlowIssueEvents(app),
    runProject: readRunProjectMap(app),
  }));
}
