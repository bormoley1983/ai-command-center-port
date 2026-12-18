# ADR 0010 — F5-5 retention contract: inventory, ownership and deletion boundaries

- Status: accepted (F5-5 slice 1; revised after round-1 review — `cancelling` invocations, verification-resource holds + run snapshots, the idempotency ledger's replay semantics and the content-store publication race are all covered)
- Date: 2026-12-14
- Verified at head: `50c2505b762dc2ce60db782ea1b6b2786bd793e9` (F5-4 complete, slices 4–8 reviewer-approved)
- Scope: this ADR defines the retention contract. It makes NO deletion behavior
  available (queue slice 1: "This slice makes no deletion behavior available").

## 1. Context

The technical specification ("Metrics and retention") and specification §9
require: histories retained indefinitely by default (including existing
projects); configurable project retention settings; deletion of TERMINAL
histories with an explicit scope preview; unresolved operations and their
recovery artifacts kept until reconciled; retention applied to events, model
conversations, proposals and attachments TOGETHER; derived metrics tested
after deletion; SQLite WAL/backup/deletion behavior documented; sensitive
data limited to the authenticated user. The F5-0 baseline inventory
(`docs/dev/done/f5-0-baseline-inventory.md`) recorded the persistence seams, the
planned `retention.deletion_started` / `retention.deletion_completed` event
vocabulary and the G6/G7/G9 gaps. This ADR verifies that baseline against the
implemented schema at the approved head and fixes the contract F5-5 slices
2–7 implement against.

## 2. Verified schema inventory (checked at the head above)

Driver: `node:sqlite` (`DatabaseSync`), WAL mode, `PRAGMA foreign_keys = ON`
per connection, single writer; 27 versioned migrations (v1–v27, registered in
`src/server/db/migrations-baseline.ts`; the schema marker in `app_meta`
tracks the latest; the runner keeps its own `schema_migrations` tracking
table). 32 tables, grouped:

- **Identity/access (app-level, NOT project history):** `accounts`,
  `credentials`, `sessions`, `provider_settings`. Project-scoped retention
  deletion never touches these; access stays limited to the authenticated
  user (existing session/CSRF posture).
- **Board configuration (survives history deletion):** `projects`, `cards`.
- **Run history (terminal histories are the deletion target):** `runs`,
  `run_decisions`, `run_questions`, `plan_revisions`, `proposals`,
  `proposal_checks`, `proposal_operations`, `attempts`, `operations`,
  `operation_paths`, `command_approvals`, `command_grant_claims`,
  `reservations`.
- **Review/verification history:** `reviews`, `verification_resources`,
  `reviewer_invocations`, `invocation_usage` (v27),
  `review_completion_snapshots`, `reviewer_dispatch_bridge`,
  `reviewer_retry_schedule`, `reviewer_outage_chain_records`, `flow_issues`.
- **Durable event history:** `events` (append-only; `event_id` UUID + `seq`
  dedup identity, `causation_id` links, `run_id` attribution, JSON `payload`).
- **Mechanism tables:** `app_meta` (schema marker), `schema_migrations`
  (migration tracking), `idempotency_keys` (replay protection).

Event vocabulary implemented at the head (30+ dotted types in
`src/server/board/events.ts`), including `proposal.assembled`,
`check.recorded`, `review.recorded`, `review.invocation.{dispatched,
completed,failed,cancelled,cancelling,uncertain,abandoned}`,
`review.cycle.cap_reached`, `reviewer.retry.{scheduled,dispatched,settled,
cancelled,reconciled}`, `reviewer.outage.{chain.recorded,exhausted}`,
`flow_issue.{opened,resolved}`, `run.created`, board events. The baseline's
planned `retention.deletion_started` / `retention.deletion_completed` are
NOT yet emitted — this contract RESERVES them for slice 4 (emitted by the
deletion executor); `progress_log.updated` stays F5-6's.

## 3. Category map: terminal history → persisted records

| Spec category       | Implementation at the head                                                                                                                                             | Deletion boundary (contract)                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| events              | `events` rows attributed by `run_id`                                                                                                                                   | Delete event rows of DELETED terminal history only; events of unresolved operations, recovery evidence and cross-run causation references survive (section 4).                                                                                                                                                                                                                                                                                                                                        |
| model conversations | **NOT IMPLEMENTED** — no conversation storage exists anywhere in `src/` (verified by search)                                                                           | Nothing to delete; the contract records the category as absent. If a conversation store is ever added, it MUST extend this ADR before deletion touches it (queue slice 5 protects F6-owned categories the same way).                                                                                                                                                                                                                                                                                  |
| proposals           | `proposals`, `plan_revisions`, `proposal_checks`, `proposal_operations` + proposal-content objects (below)                                                             | Delete with the terminal run's history; digest references from UNRESOLVED operations survive.                                                                                                                                                                                                                                                                                                                                                                                                         |
| attachments         | **NOT IMPLEMENTED** — no attachment storage exists in `src/` (verified by search)                                                                                      | Same treatment as conversations: absent, recorded, not invented.                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| invocations         | `reviewer_invocations`, `invocation_usage`, `probe_evidence` column, `reviewer_dispatch_bridge`, `review_completion_snapshots`                                         | Terminal invocations of deleted history are deletable; DISPATCHED/CANCELLING/UNCERTAIN invocations and their evidence are unresolved operations (section 4) and survive until reconciled. Round-1 P1 note: a run can be TERMINAL while its invocation is still `cancelling` (the cancel route does not wait for the remote-settlement barrier) — the invocation, its evidence AND its required parent history are protected until settlement or authorized abandonment regardless of the run's state. |
| derived views       | F5-4 metrics projection + flow-issues view (computed per request from durable state)                                                                                   | Never stored → nothing to delete; they MUST reconcile against retained state after deletion (the slice-8 UNKNOWN/PARTIAL contract already renders absent evidence honestly). Slice 5 tests the reconciliation.                                                                                                                                                                                                                                                                                        |
| shared resources    | content-addressed proposal objects `<privateDataDir>/proposal-content/<sha256>` (`src/server/workspace/content-store.ts`); workspace-root files (`projects.root_path`) | Content-addressed objects are deleted BY REFERENCE only: an object survives while ANY retained operation (unresolved or out-of-scope) references its digest; F6 application state decides the final release. Workspace-root files are USER data, not app history — NEVER in deletion scope.                                                                                                                                                                                                           |

## 4. Unresolved operations and recovery artifacts (must survive deletion)

A category may not be deleted while any of its unresolved operations or
recovery artifacts exist for the affected history — and the ABSENCE of a
recovery ownership contract is a BLOCKER for deleting that category (queue
slice 1). Ownership map:

| Category / artifact                                                                                                                                                                                             | Owner                                                                           | Recoverable?                                                                                                                                                                                                                                                                           | Deletable while unresolved?                                                                                                                                                                                                                                                                                                                                                                                              |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Non-terminal `runs` (any state ≠ terminal)                                                                                                                                                                      | run lifecycle (F5)                                                              | yes — restart recovery                                                                                                                                                                                                                                                                 | NO (preview excludes them)                                                                                                                                                                                                                                                                                                                                                                                               |
| Dispatched/CANCELLING/uncertain `reviewer_invocations`, `probe_evidence`, `reviewer_dispatch_bridge`, `service_instance`/`owner_pid`                                                                            | review dispatch (F5-1/F5-3)                                                     | uncertain — never replayed blindly; a `cancelling` invocation holds the remote-settlement barrier until an observed outcome or authorized abandonment (`review.invocation.abandoned`)                                                                                                  | NO — including when the run itself is already terminal (the cancel route can terminalize the run while the invocation is still cancelling; the invocation, its evidence and its required parent history survive until settlement or abandonment)                                                                                                                                                                         |
| `reviewer_retry_schedule` pending waits, `reviewer_outage_chain_records`                                                                                                                                        | F5-3                                                                            | yes — reconciliation events                                                                                                                                                                                                                                                            | NO                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `reservations`, `operations`, `operation_paths`, `command_approvals`, `command_grant_claims`                                                                                                                    | command safety (F5-1/2) + F6 application                                        | yes — rollback/identity checks                                                                                                                                                                                                                                                         | NO                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `verification_resources` holds (linked to BOTH the run and the reservation) + snapshot operations (private worktree/copy records for command execution; proposals can reference them via `proposal_operations`) | command-safety infrastructure (F4/F5-1/2); artifact cleanup owner: F5-5 slice 5 | holds bound to UNRESOLVED reservations/operations survive; a hold whose reservation is orphaned becomes STALE — stale holds and their resources are cleanup candidates only AFTER the reservation is reconciled; snapshot objects survive while any retained operation references them | NO while bound to unresolved work; stale-hold cleanup is a slice-5 reconciliation step, never a deletion-time sweep                                                                                                                                                                                                                                                                                                      |
| `idempotency_keys`                                                                                                                                                                                              | all mutating endpoints                                                          | replay protection — COMPLETED rows serialize the ORIGINAL response (run-create results, review-dispatch results); the ledger has NO project/run foreign key, so it is not project-scoped history                                                                                       | NO — history deletion never removes idempotency rows: deleting a run-create key would turn the same retry into a NEW run, and completed bodies may reference deleted history inside replay responses. The original result is a fact of the client's own past request and is replayed as-is; the absence of project/run FKs means the deletion executor must not attempt project-scoped cleanup against the ledger (§8.7) |
| `review_completion_snapshots`                                                                                                                                                                                   | completion evidence (F5-1)                                                      | yes                                                                                                                                                                                                                                                                                    | NO for unresolved runs                                                                                                                                                                                                                                                                                                                                                                                                   |
| Unreconciled `flow_issues`                                                                                                                                                                                      | F5-2/F5-3                                                                       | yes                                                                                                                                                                                                                                                                                    | NO (resolution evidence)                                                                                                                                                                                                                                                                                                                                                                                                 |
| Proposal-content objects with retained digests                                                                                                                                                                  | F6 application                                                                  | yes                                                                                                                                                                                                                                                                                    | NO while referenced                                                                                                                                                                                                                                                                                                                                                                                                      |
| **F6-owned recovery categories** (patch bytes application, changed-base re-review, rollback postimages)                                                                                                         | **F6 — contract NOT yet available**                                             | unknown                                                                                                                                                                                                                                                                                | **BLOCKED — protected until the F6 contract exists** (queue slice 5 keeps them protected)                                                                                                                                                                                                                                                                                                                                |

## 5. Reconciliation of the F5-0 baseline against implemented code

- **G6** ("no durable events for proposals, checks, reviews, invocations,
  acceptance, cycles or outages") — IMPLEMENTED: the `events` table carries
  all of the above (vocabulary in section 2); F5-4 reads them.
- **G7** ("no reviewer-invocation persistence, retry scheduling, fallback
  dispatch, cancellation") — IMPLEMENTED: `reviewer_invocations`,
  `reviewer_retry_schedule`, `reviewer_outage_chain_records`,
  `reviewer_dispatch_bridge`, cancellation events, v27 `invocation_usage`.
- **G9** ("no retention settings, no scoped deletion, no deletion preview")
  — STILL OPEN: F5-5 slices 2–6 build them; this slice fixes the contract.
- Baseline line 368's planned event vocabulary — retained; the two
  `retention.*` types are RESERVED for slice 4 and must be appended to
  `EVENT_TYPES` (version 1) when implemented.
- Baseline line 407 ("Retention preview/deletion fixtures — F5-5") — fixture
  ownership confirmed: F5-5 owns them (disposable fixtures only; queue
  slices 3–5).

## 6. Checked test fixtures, transaction and retry requirements

- **Fixtures available to F5-5 tests:** the fake LiteLLM provider
  (`startLitellmFake`, usage modes incl. `reported-cost`), `DEPS {actor, now}`
  injection, in-memory and file-backed migrated databases, the live-service
  e2e pattern (second connection + atomic seed with `busy_timeout` and
  bounded retry — established in slice 8), the metrics API harness (session
  cookie + strict-query fixtures). Retention preview/deletion fixtures are
  F5-5-owned and disposable-only.
- **Transactions:** all multi-table mutations inside `withWriteTransaction`
  (BEGIN IMMEDIATE); read assemblies inside `withReadTransaction` (one
  consistent snapshot); the deletion executor's durable cleanup intent MUST
  be written inside the SAME transaction as the state change (queue slice 4:
  "durable cleanup intent must survive a partial failure").
- **Retries:** bounded retry after interruption for file-backed artifact
  cleanup (queue slice 5), idempotent by digest/key; `idempotency_keys`
  guard mutating endpoints; never replay an uncertain external invocation.
- **Concurrency:** SQLite single writer serializes deletions against live
  activity; the destructive boundary REVALIDATES authorization, project,
  scope, staleness (confirmation bound to the previewed scope + current
  evidence) and unresolved protection at deletion time (queue slice 4);
  concurrent new activity re-checks eligibility.
- **Content-store publication race (round-1 P2):** SQLite single-writer
  serialization covers DATABASE mutations only — a proposal writer can
  publish or reuse a digest object in the shared content store BEFORE the
  operation and its path identities are recorded. A delayed cleanup that
  unlinks on a zero-committed-reference check could therefore delete an
  object between its publication and the new reference (base AND proposed
  bytes live in the same store). Contract: cleanup is TWO-PHASE and
  transaction-bound — phase 1 records durable cleanup intent (pending-cleanup
  rows); phase 2 (a bounded sweeper, slice 5) re-checks references INSIDE a
  write transaction at unlink time and applies a publication grace window
  (objects published/updated within the window are never candidates). A
  zero-reference read outside the destructive transaction is never
  sufficient.

## 7. Scope and concurrency constraints

- Deletion is PROJECT-scoped (`projects.id`); cross-project references
  (shared content objects, app-level tables) are preserved by reference.
- Only TERMINAL histories are eligible; in-progress/unresolved work is
  excluded by the preview (slice 3) and re-excluded at the boundary (slice 4).
- Default retention is INDEFINITE, including existing projects (settings
  default to retain; slice 2).
- Backups/WAL: deletion does not erase prior backups or WAL frames — erasure
  claims are bounded in slice 7's documentation (verified evidence only).

## 7a. Slice-2 implementation: the persisted setting (migration v28)

- **Migration v28** (`src/server/db/migrations-project-retention.ts`):
  `ALTER TABLE projects ADD COLUMN retention_mode TEXT NOT NULL DEFAULT
'retain'` + the marker bump to v28. The ALTER's DEFAULT applies to every
  EXISTING project row — existing projects keep histories indefinitely
  with NO backfill (queue scope: "Keep histories indefinitely by default,
  including existing projects"; proven by a unit test that migrates a
  database to v27, inserts a project row, applies v28 and reads `retain`).
- **Store** (`src/server/retention/settings.ts`): `RETENTION_MODES =
['retain']`; `getProjectRetention` / `updateProjectRetention` (typed 404
  for unknown projects — the board's `projectNotFoundError`; typed 400 for
  a mode outside the implemented domain; the update bumps `projects.revision`
  inside `withWriteTransaction` — a settings change is one logical
  mutation).
- **Routes** (board route module): `GET /api/v1/projects/:id/retention`
  (session guard only — reads need no CSRF) and `PUT
/api/v1/projects/:id/retention` (session guard + CSRF + idempotency,
  resourceType `project.retention.update`, like every board mutation).
  Delete execution remains gated: no deletion behavior is reachable from
  this setting (queue slice 2).
- **Material choices:** (1) the domain is exactly `['retain']` this
  milestone — deletion is an explicit previewed action (slices 3–4), never
  a setting value; future modes extend the domain via their own migration +
  this ADR + the inventory pin. (2) No DB CHECK constraint — SQLite cannot
  alter a CHECK without a table rebuild; the mode domain is validated at
  the store layer (the board's title/status layering). (3) No event for a
  settings change — the retention event vocabulary is RESERVED for slice 4
  (§5/§8.6); a settings write is configuration. (4) Change tracking reuses
  `projects.revision` (no separate settings table — the approved design
  needs exactly one setting per project). (5) fastify-5 platform posture
  (shared by every board mutation, verified empirically): unknown body
  fields are STRIPPED by the parser before the `additionalProperties:
false` check, so the effective body contract is "limited to known
  fields" — an extra field never reaches the store; a missing field or an
  out-of-domain mode is a typed 400.
- **Evidence:** tests/unit/project-retention.test.ts (defaults incl. the
  pre-v28 existing-project case, domain, typed 400/404, revision bump) +
  tests/integration/project-retention-routes.test.ts (401/403/CSRF/
  idempotency-replay/validation/isolation/restart persistence); migration
  evidence: marker v28 + the v28 entry in the migration suites' version
  lists; the inventory pin tracks the marker at v28.

## 7b. Slice-3 implementation: the preview + confirmation binding

- **Preview** (`src/server/retention/preview.ts`, route `GET
/api/v1/projects/:id/retention/preview` — session guard, read-only):
  computed inside ONE `withReadTransaction` (snapshot-coherent). Eligible
  scope = the project's TERMINAL runs (`TERMINAL_RUN_STATES`: accepted /
  failed / cancelled / rejected). Affected categories (deletable with the
  terminal history): runs, events, run_decisions, run_questions,
  plan_revisions, proposals, terminal reviewer_invocations + their
  invocation_usage, settled/cancelled/expired retry schedules, resolved
  flow issues, verification resources. Excluded categories (unresolved
  operations + recovery artifacts, each with its ADR 0010 §4 reason):
  in_progress_runs (non-terminal runs are never in scope),
  unresolved_invocations (dispatched/cancelling/uncertain — the DB's own
  partial-index set — hold the remote-settlement barrier),
  pending_retry_schedules (scheduled/dispatched), open_flow_issues,
  outage_chain_records (recovery evidence), reservations + operations
  (command-safety records, reconciled by their owner), dispatch_bridge
  (recovery artifacts).
- **Confirmation binding**: the preview returns a token
  `${issuedAt}:${sha256Hex}` over a canonical fingerprint of
  {projectId, eligibleRunIds, inProgressRunIds, affected counts, excluded
  counts, project-wide event count + max event seq, issuedAt}.
  `verifyRetentionPreviewToken` recomputes the fingerprint from the
  CURRENT state with the presented issuedAt bound INSIDE the hash (it
  cannot be stretched) and rejects on ANY difference: concurrent new
  activity, an eligibility change (new terminal run), a state change, or
  an issuedAt older than `RETENTION_PREVIEW_TTL_SECONDS` (900s) — stale/expired are typed 409s, malformed tokens 400s, unknown projects 404s.
  The LAST colon is the separator (ISO timestamps contain colons).
  Slice 4's deletion executor consumes this at the destructive boundary;
  this slice exposes the preview over HTTP and the verification as a
  store function — delete execution stays gated.
- **Material choices:** (1) the digest is a scope/evidence consistency
  check, NOT authentication (a local single-user app; the session guard
  is the authentication; the digest is recomputable by design). (2) The
  project-wide event count + max seq (not just the eligible scope) enter
  the fingerprint — concurrent activity on ANY run of the project
  invalidates the preview (conservative; isolation from OTHER projects
  is preserved). (3) Command-safety rows (reservations/operations) and
  recovery artifacts (outage chains, dispatch bridge) are EXCLUDED from
  the deletable scope even under terminal runs — they are reconciled by
  their owners, not by history deletion. (4) The preview is strictly
  read-only (one read transaction; no writes of any kind — proven by a
  whole-database row-count comparison across two previews).
- **Evidence:** tests/unit/retention-preview.test.ts (15 tests: scope +
  categories, in-progress/unresolved exclusions with reasons, the
  no-mutation guarantee, token verify/stale-on-activity/stale-on-
  eligibility-change/stale-on-state-change/cross-project-stale/
  cross-project-isolation/expiry/future-issuedAt/malformed/unknown-
  project) + tests/integration/project-retention-routes.test.ts (5 API
  tests: 401, shape, read-only over the API, 404, isolation). All
  fixtures disposable (in-memory DB + temp dirs).

## 7c. Slice-4 implementation: the confirmed deletion (migration v29)

- **Migration v29** (`src/server/db/migrations-retention-cleanup-intents.ts`):
  the `retention_cleanup_intents` table (project_id FK, the confirmed
  token, canonical scope_json, deleted_json effects, status
  pending/completed/failed, attempts, last_error, timestamps) + the
  marker bump. The intent is the durable cleanup record: written in the
  SAME transaction as the deletion (queue slice 4: "durable cleanup
  intent must survive a partial failure") — if the process dies after the
  commit the intent survives for the slice-5 sweeper; if the transaction
  fails, nothing is recorded and nothing is deleted (atomic).
- **Deletion executor** (`src/server/retention/deletion.ts`, route `POST
/api/v1/projects/:id/retention/delete` — session guard + CSRF +
  idempotency `project.retention.delete`): the whole operation runs
  inside ONE write transaction:
  1. **Boundary revalidation** — the scope is recomputed and the
     confirmation token REBOUND to the current state INSIDE the write
     transaction (BEGIN IMMEDIATE holds the write lock, closing the race
     between preview and delete): unknown project 404, malformed token
     400, scope/evidence difference 409 stale, issuedAt past the TTL 409
     expired. A second (concurrent) confirmation with the same token is
     stale — the evidence changed.
  2. **FK-safe deletion** (child→parent): usage → terminal invocations →
     settled retry schedules → resolved flow issues → events → decisions →
     questions → verification resources → proposals → plan revisions →
     run rows. ONLY the affected categories of the eligible scope.
     **Run-row protection**: a terminal run's ROW survives while any
     preserved record references it (unresolved invocations, pending
     schedules, open flow issues, outage records, reservations,
     operations, attempts, or proposals preserved by pending/open
     references — the SAME NOT EXISTS fragments the preview counts with,
     one source of truth); protected runs keep their row while their
     deletable records are still deleted. Proposals/plan revisions
     referenced by preserved records survive. Dispatch-bridge rows have
     NO foreign key by design (recovery artifacts keyed by
     idempotency_key) — preserved independently; they may reference
     deleted terminal invocations.
  3. **Durable cleanup intent** + **`retention.deletion_started` event**
     (the ADR 0010 §8.6 reserved vocabulary, registered at version 1
     together with `retention.deletion_completed` — the completed event
     is emitted by the slice-5 sweeper when the intent completes).
- **Clock discipline (found by the e2e test)**: the preview route and the
  delete boundary must use the SAME clock — the preview route now issues
  tokens on the server clock (`opts.now`); a preview on a different clock
  would miscompute the confirmation age (negative age = stale).
- **Material choices:** (1) protected run rows keep their children's
  deletable records deleted (only the ROW survives — the FK-referencing
  preserved records are what survive with it). (2) The token rebinding
  happens INSIDE the write transaction, not before it (a pre-transaction
  verify would race the destructive boundary). (3) Idempotency lives at
  the route layer (runIdempotent on the token): replay returns the stored
  result; a retry with a NEW key after a committed deletion is stale —
  correct, nothing is left to delete in that scope. (4) The intent row
  stores the canonical scope + effects as JSON (evidence for the sweeper
  and the audit trail, not a fingerprint input).
- **Evidence:** tests/unit/retention-deletion.test.ts (9 tests: the
  atomic commit with intent + started event, protected proposals/plan
  revisions, command-safety + recovery evidence preservation, stale /
  expired / cross-project / unknown-project / malformed rejection with
  nothing deleted, concurrent-confirmation rejection, the lock-induced
  transactional failure deleting nothing + recording no intent with the
  unchanged-state retry succeeding, real-clock defaults) + 5 API tests
  (401/403/end-to-end preview→delete with idempotent replay/stale +
  malformed + unknown/missing-field). Preview tests extended (real-clock
  defaults, malformed-date token). Migration suites + the inventory pin
  track v29 / 33 tables.

## 7d. Slice-5 implementation: bounded cleanup + post-deletion reconciliation

- **Bounded cleanup path** (`src/server/retention/cleanup.ts`):
  `reconcileRetentionCleanup` consumes the slice-4 `retention_cleanup_intents`
  rows — at most `RETENTION_CLEANUP_MAX_INTENTS_PER_PASS` (20) intents per
  pass, at most `RETENTION_CLEANUP_MAX_ATTEMPTS` (5) attempts per intent;
  a permanently failing intent becomes 'failed' (surfaced with attempts +
  last_error, never retried forever). For each intent's recorded
  `deletedDigests` (the deletion now captures the deleted proposals'
  content-store digests in the intent's scope evidence):
  - **Shared-content references**: a digest is unlinked ONLY when no
    retained record references it (retained proposals' base/proposal
    digests, retained reviews, retained invocations — reference-counted
    deletion per §3/§8; identical content hashes to the same object, so a
    retained reference always preserves the bytes).
  - **Unsafe paths under project policy**: a non-sha256-hex digest can
    never address a content-store object — the intent fails immediately
    and nothing outside the store is touched (the store directory comes
    from the project's own resolver; registration already rejects
    project/private-data overlap).
  - **Retry after interruption + restart**: file work is idempotent (an
    already-gone object counts as removed); a partial failure leaves the
    intent 'pending' with attempts + last_error; the next pass — or after
    a restart, the intent being a durable row — completes it. The status
    transition + the `retention.deletion_completed` event (the reserved
    vocabulary, §8.6) commit in one write transaction.
  - **F6-owned protection**: the sweeper only ever unlinks objects under
    `<privateDataDir>/proposal-content/` recorded in an intent's
    digests. Snapshot/worktree artifacts belong to retained
    command-safety operations and F6-owned categories — untouched until
    their contract is available.
- **Surfacing**: incomplete cleanup stays visible — the intent row keeps
  status/attempts/last_error and `listRetentionCleanupIntents` exposes it
  via the read-only `GET /api/v1/retention/cleanup-intents` (session
  guard; optional project filter). The pass summary reports
  processed/completed/failed/pending + removed/preserved digests.
- **Post-deletion reconciliation (metrics)**: the F5-4 read models are
  verified against the RETAINED state after a committed deletion —
  `readMetricsInputs` + `projectMetrics` (task/project/global views: the
  deleted run contributes nothing, retained runs project correctly, the
  retained in-progress run stays PARTIAL, event counters count retained
  events only) and `readFlowIssueEvents` + `buildFlowIssueView` (the
  deletable run's resolved issue is gone with its history; the retained
  open issue and the other project's resolved issue remain, resolution
  evidence intact). A replay of the projection is stable (no invented
  zeros); a project with no retained runs projects as absent, never as
  zeros standing in for deleted fact.
- **Review-evidence protection fix (found while building the cleanup)**:
  `reviews.proposal_id` is an FK (NO ACTION) — a terminal run with a
  review would have made the slice-4 deletion fail on the constraint.
  The protection fragments now treat review references like the other
  preserved references: a reviewed proposal survives, and with it its
  plan revision and the run row (the regression test commits the
  deletion that previously would have failed).
- **Material choices:** (1) the cleanup scope is exactly the intents'
  recorded digests — never a directory sweep. (2) Unsafe digests fail the
  intent immediately (policy violation, not a retryable error). (3) The
  completed event is emitted per intent in the same transaction as the
  status transition (the event IS the completion evidence). (4) The
  status route is read-only (session guard); the UI connection is slice
  6's. (5) Review-referenced proposals join the preserved set (the FK
  chain: reviews → proposals → plan revisions → runs).
- **Evidence:** tests/unit/retention-cleanup.test.ts (12 tests),
  tests/unit/retention-metrics.test.ts (3 tests), the review-protection
  regression in tests/unit/retention-deletion.test.ts, and 2 API tests
  for the status surface in tests/integration/project-retention-routes
  .test.ts.

## 7e. Round-1 review remediation (slice 5)

Round 1 (request 509cc046) returned 3xP1 + 1xP2 on the cleanup path. All
four are remediated in this revision:

- **P1 — no production caller (lifecycle wiring)**: the bounded cleanup
  is now wired into the service lifecycle (`src/server/index.ts`): a
  startup pass runs SYNCHRONOUSLY inside `createServer` before the server
  is returned (stranded intents from a previous lifetime are reconciled
  before requests — the server-entry contract), plus an interval pass
  (`RETENTION_CLEANUP_INTERVAL_MS`, 60s) for the server's whole life (the
  retry scheduler's K1 pattern — a single startup pass strands intents
  that become due later). Passes are serialized; failures are logged
  (intents stay pending, the status route surfaces them); the interval is
  stopped on close and unref'd. The e2e test
  (`tests/integration/retention-lifecycle.test.ts`) drives the REAL
  service factory through a real restart (preview -> delete via the HTTP
  API in lifetime 1; close; a second `createServer` in lifetime 2) and
  asserts automatic completion — the reconciler is NEVER called directly
  from the test.
- **P1 — wrong identities (production content identities)**: proposal
  base/proposal digests are canonical BINDING hashes over identity lists,
  NOT content-object names — queueing them unlinked nothing (ENOENT read
  as success) while leaving the real artifacts behind. The deletion now
  captures the ACTUAL content-object identities: the per-file byte hashes
  recorded in the OPERATION PATH IDENTITIES (before/after) of the
  eligible runs' operations (malformed identity JSON carries no evidence
  and is skipped; non-hex values are filtered). The retained-reference
  query now includes OPERATION PATH IDENTITIES — including protected
  operations in OTHER projects (the data-loss hole). Under the retention
  contract the deleted scope's own operations are PRESERVED (command
  safety), so their objects are protected by their own retained
  references — cleanup reconciles and records PRESERVATION; the removal
  path is exercised with unreferenced digests (the real orphan case). The
  regression test uses production content publication
  (`storeProposedContent`) with a shared object referenced by another
  project's operation.
- **P1 — race + double completion (transaction-bound serialization)**:
  each intent is now processed INSIDE one write transaction
  (`processRetentionCleanupIntent`): the status is REVALIDATED inside the
  transaction (BEGIN IMMEDIATE serializes competing passes — the second
  waits, then sees the transition and skips; completion can never happen
  twice), references are RE-CHECKED at unlink time under the same lock,
  and the PUBLICATION GRACE WINDOW (§8.8) is enforced: an object
  published/updated within `RETENTION_PUBLICATION_GRACE_MS` (60s) is never
  an unlink candidate — the intent defers (pending, no attempt burn) and
  the next pass re-evaluates once the object ages out, so a publisher
  cannot commit a reference to bytes the cleanup just removed. Two-
  connection-style coverage: the competing-pass test (a stale processing
  of a completed id skips — one event only) + the grace-window test.
- **P2 — redirected store directory (containment + identity guards)**:
  at the destructive boundary the store directory and the object are
  lstat-ed (a symlink/junction redirect fails the intent, touching
  nothing), the directory's realpath must resolve to its own parent's
  child (catches junctions even where lstat does not report them as
  symlinks), and the object's realpath must equal its in-store path. The
  disposable test redirects `proposal-content` at an external directory
  (junction on Windows) holding an aged external sentinel named like a
  content object: the intent fails and the sentinel survives.
- The review-evidence protection fix (reviews FK chain) from the initial
  slice-5 commit stands (§7d).

**Round 2** (request b559a31e) returned 1 P1: the mtime grace window
left the REUSE race open — a publisher reuses an existing object (content-
addressed dedup never rewrites, so the mtime never changes), pauses before
committing the operation-path reference, and a cleanup pass could unlink
the aged, not-yet-referenced object under it. Remediated with the
sanctioned protection-claim mechanism:

- **Migration v30** (`retention_content_claims`): digest UNIQUE, status
  claimed/registered, timestamps.
- **Publication side** (`storeProposedContent`): persists/REFRESHES the
  claim before the object is visible to cleanup — for BOTH the write and
  the REUSE path (ON CONFLICT refresh; a reuse signals an active
  publisher).
- **Registration side** (`recordOperationPaths`): releases the claims for
  the registered before/after identities IN THE SAME write transaction as
  the path inserts — the claim can never be released before the references
  commit, nor survive them; the committed references protect from then on
  (cleanup's reference check takes over).
- **Cleanup side** (`cleanupOneArtifact`): a digest with an ACTIVE claim
  (status 'claimed', created within the grace window) is never a candidate
  — the intent defers (pending, no attempt burn). A claim older than the
  grace window is stale (publisher presumed dead); the reference check
  still protects — never a blind unlink of a referenced object.
- **Evidence**: the deterministic two-connection reuse-race test (aged
  object; reuse refreshes the claim; PAUSE; a second connection's cleanup
  pass defers; registration through the production choke point releases
  the claim + commits the reference atomically; the committed reference
  still resolves to the expected bytes; a later pass preserves it).
  Material choice: the claim's protection is bounded by the same grace
  window as the mtime rule (§8.8) — a publisher that pauses longer than
  the window between reuse and registration re-opens the residual (the
  tool flow registers within the same request; the window is the
  contract's bound).

**Round 3** (request 3b4cc3e0) returned 1 P1: the claim's grace-bounded
protection still left a window — registration accepted a path identity
after the claim expired WITHOUT verifying the bytes exist, so a writer
pausing past the window could commit a reference to missing bytes.
Remediated with the sanctioned registration fence (your required
change's first option):

- **`recordOperationPaths` fences registration against missing bytes**:
  inside the SAME write transaction (the same BEGIN IMMEDIATE lock
  cleanup uses), every registered before/after identity digest must
  resolve to bytes present in the content store — a missing digest
  rejects the registration with a typed error (the reference is never
  committed; the writer republishes and retries). With the lock shared,
  the two cannot interleave: either the reference commits (bytes
  verified present) or cleanup unlinks first and the registration is
  rejected. The fence is vacuous when the database has no derivable
  content store (in-memory test databases).
- **Evidence**: the deterministic two-connection-style test required by
  the finding — expire the claim, let cleanup run (the object is
  unlinked), the writer resumes: registration is REJECTED (message
  names the missing digest), no operation_paths row commits, and the
  safe path (republish the bytes, then register) succeeds with the
  reference resolving to the expected bytes.

**Round 4** (request a070e2b1) returned 1 P1: the fence applied to EVERY
sha256 path identity — including BASELINE SNAPSHOT hashes (ordinary
workspace-file hashes recorded without publishing to proposal-content) —
so in a file-backed service a normal snapshot containing an unpublished
file failed registration and blocked command workspace provisioning.
Remediated by scoping the fence + claim release to identities that
ACTUALLY reference proposal-content (your required change):

- **The claim table is the content registry**: a row exists for every
  digest `storeProposedContent` ever published. The fence checks bytes
  ONLY for digests with a claim row; ordinary snapshot identities (no
  claim row) are never fenced — their registration is preserved.
- **Claim release marks 'registered' instead of deleting** — the row is
  the permanent content-identity marker (only 'claimed' rows within the
  grace window defer cleanup). This also fences the deep edge (a
  previously-registered digest whose bytes vanished, re-registered
  without republishing: the 'registered' row still marks it as content).
- **Evidence**: the required file-backed test — an ordinary project file
  (workspace-file hash identity) registered in a file-backed service with
  an EMPTY proposal-content store succeeds (no operation_paths failure,
  store stays empty, file untouched); the expired-claim regression is
  kept (the stale claim row marks the digest as content -> bytes missing
  -> registration rejected).

**Round 5** (request 0fc379b5) returned 1 P1: the registry (claim rows)
records WHICH hashes were published but cannot tell whether a PARTICULAR
operation path references the store — a normal workspace file can contain
the same bytes as a previously published object (content-addressed
collision), and after cleanup removed the object, the permanent registry
row still made the snapshot registration require the missing bytes,
blocking workspace provisioning. Remediated with identity-level
provenance (your required change: "scope using the operation or identity's
actual content-store ownership"):

- **Provenance marker on store identities**: the afterIdentity built from
  `storeProposedContent` carries `contentStore: true` (tools.ts). The
  fence AND the claim release scope to MARKED identities only
  (`contentStoreIdentityDigest`); ordinary workspace/snapshot identities
  (no marker) are never store references — even when their hash coincides
  with a published object's digest — and their registration is never
  blocked by the store's state.
- **Evidence**: the required file-backed regression — publish an object,
  register it (marked; claim 'registered'), reconcile the reference away,
  let cleanup remove the object (the permanent registry row remains),
  then register a snapshot identity with the SAME hash but NO marker:
  registration succeeds. The expired-claim regression is kept (marked
  identities are still fenced).

**Round 6** (request 1c3a7921) returned 1 P1: the marker covered only
the newly proposed bytes — the BEFORE-identity builder also publishes
base bytes for edits/deletes/moves (the verified review reads the base
FROM the content store) but returned an unmarked identity, so after the
base claim expired, cleanup could unlink the base object before
registration and the fence would skip it — committing a proposal whose
required base evidence was missing. Remediated (your required change):

- **Provenance attaches when base bytes are successfully published**: the
  before-identity builder marks the identity `contentStore: true` right
  after `storeProposedContent` succeeds (the identity then relies on that
  stored object). Snapshot hashes stay unmarked (no store object). The
  delete/move paths inherit the marked identity (they reuse the builder's
  result).
- **The fence resolves the store with the publication options**:
  `recordOperationPaths` takes an optional `ContentStoreOptions`; the
  write-tool flow passes the same `privateDataDir` it published with, so
  the fence verifies against the store the bytes were actually published
  to (production + test harness alike).
- **Evidence**: the required production-path regression — a real
  `proposeWriteTool` edit (the production before-identity is asserted
  marked), then the hazard (evidence reconciled away, base claim expired,
  base object removed): re-registration of the production base identity
  is REJECTED ('missing') and commits nothing.

## 7f. Slice-6 implementation: the project retention surface (UI)

- **RetentionPanel** (`src/client/RetentionPanel.tsx`) mounts inside the
  project-scoped board view (after the project strip) — the approved
  user-facing project surface. It lives INSIDE the session-gated board:
  no new access path, project access controls preserved; the panel adds
  no route of its own (it drives the slice 2-5 routes).
- **What it exposes**:
  - the retention SETTING (read: the current mode + the "retained by
    default — deletion is an explicit, previewed action" contract). The
    existing history defaults are preserved: the display shows 'retain';
    there is no mode editing beyond the single implemented mode (slice
    2's contract), and deletion stays gated behind the preview +
    confirmation token (slice 3).
  - the explicit deletion PREVIEW: the scope line (deletable vs
    protected vs in-progress runs), the affected categories with counts,
    and the excluded unresolved operations/recovery artifacts WITH their
    ADR reasons.
  - a CONFIRMATION step that shows the PREVIEWED scope before anything
    destructive happens: Cancel issues NO request (the preview stays for
    re-confirmation); Confirm posts the preview-bound token with the
    double-submit CSRF header + a caller-owned idempotency key (K4: the
    key is generated on the first confirm and REUSED across retries).
  - outcome visibility: the success summary (deleted run count + the
    durable cleanup-intent id), STALE (409 — the scope/evidence changed;
    the preview is discarded, re-preview required, nothing deleted),
    DENIED (401/403), and PARTIAL cleanup (pending/failed cleanup
    intents listed with attempts + last error — incomplete cleanup is
    never hidden; the status reloads after every deletion).
- **board-api.ts**: typed wrappers (getRetentionSettings,
  updateRetentionSettings, previewRetention, deleteRetentionHistory,
  listCleanupIntents); `mutate` widened for PUT. Defensive payload
  validation: a malformed/missing payload is an error state, never a
  render crash (found by the board component tests, whose fetch stubs
  return bodies without retention fields).
- **Material choices:** (1) the panel is project-scoped inside the board
  (not a shell-level tab) — retention is a per-project concern and the
  board already owns the project selection; (2) retryable failures keep
  the confirmation OPEN (retry with the same key); definitive outcomes
  (stale/denied) close it; (3) the cleanup-status panel reads the same
  intent surface the API exposes (no new server code in this slice).
- **Evidence:** tests/unit/retention-panel.test.tsx (17 jsdom tests:
  settings + contract note, preview scope/affected/exclusions-with-
  reasons, confirmation shows the previewed scope, Cancel issues no
  request, success summary, stale/denied/error outcomes, K4 same-key
  retry, double-confirm guard, malformed payloads, status error +
  pending/failed intent surfacing) + tests/unit/board-api.test.ts (5
  wrapper tests) + tests/e2e/retention.spec.ts (5 scenarios x 3
  browsers = 15 tests: the normal scoped workflow with DB-level
  verification that the protected + in-progress runs survive,
  cancellation, stale confirmation via concurrent DB activity, protected
  active/unresolved history with exclusion reasons, denied 403 + failed
  cleanup-intent visibility).

**Round 1** (request 065f6cf5) returned 1 P1 + 1 P2. Both remediated:

- **P1 — the confirmation misstated a destructive operation**: it said
  "protected and in-progress history is never touched", but the executor
  retains a protected run's ROW while still deleting that run's eligible
  CHILD records (events, settled invocations, …), and the success text
  counted deleted RUN ROWS as "history sets" (showing zero while child
  history was removed). Fixed: the confirmation now states that the
  protected run rows and required evidence SURVIVE while eligible child
  records of protected runs ARE REMOVED (in-progress history never
  touched); the success message reports the ACTUAL effects — the total
  deleted-record count across categories (plus run rows / protected runs
  / the cleanup-intent id). Coverage: the component tests assert the
  nuance + a protected-run-with-deletable-children success (deletedRuns
  empty, child events counted), and the e2e protected scenario verifies
  at the DB level that the protected run's events are gone while its row
  - preservation source survive (and the in-progress run's events are
    untouched).
- **P2 — stale responses across project switches**: the Board reuses the
  panel instance across selections; late preview/cleanup/deletion
  responses could populate the NEW project's panel with the OLD project's
  scope/intents (the server's project-bound token rejects a mismatched
  delete, but the displayed context was wrong). Fixed with the K3
  stale-response guard pattern: a `projectIdRef` stamped per request —
  every async response (settings, preview, deletion, intents) is DISCARDED
  when the selection moved on; the project-change reset also clears the
  busy state. Coverage: two delayed-response tests (switch projects while
  a preview / a deletion is pending; resolve late; the new panel shows
  only its own results).

**Round 2** (request abfcdc4a) returned 1 P2: the round-1 guard compared
PROJECT IDs, so it accepted obsolete responses after A -> B -> A (the
project is A again — a late preview from the first visit could replace
the second visit's preview/confirmation, or an old deletion response
could clear the current preview and replace its outcome). Remediated
with the sanctioned selection-generation approach: every project change
bumps a monotonic `generationRef`; every async request (settings,
preview, deletion, intents) stamps the current generation; responses are
discarded unless the stamp is still current — making every selection
unique regardless of revisits. The busy-state resets are generation-
guarded too. Coverage: two A -> B -> A delayed-response regressions (the
first visit's late preview must not overwrite the second visit's panel;
the first visit's late deletion outcome must not replace the second
visit's own outcome — asserted via distinct cleanup-intent ids).

**Round 3** (request df541d6f) returned 1 P2: the generation guard fixed
late responses, but the selection reset left the PREVIOUS project's
cleanup-status state (`intents`/`intentsError`) — B displayed A's
already-loaded intents while B's request was pending, and if B's request
failed, A's intents stayed visible alongside the error. Remediated (your
required change): the selection change now clears BOTH cleanup-status
fields (the status is project-scoped). Coverage: the required test —
load A's intents, switch to B, verify A's status is absent while B's
request is pending AND after it fails (B's own error renders, A's intents
stay absent).

## 8. Material choices

1. **Conversations/attachments recorded as ABSENT** — the spec names them,
   the implementation has no such storage; inventing storage or pretending
   deletion coverage would violate the evidence-only principle. The contract
   pins their absence with a test (section 9) so adding them forces a
   contract update.
2. **Content-addressed objects: reference-counted deletion**, never
   directory-wide sweeps.
3. **Workspace-root files are out of scope** — user data, not app history.
4. **F6-owned categories are protected** until the F6 recovery contract
   exists (mirrors queue slice 5's rule).
5. **Derived views are never stored** — post-deletion correctness is proven
   by metrics reconciliation tests against retained state, using the
   existing UNKNOWN/PARTIAL rendering contract.
6. **`retention.deletion_started`/`retention.deletion_completed` reserved**
   for slice 4, appended to `EVENT_TYPES` at version 1 when implemented.
7. **The idempotency ledger is replay protection, not history** — rows
   survive history deletion (a deleted run-create key would resurrect a new
   run on retry); completed response bodies may reference deleted history
   and are replayed as-is (the client's own past result); the ledger's lack
   of project/run FKs forbids project-scoped cleanup against it.
8. **Content-store cleanup is two-phase and transaction-bound** — durable
   intent first, reference re-check inside the destructive transaction with
   a publication grace window second; a zero-reference read outside the
   transaction is never sufficient (the publication race above).

## 9. Pinned facts (regression test)

`tests/unit/retention-inventory.test.ts` pins the schema facts this contract
depends on: the 32-table inventory, schema marker v28, FK enforcement, the
`invocation_usage`→`reviewer_invocations` FK, the `events` attribution
columns, the retry-schedule/outage-chain tables, and the ABSENCE of
conversation/attachment storage. If a future slice adds those categories,
the test fails and the contract must be extended deliberately.

## 10. Slice-1 exit criteria (met by this ADR + task record + pinning test)

- [x] Actual schema, migrations, storage adapters and F5-4 read models
      verified at the approved head (sections 2–3).
- [x] Terminal histories mapped to events, conversations, proposal data,
      attachments, invocations, derived views and shared resources (section 3).
- [x] Unresolved operations, recovery artifacts, provenance and
      must-survive records identified with ownership (section 4).
- [x] Baseline reconciled against implemented code (section 5).
- [x] Checked schema/fixtures, transaction/retry requirements, scope/
      concurrency constraints and material choices recorded (sections 6–8).
- [x] Tracked F5-5 task record established with exit criteria
      (`docs/dev/done/f5-5-retention-deletion.md`).
- [x] No deletion behavior made available.

---

## Amendment — worker correction handoff records (F5 remediation slice 2, round 1)

The F5 remediation slice-2 worker correction handoff (ADR 0012) adds two
tables — `worker_handoffs` (v31) + `worker_handoff_usage` (v32). They join
the retention contract (§2 categories / §4 protection / §8.6 deletion):

- **Terminal handoff rows** (`completed`/`failed`/`cancelled`) are deletable
  with the project's terminal history: the preview counts them
  (`worker_handoffs`, `worker_handoff_usage` categories) and the scoped
  deletion removes them (usage rows first — FK → handoffs).
- **Dispatched handoffs are PRESERVED** (the §4 recovery-protection
  principle): a dispatched handoff holds the single-active barrier and its
  rows carry the model output, probe/failure evidence and proposal links —
  they never die with the project history before settlement or the explicit
  cancellation. A run with a dispatched handoff is PROTECTED from retention
  eligibility (`protectedRunNotExists` gains the worker_handoffs clause —
  the same mechanism as the unresolved reviewer invocation).

Regressions: the retention routes/lifecycle suites cover the authenticated
deletion of the terminal rows + the dispatched-row protection.
