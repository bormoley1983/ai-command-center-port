/**
 * Immutable proposals + observed checks + reviews (F4.5).
 *
 * Technical specification ("Run and provider contracts" record table):
 * "Proposed change: Immutable proposal ID, run/plan IDs, ordered
 * operation list, content digests and supported metadata for base and
 * proposal, linked check and review records, analysis result when the
 * patch is empty. Keep snapshots in private storage." +
 * "Review: Proposal digest, reviewer invocation/model, outcome,
 * findings with severity and evidence reference, observed check IDs,
 * limitations and suggested corrections. A separate reviewer can use
 * the same model. Evidence comes from recorded execution and is linked
 * by ID."
 *
 * Contract:
 *
 * - ASSEMBLY: a proposal aggregates the run's INTENT file operations
 *   (F4.3b's propose-write intents: file_create|file_edit|
 *   file_delete|file_move) that no proposal has consumed yet (a fix
 *   cycle assembles a NEW proposal from NEW intents — an operation
 *   path is never re-recorded, enforced by the schema's UNIQUE). The
 *   ordered operation list carries each path's base identity (the
 *   preimage) and PROPOSED identity (the intended postimage — F4.5
 *   records it at intent time). `base_digest`/`proposal_digest` are
 *   the canonical sha256 digests of those ordered identity lists —
 *   the review and acceptance bind to the proposal digest.
 *
 * - EMPTY PATCH: an assembly with no operations REQUIRES an analysis
 *   result ("analysis result when the patch is empty" — analysis-only
 *   acceptance "records the outcome without entering file application").
 *
 * - PRIVATE STORAGE: the proposal record links the durable snapshot
 *   operation (`snapshot_operation_id`) whose materialization lives in
 *   the app's private storage (F4.2) — snapshot CONTENT is never in
 *   the database; proposed bytes are content-addressed in private
 *   storage (F4.5 content store).
 *
 * - CHECKS: "Evidence comes from recorded execution and is linked by
 *   ID" — a check links the RECORDED EXECUTION it observed
 *   (`operation_id` — e.g. an F4.4 command operation) and carries the
 *   observed status/detail. Checks are independent of reviewer text:
 *   a reviewer REFERENCES check IDs; it never authors check results.
 *
 * - REVIEWS: bound to the proposal's CURRENT digest (a stale digest is
 *   a typed 409 — "The selected acceptance remains bound to the
 *   proposal digest"); findings carry severity + evidence reference;
 *   observed check IDs must belong to the proposal (membership is
 *   enforced — evidence linked by ID, not free text).
 *
 * - CYCLE BUDGET: "two ordinary fix cycles followed by up to two
 *   additional cycles with an open flow issue. At the cap, pause with
 *   options to approve a new bounded continuation, reject, or
 *   explicitly accept the unresolved outcome." The store enforces the
 *   total cap (REVIEW_CYCLE_LIMIT = 4 changes_requested transitions);
 *   the flow-issue distinction + the pause options are the
 *   orchestration's (F4.6).
 *
 * - IMMUTABILITY: the proposal ID, operation list and digests are
 *   never modified after assembly; only `status` and `cycle_count`
 *   move (explicit, validated transitions; terminal states are final).
 */
import { createHash, randomUUID } from 'node:crypto';
import type { AppDatabase } from '../db/database.js';
import { withWriteTransaction } from '../db/transaction.js';
import { getRun, listPlanRevisions } from '../runs/store.js';
import { runNotFoundError } from '../runs/errors.js';
import { appendEvent } from '../board/events.js';
import { getOperation, listOperationPaths, listOperations } from '../workspace/operations.js';
import {
  invalidProposalError,
  proposalConflictError,
  proposalNotFoundError,
  reviewNotFoundError,
} from './errors.js';

// ---------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------

/** Proposal lifecycle (migration v8 `proposals.status`). */
export type ProposalStatus =
  'proposed' | 'under_review' | 'changes_requested' | 'accepted' | 'rejected' | 'superseded';

/** Review outcomes (open vocabulary at the record level; these are the
 *  spec's: approved / changes requested / rejected). */
export type ReviewOutcome = 'approved' | 'changes_requested' | 'rejected';

/** The file-operation kinds a proposal aggregates (F4.3b intents). */
const FILE_OPERATION_KINDS = new Set(['file_create', 'file_edit', 'file_delete', 'file_move']);

/**
 * Review-cycle budget: two ordinary fix cycles + up to two additional
 * (extended) cycles — spec: "Proposed limits are two ordinary fix
 * cycles followed by up to two additional cycles with an open flow
 * issue. At the cap, pause with options ...". The store enforces the
 * total; the flow-issue distinction is orchestration territory (F4.6).
 *
 * F5-2 (ADR 0008): the total stays the merged data layer's REVIEW_CYCLE_LIMIT
 * changes_requested transitions, expressed as ORDINARY_CYCLE_LIMIT ordinary
 * cycles followed by the extended ones (the split is behavior, not a new
 * total). An explicit, counted continuation widens the EFFECTIVE budget
 * (REVIEW_CYCLE_LIMIT + runs.cycle_extension) — never an unbounded raise.
 */
export const REVIEW_CYCLE_LIMIT = 4;

/** The ordinary-cycle count of the split (ADR 0008: ordinary = 2). */
export const ORDINARY_CYCLE_LIMIT = 2;

/** Valid status transitions (terminal states are final). */
const VALID_TRANSITIONS: Record<ProposalStatus, readonly ProposalStatus[]> = {
  proposed: ['under_review', 'accepted', 'rejected', 'superseded'],
  under_review: ['changes_requested', 'accepted', 'rejected', 'superseded'],
  changes_requested: ['superseded'],
  accepted: [],
  rejected: [],
  superseded: [],
};

// ---------------------------------------------------------------------------
// Records
// ---------------------------------------------------------------------------

export interface ProposalRecord {
  id: string;
  runId: number;
  projectId: number;
  planRevisionId: number;
  status: ProposalStatus;
  baseDigest: string;
  proposalDigest: string;
  snapshotOperationId: string | null;
  analysisResult: string | null;
  cycleCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface ProposalOperationRecord {
  id: number;
  proposalId: string;
  ordinal: number;
  operationId: string;
  relPath: string;
  baseIdentity: string | null;
  proposedIdentity: string | null;
}

export interface ProposalCheckRecord {
  id: number;
  proposalId: string;
  checkKind: string;
  operationId: string | null;
  observedStatus: string;
  observedDetail: string | null;
  source: string;
  createdAt: string;
}

export interface ReviewRecord {
  id: number;
  proposalId: string;
  proposalDigest: string;
  reviewerModel: string;
  reviewerInvocationId: string | null;
  outcome: ReviewOutcome;
  findings: string;
  observedCheckIds: string;
  limitations: string | null;
  suggestedCorrections: string | null;
  createdAt: string;
  /** F5-1 (G4): the review carries a service-owned invocation link AND
   *  the linked invocation is completed with matching proposal identity
   *  + digest. REPRESENTATION of the link — the acceptance gate's
   *  derived verification (findVerifiedApprovedReview) enforces the full
   *  invariant set. Legacy rows are false + null (visibly unverified). */
  verified: boolean;
  verifiedInvocationId: string | null;
}

export interface ProposalDeps {
  /** Injectable clock (tests). */
  now?: () => Date;
  /** Who performs the mutation (recorded on F5-1 events; defaults to 'system'). */
  actor?: string;
}

interface ProposalRow {
  id: string;
  run_id: number;
  project_id: number;
  plan_revision_id: number;
  status: string;
  base_digest: string;
  proposal_digest: string;
  snapshot_operation_id: string | null;
  analysis_result: string | null;
  cycle_count: number;
  created_at: string;
  updated_at: string;
}

interface ProposalOperationRow {
  id: number;
  proposal_id: string;
  ordinal: number;
  operation_id: string;
  rel_path: string;
  base_identity: string | null;
  proposed_identity: string | null;
}

interface ProposalCheckRow {
  id: number;
  proposal_id: string;
  check_kind: string;
  operation_id: string | null;
  observed_status: string;
  observed_detail: string | null;
  source: string;
  created_at: string;
}

interface ReviewRow {
  id: number;
  proposal_id: string;
  proposal_digest: string;
  reviewer_model: string;
  reviewer_invocation_id: string | null;
  outcome: string;
  findings: string;
  observed_check_ids: string;
  limitations: string | null;
  suggested_corrections: string | null;
  created_at: string;
  verified_invocation_id: string | null;
  /** 1 when the link resolves to a completed invocation with matching
   *  proposal identity + digest (the display-side verified marker). */
  verified_join: number;
}

const PROPOSAL_COLUMNS = `id, run_id, project_id, plan_revision_id, status, base_digest,
  proposal_digest, snapshot_operation_id, analysis_result, cycle_count, created_at, updated_at`;
const OPERATION_COLUMNS = `id, proposal_id, ordinal, operation_id, rel_path, base_identity,
  proposed_identity`;
const CHECK_COLUMNS = `id, proposal_id, check_kind, operation_id, observed_status,
  observed_detail, source, created_at`;
const REVIEW_COLUMNS = `r.id, r.proposal_id, r.proposal_digest, r.reviewer_model,
  r.reviewer_invocation_id, r.outcome, r.findings, r.observed_check_ids, r.limitations,
  r.suggested_corrections, r.created_at, r.verified_invocation_id,
  CASE WHEN ri.id IS NOT NULL AND ri.status = 'completed'
        AND ri.proposal_id = r.proposal_id
        AND ri.proposal_digest = r.proposal_digest
       THEN 1 ELSE 0 END AS verified_join`;
const REVIEW_FROM = `FROM reviews r LEFT JOIN reviewer_invocations ri ON ri.id = r.verified_invocation_id`;

function toProposal(row: ProposalRow): ProposalRecord {
  return {
    id: row.id,
    runId: row.run_id,
    projectId: row.project_id,
    planRevisionId: row.plan_revision_id,
    status: row.status as ProposalStatus,
    baseDigest: row.base_digest,
    proposalDigest: row.proposal_digest,
    snapshotOperationId: row.snapshot_operation_id,
    analysisResult: row.analysis_result,
    cycleCount: row.cycle_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toProposalOperation(row: ProposalOperationRow): ProposalOperationRecord {
  return {
    id: row.id,
    proposalId: row.proposal_id,
    ordinal: row.ordinal,
    operationId: row.operation_id,
    relPath: row.rel_path,
    baseIdentity: row.base_identity,
    proposedIdentity: row.proposed_identity,
  };
}

function toCheck(row: ProposalCheckRow): ProposalCheckRecord {
  return {
    id: row.id,
    proposalId: row.proposal_id,
    checkKind: row.check_kind,
    operationId: row.operation_id,
    observedStatus: row.observed_status,
    observedDetail: row.observed_detail,
    source: row.source,
    createdAt: row.created_at,
  };
}

function toReview(row: ReviewRow): ReviewRecord {
  return {
    id: row.id,
    proposalId: row.proposal_id,
    proposalDigest: row.proposal_digest,
    reviewerModel: row.reviewer_model,
    reviewerInvocationId: row.reviewer_invocation_id,
    outcome: row.outcome as ReviewOutcome,
    findings: row.findings,
    observedCheckIds: row.observed_check_ids,
    limitations: row.limitations,
    suggestedCorrections: row.suggested_corrections,
    createdAt: row.created_at,
    verified: row.verified_join === 1,
    verifiedInvocationId: row.verified_invocation_id,
  };
}

function requireProposal(app: AppDatabase, id: string): ProposalRow {
  const row = app
    .statement<ProposalRow>(`SELECT ${PROPOSAL_COLUMNS} FROM proposals WHERE id = ?`)
    .get(id);
  if (row === undefined) {
    throw proposalNotFoundError(id);
  }
  return row;
}

/**
 * Canonical digest of an ordered identity list: sha256 over the
 * canonical JSON of [{relPath, identity}] (identities parsed back to
 * objects — stable key order from the stored documents).
 */
function canonicalDigest(rows: Array<{ relPath: string; identity: string | null }>): string {
  const canonical = JSON.stringify(
    rows.map((row) => ({
      relPath: row.relPath,
      identity: row.identity === null ? null : JSON.parse(row.identity),
    })),
  );
  return createHash('sha256').update(canonical).digest('hex');
}

/**
 * F4 review #11 (P2): the REVIEW-BINDING digest — the canonical sha256
 * over {runId, planRevisionId, ordered proposed identities, canonical
 * analysis result}. The proposal digest previously covered the file
 * identities ONLY, so two distinct analysis-only outcomes in the same
 * run collapsed onto one digest; including the analysis result + the
 * proposal identity (run + plan revision) makes the review binding
 * distinguish them.
 */
function reviewBindingDigest(
  runId: number,
  planRevisionId: number,
  rows: Array<{ relPath: string; identity: string | null }>,
  analysisResult: string | null,
): string {
  const canonical = JSON.stringify({
    runId,
    planRevisionId,
    operations: rows.map((row) => ({
      relPath: row.relPath,
      identity: row.identity === null ? null : JSON.parse(row.identity),
    })),
    analysisResult: analysisResult === null ? null : JSON.parse(analysisResult),
  });
  return createHash('sha256').update(canonical).digest('hex');
}

// ---------------------------------------------------------------------------
// Assembly
// ---------------------------------------------------------------------------

/**
 * Assemble an immutable proposal from the run's unconsumed INTENT file
 * operations. The plan revision must be APPROVED (frozen): explicit
 * (must belong to the run + be frozen) or the latest frozen revision.
 * An empty patch REQUIRES an analysis result. Returns the proposal
 * record; the operation rows + digests are immutable afterwards.
 */
export function assembleProposal(
  app: AppDatabase,
  input: {
    runId: number;
    planRevisionId?: number;
    snapshotOperationId?: string;
    analysisResult?: unknown;
    /**
     * F5 remediation slice 2, round 1 (P1-1): EXPLICIT intent selection —
     * the worker correction handoff assembles EXACTLY the intents it
     * recorded (the corrected patch), never an unrelated pending sweep.
     * Every requested id is validated (exists, belongs to this run, is a
     * file operation of THIS plan revision, unconsumed) — fail closed.
     * Undefined = the default pending-intent sweep (unchanged behavior).
     */
    operationIds?: string[];
  },
  deps: ProposalDeps = {},
): ProposalRecord {
  return withWriteTransaction(app, () => {
    const now = (deps.now?.() ?? new Date()).toISOString();
    const run = getRun(app, input.runId);
    if (run === undefined) {
      throw runNotFoundError(input.runId);
    }

    // Plan revision: explicit (validated) or the latest frozen.
    let planRevisionId: number;
    if (input.planRevisionId !== undefined) {
      const revision = app
        .statement<{ run_id: number; frozen: number }>(
          'SELECT run_id, frozen FROM plan_revisions WHERE id = ?',
        )
        .get(input.planRevisionId);
      if (revision?.run_id !== input.runId) {
        throw invalidProposalError(
          `plan revision ${String(input.planRevisionId)} does not belong to run ${String(input.runId)}`,
        );
      }
      if (revision.frozen !== 1) {
        throw invalidProposalError(
          `a proposal requires an APPROVED (frozen) plan revision; revision ${String(input.planRevisionId)} is not frozen`,
        );
      }
      planRevisionId = input.planRevisionId;
    } else {
      const frozen = listPlanRevisions(app, input.runId).filter((revision) => revision.frozen);
      if (frozen.length === 0) {
        throw invalidProposalError(
          `run ${String(input.runId)} has no approved (frozen) plan revision; proposals require approval`,
        );
      }
      planRevisionId = frozen[frozen.length - 1]!.id;
    }

    // Snapshot linkage (optional): must be a snapshot operation.
    if (input.snapshotOperationId !== undefined) {
      const operation = app
        .statement<{ kind: string; run_id: number; project_id: number }>(
          'SELECT kind, run_id, project_id FROM operations WHERE id = ?',
        )
        .get(input.snapshotOperationId);
      if (operation === undefined) {
        throw invalidProposalError(`snapshot operation ${input.snapshotOperationId} not found`);
      }
      if (operation.kind !== 'snapshot') {
        throw invalidProposalError(
          `snapshot_operation_id must reference a snapshot operation (got kind '${operation.kind}')`,
        );
      }
      // F4 review #9 (P2): the snapshot must belong to THIS run + project
      // — linkage previously checked only the operation kind, so a
      // snapshot operation from another run/project could be linked.
      if (operation.run_id !== input.runId || operation.project_id !== run.projectId) {
        throw invalidProposalError(
          `snapshot operation ${input.snapshotOperationId} belongs to run ${String(operation.run_id)}/project ${String(operation.project_id)}, not run ${String(input.runId)}/project ${String(run.projectId)}`,
        );
      }
    }

    // Collect the run's INTENT file operations not yet consumed by a
    // proposal (a fix cycle assembles a NEW proposal from NEW intents).
    // F4 review #9 (P2): ONLY the intents authorized by THIS proposal's
    // plan revision — a fix cycle never mixes in intents a different
    // (older/superseded) revision authorized.
    let operations = listOperations(app, { runId: input.runId, status: 'intent' }).filter(
      (operation) =>
        FILE_OPERATION_KINDS.has(operation.kind) && operation.planRevisionId === planRevisionId,
    );
    // F5 remediation slice 2, round 1 (P1-1): the explicit intent
    // selection — every requested id is validated against the run, the
    // plan revision and the consumption state; an invalid selection fails
    // closed (never silently drops or mixes intents).
    if (input.operationIds !== undefined) {
      const requested = new Set(input.operationIds);
      for (const operationId of input.operationIds) {
        const row = app
          .statement<{ run_id: number; kind: string; plan_revision_id: number | null }>(
            'SELECT run_id, kind, plan_revision_id FROM operations WHERE id = ?',
          )
          .get(operationId);
        if (row?.run_id !== input.runId) {
          throw invalidProposalError(
            `operation ${operationId} does not belong to run ${String(input.runId)}`,
          );
        }
        if (!FILE_OPERATION_KINDS.has(row.kind) || row.plan_revision_id !== planRevisionId) {
          throw invalidProposalError(
            `operation ${operationId} is not a file operation of plan revision ${String(planRevisionId)}`,
          );
        }
        const consumed = app
          .statement('SELECT 1 AS one FROM proposal_operations WHERE operation_id = ?')
          .get(operationId);
        if (consumed !== undefined) {
          throw invalidProposalError(`operation ${operationId} is already consumed by a proposal`);
        }
      }
      operations = operations.filter((operation) => requested.has(operation.id));
    }
    const entries: Array<{
      operationId: string;
      relPath: string;
      baseIdentity: string | null;
      proposedIdentity: string | null;
    }> = [];
    for (const operation of operations) {
      const consumed = app
        .statement('SELECT 1 AS one FROM proposal_operations WHERE operation_id = ?')
        .get(operation.id);
      if (consumed !== undefined) {
        continue;
      }
      for (const path of listOperationPaths(app, operation.id)) {
        entries.push({
          operationId: operation.id,
          relPath: path.relPath,
          baseIdentity: path.beforeIdentity,
          proposedIdentity: path.afterIdentity,
        });
      }
    }

    // Empty patch: the analysis result is REQUIRED.
    if (
      entries.length === 0 &&
      (input.analysisResult === undefined || input.analysisResult === null)
    ) {
      throw invalidProposalError(
        'an empty patch requires an analysis result (analysis-only acceptance records the outcome without entering file application)',
      );
    }
    const analysisResult =
      input.analysisResult === undefined || input.analysisResult === null
        ? null
        : JSON.stringify(input.analysisResult as object);

    // Canonical base/proposal digests over the ordered identity lists.
    const baseDigest = canonicalDigest(
      entries.map((entry) => ({ relPath: entry.relPath, identity: entry.baseIdentity })),
    );
    // F4 review #11 (P2): the review binding (proposal digest) covers the
    // canonical analysis result + the proposal identity (run + plan
    // revision) IN ADDITION to the ordered proposed identities.
    const proposalDigest = reviewBindingDigest(
      input.runId,
      planRevisionId,
      entries.map((entry) => ({ relPath: entry.relPath, identity: entry.proposedIdentity })),
      analysisResult,
    );

    const id = randomUUID();
    app
      .statement(
        `INSERT INTO proposals
           (id, run_id, project_id, plan_revision_id, status, base_digest, proposal_digest,
            snapshot_operation_id, analysis_result, cycle_count, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'proposed', ?, ?, ?, ?, 0, ?, ?)`,
      )
      .run(
        id,
        input.runId,
        run.projectId,
        planRevisionId,
        baseDigest,
        proposalDigest,
        input.snapshotOperationId ?? null,
        analysisResult,
        now,
        now,
      );
    let ordinal = 0;
    for (const entry of entries) {
      ordinal += 1;
      app
        .statement(
          `INSERT INTO proposal_operations
             (proposal_id, ordinal, operation_id, rel_path, base_identity, proposed_identity)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          ordinal,
          entry.operationId,
          entry.relPath,
          entry.baseIdentity,
          entry.proposedIdentity,
        );
    }
    return toProposal(requireProposal(app, id));
  });
}

/** Load a proposal (typed 404 when missing). */
export function getProposal(app: AppDatabase, id: string): ProposalRecord {
  return toProposal(requireProposal(app, id));
}

/** List proposals (optionally filtered by run and/or status). */
export function listProposals(
  app: AppDatabase,
  filter: { runId?: number; status?: ProposalStatus } = {},
): ProposalRecord[] {
  const clauses: string[] = [];
  const params: Array<string | number> = [];
  if (filter.runId !== undefined) {
    clauses.push('run_id = ?');
    params.push(filter.runId);
  }
  if (filter.status !== undefined) {
    clauses.push('status = ?');
    params.push(filter.status);
  }
  const where = clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '';
  return app
    .statement<ProposalRow>(
      `SELECT ${PROPOSAL_COLUMNS} FROM proposals${where} ORDER BY created_at, id`,
    )
    .all(...params)
    .map(toProposal);
}

/** List a proposal's ordered operations. */
export function listProposalOperations(
  app: AppDatabase,
  proposalId: string,
): ProposalOperationRecord[] {
  requireProposal(app, proposalId);
  return app
    .statement<ProposalOperationRow>(
      `SELECT ${OPERATION_COLUMNS} FROM proposal_operations WHERE proposal_id = ? ORDER BY ordinal`,
    )
    .all(proposalId)
    .map(toProposalOperation);
}

// ---------------------------------------------------------------------------
// Status transitions + cycle budget
// ---------------------------------------------------------------------------

/**
 * Transition a proposal's status (explicit, validated; terminal states
 * are final). `changes_requested` consumes one unit of the RUN's cycle
 * budget and is REFUSED at the cap ("At the cap, pause with options to
 * approve a new bounded continuation, reject, or explicitly accept the
 * unresolved outcome" — the pause options are the orchestration's; this
 * is the typed refusal that triggers them).
 *
 * The budget is RUN-level, not per-proposal: "two ordinary fix cycles
 * followed by up to two additional cycles" spans the fix flow — each
 * cycle assembles a NEW proposal (a proposal reaches changes_requested
 * at most once, then only superseded), so the consumed budget is the
 * SUM of the run's per-proposal cycle counts.
 */
export function transitionProposal(
  app: AppDatabase,
  id: string,
  input: { to: ProposalStatus },
  deps: ProposalDeps = {},
): ProposalRecord {
  const now = (deps.now?.() ?? new Date()).toISOString();
  return withWriteTransaction(app, () => {
    const row = requireProposal(app, id);
    const current = row.status as ProposalStatus;
    const allowed = VALID_TRANSITIONS[current];
    if (!allowed.includes(input.to)) {
      throw invalidProposalError(
        `proposal ${id} cannot transition ${current} -> ${input.to} (allowed: ${allowed.length === 0 ? 'none — terminal' : allowed.join(', ')})`,
      );
    }
    let cycleCount = row.cycle_count;
    if (input.to === 'changes_requested') {
      const consumed = runCycleCount(app, row.run_id);
      const budget = runEffectiveCycleBudget(app, row.run_id);
      if (consumed >= budget) {
        throw proposalConflictError(
          `run ${String(row.run_id)} reached the review-cycle limit (${String(budget)} effective: ` +
            `${String(REVIEW_CYCLE_LIMIT)} base + ${String(budget - REVIEW_CYCLE_LIMIT)} counted continuation) — ` +
            'pause with options: approve a new bounded continuation, reject, or explicitly accept the unresolved outcome',
        );
      }
      cycleCount += 1;
    }
    app
      .statement('UPDATE proposals SET status = ?, cycle_count = ?, updated_at = ? WHERE id = ?')
      .run(input.to, cycleCount, now, id);
    return toProposal(requireProposal(app, id));
  });
}

/**
 * The cycle budget the run has consumed: the SUM of its proposals'
 * cycle counts (each proposal contributes at most one — the fix flow
 * assembles a new proposal per cycle).
 */
export function runCycleCount(app: AppDatabase, runId: number): number {
  const row = app
    .statement<{ total: number | null }>(
      'SELECT SUM(cycle_count) AS total FROM proposals WHERE run_id = ?',
    )
    .get(runId);
  return row?.total ?? 0;
}

/** True when the proposal's run exhausted its review-cycle budget. */
export function reviewLimitReached(app: AppDatabase, id: string): boolean {
  const proposal = requireProposal(app, id);
  return runCycleCount(app, proposal.run_id) >= runEffectiveCycleBudget(app, proposal.run_id);
}

/**
 * The EFFECTIVE review-cycle budget of a run (F5-2, ADR 0008): the base
 * REVIEW_CYCLE_LIMIT plus the run's durable counted continuation
 * (`runs.cycle_extension` — each explicit `continue` cycle decision adds
 * one unit; never an unbounded raise). The cap checks (this read and
 * `transitionProposal`) use it, so an approved continuation widens the
 * budget exactly as much as it was counted for.
 */
export function runEffectiveCycleBudget(app: AppDatabase, runId: number): number {
  const run = getRun(app, runId);
  if (run === undefined) {
    throw runNotFoundError(runId);
  }
  return REVIEW_CYCLE_LIMIT + run.cycleExtension;
}

// ---------------------------------------------------------------------------
// Observed checks
// ---------------------------------------------------------------------------

/**
 * Record an OBSERVED check for a proposal. "Evidence comes from
 * recorded execution and is linked by ID": `operationId` links the
 * recorded execution the check observed (e.g. an F4.4 command
 * operation) and must belong to the proposal's run. Checks are
 * independent of reviewer text — reviewers reference check IDs.
 */
export function recordCheck(
  app: AppDatabase,
  input: {
    proposalId: string;
    checkKind: string;
    operationId?: string;
    observedStatus: string;
    observedDetail?: unknown;
    source?: string;
  },
  deps: ProposalDeps = {},
): ProposalCheckRecord {
  const now = (deps.now?.() ?? new Date()).toISOString();
  return withWriteTransaction(app, () => {
    const proposal = requireProposal(app, input.proposalId);
    if (input.checkKind.trim() === '') {
      throw invalidProposalError('check_kind must be non-empty');
    }
    if (input.observedStatus.trim() === '') {
      throw invalidProposalError('observed_status must be non-empty');
    }
    // F4 review #10 (P2): a check claiming RECORDED EXECUTION requires an
    // actual execution record — a COMPLETED operation bound to the
    // proposal's run. A passing check must never be persisted as recorded
    // execution with a null operation id.
    const source = input.source ?? 'recorded_execution';
    if (input.operationId !== undefined) {
      const operation = getOperation(app, input.operationId); // typed 404
      if (operation.runId !== proposal.run_id) {
        throw proposalConflictError(
          `operation ${input.operationId} belongs to run ${String(operation.runId)}, not the proposal's run ${String(proposal.run_id)}`,
        );
      }
      if (source === 'recorded_execution' && operation.status !== 'completed') {
        throw invalidProposalError(
          `a recorded_execution check requires a COMPLETED execution record; operation ${input.operationId} is ${operation.status}`,
        );
      }
    } else if (source === 'recorded_execution') {
      throw invalidProposalError(
        'a recorded_execution check requires an operation id linking the recorded execution it observed (evidence is linked by ID)',
      );
    }
    const detail =
      input.observedDetail === undefined ? null : JSON.stringify(input.observedDetail as object);
    const result = app
      .statement(
        `INSERT INTO proposal_checks
           (proposal_id, check_kind, operation_id, observed_status, observed_detail, source, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.proposalId,
        input.checkKind,
        input.operationId ?? null,
        input.observedStatus,
        detail,
        source,
        now,
      );
    const row = app
      .statement<ProposalCheckRow>(`SELECT ${CHECK_COLUMNS} FROM proposal_checks WHERE id = ?`)
      .get(Number(result.lastInsertRowid))!;
    const check = toCheck(row);
    // F5-1 (G7): the durable creation point of an observed check emits
    // its event atomically with the row (versioned bounded payload; no
    // unbounded content embedded).
    appendEvent(
      app,
      {
        type: 'check.recorded',
        actor: deps.actor ?? 'system',
        runId: proposal.run_id,
        payload: {
          checkId: check.id,
          proposalId: input.proposalId,
          runId: proposal.run_id,
          checkKind: input.checkKind,
          observedStatus: input.observedStatus,
          source,
          ...(input.operationId === undefined ? {} : { operationId: input.operationId }),
        },
      },
      deps.now === undefined ? {} : { now: deps.now },
    );
    return check;
  });
}

/** List a proposal's observed checks (insertion order). */
export function listChecks(app: AppDatabase, proposalId: string): ProposalCheckRecord[] {
  requireProposal(app, proposalId);
  return app
    .statement<ProposalCheckRow>(
      `SELECT ${CHECK_COLUMNS} FROM proposal_checks WHERE proposal_id = ? ORDER BY id`,
    )
    .all(proposalId)
    .map(toCheck);
}

// ---------------------------------------------------------------------------
// Reviews
// ---------------------------------------------------------------------------

const REVIEW_OUTCOMES = new Set<string>(['approved', 'changes_requested', 'rejected']);

/**
 * Record a review bound to the proposal's CURRENT digest (a stale
 * digest is a typed 409 — acceptance stays bound to the proposal
 * digest). Findings carry severity + evidence reference; observed
 * check IDs must belong to the proposal (membership enforced —
 * evidence linked by ID, not free text). A separate reviewer can use
 * the same model (nothing binds the reviewer identity to the worker's).
 */
export function recordReview(
  app: AppDatabase,
  input: {
    proposalId: string;
    reviewerModel: string;
    reviewerInvocationId?: string;
    outcome: ReviewOutcome;
    findings: Array<{ severity: string; message: string; evidenceRef?: string }>;
    observedCheckIds: number[];
    limitations?: unknown;
    suggestedCorrections?: unknown;
  },
  deps: ProposalDeps = {},
): ReviewRecord {
  const now = (deps.now?.() ?? new Date()).toISOString();
  return withWriteTransaction(app, () => {
    const proposal = requireProposal(app, input.proposalId);
    if (input.reviewerModel.trim() === '') {
      throw invalidProposalError('reviewer_model must be non-empty');
    }
    if (!REVIEW_OUTCOMES.has(input.outcome)) {
      throw invalidProposalError(
        `review outcome must be one of approved|changes_requested|rejected (got '${input.outcome}')`,
      );
    }
    // F4 review #12 (P3): an EMPTY findings list is a CLEAN approval
    // (outcome 'approved' with zero findings) — only a non-array is
    // invalid. Each finding that IS present still carries a non-empty
    // severity + message (validated below).
    if (!Array.isArray(input.findings)) {
      throw invalidProposalError(
        'findings must be an array (each finding carries a non-empty severity and message; an empty array records a clean approval)',
      );
    }
    for (const [index, finding] of input.findings.entries()) {
      if (
        typeof finding !== 'object' ||
        finding === null ||
        typeof finding.severity !== 'string' ||
        finding.severity.trim() === '' ||
        typeof finding.message !== 'string' ||
        finding.message.trim() === ''
      ) {
        throw invalidProposalError(
          `finding ${String(index)} must carry a non-empty severity and message`,
        );
      }
    }
    if (!Array.isArray(input.observedCheckIds)) {
      throw invalidProposalError('observedCheckIds must be an array');
    }
    // Membership: every observed check ID belongs to THIS proposal
    // (evidence linked by ID — reviewers never author check results).
    for (const checkId of input.observedCheckIds) {
      const owned = app
        .statement('SELECT 1 AS one FROM proposal_checks WHERE id = ? AND proposal_id = ?')
        .get(checkId, input.proposalId);
      if (owned === undefined) {
        throw invalidProposalError(
          `observed check ${String(checkId)} does not belong to proposal ${input.proposalId} (evidence is linked by ID)`,
        );
      }
    }
    const result = app
      .statement(
        `INSERT INTO reviews
           (proposal_id, proposal_digest, reviewer_model, reviewer_invocation_id, outcome,
            findings, observed_check_ids, limitations, suggested_corrections, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.proposalId,
        proposal.proposal_digest,
        input.reviewerModel,
        input.reviewerInvocationId ?? null,
        input.outcome,
        JSON.stringify(input.findings),
        JSON.stringify(input.observedCheckIds),
        input.limitations === undefined ? null : JSON.stringify(input.limitations as object),
        input.suggestedCorrections === undefined
          ? null
          : JSON.stringify(input.suggestedCorrections as object),
        now,
      );
    const row = app
      .statement<ReviewRow>(`SELECT ${REVIEW_COLUMNS} ${REVIEW_FROM} WHERE r.id = ?`)
      .get(Number(result.lastInsertRowid))!;
    return toReview(row);
  });
}

/** Load one review by id (typed 404 when missing). */
export function getReview(app: AppDatabase, id: number): ReviewRecord {
  const row = app
    .statement<ReviewRow>(`SELECT ${REVIEW_COLUMNS} ${REVIEW_FROM} WHERE r.id = ?`)
    .get(id);
  if (row === undefined) {
    throw reviewNotFoundError(id);
  }
  return toReview(row);
}

/**
 * I1 (slice-3 review round 4): the VERIFIED review linked to an
 * invocation — durable evidence for recovering the EXACT completed
 * dispatch response (outcome + review identity) when the receipt path is
 * unavailable (a receipt write failure after the commit). Null when no
 * verified review is linked (e.g. an invocation an operator later
 * resolved that never produced an original response — the distinct
 * recovery representation stays appropriate there).
 */
export function getVerifiedReviewForInvocation(
  app: AppDatabase,
  invocationId: string,
): ReviewRecord | null {
  const row = app
    .statement<ReviewRow>(
      `SELECT ${REVIEW_COLUMNS} ${REVIEW_FROM} WHERE r.verified_invocation_id = ?
        ORDER BY r.id DESC LIMIT 1`,
    )
    .get(invocationId);
  return row === undefined ? null : toReview(row);
}

/** List a proposal's reviews (insertion order). */
export function listReviews(app: AppDatabase, proposalId: string): ReviewRecord[] {
  requireProposal(app, proposalId);
  return app
    .statement<ReviewRow>(
      `SELECT ${REVIEW_COLUMNS} ${REVIEW_FROM} WHERE r.proposal_id = ? ORDER BY r.id`,
    )
    .all(proposalId)
    .map(toReview);
}
