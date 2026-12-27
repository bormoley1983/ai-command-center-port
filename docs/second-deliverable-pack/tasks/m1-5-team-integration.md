# M1-5 — Combined review and apply

**Depends on.** M1-4 scheduler and lease, M0 immutable proposals, independent review, verification evidence and guarded apply. **Outcome.** Compose child proposals into one reviewable result with exact-byte acceptance and recoverable application.

## Contract

- Each candidate links child and plan revision, approved base/checkpoint, a diff/content digest, changed identities and observed checks. Store inputs immutably. Integrate candidates in dependency order with stable tie-breaking. A checkpoint includes its parent and ordered contributions. Record processed candidate IDs so restart and duplicate delivery yield the same checkpoint or unresolved action. Use integration storage separate from the original project.
- Compare per-file base/current/candidate. If a conflict occurs, persist all three versions, affected candidates and blocked descendants. A resolution is a separately versioned proposal within approved scope. Re-evaluate descendants if their recorded base changes. Resolve policy expansion via a fresh user decision. A new combined base or byte sequence invalidates prior verification, review and acceptance for that revision.
- Freeze an aggregate proposal with ordered candidate/resolve IDs, final preimages/postimages and a digest computed by the M0 proposal contract. Run combined verification and link observed evidence to that digest. Use a separate read-only review against the actual combined proposal and keep individual findings and checks visible. Use the existing M0 bounded correction and explicit override rules for failures or unresolved findings.
- Accept, reject and apply through M0 with the same idempotency and expected revision rules. A changed original stages a conflict flow with re-review and acceptance. Mid-apply errors use the guarded rollback/reconciliation journal. No agent or scheduler writes directly to the originals. The user sees child outcomes and aggregate metrics without double-counted overlapping activity.

## Acceptance

- **M1-5.1** Repeat the same composition inputs and obtain the same ordered contributions and combined bytes. Restart mid-integration and recover without duplicate contribution.
- **M1-5.2** Individually passing child proposals conflict or fail in combination. Surface the actual failure, block dependent work and require a new verified, reviewed and approved revision after resolution (M1-A07).
- **M1-5.3** Rejection preserves originals. Acceptance uses the exact reviewed digest and bytes. An approval on a stale digest does not apply (M1-A08).
- **M1-5.4** Inject external edits and a mid-apply fault. Verify guarded rollback, blocked uncertain paths, and retained audit and child metrics.

**Handoff.** Include the conflict/recovery matrix and a recorded Windows two-worker review and apply demonstration for M1b. [M0 acceptance contract](../../first-deliverable-pack/technical-specification.md) · [Upstream comparison](../../source-comparison.md)

## Implementation (attempt 1)

- `src/server/integration/store.ts` (migration v52, tables
  `integration_*`): immutable candidate registration; deterministic
  dependency-ordered three-way composition with a persisted processed
  journal (restart replay rebuilds the tree without duplicate
  contributions); conflicts persist base/current/candidate, affected
  candidates and blocked descendants and resolve only via a separately
  versioned, scope-checked resolution; frozen aggregates bind ordered
  candidate IDs, preimages/postimages and an M0-shaped canonical
  digest; verification and a separate read-only review bind to the
  digest; acceptance requires expected revision + digest and prior
  verification/approval, with idempotency keys; apply checks
  preimages, journals each write, and rolls back verified postimages
  on mid-apply faults. Checkpoint parent/ordered-contributions
  behavior is implemented by `integration_checkpoints` and satisfies
  the M1-4 `CheckpointComposer` contract shape (revision + includes).

## Conflict / recovery matrix

| Situation                    | Behavior                                                         |
| ---------------------------- | ---------------------------------------------------------------- |
| Disjoint line edits          | Three-way merge combines both contributions                      |
| Same-line edits              | Conflict persisted (base/current/candidate); descendants blocked |
| Restart / duplicate delivery | Processed journal replays deterministically; same revision       |
| Resolution outside scope     | Refused; conflict stays open                                     |
| Stale digest acceptance      | Refused; originals untouched                                     |
| External edit before apply   | Preimage mismatch; re-review required                            |
| Mid-apply fault              | Verified postimages rolled back; journal marked rolled_back      |
| Rejection                    | Originals preserved; apply refused                               |

## Demonstration (Windows, this slice)

`tests/unit/integration/m1-5.test.ts` (10 tests) exercises a
two-worker composition (cand-a + cand-b), a conflicting combination
with blocked descendant, a scoped resolution, frozen/verified/
reviewed/accepted aggregate, rejection, external-edit refusal, and
mid-apply rollback against an in-memory filesystem adapter.

## Remediation (attempt 3, review aaf2c116-d722-406f-b890-de7a8cb64a03)

- Apply journal is now committed before any filesystem write (phase 1),
  with postimage re-read verification, rollback of verified postimages,
  `uncertain`/`blocked` journal states, and re-apply gating until
  reconciliation (M1-5.4).
- Acceptance requires all checks for the exact digest to be `passed`
  and the latest review to be `approved` with no findings; a later
  rejection displaces an earlier approval.
- Resolutions are bound to a specific open conflict (path + recorded
  base) and invalidate the session's processed journal; unresolved
  conflict replay reuses the persisted conflict ID; freeze requires
  checkpoint ownership, no open conflicts, and binds resolution IDs,
  base digest, candidate digests and pre/postimage identities.
- Candidate graph validation rejects unknown/ineligible dependencies
  and cycles, plan-revision mismatches; unsafe paths are rejected.
  Same-gap insertions and insertion-at-edit-boundary now conflict.
  Intent ledger is namespaced (`accept:`/`reject:`/`apply:`), apply
  requires expected revision, reject only from `frozen`.
- Tests: `tests/unit/integration/m1-5-remediation.test.ts` and
  `m1-5-branches.test.ts` (persisted file-DB restart, evidence
  authority, conflict binding, journal uncertainty, deletion rollback).
  Developer-run: 180 tests pass (10 files); server tsc clean.
  Coverage scoped to `src/server/integration/store.ts`: 100% lines,
  96.59% statements, 86.61% branches — branch gate (90%) still open;
  remaining uncovered branches are defensive `??`/ternary fallbacks
  in unreachable-by-design paths. Full-codebase coverage and a
  recorded Windows two-worker F5/F6 run remain unverified.

## Remediation (attempt 4, review 76cbfdd3-7286-4f58-b744-5da74fe488e0)

- Apply now classifies attempted paths from observed bytes on
  write/remove-then-throw: observed == preimage → rolled back;
  observed == postimage → preimage restored and re-read verified;
  otherwise (intervening/external edit) → `uncertain` and never
  overwritten. `applyAggregate` takes an optional `workspaceRoot`
  and `acquireHold`; an `IntegrationFs.canonicalRoot()` probe must
  match the workspace root before any write, and the hold is held
  for the whole apply and released in `finally`.
- Resolutions are bound per candidate (conflict `affected_json` plus
  recorded base match); a bound resolution is authoritative final
  content for that candidate only, not a session-wide substitution.
- The processed journal is keyed by an input digest over session,
  parent revision, base/current identities, plan revision, candidate
  IDs and candidate digests, so an unrelated tree/base change
  recomputes instead of replaying a stale checkpoint.
- `DatabaseCheckpointComposer` implements the scheduler's
  `CheckpointComposer` contract (`compose({teamId, eligibleCandidateIds})`)
  reading persisted team context via `setTeamContext`; it blocks on
  missing context, conflicts, or a contribution set that is not
  exactly the eligible set. All schema changes are folded into the
  v52 migration (`integration_intents`, `integration_team_context`,
  `integration_processed.input_digest`) so schema-version-pinned
  suites are unaffected.
- A newer freeze with a different digest supersedes earlier
  frozen/accepted aggregates in the session. Verification requires
  a `combined` check; review requires a non-empty reviewer and
  `readOnly: true`; acceptance requires a passing combined check.
  Intent ledger rows are immutable and replay validates expected
  revision/digest; `applyAggregate` requires `expectedRevision`.
- Developer-run evidence (attempt 4): 198 tests pass (12 files),
  server tsc clean; `src/server/integration/store.ts` coverage
  99.65% lines, 96.37% statements, 90.0% branches, 100% functions.
  Two-worker demonstration: `tests/unit/integration/m1-5-two-worker-demo.test.ts`
  and `docs/second-deliverable-pack/tasks/m1-5-two-worker-demo.md`.
  Known pre-existing failure unrelated to this slice:
  `tests/integration/f6-4-startup-reconciliation.test.ts` fails on
  the unmodified base (verified via `git stash`).

## Remediation (attempt 5, review 348e3c1d-3d8c-44a0-b4d6-d9b9b71ad7b2)

- Forward migration only: v52 restored byte-for-byte to the prior
  reviewed shape; new v53 (`migrations-integration-53.ts`) adds
  `integration_processed.input_digest`, `integration_intents` and
  `integration_team_context`. A prior-v52 database upgrades in place
  with populated rows preserved (attempt-5 test).
- Resolution-aware replay: the processed-journal input digest now
  includes the consumed resolution identities, so resolving a conflict
  recomputes instead of replaying a pre-resolution revision; resolution
  binding is checked against the running tree's recorded current, so a
  newer predecessor edit invalidates an old resolution.
- Checkpoint revisions are session-owned (session ID in the revision
  hash) and the final composition is persisted, so identical inputs in
  two sessions freeze independently; freeze only accepts resolutions
  whose conflict affects are fully consumed by the checkpoint.
- The composer enforces eligibility before plan checks and requires
  each candidate's recorded `baseCheckpoint` to be the team parent or
  an existing session checkpoint.
- Apply requires `workspaceRoot` + `acquireHold` and a canonical-root
  identity probe; acceptance is re-validated at apply time
  (`assertStillAuthorized`), preimage mismatch invalidates acceptance
  (status back to `frozen`, blocked journal retained), verification
  and review evidence are frozen at acceptance, and the apply intent
  is reserved in phase 1 before any filesystem effect.
- Developer-run evidence (attempt 5): 59 integration tests pass;
  related suites 205 pass; server tsc clean; `store.ts` 99.34% lines,
  96.36% statements, 90.27% branches, 100% functions. Full run:
  3264 pass / 1 pre-existing failure (`f6-4` startup reconciliation,
  fails on the unmodified base); excluding it, global coverage is
  96.74% lines / 92.38% branches, with 7 pre-existing per-module
  violations in untouched modules (`codex-transport.ts`, `codex.ts`,
  `workspace/reconciliation.ts`). A live Windows two-worker F5/F6
  demonstration with real LiteLLM workers remains unperformed — the
  recorded demonstration stays the deterministic in-memory one.

## Remediation (attempt 6, review bbbe7a5d-8a72-4f5d-b420-4c84f42c53f7)

- Apply operation ledger (v54 `integration_apply_operations`): the
  apply intent and an in-progress operation are reserved in phase 1;
  a duplicate key returns the prior aggregate only when the operation
  is applied, and is refused while in-progress, blocked or uncertain
  (only the phase-1 owner performs effects). Preimage mismatch bumps
  an evidence epoch (`integration_aggregates.evidence_epoch` +
  `epoch` on checks/reviews), so prior verification/review cannot
  support re-acceptance — fresh evidence is required.
- Checkpoint completion markers (v54): `complete`, `required_json`,
  `base_digest`, `consumed_json`. Freeze refuses incomplete (prefix
  or conflict-blocked) checkpoints, base mismatches, contribution
  sets diverging from the required set, and any session with an
  in-flight apply operation.
- Predecessor-tree merges: when a candidate's `baseCheckpoint` is not
  the integration parent, the merge base is the recorded predecessor
  checkpoint tree; `enforcePredecessor` refuses unknown checkpoints.
  Freeze binds only the consumed resolution IDs in application order.
- Session-wide safety: an uncertain apply path blocks every aggregate
  in the session (not just its own), and freeze is serialized with
  in-flight apply operations.
- Historical attempt-4 folded v52 is accepted via v52
  `predecessorSql` and upgraded cleanly by v53's conditional
  `ADD COLUMN` (procedural `up()`); v54 adds its columns/tables on
  top. Pinned schema inventories bumped 53 → 54.
- Remaining open: the live Windows two-worker F5/F6 demonstration
  with real LiteLLM workers, and binding apply to the real F6 guarded
  file-operation path with persisted M0 project ownership (the hold
  remains caller-supplied via `acquireHold`).

Developer evidence (attempt 6): 78 integration tests PASS; 226 related
tests PASS; `store.ts` 99.39% lines / 90.21% branches / 100%
functions; server tsc clean. Full run excluding f6-4: global coverage
96.75% lines / 92.37% branches with 7 pre-existing per-module
violations in untouched modules (codex-transport.ts, codex.ts,
workspace/reconciliation.ts). f6-4: 1 failed / 77 passed identically
on the clean base (6075c6c) and the corrected head.

## Remediation (attempt 7, review 6faf143d-2edb-4a3e-b2b6-da520120ebf6)

- Verified rollback / fault before mutation now persists a terminal
  `rolled-back` operation state; a new `reconcileInterruptedApplies`
  startup reconciler classifies in-progress operations against
  observed bytes (all preimages -> rolled-back, all postimages ->
  applied, otherwise uncertain) and apply refuses while any other
  operation is still in flight. Freeze refuses while any operation is
  in-progress or uncertain, across sessions.
- Persisted project ownership: `applyAggregate` with `projectId`
  verifies the registered project's canonical root against the fs
  identity. Routing mutations through F6 `applyOperation` (content-
  store-backed operation paths) remains a tracked follow-up.
- Evidence binding (v55): verification requires an `executionId` and
  review requires a `reviewId`, both stored with the epoch/digest;
  acceptance rejects shared execution/review ids and adverse
  current-epoch evidence unless an explicit override decision is
  recorded in `integration_overrides`.
- Checkpoints are immutable (insert-only plus a same-composition
  marker refinement) and complete only when every candidate
  registered for the team was consumed; subset compositions are
  prefixes and cannot freeze.
- Conflicts persist the candidate's actual predecessor base and
  `candidate_id`; resolution binding is checked against the
  candidate's predecessor tree and running current.
- The exact prior v53 SQL (commit 6075c6c) is registered as a v53
  predecessor, so databases with its recorded checksum upgrade;
  covered by a test inserting a real `schema_migrations` row.
- `mergeFile` returns a tagged `MergeResult`; literal `conflict`
  file content no longer collides with the conflict sentinel.
- Base vs head coverage (identical conditions, f6-4 excluded): base
  a615555 global 96.75% lines / 92.37% branches, head global
  96.77% lines / 92.36% branches; the same 7 per-module violations
  appear on both (codex-transport.ts, codex.ts,
  workspace/reconciliation.ts). f6-4: 1 failed / 77 passed on both.
- Remaining open: the live Windows two-worker F5/F6 demonstration
  with real LiteLLM workers, and full F6 `applyOperation` routing.

Developer evidence (attempt 7): 89 integration tests PASS; 237 related
tests PASS; `store.ts` 99.72% lines / 90.25% branches / 100%
functions; server tsc clean.

## Remediation (attempt 8, review 793c43ef-7c3e-48c9-9add-10237f446495)

- Recovery ownership (v56): apply operations record workspace_root and
  attempt_no; journal rows record op_key/attempt_no. The reconciler is
  workspace-scoped (never reclassifies another project's operation
  from foreign bytes), handles blocked as well as in-progress
  operations, and terminally rolls back empty-diff interruptions.
  Phase 1 reconciles before replay decisions, retries a reconciled
  rolled-back key as a new attempt only after re-validating acceptance
  authority, and re-checks both in-progress and uncertain operations
  before reserving a writer. Freeze accepts an optional fs and
  reconciles before its in-flight check.
- Override authority: overrides store their epoch, and
  assertStillAuthorized honors a current-epoch override for the exact
  digest, so an overridden adverse result can apply; a stale epoch or
  digest does not.
- Evidence binding: verification stores an optional verified_by actor;
  recordReview rejects a reviewer identical to the verification actor.
  Execution and review ids remain stored per aggregate/digest/epoch.
- Checkpoint head: complete compositions advance a per-session head;
  freeze rejects a checkpoint that is not the current head, so a
  stale A-only revision cannot supersede a completed A+B head.
  Checkpoint trees, revision hashes, candidate digests and persisted
  files are canonicalized once (sorted), and zero-contribution passes
  create or rewrite no checkpoint rows.
- Remaining open: full F6 applyOperation routing with M0 ownership
  (projectId root verification remains), and the live Windows
  two-worker F5/F6 demonstration.

Developer evidence (attempt 8): 98 integration tests PASS; 246 related
tests PASS; store.ts 99.74% lines / 90.18% branches / 100% functions;
server tsc clean. Pinned schema inventories bumped 55 -> 56.

## Remediation (attempt 14, reviews de9786d463184dd293639ea4f9ad76ea and edde4654028c4968a3867ca6c80f5c4c)

- Ownership/lease: `integration_ownership_leases` (v61) with
  `acquireOwnershipLease` (fresh lease of another owner blocks; a
  stale lease may be taken over). Startup `recoverAtStartup`
  refuses `abandonAll` while a fresh lease of another owner is
  held, and claims operations only through generation/attempt/
  owner-token-scoped updates.
- Unknown-root fail-closed: the reconciler reads
  `canonicalRoot` only when it is a function; a throwing probe
  or a missing probe leaves the operation unclaimed, and the
  startup adapter throws (never null) for missing files, which
  the reconciler classifies as uncertain.
- Reclaiming visibility: recovery selection includes both
  `in-progress` and `reclaiming` operations, and a stale
  reconciler cannot settle a newer attempt (claim is fenced by
  `integration_recovery_state`).
- Scoped phase-2 settlement: journal and operation updates in
  `applyAggregateInner` are scoped by `op_key`, `attempt_no`,
  `generation`, `owner_token` and state; the blocked-row cleanup
  deletes only the current attempt's blocked rows.
- Durable evidence receipts: `integration_evidence_receipts`
  (v61) records dispatch/reviewer payload hashes for
  verification and review; `recordVerification`/`recordReview`
  reject mismatched receipt hashes, and
  `requireEvidenceIntents` demands a durable receipt per
  namespace when any receipt exists. Accept/apply reject
  evidence recorded after acceptance.
- Override binding: the original override hash is compared on
  every accept replay, not only when a new override is supplied.
- Plan binding: freeze materializes an active plan approval;
  `assertPlanSetCurrent` requires an active approval and a
  current-only, generation-bound candidate set (a plan revision
  above the aggregate's is rejected as stale/advanced).
- F6 routing / M0 ownership / live Windows two-worker
  demonstration remain open, as in the prior attempts.

Developer evidence (attempt 14): 194 integration tests PASS;
271 related tests PASS; store.ts 97.49% lines / 91.99%
branches / 100% functions; server tsc clean.

## Remediation (attempt 9, review a3b33b4d-c813-430b-9872-8e6cf3cd4dae)

- Fenced recovery (v57 `owner_token`): in-progress operations are
  never reclassified without abandonment proof; a new
  `recoverAtStartup(app, fs)` treats every in-progress key as
  abandoned. Blocked attempts are inspected over all pending and
  blocked journal rows of the exact attempt (op_key); a blocked
  aggregate is never marked applied.
- Same-key retry reserves only a new attempt: a rolled-back key
  retries with attempt_no + 1, revalidating status, revision and
  current-epoch evidence, without a second intent or operation row.
- Override rules: shared execution/review ids are rejected on both
  clean and adverse branches; an override must acknowledge every
  adverse `kind:status` and come from a user distinct from the
  verification and review actors.
- Required set validated at freeze against live candidate
  registrations (v57 head `required_json` + `plan_revision`).
- Remaining open: routing mutations through F6 `applyOperation`
  (content-store-backed operation paths) and the live Windows
  two-worker F5/F6 demonstration with real LiteLLM workers.

Developer evidence (attempt 9): 105 integration tests PASS; 253
related tests PASS; `store.ts` 99.28% lines / 90.25% branches / 100%
functions; server tsc clean. Base vs head coverage (f6-4 excluded):
base 64f54a9 global 96.78% lines / 92.35% branches, head global
96.77% lines / 92.34% branches; the same 7 pre-existing per-module
violations appear on both (codex-transport.ts, codex.ts,
workspace/reconciliation.ts).

## Remediation (attempt 10, review cd7ac3bd-6073-42b5-b5e9-ca21dfeae9ef)

- Fencing: apply operations now carry a fresh random `owner_token`
  (never the idempotency key). `reconcileInterruptedApplies` accepts
  abandonment by key or owner token; `recoverAtStartup` requires
  explicit proof (`abandonAll`, or specific keys/tokens) and is now
  wired into server startup in `src/server/index.ts` for the owned
  database (fresh-process abandonment). Blocked-branch journal
  updates are scoped to the exact attempt via `op_key`.
- Evidence actors: `recordVerification` requires a `verified_by`
  identity; the reviewer/verification independence check is enforced
  at record time.
- Overrides: adverse evidence now includes review outcome and
  findings (`review:<outcome>`, `review:findings:<n>`), so a passed
  check with a rejected review cannot be overridden by unrelated
  acknowledgement text.
- Freeze derives the team from the checkpoint's own candidates and
  validates the required set against live registrations regardless
  of any caller-supplied `teamId`.
- Remaining open: routing mutations through F6 `applyOperation`
  (content-store-backed operation paths) and the live Windows
  two-worker F5/F6 demonstration with real LiteLLM workers.

Developer evidence (attempt 10): 109 integration tests PASS; 257
related tests PASS; `store.ts` 99.3% lines / 90.24% branches / 100%
functions; server tsc clean. Base vs head coverage (f6-4 excluded):
base 1037a02 global 96.77% lines / 92.34% branches, head global
96.75% lines / 92.34% branches; the same 7 pre-existing per-module
violations appear on both (codex-transport.ts, codex.ts,
workspace/reconciliation.ts).

## Remediation (attempt 11, review 32614bfd-7fca-43e6-b091-4f1ee24b06a2)

- Per-attempt fencing: recovery claims an in-progress operation only
  via an explicit abandoned key or owner token, and every recovery
  write is guarded by `owner_token IS ? AND attempt_no = ?`. Same-key
  retries rotate the owner token and journal rows are scoped to the
  exact attempt. A throwing `fs.read` now classifies a path as
  uncertain instead of being coerced to null.
- Startup recovery is wired per registered project root in
  `src/server/index.ts`: paths are resolved inside the root with
  `path.resolve` and reads throw (never null) on failure, so a
  null/legacy root fails closed.
- Evidence independence is bidirectional and epoch/digest-bound:
  recording a verification by the current-epoch reviewer's identity
  is refused, and a review is checked against every current-epoch
  verifier.
- Override acknowledgements bind review-finding content via a hash
  token and the exact acknowledgement set is persisted in
  `integration_overrides.acknowledged_json` (v58).
- The frozen aggregate binds `plan_revision` and the sorted required
  set (v58); acceptance and apply refuse when the live team
  registrations diverge or the plan generation has advanced.
- Remaining open: routing mutations through F6 `applyOperation`
  (content-store-backed operation paths) and the live Windows
  two-worker F5/F6 demonstration with real LiteLLM workers.

Developer evidence (attempt 11): 115 integration tests PASS; 263
related tests PASS; `store.ts` 100% lines / 90.05% branches / 100%
functions; server tsc clean. Base vs head coverage (f6-4 excluded):
base 4e9bb3b global 96.75% lines / 92.34% branches, head global
96.76% lines / 92.3% branches; the same 7 pre-existing per-module
violations appear on both (codex-transport.ts, codex.ts,
workspace/reconciliation.ts).

Remediation (attempt 12) — review bc78c8e6-5731-4891-8f09-5bbc811162fe

- Recovery claims are generation-keyed (v59): `integration_apply_operations`
  and `integration_apply_journal` carry a `generation`; the claim uses an
  atomic `state = 'reclaiming'` UPDATE guarded by `owner_token IS ? AND
attempt_no = ? AND generation = ? AND state = ?` with a `changes === 1`
  check, and every recovery write is generation-scoped. Retry rotates
  both token and generation. Operations with a NULL `workspace_root` are
  never probed; a throwing `fs.read` is classified uncertain.
- Evidence is intent-backed (v59): `recordVerification`/`recordReview`
  require an `intentKey` and write an `integration_evidence_intents`
  row in the same transaction; acceptance and apply refuse evidence
  without an intent row for the current digest and epoch.
- Override acknowledgements bind failed/skipped checks by
  `kind:status:<hash of {kind, status, detail, execution_id}>`; the
  override actor is excluded against every current-epoch verifier and
  reviewer, and the accept intent binds the override hash
  (`integration_intents.override_hash`, v59).
- Plan approvals are persisted (v59): `approveTeamPlan` /
  `revokeTeamPlan` record `integration_plan_approvals`; acceptance and
  apply refuse a revoked plan revision. Legacy aggregates with a NULL
  plan binding remain accepted on the legacy path.
- Remaining open: F6/M0 binding through content-store-backed operation
  paths, legacy NULL-plan aggregate reconstruction, and the live
  Windows two-worker F5/F6 demonstration with real LiteLLM workers.

Developer evidence (attempt 12): 128 integration tests PASS; related
suites PASS (database-init, team, f6-6, retention-inventory); `store.ts`
95.82% lines / 90.5% branches / 100% functions; server tsc clean.

## Remediation (attempt 13, review 3b593b7fd1a84831a4820aeae8ebae12)

- Epoch-pinned evidence (v60): `integration_evidence_epoch` is the
  authoritative epoch ledger (seeded at 0, advanced only via
  `bumpEvidenceEpoch`); `recordVerification`/`recordReview` pin every
  row into `integration_verification_epochs`/`integration_review_epochs`
  and the epoch-keyed `integration_evidence_intent_epoch` ledger in the
  same transaction. Acceptance and apply refuse digest-current rows
  that lack an epoch pin, so directly inserted evidence cannot
  authorize anything. `applyAggregateInner` captures the expected
  evidence epoch before phase 1 and `assertStillAuthorized` rejects if
  it advanced.
- Recovery state machine (v60): claims write `integration_recovery_state`
  (`reclaiming`, generation/attempt/token) inside the claim
  transaction; journal settlement is fenced on that row still being
  `reclaiming` for the same generation and attempt, and settle writes
  move the row atomically with the same guards.
- Per-project startup recovery: `recoverProjectsAtStartup` runs the
  per-registered-root loop for the owned database and, when
  `recoverSharedDb: true`, for a caller-supplied `db` (opt-in only, so
  the default owner-process contract is unchanged).

Developer evidence (attempt 13): 131 integration tests PASS (incl. 3
new epoch-pinning tests); related suites PASS; server tsc clean.

## Attempt-15 remediation (attempt-15)

Addresses review 3ab94595 (7 findings) at HEAD 8157cbf:

1. **Lease heartbeat renewal** — `renewOwnershipLease` (fenced: owner-only, unreleased leases) + 20s unref'd interval in `createServer` for the owned database. Tests: owner refresh, non-owner and released refusal, identity required.
2. **Receipts required** — `recordVerification`/`recordReview` now require a durable dispatch receipt (`dispatchId` + payload hash); acceptance demands receipts for every current-epoch evidence row unconditionally. Test fixtures migrated to computed `vReceipt`/`rReceipt` helpers.
3. **No freeze-manufactured approval** — `freezeAggregate` requires an independently created, active plan approval and throws otherwise; no approval row is inserted at freeze time.
4. **Claim exclusivity** — recovery claims are fenced by a per-claim `claim_token` (v62 migration); a fresh reclaiming claim blocks a second reconciler until its heartbeat is stale (>60s).
5. **ENOENT distinction** — reconciler maps `ENOENT` reads to known absence (null) and other error codes to uncertain.
6. **F6 routing** — open. `IntegrationFs` still resolves roots from caller-supplied paths; project-id-to-root binding is enforced only where `projectId` is supplied. Needs the F6 project registry wiring.
7. **Live Windows two-worker demonstration** — open. The demonstration remains scripted (`m1-5-two-worker-demo.test.ts`); a live two-process Windows run has not been recorded.

Integration tests: 202 passing; `src/server/integration/store.ts` 97.77% lines / 92.46% branches. `tsc --noEmit` (excluding pre-existing `tests/ui` errors): 12 errors, down from 18 at the attempt-14 baseline.

## Attempt-16 remediation (attempt-16)

Addresses review cbeae4ca (8 findings) at HEAD 9c3eb1d:

1. **Claim CAS** — recovery claim is now a state-qualified compare-and-swap over explicitly recoverable states (`in-progress`, `blocked`, `reclaiming`); a terminal transition between scan and claim makes the UPDATE a no-op. Test: terminal `applied` operation is never reclaimed.
2. **Staleness format** — recovery-state heartbeat is written and compared in SQLite `datetime('now')` format on both sides, so the 60s staleness test is a valid comparison. Test: a reclaiming claim 120s old becomes reclaimable.
3. **Receipt provenance** — evidence receipts are validated against durable F5 dispatch records (`integration_dispatch_receipts`, v63), scoped by dispatch/namespace/key/digest; recording without a registered record, or with a mismatched actor/digest/epoch, throws.
4. **Approval generation binding** — freeze captures `approval_generation` (v63) on the aggregate; acceptance refuses when the live generation has advanced (re-approval after revoke).
5. **Renewal failure fencing** — the lease timer now acts on a failed renewal: it logs and closes the server instead of continuing as a zombie writer.
6. **Project ownership** — `applyAggregate` now requires a registered `projectId` and validates it against the persisted `projects` root. F6 `applyOperation` routing of the mutations themselves remains open.
7. **Live Windows two-worker demonstration** — still open; requires real LiteLLM workers and a recorded two-process run, not available in this environment.
8. **Coverage gate** — integration store: 97.57% lines / 92.2% branches; production `tsc --noEmit` clean (0 errors in `src/`). The full first-party coverage gate remains unmet (integration-scoped only).

Integration + team + retention tests: 266 passing.

## Attempt-17 (review 5ab6cfa2 remediation)

- Finding 0: v64 normalizes legacy ISO-8601 recovery timestamps to SQLite datetime format (attempt17 test pins the conversion).
- Finding 4: bound aggregates with NULL approval_generation now fail closed at acceptance.
- Finding 5: renewal catch distinguishes orderly shutdown (leaseClosing flag) from live renewal errors, which now close the server.
- Finding 1 (partial): `recordEvidenceFromDispatch` is the production ingestion entry point; evidence can only be recorded through a dispatch registered with a durable F5 record. The external F5 dispatcher remains the only writer of dispatch records.
- Finding 2 (partial): `createAggregateF6Plan`/`applyAggregateViaF6` (src/server/integration/f6-bridge.ts) route accepted aggregates through F6 applyOperation with content-store staging and live before_identity records; attempt17-f6 test applies through a real temp workspace. The IntegrationFs applyAggregate path remains for non-F6 callers.
- Finding 3: recorded Windows two-worker demonstration — tests/unit/integration/m1-5-two-worker-demo.test.ts passes (1 test) on Windows; workers are simulated in-process, not live LiteLLM dispatch.
- Finding 6: integration-scoped coverage 97.08% lines / 91.58% branches; full first-party gate remains unmet and is carried forward.

## Attempt-18 remediation (review 2711588fb0804b46bcaa04e94960f88b)

- Project binding: v65 `project_id` on `integration_aggregates`; `freezeAggregate`
  validates a supplied `projectId`; the F6 bridge refuses a requested project
  different from the aggregate's persisted binding.
- F6 intent/authorization: `createAggregateF6Plan` revalidates M1-5 authority
  via `assertStillAuthorized` and creates operations through
  `recordOperationIntent` (run/project validation, UNIQUE run+digest).
- Deletions: postimage null/absent paths are planned as F6 `delete` operations
  with live before-identities; mixed and create plans covered by tests.
- Receipt provenance: `mintDispatchReceipt` computes payload hashes server-side;
  `recordEvidenceFromDispatch` is the production ingestion entry point.
- Open: dispatch identity remains caller-asserted at mint time (no F5
  dispatcher lifecycle writer yet); live Windows two-worker acceptance not
  performed; legacy `IntegrationFs` `applyAggregate` still callable for
  non-F6 tests (deprecated for production); full first-party coverage gate
  unmet (integration scope only).

## Attempt-19 remediation (review 2711588fb0804b46bcaa04e94960f88b, findings 1-3)

- Project binding mandatory: `freezeAggregate` requires a `projectId` and
  validates it against the `projects` table; the F6 bridge refuses planning
  for an aggregate with no bound project or a mismatched requested project.
- F6 completion: `applyAggregateViaF6` transitions the aggregate to
  `applied` only when the F6 operation completes; durable three-way
  preflight evidence (approved preimage, live before-identity, staged
  postimage) is persisted on the operation via `recordOperationIntent`
  with `decisionId` set to the aggregate id.
- Identity safety: live before-identity recording treats only proven
  ENOENT absence as `absent`; other I/O errors refuse planning.
- Verification: 335 related tests passing; integration coverage 97.17%
  lines / 91.49% branches; tsc clean in src/.
- Still open: dispatch identity remains caller-asserted at mint time (no
  F5 dispatcher lifecycle writer); live Windows two-worker acceptance
  (real LiteLLM dispatch) not performed; legacy `IntegrationFs`
  `applyAggregate` still callable (deprecated for production); full
  first-party coverage gate unmet (integration scope only).

## Attempt-20 remediation (review 74815d8ec1e2466298ea695e7736da4a)

- Preflight enforcement: `createAggregateF6Plan` verifies the live file
  against the approved preimage (SHA-256 digest) at plan time and refuses
  on absent/digest mismatch.
- Decision foreign key: the bridge inserts a real `run_decisions` row
  (kind `integration_aggregate_acceptance`) and uses its id as the
  operation `decisionId`.
- F5 lifecycle provenance: v66 `integration_dispatch_lifecycle`;
  `registerDispatchLifecycle` records dispatched actors; `mintDispatchReceipt`
  now requires a lifecycle record for the same dispatch and actor.
- Crash recovery: `reconcileF6AppliedAggregates` flips aggregates still
  `accepted` when their F6 operation already completed; invoked at the
  start of `applyAggregateViaF6`.
- Legacy `applyAggregate` (IntegrationFs) marked `@deprecated` for
  production use.
- Verification: 335 related tests passing; integration coverage 97.17%
  lines / 91.49% branches; tsc clean in src/.
- Still open: live Windows two-worker acceptance (real LiteLLM dispatch)
  not performed; full first-party coverage gate unmet (integration
  scope only).

## Attempt-21 remediation (review 44a5830a)

- Authenticated acceptance decision: v67 `decision_id` on
  `integration_aggregates`; `acceptAggregate` requires `acceptedBy` and
  creates a real `run_decisions` row (kind
  `integration_aggregate_acceptance`) in the acceptance transaction when
  a `runId` is supplied. The F6 bridge binds to `agg.decisionId` and
  refuses aggregates without one.
- Paths through the F6 API: `createAggregateF6Plan` now registers
  operation paths via `recordOperationPaths` (identity objects, content
  reference fences) instead of a direct INSERT.
- Proactive crash reconciliation: `reconcileF6AppliedAggregates` is
  called at server startup (owned-db path in src/server/index.ts).
- Verification: 340 related tests passing; integration coverage 96.84%
  lines / 90.93% branches (f6-bridge 91.42% / 78%); tsc clean in src/.
- Still open: no production caller routes through `applyAggregateViaF6`
  (no API route yet); F5 dispatch lifecycle remains caller-asserted
  (no dispatch creation/completion writer); live Windows two-worker
  acceptance unperformed; full first-party coverage gate unmet
  (integration scope only).

## Attempt-21 remediation (review a395fc4594cf48f786231db1e8c73f20)

- Production route: `src/server/routes/integration.ts` exposes
  session-guarded, CSRF-gated POST /api/v1/integration/:id/accept and
  /apply; the accepting actor comes from the verified session, and
  apply goes through applyAggregateViaF6 (backend fails closed via
  getApplyBackend until ADR 0014 proof).
- Apply-time revalidation: applyAggregateViaF6 re-checks aggregate
  status, assertStillAuthorized, the acceptance decision row, and every
  planned path's live before-identity immediately before mutation.
- Reconciler verification: reconcileF6AppliedAggregates now
  cross-checks operation proposal_digest, decision_id and project_id
  against the aggregate before flipping accepted -> applied.
- Dispatch issuance: v68 integration_dispatch_issue; issueDispatch is
  the server-generated issuance entry point; mintDispatchReceipt
  requires an issued dispatch with a matching actor.
- Legacy gate: applyAggregate refuses unless legacyOnly: true.
- Verification: 346 related tests passing; integration coverage
  96.08% lines / 89.75% branches (one uncovered branch is the
  non-ENOENT throw in liveBeforeIdentity, needing fault injection);
  tsc clean in src/. Still open: live Windows two-worker acceptance
  with real LiteLLM dispatch; full first-party coverage gate.

## Attempt 25 — ADR 0014 production gate remediation (review 65872fc9)

- Restored fail-closed production backend: `getApplyBackend()` returns
  `null` again, so the engine and `src/server/routes/integration.ts`
  refuse to mutate until the ADR 0014 §3 identity-bound primitive
  proof obligation (1)-(3) is met on this Node runtime.
  `SafeApplyBackend` remains available only as an explicitly injected
  demonstration primitive (tests / future proven backend), with
  dev/ino/nlink/mode identity binding from attempt-24.
- Verification: 367 related tests passing.
