/**
 * F5-5 slice 3 — terminal-history preview + confirmation binding
 * (ADR 0010 §3/§4 + §7b; queue slice 3: "Preview terminal-history scope
 * and bind confirmation"). Slice 4 (§7c) reuses the scope computation +
 * token binding at the destructive boundary, so the helpers are exported.
 *
 * The preview is READ-ONLY (one consistent read transaction): it lists
 * the project's eligible TERMINAL runs and classifies every run-linked
 * record into AFFECTED categories (deletable with the terminal history)
 * and EXCLUDED categories (unresolved operations + recovery artifacts
 * that survive until reconciled — ADR 0010 §4), so a user understands
 * the scope before confirming. It performs NO mutation of any kind.
 *
 * Run-row protection (slice 4 refinement, ADR 0010 §7c): a terminal
 * run's ROW is deletable only when NO preserved record references it
 * (unresolved invocations, pending retry schedules, open flow issues,
 * outage chain records, reservations, operations, attempts, or proposals
 * preserved by pending/open references — all FK-linked with NO ACTION).
 * Protected runs keep their row; their deletable children are still
 * deleted. The preview's affected counts and the deletion's scope come
 * from the SAME function, so the preview never overstates what the
 * deletion will do.
 *
 * Confirmation binding: the preview returns a token
 * `${issuedAt}:${sha256Hex}` over a canonical fingerprint of
 * {projectId, eligibleRunIds, deletableRunIds, protectedRunIds,
 * inProgressRunIds, affected counts, excluded counts, project-wide event
 * count + max event seq, issuedAt}. `verifyRetentionPreviewToken`
 * RECOMPUTES the fingerprint from the CURRENT state (with the presented
 * issuedAt bound inside the hash, so it cannot be stretched) and rejects
 * on ANY difference: concurrent new activity, an eligibility change (a
 * new terminal run), a state change, or an issuedAt older than
 * RETENTION_PREVIEW_TTL_SECONDS. Slice 4's deletion executor re-runs the
 * same rebinding INSIDE its write transaction (closing the race); delete
 * execution is gated on a valid confirmation.
 *
 * The binding is a scope/evidence consistency check, NOT an
 * authentication mechanism — authentication is the session guard's job
 * (a local single-user app; the digest is recomputable by design).
 *
 * The unresolved sets mirror the database's own partial indexes:
 * reviewer_invocations WHERE status IN ('dispatched','cancelling',
 * 'uncertain') and reviewer_retry_schedule WHERE status IN
 * ('scheduled','dispatched') — the same statuses the F5-1/F5-3
 * invariants enforce.
 */
import { createHash } from 'node:crypto';
import type { AppDatabase } from '../db/database.js';
import { withReadTransaction } from '../db/transaction.js';
import { BoardError, projectNotFoundError } from '../board/errors.js';
import { TERMINAL_RUN_STATES } from '../runs/lifecycle.js';

/** A preview token is valid for this long (material choice, ADR 0010 §7b). */
export const RETENTION_PREVIEW_TTL_SECONDS = 900;

/** Unresolved invocation statuses — mirrors the DB partial index. */
export const UNRESOLVED_INVOCATION_STATUSES = ['dispatched', 'cancelling', 'uncertain'] as const;
/** Unresolved retry-schedule statuses — mirrors the DB partial index. */
export const UNRESOLVED_SCHEDULE_STATUSES = ['scheduled', 'dispatched'] as const;

export interface RetentionExclusion {
  category: string;
  count: number;
  reason: string;
}

export interface RetentionPreview {
  projectId: number;
  /** ISO timestamp the token was issued at (bound inside the digest). */
  generatedAt: string;
  /** `${issuedAt}:${sha256Hex}` — present to the deletion confirmation. */
  token: string;
  /** Terminal runs whose history is deletable (the eligible scope). */
  eligibleRuns: number[];
  /** Terminal runs whose ROW survives (preserved records reference it). */
  protectedRuns: number[];
  /** Non-terminal runs — never in deletion scope. */
  inProgressRuns: number[];
  /** Deletable category -> record count over the eligible scope. */
  affected: Record<string, number>;
  /** Excluded category -> count + the ADR reason it survives. */
  excluded: RetentionExclusion[];
}

export interface RetentionConfirmation {
  valid: true;
  projectId: number;
  issuedAt: string;
}

export function staleRetentionTokenError(detail: string): BoardError {
  return new BoardError(409, `Retention confirmation is stale: ${detail}`);
}

export function expiredRetentionTokenError(detail: string): BoardError {
  return new BoardError(409, `Retention confirmation has expired: ${detail}`);
}

export function malformedRetentionTokenError(): BoardError {
  return new BoardError(400, 'Malformed retention preview token (expected issuedAt:sha256Hex)');
}

/** Split a token into its issuedAt (throws on malformed tokens). */
export function extractTokenIssuedAt(token: string): string {
  // The issuedAt is an ISO timestamp and CONTAINS colons — the digest is
  // hex, so the LAST colon is the only safe separator.
  const separator = token.lastIndexOf(':');
  if (separator <= 0) {
    throw malformedRetentionTokenError();
  }
  const issuedAt = token.slice(0, separator);
  const digest = token.slice(separator + 1);
  if (!/^[0-9a-f]{64}$/.test(digest) || Number.isNaN(Date.parse(issuedAt))) {
    throw malformedRetentionTokenError();
  }
  return issuedAt;
}

/** Stable, key-sorted compact JSON — the fingerprint's canonical form. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(sortDeep(value));
}

function sortDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortDeep);
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = sortDeep((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

function inList(values: Array<number | string>): string {
  return values.map(() => '?').join(', ');
}

function countRows(db: AppDatabase, sql: string, params: Array<number | string> = []): number {
  const row = db.statement(sql).get(...params) as { count: number } | undefined;
  return row?.count ?? 0;
}

export interface RetentionScope {
  eligibleRuns: number[];
  deletableRuns: number[];
  protectedRuns: number[];
  inProgressRuns: number[];
  affected: Record<string, number>;
  excluded: RetentionExclusion[];
  projectEventCount: number;
  projectEventMaxSeq: number;
}

/**
 * SQL fragments shared by the scope computation and the deletion's
 * protective NOT EXISTS clauses (one source of truth for the protection).
 * A terminal run's ROW survives while ANY preserved record references it
 * (FK NO ACTION). Dispatch-bridge rows have NO foreign key by design
 * (recovery artifacts keyed by idempotency_key), so they never protect a
 * run row — they are preserved independently and may reference deleted
 * terminal invocations.
 */
export const protectedRunNotExists = (
  unresolvedInvocation: string,
  unresolvedSchedule: string,
): string =>
  `NOT EXISTS (SELECT 1 FROM reviewer_invocations i WHERE i.run_id = runs.id AND i.status IN (${unresolvedInvocation}))
   AND NOT EXISTS (SELECT 1 FROM reviewer_retry_schedule s WHERE s.run_id = runs.id AND s.status IN (${unresolvedSchedule}))
   AND NOT EXISTS (SELECT 1 FROM worker_handoffs w WHERE w.run_id = runs.id AND w.status = 'dispatched')
   AND NOT EXISTS (SELECT 1 FROM flow_issues f WHERE f.run_id = runs.id AND f.status = 'open')
   AND NOT EXISTS (SELECT 1 FROM reviewer_outage_chain_records o WHERE o.run_id = runs.id)
   AND NOT EXISTS (SELECT 1 FROM reservations r WHERE r.run_id = runs.id)
   AND NOT EXISTS (SELECT 1 FROM operations op WHERE op.run_id = runs.id)
   AND NOT EXISTS (SELECT 1 FROM attempts a WHERE a.run_id = runs.id)
   AND NOT EXISTS (SELECT 1 FROM execution_releases e WHERE e.run_id = runs.id AND e.state IN ('held', 'pending'))
   AND NOT EXISTS (SELECT 1 FROM worker_step_reservations w WHERE w.run_id = runs.id AND w.state = 'reserved')
   AND NOT EXISTS (SELECT 1 FROM proposals p WHERE p.run_id = runs.id AND (
     EXISTS (SELECT 1 FROM reviewer_retry_schedule s2 WHERE s2.proposal_id = p.id AND s2.status IN (${unresolvedSchedule}))
     OR EXISTS (SELECT 1 FROM flow_issues f2 WHERE f2.proposal_id = p.id AND f2.status = 'open')
     OR EXISTS (SELECT 1 FROM reviews r WHERE r.proposal_id = p.id)))`;

/** A proposal is preserved while a pending schedule or open issue refs it. */
export const preservedProposalNotExists = (unresolvedSchedule: string): string =>
  `NOT EXISTS (SELECT 1 FROM reviewer_retry_schedule s WHERE s.proposal_id = proposals.id AND s.status IN (${unresolvedSchedule}))
   AND NOT EXISTS (SELECT 1 FROM flow_issues f WHERE f.proposal_id = proposals.id AND f.status = 'open')
   AND NOT EXISTS (SELECT 1 FROM reviews r WHERE r.proposal_id = proposals.id)`;

/**
 * A plan revision is preserved while a preserved proposal or a pending
 * schedule references it.
 */
export const preservedPlanRevisionNotExists = (unresolvedSchedule: string): string =>
  `NOT EXISTS (SELECT 1 FROM proposals p WHERE p.plan_revision_id = plan_revisions.id AND (
     EXISTS (SELECT 1 FROM reviewer_retry_schedule s WHERE s.proposal_id = p.id AND s.status IN (${unresolvedSchedule}))
     OR EXISTS (SELECT 1 FROM flow_issues f WHERE f.proposal_id = p.id AND f.status = 'open')
     OR EXISTS (SELECT 1 FROM reviews r WHERE r.proposal_id = p.id)))
   AND NOT EXISTS (SELECT 1 FROM reviewer_retry_schedule s WHERE s.plan_revision_id = plan_revisions.id AND s.status IN (${unresolvedSchedule}))`;

/**
 * Compute the current deletion scope for a project inside ONE read
 * transaction (the classification must be snapshot-coherent). Unknown
 * projects are the typed 404. Exported for the deletion executor, which
 * re-runs it INSIDE its write transaction at the destructive boundary.
 */
export function computeRetentionScope(db: AppDatabase, projectId: number): RetentionScope {
  const project = db.statement('SELECT id FROM projects WHERE id = ?').get(projectId);
  if (project === undefined) {
    throw projectNotFoundError(projectId);
  }
  const runs = db
    .statement('SELECT id, state FROM runs WHERE project_id = ?')
    .all(projectId) as Array<{ id: number; state: string }>;
  const terminalSet = new Set<string>(TERMINAL_RUN_STATES);
  const eligibleRuns = runs.filter((run) => terminalSet.has(run.state)).map((run) => run.id);
  const inProgressRuns = runs.filter((run) => !terminalSet.has(run.state)).map((run) => run.id);

  const affected: Record<string, number> = {};
  const excluded: RetentionExclusion[] = [];
  const projectEventCount = countRows(
    db,
    'SELECT COUNT(*) AS count FROM events WHERE run_id IN (SELECT id FROM runs WHERE project_id = ?)',
    [projectId],
  );
  const maxSeqRow = db
    .statement(
      'SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM events WHERE run_id IN (SELECT id FROM runs WHERE project_id = ?)',
    )
    .get(projectId) as { maxSeq: number };

  const pushInProgressExclusion = (): void => {
    excluded.push({
      category: 'in_progress_runs',
      count: inProgressRuns.length,
      reason: 'non-terminal runs are never in deletion scope (in-progress work)',
    });
  };
  const pushProtectedExclusion = (count: number): void => {
    excluded.push({
      category: 'protected_runs',
      count,
      reason:
        'terminal runs whose rows survive because preserved unresolved-operation/recovery records reference them (FK NO ACTION); their deletable records are still deleted (ADR 0010 §4)',
    });
  };

  // P2-D (round 2): compute the stranded-handoff exclusion from the
  // project's SCOPED HISTORY (all its runs) BEFORE the terminal/protection
  // filters — a dispatched handoff lives on an in-progress (executing)
  // run, which the eligibleRuns (terminal-only) filter excludes (counting
  // it there always reported zero, hiding the very handoffs the retention
  // protects). The exclusion documents the dispatched handoffs whose
  // evidence the retention MUST preserve, independent of the run's
  // terminal state (the dispatched run is protected from eligibility by
  // protectedRunNotExists; the explicit cancellation is the recovery).
  const allRunIds = runs.map((run) => run.id);
  const unresolvedHandoffs =
    allRunIds.length === 0
      ? 0
      : countRows(
          db,
          `SELECT COUNT(*) AS count FROM worker_handoffs WHERE run_id IN (${inList(allRunIds)}) AND status = 'dispatched'`,
          allRunIds,
        );
  excluded.push({
    category: 'unresolved_worker_handoffs',
    count: unresolvedHandoffs,
    reason:
      'dispatched worker correction handoffs hold the single-active barrier; the handoff, its evidence and its required parent history survive until settlement or the explicit cancellation (ADR 0010 §4 as amended by ADR 0012)',
  });

  if (eligibleRuns.length === 0) {
    // No deletable history: every category counts zero; only the
    // in-progress exclusion can be non-zero.
    affected['runs'] = 0;
    pushInProgressExclusion();
    pushProtectedExclusion(0);
    return {
      eligibleRuns,
      deletableRuns: [],
      protectedRuns: [],
      inProgressRuns,
      affected,
      excluded,
      projectEventCount,
      projectEventMaxSeq: maxSeqRow.maxSeq,
    };
  }

  const ids = inList(eligibleRuns);
  const unresolvedInvocation = inList([...UNRESOLVED_INVOCATION_STATUSES]);
  const unresolvedSchedule = inList([...UNRESOLVED_SCHEDULE_STATUSES]);
  const stateList = inList([...TERMINAL_RUN_STATES]);

  // --- Deletable vs protected run rows ----------------------------------
  // Placeholder order: project_id, states, then the NOT EXISTS fragments
  // in source order (invocations, schedules, proposals-subquery schedules).
  const deletableRows = db
    .statement(
      `SELECT id FROM runs WHERE project_id = ? AND state IN (${stateList}) AND ${protectedRunNotExists(unresolvedInvocation, unresolvedSchedule)} ORDER BY id`,
    )
    .all(
      projectId,
      ...TERMINAL_RUN_STATES,
      ...UNRESOLVED_INVOCATION_STATUSES,
      ...UNRESOLVED_SCHEDULE_STATUSES,
      ...UNRESOLVED_SCHEDULE_STATUSES,
    ) as Array<{ id: number }>;
  const deletableRuns = deletableRows.map((row) => row.id);
  const protectedRuns = eligibleRuns.filter((id) => !deletableRuns.includes(id));

  // --- AFFECTED: deletable with the terminal history -------------------
  affected['runs'] = deletableRuns.length;
  affected['events'] = countRows(
    db,
    `SELECT COUNT(*) AS count FROM events WHERE run_id IN (${ids})`,
    eligibleRuns,
  );
  // Release/reservation children FK-reference runs (restrictive):
  // preview counts them for eligible runs; deletion removes them in
  // dependency order (reservations before releases).
  for (const table of ['run_decisions', 'run_questions', 'verification_resources']) {
    affected[table] = countRows(
      db,
      `SELECT COUNT(*) AS count FROM ${table} WHERE run_id IN (${ids})`,
      eligibleRuns,
    );
  }
  // Only non-live children are deletable (live ones protect the run row).
  affected['worker_step_reservations'] = countRows(
    db,
    `SELECT COUNT(*) AS count FROM worker_step_reservations WHERE run_id IN (${ids}) AND state <> 'reserved'`,
    eligibleRuns,
  );
  affected['execution_releases'] = countRows(
    db,
    `SELECT COUNT(*) AS count FROM execution_releases WHERE run_id IN (${ids}) AND state NOT IN ('held', 'pending') AND NOT EXISTS (SELECT 1 FROM worker_step_reservations w WHERE w.release_id = execution_releases.id AND w.state = 'reserved')`,
    eligibleRuns,
  );
  affected['proposals'] = countRows(
    db,
    `SELECT COUNT(*) AS count FROM proposals WHERE run_id IN (${ids}) AND ${preservedProposalNotExists(unresolvedSchedule)}`,
    [...eligibleRuns, ...UNRESOLVED_SCHEDULE_STATUSES],
  );
  affected['plan_revisions'] = countRows(
    db,
    `SELECT COUNT(*) AS count FROM plan_revisions WHERE run_id IN (${ids}) AND ${preservedPlanRevisionNotExists(unresolvedSchedule)}`,
    [...eligibleRuns, ...UNRESOLVED_SCHEDULE_STATUSES, ...UNRESOLVED_SCHEDULE_STATUSES],
  );
  affected['reviewer_invocations'] = countRows(
    db,
    `SELECT COUNT(*) AS count FROM reviewer_invocations WHERE run_id IN (${ids}) AND status NOT IN (${unresolvedInvocation})`,
    [...eligibleRuns, ...UNRESOLVED_INVOCATION_STATUSES],
  );
  affected['invocation_usage'] = countRows(
    db,
    `SELECT COUNT(*) AS count FROM invocation_usage WHERE invocation_id IN (SELECT id FROM reviewer_invocations WHERE run_id IN (${ids}) AND status NOT IN (${unresolvedInvocation}))`,
    [...eligibleRuns, ...UNRESOLVED_INVOCATION_STATUSES],
  );
  // F5 remediation slice 2, round 1 (P2-4): the worker handoff records —
  // terminal handoffs (completed/failed/cancelled) are deletable with the
  // project's terminal history; DISPATCHED handoffs hold the single-active
  // barrier and are PRESERVED (their runs are protected from eligibility
  // by protectedRunNotExists — a dispatched handoff's model output, probe/
  // failure evidence and proposal links never die with the project history
  // before settlement or the explicit cancellation; ADR 0010 §4 as amended
  // by ADR 0012).
  affected['worker_handoffs'] = countRows(
    db,
    `SELECT COUNT(*) AS count FROM worker_handoffs WHERE run_id IN (${ids}) AND status IN ('completed', 'failed', 'cancelled')`,
    eligibleRuns,
  );
  affected['worker_handoff_usage'] = countRows(
    db,
    `SELECT COUNT(*) AS count FROM worker_handoff_usage WHERE handoff_id IN (SELECT id FROM worker_handoffs WHERE run_id IN (${ids}) AND status IN ('completed', 'failed', 'cancelled'))`,
    eligibleRuns,
  );
  affected['retry_schedules'] = countRows(
    db,
    `SELECT COUNT(*) AS count FROM reviewer_retry_schedule WHERE run_id IN (${ids}) AND status NOT IN (${unresolvedSchedule})`,
    [...eligibleRuns, ...UNRESOLVED_SCHEDULE_STATUSES],
  );
  affected['flow_issues'] = countRows(
    db,
    `SELECT COUNT(*) AS count FROM flow_issues WHERE run_id IN (${ids}) AND status = 'resolved'`,
    eligibleRuns,
  );

  // --- EXCLUDED: unresolved operations + recovery artifacts (ADR §4) ---
  pushInProgressExclusion();
  const unresolvedInvocations = countRows(
    db,
    `SELECT COUNT(*) AS count FROM reviewer_invocations WHERE run_id IN (${ids}) AND status IN (${unresolvedInvocation})`,
    [...eligibleRuns, ...UNRESOLVED_INVOCATION_STATUSES],
  );
  excluded.push({
    category: 'unresolved_invocations',
    count: unresolvedInvocations,
    reason:
      'dispatched/cancelling/uncertain invocations hold the remote-settlement barrier; the invocation, its evidence and its required parent history survive until settlement or authorized abandonment (ADR 0010 §4)',
  });
  const pendingSchedules = countRows(
    db,
    `SELECT COUNT(*) AS count FROM reviewer_retry_schedule WHERE run_id IN (${ids}) AND status IN (${unresolvedSchedule})`,
    [...eligibleRuns, ...UNRESOLVED_SCHEDULE_STATUSES],
  );
  excluded.push({
    category: 'pending_retry_schedules',
    count: pendingSchedules,
    reason: 'retry waits are unresolved operations, preserved until reconciliation (ADR 0010 §4)',
  });
  const openIssues = countRows(
    db,
    `SELECT COUNT(*) AS count FROM flow_issues WHERE run_id IN (${ids}) AND status = 'open'`,
    eligibleRuns,
  );
  excluded.push({
    category: 'open_flow_issues',
    count: openIssues,
    reason: 'unreconciled flow issues keep their resolution evidence (ADR 0010 §4)',
  });
  const outageRecords = countRows(
    db,
    `SELECT COUNT(*) AS count FROM reviewer_outage_chain_records WHERE run_id IN (${ids})`,
    eligibleRuns,
  );
  excluded.push({
    category: 'outage_chain_records',
    count: outageRecords,
    reason: 'outage chain records are recovery evidence (ADR 0010 §4)',
  });
  const reservations = countRows(
    db,
    `SELECT COUNT(*) AS count FROM reservations WHERE run_id IN (${ids})`,
    eligibleRuns,
  );
  excluded.push({
    category: 'reservations',
    count: reservations,
    reason:
      'command-safety records are reconciled by their owner, not by history deletion (ADR 0010 §4)',
  });
  const operations = countRows(
    db,
    `SELECT COUNT(*) AS count FROM operations WHERE run_id IN (${ids})`,
    eligibleRuns,
  );
  excluded.push({
    category: 'operations',
    count: operations,
    reason:
      'command-safety records are reconciled by their owner, not by history deletion (ADR 0010 §4)',
  });
  const bridgeRows = countRows(
    db,
    `SELECT COUNT(*) AS count FROM reviewer_dispatch_bridge WHERE run_id IN (${ids})`,
    eligibleRuns,
  );
  excluded.push({
    category: 'dispatch_bridge',
    count: bridgeRows,
    reason: 'dispatch bridge rows are recovery artifacts (ADR 0010 §4)',
  });
  pushProtectedExclusion(protectedRuns.length);

  return {
    eligibleRuns,
    deletableRuns,
    protectedRuns,
    inProgressRuns,
    affected,
    excluded,
    projectEventCount,
    projectEventMaxSeq: maxSeqRow.maxSeq,
  };
}

export function buildRetentionToken(
  scope: RetentionScope,
  projectId: number,
  issuedAt: string,
): string {
  const fingerprint = canonicalJson({
    projectId,
    eligibleRunIds: [...scope.eligibleRuns].sort((a, b) => a - b),
    deletableRunIds: [...scope.deletableRuns].sort((a, b) => a - b),
    protectedRunIds: [...scope.protectedRuns].sort((a, b) => a - b),
    inProgressRunIds: [...scope.inProgressRuns].sort((a, b) => a - b),
    affected: scope.affected,
    excluded: scope.excluded.map((entry) => ({ category: entry.category, count: entry.count })),
    projectEventCount: scope.projectEventCount,
    projectEventMaxSeq: scope.projectEventMaxSeq,
    issuedAt,
  });
  return `${issuedAt}:${createHash('sha256').update(fingerprint).digest('hex')}`;
}

/**
 * Build the read-only deletion preview for a project: eligible terminal
 * scope (deletable vs protected run rows), affected categories, excluded
 * unresolved operations/recovery artifacts with reasons, and the
 * confirmation token bound to the scope + current evidence. One
 * consistent read transaction; NO mutation.
 */
export function previewProjectRetention(
  db: AppDatabase,
  projectId: number,
  now: () => Date = () => new Date(),
): RetentionPreview {
  return withReadTransaction(db, () => {
    const scope = computeRetentionScope(db, projectId);
    const generatedAt = now().toISOString();
    return {
      projectId,
      generatedAt,
      token: buildRetentionToken(scope, projectId, generatedAt),
      eligibleRuns: scope.eligibleRuns,
      protectedRuns: scope.protectedRuns,
      inProgressRuns: scope.inProgressRuns,
      affected: scope.affected,
      excluded: scope.excluded,
    };
  });
}

/**
 * Verify a confirmation token against the CURRENT state (slice 4's
 * deletion executor calls the same rebinding at the destructive
 * boundary). The presented issuedAt is bound inside the digest, so it
 * cannot be stretched; ANY scope/evidence difference (concurrent
 * activity, eligibility or state change) is a stale 409, an issuedAt
 * older than the TTL is an expired 409, and a malformed token is a 400.
 */
export function verifyRetentionPreviewToken(
  db: AppDatabase,
  projectId: number,
  token: string,
  now: () => Date = () => new Date(),
): RetentionConfirmation {
  const issuedAt = extractTokenIssuedAt(token);
  return withReadTransaction(db, () => {
    const scope = computeRetentionScope(db, projectId); // unknown project -> typed 404
    if (buildRetentionToken(scope, projectId, issuedAt) !== token) {
      throw staleRetentionTokenError(
        'the previewed scope or current evidence changed (concurrent activity, eligibility or state change) — re-preview before confirming',
      );
    }
    const ageMs = now().getTime() - Date.parse(issuedAt);
    if (ageMs < 0) {
      throw staleRetentionTokenError('the preview issuedAt is in the future — re-preview');
    }
    if (ageMs > RETENTION_PREVIEW_TTL_SECONDS * 1000) {
      throw expiredRetentionTokenError(
        `the preview is older than ${RETENTION_PREVIEW_TTL_SECONDS}s — re-preview before confirming`,
      );
    }
    return { valid: true as const, projectId, issuedAt };
  });
}
