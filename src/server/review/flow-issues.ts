/**
 * Flow issues (F5-2) — the durable record of flow exceptions.
 *
 * ADR 0008 + F5-0 inventory §6.3: corrections beyond the two ordinary
 * ones "are extended and require an open flow issue (F5-2 records it) —
 * an extended cycle without an open flow issue does not start". The
 * issue is opened ATOMICALLY with the extended cycle's consumption (the
 * caller's transaction): if it cannot be opened, the transaction rolls
 * back and the cycle does not start (fail closed).
 *
 * Lifecycle: an issue is 'open' while the condition holds; it is
 * resolved when the run enters a TERMINAL state (hooked into
 * `transitionRun`, so every terminal path resolves them — D7) or via an
 * explicit resolution. At most one OPEN issue per (run, type) — the
 * partial unique index (migration v18) is the store-level invariant;
 * `ensureOpenFlowIssue` returns the existing open issue instead of
 * violating it.
 *
 * F5-3 adds outage types ('reviewer_outage') and F5-4 consumes the
 * issues in the flow-issues report; `type` therefore carries no SQL
 * CHECK (application-level closed vocabulary — D2).
 */
import type { AppDatabase } from '../db/database.js';
import { withWriteTransaction } from '../db/transaction.js';
import { appendEvent } from '../board/events.js';
import { invalidFlowIssueError } from './errors.js';

/** The application-level closed type vocabulary (F5-2 owns the first). */
export const FLOW_ISSUE_TYPES = ['extended_review_cycle', 'reviewer_outage'] as const;
export type FlowIssueType = (typeof FLOW_ISSUE_TYPES)[number];

export const FLOW_ISSUE_STATUSES = ['open', 'resolved'] as const;
export type FlowIssueStatus = (typeof FLOW_ISSUE_STATUSES)[number];

export interface FlowIssueRecord {
  id: number;
  runId: number;
  type: FlowIssueType;
  status: FlowIssueStatus;
  proposalId: string | null;
  reason: string | null;
  openedAt: string;
  openedBy: string;
  resolvedAt: string | null;
  resolvedBy: string | null;
  resolution: string | null;
}

export interface FlowIssueDeps {
  /** Who performs the mutation (recorded on the issue + event). */
  actor: string;
  now?: () => Date;
}

interface FlowIssueRow {
  id: number;
  /** The SELECT aliases the columns to the record shape (runId etc.). */
  runId: number;
  type: string;
  status: string;
  proposalId: string | null;
  reason: string | null;
  openedAt: string;
  openedBy: string;
  resolvedAt: string | null;
  resolvedBy: string | null;
  resolution: string | null;
}

const FLOW_ISSUE_SELECT = `
  SELECT id, run_id AS runId, type, status, proposal_id AS proposalId, reason,
         opened_at AS openedAt, opened_by AS openedBy, resolved_at AS resolvedAt,
         resolved_by AS resolvedBy, resolution
  FROM flow_issues
`;

function rowToFlowIssue(row: FlowIssueRow): FlowIssueRecord {
  return {
    id: row.id,
    runId: row.runId,
    // The migration v18 CHECK keeps the status vocabulary closed; the
    // type vocabulary is application-level (D2).
    type: row.type as FlowIssueType,
    status: row.status as FlowIssueStatus,
    proposalId: row.proposalId,
    reason: row.reason,
    openedAt: row.openedAt,
    openedBy: row.openedBy,
    resolvedAt: row.resolvedAt,
    resolvedBy: row.resolvedBy,
    resolution: row.resolution,
  };
}

function requireKnownType(type: string): FlowIssueType {
  if (!(FLOW_ISSUE_TYPES as readonly string[]).includes(type)) {
    throw invalidFlowIssueError(
      `unknown flow-issue type '${type}' (known: ${FLOW_ISSUE_TYPES.join(', ')})`,
    );
  }
  return type as FlowIssueType;
}

/**
 * Ensure an OPEN flow issue of the given type for the run: return the
 * existing open issue (`opened: false`) or open a new one in this
 * transaction (`opened: true` + the `flow_issue.opened` event). The
 * caller invokes this INSIDE the transaction that consumes the extended
 * cycle — if the insert fails (e.g. the partial unique index), the
 * transaction rolls back and the cycle does not start (ADR 0008: "an
 * extended cycle without an open flow issue does not start").
 */
export function ensureOpenFlowIssue(
  app: AppDatabase,
  input: { runId: number; type: FlowIssueType; proposalId?: string; reason?: string },
  deps: FlowIssueDeps,
): { issue: FlowIssueRecord; opened: boolean } {
  const type = requireKnownType(input.type);
  const now = (deps.now?.() ?? new Date()).toISOString();
  return withWriteTransaction(app, () => {
    const existing = app
      .statement<FlowIssueRow>(
        `${FLOW_ISSUE_SELECT} WHERE run_id = ? AND type = ? AND status = 'open'`,
      )
      .get(input.runId, type);
    if (existing !== undefined) {
      return { issue: rowToFlowIssue(existing), opened: false };
    }
    const result = app
      .statement(
        `INSERT INTO flow_issues
           (run_id, type, status, proposal_id, reason, opened_at, opened_by)
         VALUES (?, ?, 'open', ?, ?, ?, ?)`,
      )
      .run(input.runId, type, input.proposalId ?? null, input.reason ?? null, now, deps.actor);
    const row = app
      .statement<FlowIssueRow>(`${FLOW_ISSUE_SELECT} WHERE id = ?`)
      .get(Number(result.lastInsertRowid))!;
    const issue = rowToFlowIssue(row);
    appendEvent(
      app,
      {
        type: 'flow_issue.opened',
        actor: deps.actor,
        runId: input.runId,
        payload: {
          runId: input.runId,
          flowIssueId: issue.id,
          type,
          status: 'open',
          ...(input.proposalId === undefined ? {} : { proposalId: input.proposalId }),
          ...(input.reason === undefined ? {} : { reason: input.reason }),
        },
      },
      deps.now === undefined ? {} : { now: deps.now },
    );
    return { issue, opened: true };
  });
}

/** The run's OPEN flow issue of the given type (all types when omitted). */
export function getOpenFlowIssue(
  app: AppDatabase,
  runId: number,
  type?: FlowIssueType,
): FlowIssueRecord | undefined {
  if (type !== undefined) {
    requireKnownType(type);
    const row = app
      .statement<FlowIssueRow>(
        `${FLOW_ISSUE_SELECT} WHERE run_id = ? AND type = ? AND status = 'open'`,
      )
      .get(runId, type);
    return row === undefined ? undefined : rowToFlowIssue(row);
  }
  const row = app
    .statement<FlowIssueRow>(
      `${FLOW_ISSUE_SELECT} WHERE run_id = ? AND status = 'open' ORDER BY id LIMIT 1`,
    )
    .get(runId);
  return row === undefined ? undefined : rowToFlowIssue(row);
}

/** All flow issues of a run (insertion order — the F5-4 report reads this). */
export function listFlowIssues(app: AppDatabase, runId?: number): FlowIssueRecord[] {
  if (runId === undefined) {
    return app
      .statement<FlowIssueRow>(`${FLOW_ISSUE_SELECT} ORDER BY id`)
      .all()
      .map(rowToFlowIssue);
  }
  return app
    .statement<FlowIssueRow>(`${FLOW_ISSUE_SELECT} WHERE run_id = ? ORDER BY id`)
    .all(runId)
    .map(rowToFlowIssue);
}

/**
 * Resolve every OPEN flow issue of the run (explicit resolution text +
 * the `flow_issue.resolved` events). Returns the number resolved (0
 * when none is open — idempotent). Called by the `transitionRun` hook
 * on terminal transitions (D7) and directly by the F5-3/F5-4 recovery
 * paths when their condition ends.
 */
export function resolveOpenFlowIssues(
  app: AppDatabase,
  runId: number,
  resolution: string,
  deps: FlowIssueDeps,
): number {
  const now = (deps.now?.() ?? new Date()).toISOString();
  return withWriteTransaction(app, () => {
    const rows = app
      .statement<FlowIssueRow>(
        `${FLOW_ISSUE_SELECT} WHERE run_id = ? AND status = 'open' ORDER BY id`,
      )
      .all(runId);
    for (const row of rows) {
      app
        .statement(
          "UPDATE flow_issues SET status = 'resolved', resolved_at = ?, resolved_by = ?, resolution = ? WHERE id = ?",
        )
        .run(now, deps.actor, resolution, row.id);
      appendEvent(
        app,
        {
          type: 'flow_issue.resolved',
          actor: deps.actor,
          runId,
          payload: {
            runId,
            flowIssueId: row.id,
            type: row.type,
            status: 'resolved',
            resolution,
          },
        },
        deps.now === undefined ? {} : { now: deps.now },
      );
    }
    return rows.length;
  });
}
