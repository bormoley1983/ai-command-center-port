/**
 * M2 S5 — durable runtime / capacity accounting.
 *
 * Builds on P09 scheduler-budget accounting (slots) with the S5 rules:
 * local default is unlimited (no policy row => no limit); the tightest
 * applicable project/task/plan/parent ceiling wins; waiting consumes
 * no slot; runtime is the UNION of active intervals per scope (overlap
 * charged once) while aggregate agent time is the sum; extensions are
 * versioned increases only; missing/unproven platform evidence creates
 * a visible, enforceable pause; restart with dead/unknown owners marks
 * intervals `uncertain`, holds the budget via a pause, and never
 * auto-releases. All mutations run in BEGIN IMMEDIATE transactions so
 * two independent schedulers sharing one SQLite file serialize.
 */
import type { AppDatabase } from '../db/database.js';
import { withWriteTransaction } from '../db/transaction.js';
import { isProcessAlive } from '../workspace/reservations.js';

export type ScopeType = 'project' | 'task' | 'plan' | 'parent';
export type EvidenceStatus = 'supported' | 'unsupported' | 'unproven';

export class CapacityError extends Error {
  readonly statusCode = 400;
  constructor(message: string) {
    super(message);
    this.name = 'CapacityError';
  }
}

export interface ScopeKeys {
  projectKey?: string;
  taskKey?: string;
  planKey?: string;
  parentKey?: string;
}
export interface CapacityDeps {
  now?: () => Date;
  pid?: number;
  isProcessAlive?: (pid: number) => boolean;
}
export interface PauseRow {
  id: number;
  scopeType: ScopeType;
  scopeKey: string;
  reason: string;
  state: 'active' | 'cleared';
  createdAt: string;
  clearedAt: string | null;
}
export interface EffectiveLimits {
  concurrency: number | null;
  concurrencySource: ScopeType | null;
  runtimeMs: number | null;
  runtimeSource: ScopeType | null;
}

const SCOPE_TYPES: ScopeType[] = ['project', 'task', 'plan', 'parent'];
const KEY_COLUMN: Record<ScopeType, string> = {
  project: 'project_key',
  task: 'task_key',
  plan: 'plan_key',
  parent: 'parent_key',
};
const KEY_FIELD: Record<ScopeType, keyof ScopeKeys> = {
  project: 'projectKey',
  task: 'taskKey',
  plan: 'planKey',
  parent: 'parentKey',
};

function nowMs(deps: CapacityDeps): number {
  return (deps.now?.() ?? new Date()).getTime();
}
function iso(ms: number): string {
  return new Date(ms).toISOString();
}
function validateScope(scopeType: unknown, scopeKey: unknown): void {
  if (!SCOPE_TYPES.includes(scopeType as ScopeType)) {
    throw new CapacityError(`invalid scopeType ${String(scopeType)}`);
  }
  if (typeof scopeKey !== 'string' || scopeKey.trim() === '') {
    throw new CapacityError('scopeKey must be non-empty');
  }
}
function validatePositive(value: unknown, name: string): void {
  if (!Number.isInteger(value) || (value as number) <= 0) {
    throw new CapacityError(`${name} must be a positive integer`);
  }
}

export function setCapacityLimit(
  app: AppDatabase,
  input: {
    scopeType: ScopeType;
    scopeKey: string;
    concurrency?: number | null;
    runtimeMs?: number | null;
  },
  deps: CapacityDeps = {},
): { version: number } {
  validateScope(input.scopeType, input.scopeKey);
  if (input.concurrency !== undefined && input.concurrency !== null) {
    validatePositive(input.concurrency, 'concurrency');
  }
  if (input.runtimeMs !== undefined && input.runtimeMs !== null) {
    validatePositive(input.runtimeMs, 'runtimeMs');
  }
  if (
    (input.concurrency === undefined || input.concurrency === null) &&
    (input.runtimeMs === undefined || input.runtimeMs === null)
  ) {
    throw new CapacityError('at least one limit is required');
  }
  const ts = iso(nowMs(deps));
  return withWriteTransaction(app, () => {
    const existing = app
      .statement<{ version: number }>(
        'SELECT version FROM capacity_policies WHERE scope_type = ? AND scope_key = ?',
      )
      .get(input.scopeType, input.scopeKey);
    const version = (existing?.version ?? 0) + 1;
    app
      .statement(
        `INSERT INTO capacity_policies (scope_type, scope_key, concurrency_limit, runtime_limit_ms, version, updated_at)
       VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(scope_type, scope_key) DO UPDATE SET
       concurrency_limit = excluded.concurrency_limit, runtime_limit_ms = excluded.runtime_limit_ms,
       version = excluded.version, updated_at = excluded.updated_at`,
      )
      .run(
        input.scopeType,
        input.scopeKey,
        input.concurrency ?? null,
        input.runtimeMs ?? null,
        version,
        ts,
      );
    return { version };
  });
}

export function extendCapacityLimit(
  app: AppDatabase,
  input: {
    scopeType: ScopeType;
    scopeKey: string;
    kind: 'concurrency' | 'runtimeMs';
    newValue: number;
    expectedVersion: number;
    actor?: string;
  },
  deps: CapacityDeps = {},
): { version: number } {
  validateScope(input.scopeType, input.scopeKey);
  if (input.kind !== 'concurrency' && input.kind !== 'runtimeMs') {
    throw new CapacityError('invalid kind');
  }
  validatePositive(input.newValue, 'newValue');
  const ts = iso(nowMs(deps));
  return withWriteTransaction(app, () => {
    const row = app
      .statement<{
        concurrency_limit: number | null;
        runtime_limit_ms: number | null;
        version: number;
      }>(
        'SELECT concurrency_limit, runtime_limit_ms, version FROM capacity_policies WHERE scope_type = ? AND scope_key = ?',
      )
      .get(input.scopeType, input.scopeKey);
    if (row === undefined) {
      throw new CapacityError('capacity policy not found');
    }
    if (row.version !== input.expectedVersion) {
      throw new CapacityError('stale version: extension denied');
    }
    const previous = input.kind === 'concurrency' ? row.concurrency_limit : row.runtime_limit_ms;
    if (previous !== null && input.newValue <= previous) {
      throw new CapacityError('extension must increase the limit');
    }
    const version = row.version + 1;
    const col = input.kind === 'concurrency' ? 'concurrency_limit' : 'runtime_limit_ms';
    app
      .statement(
        `UPDATE capacity_policies SET ${col} = ?, version = ?, updated_at = ? WHERE scope_type = ? AND scope_key = ?`,
      )
      .run(input.newValue, version, ts, input.scopeType, input.scopeKey);
    app
      .statement(
        'INSERT INTO capacity_extensions (scope_type, scope_key, kind, previous_value, new_value, version, actor, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        input.scopeType,
        input.scopeKey,
        input.kind,
        previous ?? 0,
        input.newValue,
        version,
        input.actor ?? 'operator',
        ts,
      );
    return { version };
  });
}

function resolveEffective(app: AppDatabase, scopes: ScopeKeys): EffectiveLimits {
  let best: EffectiveLimits = {
    concurrency: null,
    concurrencySource: null,
    runtimeMs: null,
    runtimeSource: null,
  };
  for (const type of SCOPE_TYPES) {
    const key = scopes[KEY_FIELD[type]];
    if (!key) {
      continue;
    }
    const row = app
      .statement<{ concurrency_limit: number | null; runtime_limit_ms: number | null }>(
        'SELECT concurrency_limit, runtime_limit_ms FROM capacity_policies WHERE scope_type = ? AND scope_key = ?',
      )
      .get(type, key);
    if (!row) {
      continue;
    }
    if (
      row.concurrency_limit !== null &&
      (best.concurrency === null || row.concurrency_limit < best.concurrency)
    ) {
      best = { ...best, concurrency: row.concurrency_limit, concurrencySource: type };
    }
    if (
      row.runtime_limit_ms !== null &&
      (best.runtimeMs === null || row.runtime_limit_ms < best.runtimeMs)
    ) {
      best = { ...best, runtimeMs: row.runtime_limit_ms, runtimeSource: type };
    }
  }
  return best;
}

interface IntervalRow {
  id: number;
  invocation_id: string;
  scheduler_id: string;
  kind: string;
  idempotency_key: string;
  state: string;
  started_at_ms: number;
  ended_at_ms: number | null;
  checkpoint_at_ms: number;
  owner_pid: number | null;
  project_key: string | null;
  task_key: string | null;
  plan_key: string | null;
  parent_key: string | null;
}

function activeCount(app: AppDatabase, type: ScopeType, key: string): number {
  const row = app
    .statement<{ n: number }>(
      `SELECT COUNT(*) AS n FROM capacity_intervals WHERE ${KEY_COLUMN[type]} = ? AND state = 'active'`,
    )
    .get(key);
  return row?.n ?? 0;
}

export function unionRuntimeMs(
  app: AppDatabase,
  scopeType: ScopeType,
  scopeKey: string,
  now: number,
): { unionMs: number; aggregateMs: number } {
  validateScope(scopeType, scopeKey);
  const rows = app
    .statement<Pick<IntervalRow, 'state' | 'started_at_ms' | 'ended_at_ms' | 'checkpoint_at_ms'>>(
      `SELECT state, started_at_ms, ended_at_ms, checkpoint_at_ms FROM capacity_intervals WHERE ${KEY_COLUMN[scopeType]} = ?`,
    )
    .all(scopeKey);
  const segments: [number, number][] = [];
  let aggregate = 0;
  for (const r of rows) {
    const end =
      r.state === 'active'
        ? now
        : r.state === 'uncertain'
          ? r.checkpoint_at_ms
          : (r.ended_at_ms ?? r.checkpoint_at_ms);
    if (end > r.started_at_ms) {
      segments.push([r.started_at_ms, end]);
      aggregate += end - r.started_at_ms;
    }
  }
  segments.sort((a, b) => a[0] - b[0]);
  let union = 0;
  let curStart: number | null = null;
  let curEnd = 0;
  for (const [s, e] of segments) {
    if (curStart === null) {
      curStart = s;
      curEnd = e;
    } else if (s <= curEnd) {
      curEnd = Math.max(curEnd, e);
    } else {
      union += curEnd - curStart;
      curStart = s;
      curEnd = e;
    }
  }
  if (curStart !== null) {
    union += curEnd - curStart;
  }
  return { unionMs: union, aggregateMs: aggregate };
}

function activePauses(app: AppDatabase, scopes: ScopeKeys): PauseRow[] {
  const out: PauseRow[] = [];
  for (const type of SCOPE_TYPES) {
    const key = scopes[KEY_FIELD[type]];
    if (!key) {
      continue;
    }
    for (const r of app
      .statement<{
        id: number;
        scope_type: string;
        scope_key: string;
        reason: string;
        state: string;
        created_at: string;
        cleared_at: string | null;
      }>(
        "SELECT id, scope_type, scope_key, reason, state, created_at, cleared_at FROM capacity_pauses WHERE scope_type = ? AND scope_key = ? AND state = 'active' ORDER BY id",
      )
      .all(type, key)) {
      out.push({
        id: r.id,
        scopeType: r.scope_type as ScopeType,
        scopeKey: r.scope_key,
        reason: r.reason,
        state: r.state as 'active',
        createdAt: r.created_at,
        clearedAt: r.cleared_at,
      });
    }
  }
  return out;
}

function createPause(
  app: AppDatabase,
  scopeType: ScopeType,
  scopeKey: string,
  reason: string,
  ms: number,
): number {
  const existing = app
    .statement<{ id: number }>(
      "SELECT id FROM capacity_pauses WHERE scope_type = ? AND scope_key = ? AND reason = ? AND state = 'active'",
    )
    .get(scopeType, scopeKey, reason);
  if (existing) {
    return existing.id;
  }
  return Number(
    app
      .statement(
        "INSERT INTO capacity_pauses (scope_type, scope_key, reason, state, created_at) VALUES (?, ?, ?, 'active', ?)",
      )
      .run(scopeType, scopeKey, reason, iso(ms)).lastInsertRowid,
  );
}

export type AdmitResult =
  | { admitted: true; intervalId: number; invocationId: string }
  | {
      admitted: false;
      reason:
        | 'concurrency'
        | 'runtime_limit'
        | 'uncertain_ownership'
        | 'missing_platform_evidence'
        | 'paused';
      pauseId?: number;
    };

export function admitCapacity(
  app: AppDatabase,
  input: ScopeKeys & {
    schedulerId: string;
    invocationId: string;
    idempotencyKey: string;
    kind?: 'admit' | 'retry';
    requiredCapabilities?: string[];
  },
  deps: CapacityDeps = {},
): AdmitResult {
  if (!input.schedulerId?.trim() || !input.invocationId?.trim() || !input.idempotencyKey?.trim()) {
    throw new CapacityError('schedulerId, invocationId and idempotencyKey must be non-empty');
  }
  if (input.kind !== undefined && input.kind !== 'admit' && input.kind !== 'retry') {
    throw new CapacityError('invalid kind');
  }
  const ms = nowMs(deps);
  return withWriteTransaction(app, () => {
    const prior = app
      .statement<{ id: number; invocation_id: string }>(
        'SELECT id, invocation_id FROM capacity_intervals WHERE idempotency_key = ?',
      )
      .get(input.idempotencyKey);
    if (prior) {
      return { admitted: true, intervalId: prior.id, invocationId: prior.invocation_id };
    }
    // Platform evidence (scoped by projectKey, fail-closed).
    for (const cap of input.requiredCapabilities ?? []) {
      const ev = app
        .statement<{ status: string }>(
          'SELECT status FROM capacity_platform_evidence WHERE scope_key = ? AND capability = ?',
        )
        .get(input.projectKey ?? '', cap);
      if (ev?.status !== 'supported') {
        const pauseId = createPause(
          app,
          'project',
          input.projectKey ?? '',
          'missing_platform_evidence',
          ms,
        );
        return { admitted: false, reason: 'missing_platform_evidence', pauseId };
      }
    }
    const pauses = activePauses(app, input);
    if (pauses.length > 0) {
      const p = pauses[0]!;
      const reason: AdmitResult & { admitted: false } = (
        ['uncertain_ownership', 'runtime_limit', 'missing_platform_evidence'] as string[]
      ).includes(p.reason)
        ? {
            admitted: false,
            reason: p.reason as
              'uncertain_ownership' | 'runtime_limit' | 'missing_platform_evidence',
          }
        : { admitted: false, reason: 'paused' };
      return { ...reason, pauseId: p.id };
    }
    const eff = resolveEffective(app, input);
    if (eff.concurrency !== null && eff.concurrencySource) {
      const key = input[KEY_FIELD[eff.concurrencySource]]!;
      if (activeCount(app, eff.concurrencySource, key) >= eff.concurrency) {
        return { admitted: false, reason: 'concurrency' };
      }
    }
    if (eff.runtimeMs !== null && eff.runtimeSource) {
      const key = input[KEY_FIELD[eff.runtimeSource]]!;
      if (unionRuntimeMs(app, eff.runtimeSource, key, ms).unionMs >= eff.runtimeMs) {
        const pauseId = createPause(app, eff.runtimeSource, key, 'runtime_limit', ms);
        return { admitted: false, reason: 'runtime_limit', pauseId };
      }
    }
    const id = Number(
      app
        .statement(
          `INSERT INTO capacity_intervals (invocation_id, scheduler_id, kind, idempotency_key, project_key, task_key, plan_key, parent_key, state, started_at_ms, ended_at_ms, checkpoint_at_ms, owner_pid, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, NULL, ?, ?, ?)`,
        )
        .run(
          input.invocationId,
          input.schedulerId,
          input.kind ?? 'admit',
          input.idempotencyKey,
          input.projectKey ?? null,
          input.taskKey ?? null,
          input.planKey ?? null,
          input.parentKey ?? null,
          ms,
          ms,
          deps.pid ?? process.pid,
          iso(ms),
        ).lastInsertRowid,
    );
    return { admitted: true, intervalId: id, invocationId: input.invocationId };
  });
}

export function recordCapacityWait(
  app: AppDatabase,
  input: ScopeKeys & { schedulerId: string; invocationId: string; idempotencyKey: string },
  deps: CapacityDeps = {},
): number {
  if (!input.schedulerId?.trim() || !input.invocationId?.trim() || !input.idempotencyKey?.trim()) {
    throw new CapacityError('schedulerId, invocationId and idempotencyKey must be non-empty');
  }
  return withWriteTransaction(app, () => {
    const existing = app
      .statement<{ id: number }>('SELECT id FROM capacity_waits WHERE idempotency_key = ?')
      .get(input.idempotencyKey);
    if (existing) {
      return existing.id;
    }
    return Number(
      app
        .statement(
          'INSERT INTO capacity_waits (idempotency_key, scope_type, scope_key, scheduler_id, invocation_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .run(
          input.idempotencyKey,
          'project',
          input.projectKey ?? '',
          input.schedulerId,
          input.invocationId,
          iso(nowMs(deps)),
        ).lastInsertRowid,
    );
  });
}

function loadInterval(app: AppDatabase, invocationId: string): IntervalRow {
  const row = app
    .statement<IntervalRow>('SELECT * FROM capacity_intervals WHERE invocation_id = ?')
    .get(invocationId);
  if (!row) {
    throw new CapacityError(`interval '${invocationId}' not found`);
  }
  return row;
}

export function pauseCapacityInterval(
  app: AppDatabase,
  invocationId: string,
  deps: CapacityDeps = {},
): void {
  const ms = nowMs(deps);
  withWriteTransaction(app, () => {
    const row = loadInterval(app, invocationId);
    if (row.state !== 'active') {
      throw new CapacityError(`interval '${invocationId}' in state ${row.state} cannot be paused`);
    }
    app
      .statement(
        "UPDATE capacity_intervals SET state = 'paused', ended_at_ms = ?, checkpoint_at_ms = ? WHERE invocation_id = ?",
      )
      .run(ms, ms, invocationId);
  });
}
export function resumeCapacityInterval(
  app: AppDatabase,
  invocationId: string,
  deps: CapacityDeps = {},
): void {
  const ms = nowMs(deps);
  withWriteTransaction(app, () => {
    const row = loadInterval(app, invocationId);
    if (row.state !== 'paused') {
      throw new CapacityError(`interval '${invocationId}' in state ${row.state} cannot be resumed`);
    }
    const shift =
      (row.ended_at_ms ?? ms) - row.started_at_ms > 0 && row.ended_at_ms !== null
        ? ms - row.ended_at_ms
        : 0;
    app
      .statement(
        "UPDATE capacity_intervals SET state = 'active', started_at_ms = ?, ended_at_ms = NULL, checkpoint_at_ms = ? WHERE invocation_id = ?",
      )
      .run(row.started_at_ms + shift, ms, invocationId);
  });
}
export function closeCapacityInterval(
  app: AppDatabase,
  invocationId: string,
  deps: CapacityDeps = {},
): void {
  const ms = nowMs(deps);
  withWriteTransaction(app, () => {
    const row = loadInterval(app, invocationId);
    if (row.state === 'closed') {
      return;
    }
    if (row.state === 'uncertain') {
      throw new CapacityError(`interval '${invocationId}' is uncertain and cannot be closed`);
    }
    app
      .statement(
        "UPDATE capacity_intervals SET state = 'closed', ended_at_ms = ?, checkpoint_at_ms = ? WHERE invocation_id = ?",
      )
      .run(ms, ms, invocationId);
  });
}

export function reconcileCapacityOnRestart(
  app: AppDatabase,
  deps: CapacityDeps = {},
): { uncertain: number } {
  const alive = deps.isProcessAlive ?? isProcessAlive;
  const ms = nowMs(deps);
  return withWriteTransaction(app, () => {
    const rows = app
      .statement<{ invocation_id: string; owner_pid: number | null; project_key: string | null }>(
        "SELECT invocation_id, owner_pid, project_key FROM capacity_intervals WHERE state = 'active'",
      )
      .all();
    let uncertain = 0;
    for (const r of rows) {
      if (r.owner_pid !== null && alive(r.owner_pid)) {
        continue;
      }
      const res = app
        .statement(
          "UPDATE capacity_intervals SET state = 'uncertain' WHERE invocation_id = ? AND state = 'active'",
        )
        .run(r.invocation_id);
      if (Number(res.changes) > 0) {
        uncertain++;
        if (r.project_key) {
          createPause(app, 'project', r.project_key, 'uncertain_ownership', ms);
        }
      }
    }
    return { uncertain };
  });
}

export function recordPlatformEvidence(
  app: AppDatabase,
  input: { scopeKey: string; capability: string; status: EvidenceStatus; evidenceRef: string },
  deps: CapacityDeps = {},
): void {
  if (!input.scopeKey?.trim() || !input.capability?.trim() || !input.evidenceRef?.trim()) {
    throw new CapacityError('scopeKey, capability and evidenceRef must be non-empty');
  }
  if (!['supported', 'unsupported', 'unproven'].includes(input.status)) {
    throw new CapacityError(`invalid evidence status ${String(input.status)}`);
  }
  withWriteTransaction(app, () => {
    app
      .statement(
        `INSERT INTO capacity_platform_evidence (scope_key, capability, status, evidence_ref, probed_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(scope_key, capability) DO UPDATE SET status = excluded.status, evidence_ref = excluded.evidence_ref, probed_at = excluded.probed_at`,
      )
      .run(input.scopeKey, input.capability, input.status, input.evidenceRef, iso(nowMs(deps)));
  });
}

export function clearCapacityPause(
  app: AppDatabase,
  pauseId: number,
  deps: CapacityDeps = {},
): PauseRow {
  return withWriteTransaction(app, () => {
    const row = app
      .statement<{
        id: number;
        scope_type: string;
        scope_key: string;
        reason: string;
        state: string;
        created_at: string;
        cleared_at: string | null;
      }>('SELECT * FROM capacity_pauses WHERE id = ?')
      .get(pauseId);
    if (!row) {
      throw new CapacityError(`pause ${pauseId} not found`);
    }
    if (row.reason === 'missing_platform_evidence') {
      const ok = app
        .statement<{ n: number }>(
          "SELECT COUNT(*) AS n FROM capacity_platform_evidence WHERE scope_key = ? AND status = 'supported'",
        )
        .get(row.scope_key);
      if ((ok?.n ?? 0) === 0) {
        throw new CapacityError(
          'cannot clear missing_platform_evidence pause without supported evidence',
        );
      }
    }
    const ts = iso(nowMs(deps));
    app
      .statement(
        "UPDATE capacity_pauses SET state = 'cleared', cleared_at = ? WHERE id = ? AND state = 'active'",
      )
      .run(ts, pauseId);
    return {
      id: row.id,
      scopeType: row.scope_type as ScopeType,
      scopeKey: row.scope_key,
      reason: row.reason,
      state: 'cleared',
      createdAt: row.created_at,
      clearedAt: ts,
    };
  });
}

export function getCapacityStatus(
  app: AppDatabase,
  scopes: ScopeKeys,
  deps: CapacityDeps = {},
): {
  effective: EffectiveLimits;
  remaining: { concurrency: number | null; runtimeMs: number | null };
  unionMs: number;
  aggregateMs: number;
  pauses: PauseRow[];
} {
  const ms = nowMs(deps);
  const effective = resolveEffective(app, scopes);
  let unionMs = 0;
  let aggregateMs = 0;
  let remainingRuntime: number | null = null;
  if (effective.runtimeMs !== null && effective.runtimeSource) {
    const u = unionRuntimeMs(
      app,
      effective.runtimeSource,
      scopes[KEY_FIELD[effective.runtimeSource]]!,
      ms,
    );
    unionMs = u.unionMs;
    aggregateMs = u.aggregateMs;
    remainingRuntime = Math.max(0, effective.runtimeMs - u.unionMs);
  }
  const remainingConcurrency =
    effective.concurrency !== null && effective.concurrencySource
      ? Math.max(
          0,
          effective.concurrency -
            activeCount(
              app,
              effective.concurrencySource,
              scopes[KEY_FIELD[effective.concurrencySource]]!,
            ),
        )
      : null;
  return {
    effective,
    remaining: { concurrency: remainingConcurrency, runtimeMs: remainingRuntime },
    unionMs,
    aggregateMs,
    pauses: activePauses(app, scopes),
  };
}
