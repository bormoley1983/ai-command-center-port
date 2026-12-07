/**
 * Proposals migration (version 8) — F4.5 immutable proposals, observed
 * checks and reviews.
 *
 * Schema contract (per the first-deliverable technical specification,
 * "Run and provider contracts" record table):
 *
 * - `proposals`: "Proposed change: Immutable proposal ID, run/plan
 *   IDs, ordered operation list, content digests and supported
 *   metadata for base and proposal, linked check and review records,
 *   analysis result when the patch is empty. Keep snapshots in private
 *   storage." The proposal ID is a UUID and IMMUTABLE; `base_digest`
 *   and `proposal_digest` are the canonical digests of the ordered
 *   base/proposed identity lists (the review + acceptance bind to the
 *   proposal digest). `analysis_result` (JSON) is REQUIRED when the
 *   patch is empty (the store enforces it at assembly — analysis-only
 *   acceptance "records the outcome without entering file application").
 *   `snapshot_operation_id` links the durable snapshot operation whose
 *   materialization lives in PRIVATE storage (the snapshot itself is
 *   never in the DB). `cycle_count` tracks the review-cycle budget
 *   ("two ordinary fix cycles followed by up to two additional cycles
 *   with an open flow issue" — the cap is enforced by the store; the
 *   pause options at the cap are the orchestration's).
 *
 * - `proposal_operations`: the ORDERED operation list — one row per
 *   (operation, rel_path) with its base identity (the preimage) and
 *   PROPOSED identity (the intended postimage — recorded at intent
 *   time: "Persist application intent and the expected before/after
 *   identities per path before mutating"). A path recorded in one
 *   proposal is never re-recorded in another (UNIQUE on the operation
 *   path — a fix cycle assembles a NEW proposal from NEW intent
 *   operations).
 *
 * - `proposal_checks`: observed checks — "Evidence comes from recorded
 *   execution and is linked by ID" / "observed check IDs". Each check
 *   links the RECORDED EXECUTION it observed (`operation_id` — e.g. a
 *   command operation from the F4.4 gate) and carries the observed
 *   status/detail. `source` defaults to 'recorded_execution': checks
 *   are independent of reviewer text (a reviewer REFERENCES check IDs;
 *   it never authors check results).
 *
 * - `reviews`: "Review: Proposal digest, reviewer invocation/model,
 *   outcome, findings with severity and evidence reference, observed
 *   check IDs, limitations and suggested corrections. A separate
 *   reviewer can use the same model." `proposal_digest` binds the
 *   review to the proposal it reviewed (the store validates it against
 *   the current proposal digest). `reviewer_invocation_id` links the
 *   model invocation when the orchestration records one.
 *
 * Immutable once applied, like every migration: a change here means a
 * NEW version, never an edit (the runner enforces this by checksum).
 */
import type { Migration } from './migrations.js';

export const proposalsMigration: Migration = {
  version: 8,
  name: 'proposals',
  sql: [
    `
    CREATE TABLE proposals (
      id TEXT PRIMARY KEY,
      run_id INTEGER NOT NULL REFERENCES runs(id),
      project_id INTEGER NOT NULL REFERENCES projects(id),
      plan_revision_id INTEGER NOT NULL REFERENCES plan_revisions(id),
      status TEXT NOT NULL DEFAULT 'proposed',
      base_digest TEXT NOT NULL,
      proposal_digest TEXT NOT NULL,
      snapshot_operation_id TEXT REFERENCES operations(id),
      analysis_result TEXT,
      cycle_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
    `,
    `
    CREATE INDEX idx_proposals_run ON proposals (run_id, status)
    `,
    `
    CREATE TABLE proposal_operations (
      id INTEGER PRIMARY KEY,
      proposal_id TEXT NOT NULL REFERENCES proposals(id),
      ordinal INTEGER NOT NULL,
      operation_id TEXT NOT NULL REFERENCES operations(id),
      rel_path TEXT NOT NULL,
      base_identity TEXT,
      proposed_identity TEXT,
      UNIQUE (proposal_id, ordinal),
      UNIQUE (operation_id, rel_path)
    )
    `,
    `
    CREATE TABLE proposal_checks (
      id INTEGER PRIMARY KEY,
      proposal_id TEXT NOT NULL REFERENCES proposals(id),
      check_kind TEXT NOT NULL,
      operation_id TEXT REFERENCES operations(id),
      observed_status TEXT NOT NULL,
      observed_detail TEXT,
      source TEXT NOT NULL DEFAULT 'recorded_execution',
      created_at TEXT NOT NULL
    )
    `,
    `
    CREATE INDEX idx_proposal_checks_proposal ON proposal_checks (proposal_id)
    `,
    `
    CREATE TABLE reviews (
      id INTEGER PRIMARY KEY,
      proposal_id TEXT NOT NULL REFERENCES proposals(id),
      proposal_digest TEXT NOT NULL,
      reviewer_model TEXT NOT NULL,
      reviewer_invocation_id TEXT,
      outcome TEXT NOT NULL,
      findings TEXT NOT NULL,
      observed_check_ids TEXT NOT NULL,
      limitations TEXT,
      suggested_corrections TEXT,
      created_at TEXT NOT NULL
    )
    `,
    `
    CREATE INDEX idx_reviews_proposal ON reviews (proposal_id)
    `,
    `
    UPDATE app_meta SET value = '8' WHERE key = 'schema_version'
    `,
  ],
};
