/**
 * P09 / D2c + D6c — active-run visibility (Coordinator, read-only).
 *
 * Projects durable state into Active / Waiting / Recovery tabs without
 * mutating anything and without exposing raw owner evidence:
 * - Active: non-terminal runs, enriched with their held reservation,
 *   resources, counted budget usage and owner certainty.
 * - Waiting: durable budget `waiting` ledger rows (queue position by
 *   ledger id) plus blocker-state runs.
 * - Recovery: held reservations / budget rows with unknown or provably
 *   dead owners, and in-flight operations with unresolved evidence.
 * A held reservation with an unknown owner stays in Active AND Recovery
 * (held, budget counted, recovery reachable) — it is never dropped
 * or presented as free. `stale` flag: last observed (run.updated_at)
 * older than the staleness threshold at `now`.
 */
import type { AppDatabase } from '../db/database.js';
import { isProcessAlive } from '../workspace/reservations.js';
import { hasUnresolvedEvidence } from '../workspace/conflicts.js';
import { TERMINAL_RUN_STATES } from '../runs/lifecycle.js';

export type OwnerCertainty = 'known-alive' | 'known-dead' | 'unknown';
export type ActiveTab = 'active' | 'waiting' | 'recovery';

export interface ActiveRunRow {
  runId: number;
  cardId: number;
  projectId: number;
  goal: string;
  state: string;
  reservationId: number | null;
  reservationState: string | null;
  ownerCertainty: OwnerCertainty;
  resources: string[];
  countedBudget: number;
  queuePosition: number | null;
  lastObservedAt: string;
  stale: boolean;
  blockingReason: string | null;
}

export interface WaitingRow {
  ledgerId: number;
  accountId: number;
  schedulerId: string;
  runId: number | null;
  amount: number;
  queuePosition: number;
  lastObservedAt: string;
}

export interface RecoveryRow {
  runId: number | null;
  projectId: number | null;
  reservationId: number | null;
  operationId: string | null;
  ownerCertainty: OwnerCertainty;
  reason: string;
  budgetCounted: number;
  recoveryReachable: true;
}

export interface ActiveRunsView {
  active: ActiveRunRow[];
  waiting: WaitingRow[];
  recovery: RecoveryRow[];
  generatedAt: string;
}

interface RunRow {
  id: number;
  card_id: number;
  project_id: number;
  goal: string;
  state: string;
  updated_at: string;
  resume_reason: string | null;
}

export function buildActiveRunsView(
  app: AppDatabase,
  options: {
    projectId?: number;
    now?: () => Date;
    isProcessAlive?: (pid: number) => boolean;
    staleAfterMs?: number;
  } = {},
): ActiveRunsView {
  const now = options.now?.() ?? new Date();
  const alive = options.isProcessAlive ?? isProcessAlive;
  const staleAfterMs = options.staleAfterMs ?? 60_000;
  const isStale = (iso: string): boolean => now.getTime() - Date.parse(iso) > staleAfterMs;
  const projectFilter = options.projectId === undefined ? '' : 'AND project_id = ?';
  const params = options.projectId === undefined ? [] : [options.projectId];

  const certainty = (ownerPid: number | null): OwnerCertainty =>
    ownerPid === null ? 'unknown' : alive(ownerPid) ? 'known-alive' : 'known-dead';

  const reservations = new Map<number, { id: number; state: string; ownerPid: number | null }>();
  for (const row of app
    .statement<{
      id: number;
      run_id: number;
      state: string;
      owner_pid: number | null;
      project_id: number;
    }>(
      `SELECT id, run_id, state, owner_pid, project_id FROM reservations WHERE state = 'held' ${options.projectId === undefined ? '' : 'AND project_id = ?'} ORDER BY id`,
    )
    .all(...params)) {
    reservations.set(row.run_id, { id: row.id, state: row.state, ownerPid: row.owner_pid });
  }
  const resourcesByReservation = new Map<number, string[]>();
  for (const row of app
    .statement<{ reservation_id: number; name: string }>(
      "SELECT reservation_id, name FROM verification_resources WHERE state = 'held' ORDER BY id",
    )
    .all()) {
    const list = resourcesByReservation.get(row.reservation_id) ?? [];
    list.push(row.name);
    resourcesByReservation.set(row.reservation_id, list);
  }
  const budgetByRun = new Map<number, number>();
  for (const row of app
    .statement<{ run_id: number; total: number | null }>(
      "SELECT run_id, COALESCE(SUM(amount), 0) AS total FROM scheduler_budget_ledger WHERE run_id IS NOT NULL AND state IN ('active', 'uncertain') GROUP BY run_id",
    )
    .all()) {
    budgetByRun.set(row.run_id, row.total ?? 0);
  }
  const waitingRows = app
    .statement<{
      id: number;
      account_id: number;
      scheduler_id: string;
      run_id: number | null;
      amount: number;
      created_at: string;
    }>(
      "SELECT id, account_id, scheduler_id, run_id, amount, created_at FROM scheduler_budget_ledger WHERE state = 'waiting' ORDER BY id",
    )
    .all();

  const active: ActiveRunRow[] = [];
  for (const row of app
    .statement<RunRow>(
      `SELECT id, card_id, project_id, goal, state, updated_at, resume_reason FROM runs WHERE 1 = 1 ${projectFilter} ORDER BY id`,
    )
    .all(...params)) {
    if (TERMINAL_RUN_STATES.includes(row.state as (typeof TERMINAL_RUN_STATES)[number])) {
      continue;
    }
    const reservation = reservations.get(row.id);
    const queue = waitingRows.findIndex((w) => w.run_id === row.id);
    active.push({
      runId: row.id,
      cardId: row.card_id,
      projectId: row.project_id,
      goal: row.goal,
      state: row.state,
      reservationId: reservation?.id ?? null,
      reservationState: reservation?.state ?? null,
      ownerCertainty: reservation ? certainty(reservation.ownerPid) : 'unknown',
      resources: reservation ? (resourcesByReservation.get(reservation.id) ?? []) : [],
      countedBudget: budgetByRun.get(row.id) ?? 0,
      queuePosition: queue >= 0 ? queue + 1 : null,
      lastObservedAt: row.updated_at,
      stale: isStale(row.updated_at),
      blockingReason: row.resume_reason,
    });
  }

  const waiting: WaitingRow[] = waitingRows.map((row, index) => ({
    ledgerId: row.id,
    accountId: row.account_id,
    schedulerId: row.scheduler_id,
    runId: row.run_id,
    amount: row.amount,
    queuePosition: index + 1,
    lastObservedAt: row.created_at,
  }));

  const recovery: RecoveryRow[] = [];
  for (const [runId, reservation] of reservations) {
    const c = certainty(reservation.ownerPid);
    if (c !== 'known-alive') {
      recovery.push({
        runId,
        projectId: active.find((a) => a.runId === runId)?.projectId ?? null,
        reservationId: reservation.id,
        operationId: null,
        ownerCertainty: c,
        reason:
          c === 'unknown'
            ? 'reservation held with unknown owner'
            : 'reservation held with dead owner',
        budgetCounted: budgetByRun.get(runId) ?? 0,
        recoveryReachable: true,
      });
    }
  }
  for (const row of app
    .statement<{ run_id: number | null; amount: number; scheduler_id: string }>(
      "SELECT run_id, amount, scheduler_id FROM scheduler_budget_ledger WHERE state = 'uncertain' ORDER BY id",
    )
    .all()) {
    recovery.push({
      runId: row.run_id,
      projectId:
        row.run_id === null
          ? null
          : (active.find((a) => a.runId === row.run_id)?.projectId ?? null),
      reservationId: null,
      operationId: null,
      ownerCertainty: 'unknown',
      reason: `budget claim by ${row.scheduler_id} has uncertain ownership after restart`,
      budgetCounted: row.amount,
      recoveryReachable: true,
    });
  }
  for (const row of app
    .statement<{ id: string; run_id: number; project_id: number; status: string }>(
      `SELECT id, run_id, project_id, status FROM operations WHERE status IN ('intent', 'started', 'recovery_required') ${options.projectId === undefined ? '' : 'AND project_id = ?'} ORDER BY rowid`,
    )
    .all(...params)) {
    if (hasUnresolvedEvidence(app, row.id)) {
      recovery.push({
        runId: row.run_id,
        projectId: row.project_id,
        reservationId: null,
        operationId: row.id,
        ownerCertainty: 'unknown',
        reason: `operation ${row.id} has unresolved evidence`,
        budgetCounted: budgetByRun.get(row.run_id) ?? 0,
        recoveryReachable: true,
      });
    }
  }
  return { active, waiting, recovery, generatedAt: now.toISOString() };
}
