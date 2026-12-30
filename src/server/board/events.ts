/**
 * Board event stream (F2, technical specification "event records":
 * "Per-run sequence, event ID, type/version, timestamp, actor, causal ID,
 * and validated payload. Write state and events together. Replay can
 * reconstruct projections without re-issuing tools.").
 *
 * F2 persists a BOARD-SCOPED stream: `seq` (the AUTOINCREMENT primary key)
 * is the polling cursor the browser advances by ("the browser polls
 * persisted events by cursor from the same origin"). The specification's
 * per-run sequence for `GET /runs/{id}/events` arrives with F3 runs (a
 * run_id column via a later migration); the global seq remains the cursor
 * basis, so reconnecting clients simply resume from their last cursor.
 *
 * Contract highlights:
 * - `appendEvent` VALIDATES against the event-type registry (fail-closed:
 *   an unknown type can never be projected) and requires a plain-JSON
 *   payload ("validated payload").
 * - Writers call appendEvent INSIDE their mutation transaction — state
 *   and events are written together, so a crash can never leave state
 *   without its event (or a dangling event).
 * - `readEvents` returns events ordered by seq with the next cursor; an
 *   empty page reports the requested cursor unchanged (reconnect keeps
 *   its position).
 */
import { randomUUID } from 'node:crypto';
import type { AppDatabase } from '../db/database.js';
import { queueEventForPostCommit } from '../db/transaction.js';

/**
 * Event-type registry: type -> schema version. Adding a type is a code
 * change reviewed with the projections that consume it; the version lets
 * payloads evolve without breaking old readers.
 */
export const EVENT_TYPES: Readonly<Record<string, number>> = Object.freeze({
  'project.registered': 1,
  'card.created': 1,
  'card.updated': 1,
  'card.archived': 1,
  'card.restored': 1,
  'attempt.started': 1,
  'attempt.finished': 1,
  // F3 run lifecycle (runs/plan/questions/decisions).
  'run.created': 1,
  'run.transitioned': 1,
  'plan.revision-submitted': 1,
  'plan.revision-frozen': 1,
  'question.asked': 1,
  'question.answered': 1,
  // P02 start mode / launch transaction.
  'launch.mode-changed': 1,
  'launch.requested': 1,
  'launch.placement-saved': 1,
  'planning.requested': 1,
  'planning.claimed': 1,
  'planning.held': 1,
  'planning.dispatched': 1,
  'planning.released': 1,
  'planning.failed': 1,
  'planning.superseded': 1,
  'execution.release-held': 1,
  'execution.release-recorded': 1,
  'execution.release-superseded': 1,
  'execution.release-released': 1,
  'decision.recorded': 1,
  // F5-1 verified review chain (proposal/check creation + service-owned
  // reviewer invocations). Versioned payloads; stable event identities;
  // causation links. The PRE-F5-1 gap is documented in the F5-1 task
  // record: proposals/checks/reviews recorded before F5-1 have no events
  // (F5-4 owns the explicit reconciliation/backfill decision).
  'proposal.assembled': 1,
  'check.recorded': 1,
  'review.recorded': 1,
  'review.invocation.dispatched': 1,
  'review.invocation.cancelling': 1,
  'review.invocation.uncertain': 1,
  'review.invocation.completed': 1,
  'review.invocation.failed': 1,
  'review.invocation.cancelled': 1,
  'review.invocation.abandoned': 1,
  // F5-2 cycle controls (ADR 0008 + F5-0 inventory §6.3 identities):
  // the cap pause marker, the flow-issue lifecycle (extended cycles /
  // outage types F5-3 consumes / the F5-4 flow-issues report).
  'review.cycle.cap_reached': 1,
  'flow_issue.opened': 1,
  'flow_issue.resolved': 1,
  // F5-3 reviewer outages, retries and fallback (ADR 0008 reviewer-outage
  // section): the persisted retry/fallback schedule lifecycle + the
  // exhaustion pause. F5-4 metrics count retries from these events.
  'reviewer.retry.scheduled': 1,
  'reviewer.retry.dispatched': 1,
  'reviewer.retry.settled': 1,
  'reviewer.retry.cancelled': 1,
  'reviewer.outage.exhausted': 1,
  // F5-3 slice-4 (P2-c recovery checkpoint): a stranded `dispatched`
  // schedule row reconciled at the restart/recovery tick — the row settles
  // `expired` + the run pauses actionably WITHOUT another provider send
  // (the barrier-owned retry invocation stays under the F5-1 barrier).
  'reviewer.retry.reconciled': 1,
  // F5-3 slice-3 review round 2 (G1/G2): the durable stage-2 completion
  // record per initial invocation (scheduled / paused / superseded) +
  // the idempotency-ledger replay recovery of a recorded dispatch outcome.
  'reviewer.outage.chain.recorded': 1,
  'review.dispatch.replayed': 1,

  // F5-5 retention (ADR 0010 §8.6 — reserved for slice 4, registered now):
  // deletion_started is emitted by the committed scoped deletion;
  // deletion_completed is emitted by the slice-5 cleanup sweeper when the
  // file-artifact cleanup finishes (the intent row tracks the transition).
  'retention.deletion_started': 1,
  'retention.deletion_completed': 1,

  // F5 remediation slice 2 (finding 1, P1): the worker correction
  // handoff lifecycle — the durable claim, the terminal settlements,
  // the run-cancel request and the restart reconciliation (the handoff
  // delivers the full findings + scoped diff through the permitted
  // worker provider route and submits the fresh immutable revision).
  'worker.handoff.dispatched': 1,
  'worker.handoff.completed': 1,
  'worker.handoff.failed': 1,
  'worker.handoff.cancelled': 1,

  // F6 guarded application (F6-0 baseline §4.3, names confirmed by
  // ADR 0015). F6-1 registers the FULL vocabulary and emits the two
  // intake events (preflight.passed / intent.recorded, causation-chained
  // to the acceptance decision); the remaining types are emitted by
  // F6-2 (application/rollback) and F6-4 (reconciliation). Adding a
  // type is a code change reviewed together with the projections that
  // consume it (ADR 0015).
  'operation.intent.recorded': 1,
  'operation.preflight.passed': 1,
  'operation.preflight.failed': 1,
  'operation.path.applied': 1,
  'operation.path.restored': 1,
  'operation.path.uncertain': 1,
  'operation.completed': 1,
  'operation.failed': 1,
  'reconciliation.started': 1,
  'reconciliation.completed': 1,
  'reconciliation.failed': 1,
  'run.recovery_required': 1,
});

export type EventType = keyof typeof EVENT_TYPES;

export interface EventRecord {
  seq: number;
  eventId: string;
  type: string;
  version: number;
  occurredAt: string;
  actor: string;
  causationId?: string;
  /** Set for run-scoped events (F3 `GET /runs/{id}/events`). */
  runId?: number;
  payload: Record<string, unknown>;
}

interface EventRow {
  seq: number;
  eventId: string;
  type: string;
  version: number;
  occurredAt: string;
  actor: string;
  causationId: string | null;
  runId: number | null;
  payload: string;
}

const EVENT_SELECT = `
  SELECT seq, event_id AS eventId, type, version,
         occurred_at AS occurredAt, actor,
         causation_id AS causationId, run_id AS runId, payload
  FROM events
`;

export interface AppendEventInput {
  type: EventType;
  actor: string;
  payload: Record<string, unknown>;
  /** Id of the event that caused this one (causal chain). */
  causationId?: string;
  /** Scope the event to a run (F3 per-run sequence; board events omit it). */
  runId?: number;
}

export interface AppendEventDeps {
  now?: () => Date;
}

/** True for plain JSON objects (payloads must be serializable data). */
function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Append one event. MUST be called inside the mutation's write
 * transaction (state and events together). Throws when the type is not
 * in the registry or the payload is not a plain JSON object — fail-closed.
 */
export function appendEvent(
  app: AppDatabase,
  input: AppendEventInput,
  deps: AppendEventDeps = {},
): EventRecord {
  const version = EVENT_TYPES[input.type];
  if (version === undefined) {
    throw new Error(`Unknown event type: ${input.type}`);
  }
  if (!isPlainJsonObject(input.payload)) {
    throw new Error('Event payload must be a plain JSON object');
  }
  const occurredAt = (deps.now?.() ?? new Date()).toISOString();
  const eventId = randomUUID();
  app
    .statement(
      `INSERT INTO events (event_id, type, version, occurred_at, actor, causation_id, run_id, payload)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      eventId,
      input.type,
      version,
      occurredAt,
      input.actor,
      input.causationId ?? null,
      input.runId ?? null,
      JSON.stringify(input.payload),
    );
  // The AUTOINCREMENT primary key IS the cursor; read it back so the
  // returned record is complete (callers link causation chains by seq).
  const seqRow = app.statement<{ seq: number }>('SELECT last_insert_rowid() AS seq').get()!;
  // F5-6 slice 3: queue the event for post-commit projection sync. The
  // OUTERMEST withWriteTransaction dispatches it AFTER a successful COMMIT
  // (never after a rollback — rolled-back state is never published), and a
  // handler's failure is isolated from this mutation's result.
  queueEventForPostCommit(app, {
    type: input.type,
    runId: input.runId ?? null,
    payload: input.payload,
  });
  return {
    seq: seqRow.seq,
    eventId,
    type: input.type,
    version,
    occurredAt,
    actor: input.actor,
    ...(input.causationId === undefined ? {} : { causationId: input.causationId }),
    ...(input.runId === undefined ? {} : { runId: input.runId }),
    payload: input.payload,
  };
}

export interface ReadEventsOptions {
  /** Return events with seq strictly greater than this (the cursor). */
  afterSeq?: number;
  /** Page size (default 100, capped at 1000). */
  limit?: number;
  /** Scope to one run (F3 `GET /runs/{id}/events`); the global seq remains the cursor. */
  runId?: number;
}

export interface EventPage {
  events: EventRecord[];
  /** Cursor to pass as `afterSeq` on the next poll. */
  nextCursor: number;
}

function parseEventRow(row: EventRow): EventRecord {
  return {
    seq: row.seq,
    eventId: row.eventId,
    type: row.type,
    version: row.version,
    occurredAt: row.occurredAt,
    actor: row.actor,
    ...(row.causationId === null ? {} : { causationId: row.causationId }),
    ...(row.runId === null ? {} : { runId: row.runId }),
    payload: JSON.parse(row.payload) as Record<string, unknown>,
  };
}

/**
 * Read the event stream by cursor, ordered by seq. The next cursor is the
 * last returned seq (or the requested cursor when the page is empty), so
 * a reconnecting client resumes exactly where it left off. With `runId`
 * the stream is scoped to one run (the per-run sequence for
 * `GET /runs/{id}/events`); the global seq remains the cursor basis.
 */
export function readEvents(app: AppDatabase, options: ReadEventsOptions = {}): EventPage {
  const afterSeq = options.afterSeq ?? 0;
  const limit = Math.min(Math.max(1, options.limit ?? 100), 1000);
  const where = options.runId === undefined ? '' : 'WHERE run_id = ? AND ';
  const rows =
    options.runId === undefined
      ? app
          .statement<EventRow>(`${EVENT_SELECT} WHERE seq > ? ORDER BY seq LIMIT ?`)
          .all(afterSeq, limit)
      : app
          .statement<EventRow>(`${EVENT_SELECT} ${where}seq > ? ORDER BY seq LIMIT ?`)
          .all(options.runId, afterSeq, limit);
  const events = rows.map(parseEventRow);
  const nextCursor = events.length > 0 ? events[events.length - 1]!.seq : afterSeq;
  return { events, nextCursor };
}
