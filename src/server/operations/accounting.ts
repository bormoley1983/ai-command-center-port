/**
 * P09 / D6c + M2 S5 — durable shared scheduler-budget accounting.
 *
 * Two independent schedulers (separate processes sharing one SQLite
 * file) must respect ONE shared limit. All decisions are append-only
 * ledger rows written inside a write transaction (BEGIN IMMEDIATE), so
 * the check-then-record sequence cannot interleave. Waiting is durable:
 * a request over the limit records a `waiting` row (still visible after
 * restart) instead of vanishing. Retries are new ledger rows counted
 * against the same limit. Uncertain ownership after restart is
 * conservative: a reservation whose owner is unknown (NULL) or provably
 * dead keeps counting against the limit and is flagged `uncertain` —
 * never released, never duplicated. Idempotency keys make a retried
 * claim return the original row, so a restart/replay cannot create a
 * duplicate child claim.
 */
import type { AppDatabase } from '../db/database.js';
import { withWriteTransaction } from '../db/transaction.js';
import { isProcessAlive } from '../workspace/reservations.js';

export type BudgetLedgerKind = 'reserve' | 'waiting' | 'retry' | 'uncertain' | 'release' | 'settle';
export type BudgetLedgerState = 'active' | 'waiting' | 'uncertain' | 'released' | 'settled';

export interface BudgetLedgerEntry {
  id: number;
  accountId: number;
  schedulerId: string;
  runId: number | null;
  kind: BudgetLedgerKind;
  amount: number;
  state: BudgetLedgerState;
  idempotencyKey: string;
  ownerPid: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface BudgetAccount {
  id: number;
  scope: string;
  limitAmount: number;
  createdAt: string;
}

export interface AccountingDeps {
  now?: () => Date;
  pid?: number;
  isProcessAlive?: (pid: number) => boolean;
}

const COLUMNS =
  'id, account_id, scheduler_id, run_id, kind, amount, state, idempotency_key, owner_pid, created_at, updated_at';

interface Row {
  id: number;
  account_id: number;
  scheduler_id: string;
  run_id: number | null;
  kind: string;
  amount: number;
  state: string;
  idempotency_key: string;
  owner_pid: number | null;
  created_at: string;
  updated_at: string;
}

function toEntry(row: Row): BudgetLedgerEntry {
  return {
    id: row.id,
    accountId: row.account_id,
    schedulerId: row.scheduler_id,
    runId: row.run_id,
    kind: row.kind as BudgetLedgerKind,
    amount: row.amount,
    state: row.state as BudgetLedgerState,
    idempotencyKey: row.idempotency_key,
    ownerPid: row.owner_pid,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class AccountingError extends Error {
  readonly statusCode = 400;
  constructor(message: string) {
    super(message);
    this.name = 'AccountingError';
  }
}

function requirePositiveAmount(amount: number): void {
  if (!Number.isInteger(amount) || amount <= 0) {
    throw new AccountingError('amount must be a positive integer');
  }
}

export function createBudgetAccount(
  app: AppDatabase,
  input: { scope: string; limitAmount: number },
  deps: AccountingDeps = {},
): BudgetAccount {
  if (input.scope.trim() === '') {
    throw new AccountingError('scope must be non-empty');
  }
  requirePositiveAmount(input.limitAmount);
  const now = (deps.now?.() ?? new Date()).toISOString();
  return withWriteTransaction(app, () => {
    const existing = app
      .statement<{ id: number; scope: string; limit_amount: number; created_at: string }>(
        'SELECT id, scope, limit_amount, created_at FROM scheduler_budget_accounts WHERE scope = ?',
      )
      .get(input.scope);
    if (existing !== undefined) {
      if (existing.limit_amount !== input.limitAmount) {
        throw new AccountingError(
          `budget account '${input.scope}' already exists with limit ${String(existing.limit_amount)}`,
        );
      }
      return {
        id: existing.id,
        scope: existing.scope,
        limitAmount: existing.limit_amount,
        createdAt: existing.created_at,
      };
    }
    const id = Number(
      app
        .statement(
          'INSERT INTO scheduler_budget_accounts (scope, limit_amount, created_at) VALUES (?, ?, ?)',
        )
        .run(input.scope, input.limitAmount, now).lastInsertRowid,
    );
    return { id, scope: input.scope, limitAmount: input.limitAmount, createdAt: now };
  });
}

export function getBudgetAccount(app: AppDatabase, scope: string): BudgetAccount {
  const row = app
    .statement<{ id: number; scope: string; limit_amount: number; created_at: string }>(
      'SELECT id, scope, limit_amount, created_at FROM scheduler_budget_accounts WHERE scope = ?',
    )
    .get(scope);
  if (row === undefined) {
    throw new AccountingError(`budget account '${scope}' not found`);
  }
  return { id: row.id, scope: row.scope, limitAmount: row.limit_amount, createdAt: row.created_at };
}

/** Amount still counting against the limit: active + uncertain rows. Waiting never counts. */
export function countedUsage(app: AppDatabase, accountId: number): number {
  const row = app
    .statement<{ total: number | null }>(
      "SELECT COALESCE(SUM(amount), 0) AS total FROM scheduler_budget_ledger WHERE account_id = ? AND state IN ('active', 'uncertain')",
    )
    .get(accountId);
  return row?.total ?? 0;
}

export function listLedger(app: AppDatabase, accountId: number): BudgetLedgerEntry[] {
  return app
    .statement<Row>(
      `SELECT ${COLUMNS} FROM scheduler_budget_ledger WHERE account_id = ? ORDER BY id`,
    )
    .all(accountId)
    .map(toEntry);
}

function findByKey(app: AppDatabase, key: string): BudgetLedgerEntry | undefined {
  const row = app
    .statement<Row>(`SELECT ${COLUMNS} FROM scheduler_budget_ledger WHERE idempotency_key = ?`)
    .get(key);
  return row === undefined ? undefined : toEntry(row);
}

interface ClaimInput {
  scope: string;
  schedulerId: string;
  runId?: number | null;
  amount: number;
  idempotencyKey: string;
  kind?: 'reserve' | 'retry';
}

export function claimBudget(
  app: AppDatabase,
  input: ClaimInput,
  deps: AccountingDeps = {},
): BudgetLedgerEntry {
  if (input.schedulerId.trim() === '' || input.idempotencyKey.trim() === '') {
    throw new AccountingError('schedulerId and idempotencyKey must be non-empty');
  }
  requirePositiveAmount(input.amount);
  const now = (deps.now?.() ?? new Date()).toISOString();
  const ownerPid = deps.pid ?? process.pid;
  return withWriteTransaction(app, () => {
    const prior = findByKey(app, input.idempotencyKey);
    if (prior !== undefined) {
      return prior;
    } // replay: no duplicate child/claim
    const account = app
      .statement<{ id: number; limit_amount: number }>(
        'SELECT id, limit_amount FROM scheduler_budget_accounts WHERE scope = ?',
      )
      .get(input.scope);
    if (account === undefined) {
      throw new AccountingError(`budget account '${input.scope}' not found`);
    }
    const used = countedUsage(app, account.id);
    const kind: BudgetLedgerKind = input.kind ?? 'reserve';
    const state: BudgetLedgerState =
      used + input.amount <= account.limit_amount ? 'active' : 'waiting';
    const id = Number(
      app
        .statement(
          `INSERT INTO scheduler_budget_ledger (account_id, scheduler_id, run_id, kind, amount, state, idempotency_key, owner_pid, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          account.id,
          input.schedulerId,
          input.runId ?? null,
          kind,
          input.amount,
          state,
          input.idempotencyKey,
          ownerPid,
          now,
          now,
        ).lastInsertRowid,
    );
    return {
      id,
      accountId: account.id,
      schedulerId: input.schedulerId,
      runId: input.runId ?? null,
      kind,
      amount: input.amount,
      state,
      idempotencyKey: input.idempotencyKey,
      ownerPid,
      createdAt: now,
      updatedAt: now,
    };
  });
}

function transitionByKey(
  app: AppDatabase,
  key: string,
  target: 'released' | 'settled',
  deps: AccountingDeps,
): BudgetLedgerEntry {
  const now = (deps.now?.() ?? new Date()).toISOString();
  return withWriteTransaction(app, () => {
    const prior = findByKey(app, key);
    if (prior === undefined) {
      throw new AccountingError(`ledger entry '${key}' not found`);
    }
    if (prior.state === target) {
      return prior;
    }
    if (target === 'settled' && prior.state !== 'active' && prior.state !== 'uncertain') {
      throw new AccountingError(`ledger entry '${key}' in state ${prior.state} cannot be settled`);
    }
    if (target === 'released' && prior.state === 'settled') {
      throw new AccountingError(`ledger entry '${key}' is settled and cannot be released`);
    }
    app
      .statement(
        'UPDATE scheduler_budget_ledger SET state = ?, updated_at = ? WHERE idempotency_key = ?',
      )
      .run(target, now, key);
    return findByKey(app, key)!;
  });
}

export const releaseBudget = (
  app: AppDatabase,
  key: string,
  deps: AccountingDeps = {},
): BudgetLedgerEntry => transitionByKey(app, key, 'released', deps);
export const settleBudget = (
  app: AppDatabase,
  key: string,
  deps: AccountingDeps = {},
): BudgetLedgerEntry => transitionByKey(app, key, 'settled', deps);

/**
 * Restart reconciliation for budget accounting. Active rows with an
 * unknown owner (NULL) or a provably dead owner become `uncertain`:
 * still counted, still reachable for recovery, never auto-released.
 * Alive owners and waiting rows are untouched. Idempotent.
 */
export function reconcileBudgetAccountingOnRestart(
  app: AppDatabase,
  deps: AccountingDeps = {},
): { uncertain: number } {
  const alive = deps.isProcessAlive ?? isProcessAlive;
  const now = (deps.now?.() ?? new Date()).toISOString();
  return withWriteTransaction(app, () => {
    const rows = app
      .statement<{ idempotency_key: string; owner_pid: number | null }>(
        "SELECT idempotency_key, owner_pid FROM scheduler_budget_ledger WHERE state = 'active'",
      )
      .all();
    let uncertain = 0;
    for (const row of rows) {
      if (row.owner_pid !== null && alive(row.owner_pid)) {
        continue;
      }
      const result = app
        .statement(
          "UPDATE scheduler_budget_ledger SET state = 'uncertain', kind = 'uncertain', updated_at = ? WHERE idempotency_key = ? AND state = 'active'",
        )
        .run(now, row.idempotency_key);
      uncertain += Number(result.changes);
    }
    return { uncertain };
  });
}
