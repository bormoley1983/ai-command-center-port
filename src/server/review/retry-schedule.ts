/**
 * Reviewer retry schedule (F5-3) — the durable record of a pending
 * retry/fallback attempt after a RETRYABLE reviewer-infrastructure outage.
 *
 * ADR 0008 (reviewer-outage section): "retries are persisted (attempt
 * identity, next-attempt time) so they survive restart and are testable
 * with a fake clock; outage backoff time is excluded from active time."
 * The scheduler core (`processDueRetries`, slice 2) selects the DUE rows
 * (`listDueRetrySchedules`), rechecks policy + proposal identity at
 * dispatch, claims a NEW F5-1 reviewer invocation for the scheduled route
 * (`claimRetrySchedule` + F5-1's `claimReviewerInvocation`), and settles
 * the row atomically with the outcome.
 *
 * SINGLE-ACTIVE INVARIANT: at most ONE pending schedule per (run, role) —
 * the partial unique index (migration v19, `status IN ('scheduled',
 * 'dispatched')`) is the store-level invariant; `scheduleRetry` checks
 * first for a clean typed refusal and the index is the backstop. This
 * does NOT add a non-terminal status to `reviewer_invocations` (a retry
 * claims a NEW invocation while the failed attempt stays terminal
 * `failed`), so F5-1's single-active invocation index is unchanged (the
 * v15 migration CONSTRAINT note is satisfied — see migration v19).
 *
 * State machine: `scheduled` --claim--> `dispatched` --settle-->
 * `settled` | `expired`; any pending state --cancel--> `cancelled`.
 * Every transition emits its event INSIDE the mutation transaction
 * (state + events together) and is fake-clock testable (the caller owns
 * `nextAttemptAt`; the store never reads a wall clock for scheduling).
 */
import { assertClaimsAllowed } from '../lifecycle/store.js';
import type { AppDatabase } from '../db/database.js';
import { withWriteTransaction } from '../db/transaction.js';
import { appendEvent } from '../board/events.js';
import { retryScheduleError } from './errors.js';

/** The schedule phase: a same-route retry or a fallback to the next route. */
export const RETRY_SCHEDULE_PHASES = ['retry', 'fallback'] as const;
export type RetrySchedulePhase = (typeof RETRY_SCHEDULE_PHASES)[number];

/** The schedule lifecycle. Pending states: scheduled, dispatched. */
export const RETRY_SCHEDULE_STATUSES = [
  'scheduled',
  'dispatched',
  'settled',
  'cancelled',
  'expired',
] as const;
export type RetryScheduleStatus = (typeof RETRY_SCHEDULE_STATUSES)[number];

export interface RetryScheduleRecord {
  id: number;
  runId: number;
  proposalId: string;
  proposalDigest: string;
  planRevisionId: number;
  role: string;
  /** The F5-1 invocation that failed and triggered this schedule (no FK — application-owned). */
  failedInvocationId: string | null;
  /**
   * Round-1 K2 (request 83fdd5e4): the NEW F5-1 invocation the scheduler
   * claimed for THIS retry attempt — the schedule->retry-invocation link,
   * persisted ATOMICALLY with that invocation's claim (migration v25). The
   * recovery checkpoint reconciles a stranded `dispatched` row to the EXACT
   * linked retry invocation (terminal evidence + unresolved barrier
   * ownership) — never the run's current non-terminal invocation (which a
   * different manual invocation could occupy, and which is absent when the
   * retry already committed a terminal outcome). NULL until the retry claims
   * its invocation (and NULL for legacy rows predating v25 — recovery treats
   * a missing link as ambiguous evidence and records it conservatively).
   */
  retryInvocationId: string | null;
  /**
   * Round-1 K3 (request 83fdd5e4): the OWNER PROCESS identity that claimed
   * this row — `claimRetrySchedule` records `deps.pid ?? process.pid`
   * (migration v26). The recovery checkpoint reconciles a stranded
   * `dispatched` row ONLY when this owner is PROVABLY dead, mirroring the
   * F4.1 workspace-reservation ownership model (v9 `owner_pid`, F4 review
   * #9) — so a SECOND service instance sharing the database never expires a
   * LIVE retry. NULL = unknown owner (a legacy row) — recovery leaves it
   * alone (conservative: never invalidate what cannot be proven orphaned).
   */
  ownerPid: number | null;
  /** 1-based: attempt 1 → first retry, …, then the fallback attempt. */
  attemptNumber: number;
  phase: RetrySchedulePhase;
  routeAlias: string;
  routeModel: string;
  routeClassification: string;
  operatorConfirmedLocal: boolean;
  /**
   * The dispatch's local-only constraint (round-1 P1): a retry/fallback
   * re-dispatch carries it through to the F5-1 local-only gate — the
   * constraint survives the outage chain.
   */
  localOnly: boolean;
  settingsRevision: number;
  /** Epoch milliseconds at which the attempt becomes due (the caller owns the clock). */
  nextAttemptAt: number;
  /**
   * The episode's retry-window anchor — the FIRST failure time (epoch ms),
   * persisted across attempts (F4 / migration v21). Every deadline in the
   * chain is `windowStartAt + the ADR 0008 offset` (absolute), so attempt
   * duration never stretches the window; a late attempt keeps its absolute
   * deadline (the scheduler processes an already-due row on its next tick).
   */
  windowStartAt: number;
  status: RetryScheduleStatus;
  /** The failure code that triggered this schedule (the actionable-pause reason). */
  failureCode: string | null;
  createdAt: string;
  updatedAt: string;
  settledAt: string | null;
}

export interface RetryScheduleDeps {
  /** Who performs the mutation (recorded on the events). */
  actor: string;
  now?: () => Date;
  /**
   * Round-1 K3 (request 83fdd5e4): the owner-process identity recorded on a
   * claimed schedule row (`claimRetrySchedule`; default `process.pid`).
   * Recovery reconciles a stranded row ONLY when its recorded owner is
   * provably dead — a second service instance never expires a live retry.
   * Tests inject a token to control the liveness reconciliation sees (the
   * F4.1 reservation pattern).
   */
  pid?: number;
}

export interface ScheduleRetryInput {
  runId: number;
  proposalId: string;
  proposalDigest: string;
  planRevisionId: number;
  role: string;
  failedInvocationId?: string;
  attemptNumber: number;
  phase: RetrySchedulePhase;
  routeAlias: string;
  routeModel: string;
  routeClassification: string;
  operatorConfirmedLocal: boolean;
  /** The dispatch's local-only constraint (round-1 P1) — carried through the retry chain. */
  localOnly?: boolean;
  settingsRevision: number;
  nextAttemptAt: number;
  /**
   * The episode's retry-window anchor — the FIRST failure time (epoch ms;
   * F4 / migration v21). REQUIRED: every schedule is created through the
   * anchored path (the chaining hook passes the failed invocation's chain
   * anchor); a schedule without it would break the absolute-window
   * guarantee the ADR 0008 retry window rests on.
   */
  windowStartAt: number;
  failureCode?: string;
}

interface RetryScheduleRow {
  id: number;
  runId: number;
  proposalId: string;
  proposalDigest: string;
  planRevisionId: number;
  role: string;
  failedInvocationId: string | null;
  retryInvocationId: string | null;
  ownerPid: number | null;
  attemptNumber: number;
  phase: string;
  routeAlias: string;
  routeModel: string;
  routeClassification: string;
  operatorConfirmedLocal: number;
  localOnly: number;
  settingsRevision: number;
  nextAttemptAt: number;
  windowStartAt: number;
  status: string;
  failureCode: string | null;
  createdAt: string;
  updatedAt: string;
  settledAt: string | null;
}

const RETRY_SCHEDULE_SELECT = `
  SELECT id, run_id AS runId, proposal_id AS proposalId,
         proposal_digest AS proposalDigest, plan_revision_id AS planRevisionId,
         role, failed_invocation_id AS failedInvocationId,
         retry_invocation_id AS retryInvocationId,
         owner_pid AS ownerPid,
         attempt_number AS attemptNumber, phase,
         route_alias AS routeAlias, route_model AS routeModel,
         route_classification AS routeClassification,
         operator_confirmed_local AS operatorConfirmedLocal,
         local_only AS localOnly,
         settings_revision AS settingsRevision,
         next_attempt_at AS nextAttemptAt,
         window_start_at AS windowStartAt,
         status, failure_code AS failureCode,
         created_at AS createdAt, updated_at AS updatedAt, settled_at AS settledAt
  FROM reviewer_retry_schedule
`;

function rowToRecord(row: RetryScheduleRow): RetryScheduleRecord {
  return {
    id: row.id,
    runId: row.runId,
    proposalId: row.proposalId,
    proposalDigest: row.proposalDigest,
    planRevisionId: row.planRevisionId,
    role: row.role,
    failedInvocationId: row.failedInvocationId,
    retryInvocationId: row.retryInvocationId,
    ownerPid: row.ownerPid,
    attemptNumber: row.attemptNumber,
    // The migration v19 CHECK keeps phase/status vocabularies closed.
    phase: row.phase as RetrySchedulePhase,
    routeAlias: row.routeAlias,
    routeModel: row.routeModel,
    routeClassification: row.routeClassification,
    operatorConfirmedLocal: row.operatorConfirmedLocal === 1,
    localOnly: row.localOnly === 1,
    settingsRevision: row.settingsRevision,
    nextAttemptAt: row.nextAttemptAt,
    windowStartAt: row.windowStartAt,
    status: row.status as RetryScheduleStatus,
    failureCode: row.failureCode,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    settledAt: row.settledAt,
  };
}

function requirePhase(phase: string): RetrySchedulePhase {
  if (!(RETRY_SCHEDULE_PHASES as readonly string[]).includes(phase)) {
    throw retryScheduleError(
      `unknown retry-schedule phase '${phase}' (known: ${RETRY_SCHEDULE_PHASES.join(', ')})`,
    );
  }
  return phase as RetrySchedulePhase;
}

/**
 * Schedule a retry/fallback attempt after a RETRYABLE reviewer-infrastructure
 * outage. At most ONE pending schedule per (run, role) — a second pending
 * schedule is refused (typed 409; the partial unique index is the backstop).
 * Emits `reviewer.retry.scheduled` in the same transaction.
 */
export function scheduleRetry(
  app: AppDatabase,
  input: ScheduleRetryInput,
  deps: RetryScheduleDeps,
): RetryScheduleRecord {
  const phase = requirePhase(input.phase);
  if (!Number.isInteger(input.attemptNumber) || input.attemptNumber < 1) {
    throw retryScheduleError(
      `attempt_number must be a positive integer, got ${input.attemptNumber}`,
    );
  }
  if (!Number.isInteger(input.nextAttemptAt) || input.nextAttemptAt < 0) {
    throw retryScheduleError(`next_attempt_at must be a non-negative epoch-ms integer`);
  }
  // F4 (migration v21): the retry-window anchor is REQUIRED (the absolute
  // window is the ADR 0008 guarantee — a schedule without it would be due
  // relative to nothing).
  if (!Number.isInteger(input.windowStartAt) || input.windowStartAt < 0) {
    throw retryScheduleError(`window_start_at must be a non-negative epoch-ms integer`);
  }
  const now = (deps.now?.() ?? new Date()).toISOString();
  return withWriteTransaction(app, () => {
    const existing = app
      .statement<RetryScheduleRow>(
        `${RETRY_SCHEDULE_SELECT} WHERE run_id = ? AND role = ? AND status IN ('scheduled', 'dispatched')`,
      )
      .get(input.runId, input.role);
    if (existing !== undefined) {
      throw retryScheduleError(
        `run ${String(input.runId)} already has a pending reviewer retry schedule ` +
          `for role ${input.role} (schedule ${String(existing.id)}, status ${existing.status}) — ` +
          'at most one pending schedule per (run, role)',
      );
    }
    const result = app
      .statement(
        `INSERT INTO reviewer_retry_schedule
           (run_id, proposal_id, proposal_digest, plan_revision_id, role,
            failed_invocation_id, attempt_number, phase, route_alias, route_model,
            route_classification, operator_confirmed_local, local_only, settings_revision,
            next_attempt_at, window_start_at, status, failure_code, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'scheduled', ?, ?, ?)`,
      )
      .run(
        input.runId,
        input.proposalId,
        input.proposalDigest,
        input.planRevisionId,
        input.role,
        input.failedInvocationId ?? null,
        input.attemptNumber,
        phase,
        input.routeAlias,
        input.routeModel,
        input.routeClassification,
        input.operatorConfirmedLocal ? 1 : 0,
        input.localOnly === true ? 1 : 0,
        input.settingsRevision,
        input.nextAttemptAt,
        input.windowStartAt,
        input.failureCode ?? null,
        now,
        now,
      );
    const row = app
      .statement<RetryScheduleRow>(`${RETRY_SCHEDULE_SELECT} WHERE id = ?`)
      .get(Number(result.lastInsertRowid))!;
    const record = rowToRecord(row);
    appendEvent(
      app,
      {
        type: 'reviewer.retry.scheduled',
        actor: deps.actor,
        runId: input.runId,
        payload: {
          runId: input.runId,
          scheduleId: record.id,
          proposalId: input.proposalId,
          proposalDigest: input.proposalDigest,
          role: input.role,
          attemptNumber: input.attemptNumber,
          phase,
          routeAlias: input.routeAlias,
          nextAttemptAt: input.nextAttemptAt,
          ...(input.failedInvocationId === undefined
            ? {}
            : { failedInvocationId: input.failedInvocationId }),
          ...(input.failureCode === undefined ? {} : { failureCode: input.failureCode }),
        },
      },
      deps.now === undefined ? {} : { now: deps.now },
    );
    return record;
  });
}

/** The run's PENDING (scheduled/dispatched) retry schedule for a role, if any. */
export function getPendingRetrySchedule(
  app: AppDatabase,
  runId: number,
  role: string,
): RetryScheduleRecord | undefined {
  const row = app
    .statement<RetryScheduleRow>(
      `${RETRY_SCHEDULE_SELECT} WHERE run_id = ? AND role = ? AND status IN ('scheduled', 'dispatched')`,
    )
    .get(runId, role);
  return row === undefined ? undefined : rowToRecord(row);
}

/** The schedule by id (any status), or undefined. */
export function getRetrySchedule(app: AppDatabase, id: number): RetryScheduleRecord | undefined {
  const row = app.statement<RetryScheduleRow>(`${RETRY_SCHEDULE_SELECT} WHERE id = ?`).get(id);
  return row === undefined ? undefined : rowToRecord(row);
}

/**
 * The DUE schedules (status 'scheduled' AND next_attempt_at <= nowMs),
 * ordered by due time then id. The scheduler core (`processDueRetries`)
 * consumes these; `nowMs` is injected (the fake clock drives scheduling).
 */
export function listDueRetrySchedules(app: AppDatabase, nowMs: number): RetryScheduleRecord[] {
  return app
    .statement<RetryScheduleRow>(
      `${RETRY_SCHEDULE_SELECT} WHERE status = 'scheduled' AND next_attempt_at <= ? ORDER BY next_attempt_at, id`,
    )
    .all(nowMs)
    .map(rowToRecord);
}

/**
 * P2-c recovery checkpoint (F5-3 slice 4): the STRANDED `dispatched` rows —
 * rows claimed for dispatch (`scheduled` -> `dispatched`) but never settled
 * (the process died between `claimRetrySchedule` and `settleAndChain`). The
 * scheduler loads only `scheduled` rows, and the active-schedule index
 * blocks a replacement, so a stranded row would block the run's retry chain
 * forever. The recovery checkpoint reconciles each one (settle `expired` +
 * pause) WITHOUT another provider send.
 */
export function listDispatchedRetrySchedules(app: AppDatabase): RetryScheduleRecord[] {
  return app
    .statement<RetryScheduleRow>(
      `${RETRY_SCHEDULE_SELECT} WHERE status = 'dispatched' ORDER BY next_attempt_at, id`,
    )
    .all()
    .map(rowToRecord);
}

/**
 * Claim a scheduled attempt for dispatch (`scheduled` → `dispatched`).
 * Atomic: a concurrent/duplicate claim finds the row no longer
 * `scheduled` and is refused (typed 409) — duplicate triggers never
 * double-dispatch. Emits `reviewer.retry.dispatched`.
 */
export function claimRetrySchedule(
  app: AppDatabase,
  id: number,
  deps: RetryScheduleDeps,
): RetryScheduleRecord {
  const now = (deps.now?.() ?? new Date()).toISOString();
  return withWriteTransaction(app, () => {
    assertClaimsAllowed(app);
    const row = app.statement<RetryScheduleRow>(`${RETRY_SCHEDULE_SELECT} WHERE id = ?`).get(id);
    if (row === undefined) {
      throw retryScheduleError(`retry schedule ${String(id)} not found`);
    }
    if (row.status !== 'scheduled') {
      throw retryScheduleError(
        `retry schedule ${String(id)} is ${row.status}, not scheduled — only a scheduled ` +
          'attempt can be claimed for dispatch',
      );
    }
    app
      .statement(
        "UPDATE reviewer_retry_schedule SET status = 'dispatched', owner_pid = ?, updated_at = ? WHERE id = ?",
      )
      // Round-1 K3 (request 83fdd5e4): record the OWNER PROCESS that claims
      // the row — recovery reconciles a stranded `dispatched` row ONLY when
      // this owner is provably dead (a second instance never expires a live
      // retry). Mirrors the F4.1 workspace-reservation ownership model.
      .run(deps.pid ?? process.pid, now, id);
    const updated = app
      .statement<RetryScheduleRow>(`${RETRY_SCHEDULE_SELECT} WHERE id = ?`)
      .get(id)!;
    const record = rowToRecord(updated);
    appendEvent(
      app,
      {
        type: 'reviewer.retry.dispatched',
        actor: deps.actor,
        runId: record.runId,
        payload: {
          runId: record.runId,
          scheduleId: record.id,
          proposalId: record.proposalId,
          proposalDigest: record.proposalDigest,
          role: record.role,
          attemptNumber: record.attemptNumber,
          phase: record.phase,
          routeAlias: record.routeAlias,
        },
      },
      deps.now === undefined ? {} : { now: deps.now },
    );
    return record;
  });
}

/**
 * Settle a dispatched attempt (`dispatched` → `settled` | `expired`). The
 * scheduler settles with the outcome of the claimed invocation. Emits
 * `reviewer.retry.settled`. A terminal status (settled/cancelled/expired)
 * cannot be re-settled (typed 409).
 */
export function settleRetrySchedule(
  app: AppDatabase,
  id: number,
  status: 'settled' | 'expired',
  deps: RetryScheduleDeps,
): RetryScheduleRecord {
  if (status !== 'settled' && status !== 'expired') {
    throw retryScheduleError(`settle status must be 'settled' or 'expired', got '${status}'`);
  }
  const now = (deps.now?.() ?? new Date()).toISOString();
  return withWriteTransaction(app, () => {
    const row = app.statement<RetryScheduleRow>(`${RETRY_SCHEDULE_SELECT} WHERE id = ?`).get(id);
    if (row === undefined) {
      throw retryScheduleError(`retry schedule ${String(id)} not found`);
    }
    if (row.status !== 'dispatched') {
      throw retryScheduleError(
        `retry schedule ${String(id)} is ${row.status}, not dispatched — only a dispatched ` +
          'attempt can be settled',
      );
    }
    app
      .statement(
        'UPDATE reviewer_retry_schedule SET status = ?, settled_at = ?, updated_at = ? WHERE id = ?',
      )
      .run(status, now, now, id);
    const updated = app
      .statement<RetryScheduleRow>(`${RETRY_SCHEDULE_SELECT} WHERE id = ?`)
      .get(id)!;
    const record = rowToRecord(updated);
    appendEvent(
      app,
      {
        type: 'reviewer.retry.settled',
        actor: deps.actor,
        runId: record.runId,
        payload: {
          runId: record.runId,
          scheduleId: record.id,
          proposalId: record.proposalId,
          proposalDigest: record.proposalDigest,
          role: record.role,
          attemptNumber: record.attemptNumber,
          phase: record.phase,
          routeAlias: record.routeAlias,
          settleStatus: status,
        },
      },
      deps.now === undefined ? {} : { now: deps.now },
    );
    return record;
  });
}

/**
 * Round-1 K2 (request 83fdd5e4): record the schedule->retry-invocation link.
 * The F5-1 invocation claim calls this ATOMICALLY with the claim (the claim's
 * own write transaction — `withWriteTransaction` nesting JOINS the inner call),
 * so a retry's stranded `dispatched` row always identifies its EXACT retry
 * invocation for recovery. A single idempotent UPDATE (no event — the link is
 * claim evidence, not a schedule state transition); a no-op when the schedule
 * row is gone. NULL stays NULL for legacy rows / attempts that never claimed.
 */
export function linkRetryScheduleInvocation(
  app: AppDatabase,
  scheduleId: number,
  invocationId: string,
  nowIso: string,
): void {
  withWriteTransaction(app, () => {
    app
      .statement(
        'UPDATE reviewer_retry_schedule SET retry_invocation_id = ?, updated_at = ? WHERE id = ?',
      )
      .run(invocationId, nowIso, scheduleId);
  });
}

/**
 * Cancel every PENDING schedule for the run (user cancellation stops
 * future retries — ADR 0008). Emits `reviewer.retry.cancelled` per row.
 * Idempotent (0 when none is pending). A `dispatched` schedule is also
 * cancelled here only when it has no live invocation barrier — the caller
 * cancels the invocation first (F5-1 `cancelReviewerInvocation`); this
 * store function cancels the schedule rows regardless (the scheduler
 * refuses a cancelled row at dispatch).
 */
export function cancelRetrySchedules(
  app: AppDatabase,
  runId: number,
  deps: RetryScheduleDeps,
): number {
  const now = (deps.now?.() ?? new Date()).toISOString();
  return withWriteTransaction(app, () => {
    const rows = app
      .statement<RetryScheduleRow>(
        `${RETRY_SCHEDULE_SELECT} WHERE run_id = ? AND status IN ('scheduled', 'dispatched') ORDER BY id`,
      )
      .all(runId);
    for (const row of rows) {
      app
        .statement(
          "UPDATE reviewer_retry_schedule SET status = 'cancelled', settled_at = ?, updated_at = ? WHERE id = ?",
        )
        .run(now, now, row.id);
      appendEvent(
        app,
        {
          type: 'reviewer.retry.cancelled',
          actor: deps.actor,
          runId,
          payload: {
            runId,
            scheduleId: row.id,
            proposalId: row.proposalId,
            role: row.role,
            attemptNumber: row.attemptNumber,
            phase: row.phase,
            previousStatus: row.status,
          },
        },
        deps.now === undefined ? {} : { now: deps.now },
      );
    }
    return rows.length;
  });
}
