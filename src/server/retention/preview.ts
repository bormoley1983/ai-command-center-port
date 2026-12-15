/**
 * F5-5 slice 3 — terminal-history preview + confirmation binding
 * (ADR 0010 §3/§4 + §7b; queue slice 3: "Preview terminal-history scope
 * and bind confirmation").
 *
 * The preview is READ-ONLY (one consistent read transaction): it lists
 * the project's eligible TERMINAL runs and classifies every run-linked
 * record into AFFECTED categories (deletable with the terminal history)
 * and EXCLUDED categories (unresolved operations + recovery artifacts
 * that survive until reconciled — ADR 0010 §4), so a user understands
 * the scope before confirming. It performs NO mutation of any kind.
 *
 * Confirmation binding: the preview returns a token
 * `${issuedAt}:${sha256Hex}` over a canonical fingerprint of
 * {projectId, eligibleRunIds, inProgressRunIds, affected counts,
 * excluded counts, project-wide event count + max event seq, issuedAt}.
 * `verifyRetentionPreviewToken` RECOMPUTES the fingerprint from the
 * CURRENT state (with the presented issuedAt bound inside the hash, so
 * it cannot be stretched) and rejects on ANY difference: concurrent new
 * activity, an eligibility change (a new terminal run), a state change,
 * or an issuedAt older than RETENTION_PREVIEW_TTL_SECONDS. Slice 4's
 * deletion executor consumes this verification at the destructive
 * boundary; this slice exposes the preview over HTTP and the verification
 * as a store function (delete execution stays gated).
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
const UNRESOLVED_INVOCATION_STATUSES = ['dispatched', 'cancelling', 'uncertain'] as const;
/** Unresolved retry-schedule statuses — mirrors the DB partial index. */
const UNRESOLVED_SCHEDULE_STATUSES = ['scheduled', 'dispatched'] as const;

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

interface Scope {
  eligibleRuns: number[];
  inProgressRuns: number[];
  affected: Record<string, number>;
  excluded: RetentionExclusion[];
  projectEventCount: number;
  projectEventMaxSeq: number;
}

/**
 * Compute the current deletion scope for a project inside ONE read
 * transaction (the classification must be snapshot-coherent). Unknown
 * projects are the typed 404.
 */
function computeScope(db: AppDatabase, projectId: number): Scope {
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

  if (eligibleRuns.length === 0) {
    // No deletable history: every category counts zero; only the
    // in-progress exclusion can be non-zero.
    affected['runs'] = 0;
    excluded.push({
      category: 'in_progress_runs',
      count: inProgressRuns.length,
      reason: 'non-terminal runs are never in deletion scope (in-progress work)',
    });
    return {
      eligibleRuns,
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

  // --- AFFECTED: deletable with the terminal history -------------------
  affected['runs'] = eligibleRuns.length;
  affected['events'] = countRows(
    db,
    `SELECT COUNT(*) AS count FROM events WHERE run_id IN (${ids})`,
    eligibleRuns,
  );
  for (const table of [
    'run_decisions',
    'run_questions',
    'plan_revisions',
    'proposals',
    'verification_resources',
  ]) {
    affected[table] = countRows(
      db,
      `SELECT COUNT(*) AS count FROM ${table} WHERE run_id IN (${ids})`,
      eligibleRuns,
    );
  }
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
  excluded.push({
    category: 'in_progress_runs',
    count: inProgressRuns.length,
    reason: 'non-terminal runs are never in deletion scope (in-progress work)',
  });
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

  return {
    eligibleRuns,
    inProgressRuns,
    affected,
    excluded,
    projectEventCount,
    projectEventMaxSeq: maxSeqRow.maxSeq,
  };
}

function buildToken(scope: Scope, projectId: number, issuedAt: string): string {
  const fingerprint = canonicalJson({
    projectId,
    eligibleRunIds: [...scope.eligibleRuns].sort((a, b) => a - b),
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
 * scope, affected categories, excluded unresolved operations/recovery
 * artifacts with reasons, and the confirmation token bound to the scope
 * + current evidence. One consistent read transaction; NO mutation.
 */
export function previewProjectRetention(
  db: AppDatabase,
  projectId: number,
  now: () => Date = () => new Date(),
): RetentionPreview {
  return withReadTransaction(db, () => {
    const scope = computeScope(db, projectId);
    const generatedAt = now().toISOString();
    return {
      projectId,
      generatedAt,
      token: buildToken(scope, projectId, generatedAt),
      eligibleRuns: scope.eligibleRuns,
      inProgressRuns: scope.inProgressRuns,
      affected: scope.affected,
      excluded: scope.excluded,
    };
  });
}

/**
 * Verify a confirmation token against the CURRENT state (slice 4's
 * deletion executor calls this at the destructive boundary). The
 * presented issuedAt is bound inside the digest, so it cannot be
 * stretched; ANY scope/evidence difference (concurrent activity,
 * eligibility or state change) is a stale 409, an issuedAt older than
 * the TTL is an expired 409, and a malformed token is a 400.
 */
export function verifyRetentionPreviewToken(
  db: AppDatabase,
  projectId: number,
  token: string,
  now: () => Date = () => new Date(),
): RetentionConfirmation {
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
  return withReadTransaction(db, () => {
    const scope = computeScope(db, projectId); // unknown project -> typed 404
    if (buildToken(scope, projectId, issuedAt) !== token) {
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
