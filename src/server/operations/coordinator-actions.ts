/**
 * S14 Coordinator actions. Every mutation re-reads the CURRENT held/
 * stopping reservation inside the write transaction and CAS-updates it
 * by (id, state, owner_pid, run_id), so a stale client identity (old
 * reservation, old PID) can never target a replacement worker.
 * Stop is two-phase: stop only marks the reservation `stopping`
 * (reservation + budget stay held); recheck terminates only when the
 * current owner is provably dead (or unknown), releasing the
 * reservation and cancelling the run. An interrupted stop therefore
 * recovers cleanly via recheck. Queue removal/clear touch only
 * `waiting` ledger rows and report per-item outcomes.
 */
import type { AppDatabase } from '../db/database.js';
import { withWriteTransaction } from '../db/transaction.js';
import { isProcessAlive } from '../workspace/reservations.js';

export class CoordinatorActionError extends Error {
  readonly statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'CoordinatorActionError';
    this.statusCode = statusCode;
  }
}

interface ReservationRow {
  id: number;
  run_id: number;
  state: string;
  owner_pid: number | null;
}

export interface StopOutcome {
  outcome: 'stopping';
  runId: number;
  reservationId: number;
  ownerPid: number | null;
}
export interface RecheckOutcome {
  outcome: 'terminated' | 'still-running' | 'no-active-worker';
  runId: number;
  reservationId: number | null;
  ownerPid: number | null;
}
export interface QueueItemOutcome {
  ledgerId: number;
  outcome: 'removed' | 'skipped';
  reason?: 'not-waiting' | 'not-found';
}
export interface QueueOutcome {
  items: QueueItemOutcome[];
  removedCount: number;
}

function currentReservation(
  app: AppDatabase,
  runId: number,
  states: string[],
): ReservationRow | undefined {
  return app
    .statement<ReservationRow>(
      `SELECT id, run_id, state, owner_pid FROM reservations WHERE run_id = ? AND state IN (${states.map(() => '?').join(',')}) ORDER BY id DESC LIMIT 1`,
    )
    .get(runId, ...states);
}

function assertIdentity(
  row: ReservationRow,
  expected: { expectedReservationId?: number; expectedOwnerPid?: number },
): void {
  if (expected.expectedReservationId !== undefined && expected.expectedReservationId !== row.id) {
    throw new CoordinatorActionError(
      409,
      `stale worker identity: current reservation ${String(row.id)} is not the requested one`,
    );
  }
  if (expected.expectedOwnerPid !== undefined && expected.expectedOwnerPid !== row.owner_pid) {
    throw new CoordinatorActionError(409, 'stale worker identity: current owner PID differs');
  }
}

export function stopRun(
  app: AppDatabase,
  runId: number,
  opts: { expectedReservationId?: number; expectedOwnerPid?: number; now?: () => Date } = {},
): StopOutcome {
  return withWriteTransaction(app, () => {
    const row = currentReservation(app, runId, ['held']);
    if (row === undefined) {
      throw new CoordinatorActionError(409, `run ${String(runId)} has no held reservation to stop`);
    }
    assertIdentity(row, opts);
    const changed = app
      .statement(
        `UPDATE reservations SET state = 'stopping', release_reason = 'coordinator stop requested' WHERE id = ? AND state = 'held' AND owner_pid IS ? AND run_id = ?`,
      )
      .run(row.id, row.owner_pid, runId).changes;
    if (changed !== 1) {
      throw new CoordinatorActionError(
        409,
        'reservation changed concurrently; retry against the current worker',
      );
    }
    return { outcome: 'stopping', runId, reservationId: row.id, ownerPid: row.owner_pid };
  });
}

export function recheckRun(
  app: AppDatabase,
  runId: number,
  opts: {
    expectedReservationId?: number;
    expectedOwnerPid?: number;
    now?: () => Date;
    isProcessAlive?: (pid: number) => boolean;
  } = {},
): RecheckOutcome {
  const alive = opts.isProcessAlive ?? isProcessAlive;
  const now = (opts.now?.() ?? new Date()).toISOString();
  return withWriteTransaction(app, () => {
    const row = currentReservation(app, runId, ['held', 'stopping']);
    if (row === undefined) {
      return { outcome: 'no-active-worker', runId, reservationId: null, ownerPid: null };
    }
    assertIdentity(row, opts);
    const provenDead = row.owner_pid === null || !alive(row.owner_pid);
    if (!provenDead) {
      return { outcome: 'still-running', runId, reservationId: row.id, ownerPid: row.owner_pid };
    }
    const changed = app
      .statement(
        `UPDATE reservations SET state = 'released', released_at = ?, release_reason = 'coordinator recheck: owner termination proven' WHERE id = ? AND state IN ('held', 'stopping') AND owner_pid IS ? AND run_id = ?`,
      )
      .run(now, row.id, row.owner_pid, runId).changes;
    if (changed !== 1) {
      throw new CoordinatorActionError(
        409,
        'reservation changed concurrently; retry against the current worker',
      );
    }
    app
      .statement(
        `UPDATE verification_resources SET state = 'released', released_at = ? WHERE reservation_id = ? AND state = 'held'`,
      )
      .run(now, row.id);
    app
      .statement(
        `UPDATE runs SET state = 'cancelled', state_version = state_version + 1, updated_at = ? WHERE id = ? AND state != 'cancelled'`,
      )
      .run(now, runId);
    return { outcome: 'terminated', runId, reservationId: row.id, ownerPid: row.owner_pid };
  });
}

function removeOne(app: AppDatabase, ledgerId: number, now: string): QueueItemOutcome {
  const row = app
    .statement<{ id: number; state: string }>(
      'SELECT id, state FROM scheduler_budget_ledger WHERE id = ?',
    )
    .get(ledgerId);
  if (row === undefined) {
    return { ledgerId, outcome: 'skipped', reason: 'not-found' };
  }
  if (row.state !== 'waiting') {
    return { ledgerId, outcome: 'skipped', reason: 'not-waiting' };
  }
  const changed = app
    .statement(
      "UPDATE scheduler_budget_ledger SET state = 'released', updated_at = ? WHERE id = ? AND state = 'waiting'",
    )
    .run(now, ledgerId).changes;
  return changed === 1
    ? { ledgerId, outcome: 'removed' }
    : { ledgerId, outcome: 'skipped', reason: 'not-waiting' };
}

export function removeQueueItems(
  app: AppDatabase,
  ledgerIds: number[],
  opts: { now?: () => Date } = {},
): QueueOutcome {
  const now = (opts.now?.() ?? new Date()).toISOString();
  return withWriteTransaction(app, () => {
    const items = ledgerIds.map((id) => removeOne(app, id, now));
    return { items, removedCount: items.filter((i) => i.outcome === 'removed').length };
  });
}

export function clearQueue(app: AppDatabase, opts: { now?: () => Date } = {}): QueueOutcome {
  const now = (opts.now?.() ?? new Date()).toISOString();
  return withWriteTransaction(app, () => {
    const ids = app
      .statement<{ id: number }>(
        "SELECT id FROM scheduler_budget_ledger WHERE state = 'waiting' ORDER BY id",
      )
      .all()
      .map((r) => r.id);
    const items = ids.map((id) => removeOne(app, id, now));
    return { items, removedCount: items.filter((i) => i.outcome === 'removed').length };
  });
}
