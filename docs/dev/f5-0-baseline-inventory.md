# F5-0 baseline inventory and contract decisions

Status: F5-0 deliverable (baseline inventory + contract decisions). This is an
inventory and decision record, NOT evidence that any F5 behavior is implemented.
F5 completion still requires F5-1 through F5-7 with their independent reviews
(see the [F5 development plan](../first-deliverable-pack/f5-development-plan.md)).

- Date: 2026-12-11
- Implementation base: `origin/develop` at `16cd23683a1657dc3f970ab3e152c2dd40d38029`
  (squash merge of PR #14 "Feat/f4 workspace execution"; single parent `1c96953`).
- Approved plan: `docs/first-deliverable-pack/f5-development-plan.md` at approved
  commit `d5289f8`; contents verified identical between `d5289f8` and
  `origin/develop` (`git show` comparison; `d5289f8` is an ancestor of
  `origin/develop`).
- Merged F4 revision inventoried below: `16cd236` (content of
  `feat/f4-workspace-execution` at `0ddbd6d` plus the F5/F6 planning docs).
- Verification gates at this base: typecheck + lint + full vitest suite + build
  re-run in the F5 worktree for this task (results recorded in the task/MR
  record; the F4 gate history is in
  [f4-workspace-evidence.md](../f4-workspace-evidence.md)).

## 1. Prerequisite verification (per the F5 plan)

| Check                                                                                    | Result                                                                                              |
| ---------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `git fetch origin` completed                                                             | yes                                                                                                 |
| `d5289f8` is an ancestor of `origin/develop`                                             | yes (`git merge-base --is-ancestor` passed)                                                         |
| Plan file exists at `d5289f8`                                                            | yes (`git show d5289f8:docs/first-deliverable-pack/f5-development-plan.md`)                         |
| Plan file identical at `d5289f8` and `origin/develop`                                    | yes (diff empty)                                                                                    |
| F4 merged into the implementation base                                                   | yes — `16cd236` is PR #14's merge; the F4 runs/proposals/worker code is present on `origin/develop` |
| F4 handoff gate: the caller-supplied review endpoint still exists unchanged on merged F4 | yes — verified on merged code, not assumed (see section 4)                                          |

F4 completion and review are a prerequisite to claiming its evidence; the F4
evidence record and its independent-review disposition are in
[f4-workspace-evidence.md](../f4-workspace-evidence.md) and backlog P4. This
document inventories the MERGED code, per the plan's "F4 handoff and safety
gate" section.

## 2. Merged F4 interface inventory

### 2.1 HTTP surface (session-authenticated, CSRF-gated mutations)

Runs/proposals routes (`src/server/routes/runs.ts`):

| Route                                                | Purpose                                                                                           | F5 relevance                                                                                |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `POST /api/v1/runs`                                  | create run for a card                                                                             | -                                                                                           |
| `GET /api/v1/runs?cardId=`                           | runs of a card (retry history)                                                                    | -                                                                                           |
| `GET /api/v1/runs/:id`                               | run detail: plan revisions, questions, decisions, failure reason, pendingCommand/pendingExecution | F5-1/F5-2 add review-verification + cycle state display                                     |
| `GET /api/v1/runs/:id/events?after=&limit=`          | per-run event stream (cursor)                                                                     | F5-4 consumes; new event types must be readable here                                        |
| `GET /api/v1/runs/:id/proposals`                     | run's proposals (read side)                                                                       | F5-1 binds reviews to these                                                                 |
| `GET /api/v1/runs/:id/proposals/:proposalId`         | proposal + operations + reviews + checks (ownership-checked: another run's proposal 404s)         | F5-1/F5-2/F5-4 read side                                                                    |
| `POST /api/v1/runs/:id/plan`                         | planner flow (async, claim-then-apply)                                                            | local-only policy gate precedent                                                            |
| `POST /api/v1/runs/:id/decisions`                    | plan/command/acceptance/question decisions                                                        | F5-2 revision-bound decisions; see gap G4 (acceptance digest not enforced)                  |
| `POST /api/v1/runs/:id/questions`, `.../answer`      | blocking questions                                                                                | -                                                                                           |
| `POST /api/v1/runs/:id/cancel`, `.../resume`         | cancellation / resume to recorded resume state                                                    | F5-3 cancellation boundary                                                                  |
| `POST /api/v1/runs/:id/commands/:commandId/approval` | command-request trigger (async)                                                                   | -                                                                                           |
| `POST /api/v1/runs/:id/worker/commands/approval`     | worker loop command step (async)                                                                  | caller-triggerable advancement (section 4)                                                  |
| `POST /api/v1/runs/:id/worker/proposal`              | worker proposal step: assemble proposal, executing -> reviewing (sync)                            | caller-triggerable advancement (section 4)                                                  |
| `POST /api/v1/runs/:id/review`                       | worker loop review step: record review + advance run (sync)                                       | THE unverified review path (section 4)                                                      |
| `POST /api/v1/runs/:id/acceptance`                   | analysis-only acceptance, digest-bound (sync)                                                     | acceptance gate F5-1 must condition on a verified APPROVED review (outcome-aware; ADR 0007) |
| `POST /api/v1/runs/:id/commands/:commandId/execute`  | post-grant execution (async; contained mode fail-closed)                                          | -                                                                                           |

Guards in force on every route (reused by F5): `requireSession` (401),
double-submit CSRF (403), mandatory `idempotency-key` header on mutations,
expected-version checks (typed 409 on stale), actor = session username recorded
on events/decisions.

### 2.2 Durable state (schema migrations v1-v14)

`src/server/db/migrations-baseline.ts` is the single registry (`allMigrations`);
new milestones append, never edit an applied version (checksum-enforced).

| v   | Tables / changes                                                                                                                   |
| --- | ---------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `app_meta` (baseline + schema_version marker)                                                                                      |
| 2   | `accounts`, `credentials`, `sessions` (F1)                                                                                         |
| 3   | `projects` (F2 workspace registration)                                                                                             |
| 4   | `cards`, `attempts`, `events`, `idempotency_keys` (F2 board state)                                                                 |
| 5   | `provider_settings` singleton (F3)                                                                                                 |
| 6   | `runs` (state + state_version + resume_state/resume_reason), `plan_revisions` (frozen flag), `run_questions`, `run_decisions` (F3) |
| 7   | `reservations`, `verification_resources`, `operations`, `operation_paths` (F4 workspace)                                           |
| 8   | `proposals`, `proposal_operations`, `proposal_checks`, `reviews` (F4.5)                                                            |
| 9   | `reservations.owner_pid` (F4)                                                                                                      |
| 10  | `command_grant_claims` (F4 single-use grants)                                                                                      |
| 11  | `run_decisions.command_id` (F4 grant binding)                                                                                      |
| 12  | `command_approvals` (F4.6a)                                                                                                        |
| 13  | `command_approvals.target_plan_revision` (F4 review #4)                                                                            |
| 14  | `command_approvals.granted_decision_id` (F4 Codex P2)                                                                              |

Next free version: **15** (F5 migrations append here).

Key record shapes (`src/server/proposals/store.ts`):

- `proposals`: UUID id, run_id, project_id, plan_revision_id, status
  (`proposed|under_review|changes_requested|accepted|rejected|superseded`),
  `base_digest`, `proposal_digest`, snapshot_operation_id, analysis_result,
  `cycle_count`. ID, operation list and digests are immutable after assembly;
  only status and cycle_count move.
- `proposal_digest` = `reviewBindingDigest` (store.ts): sha256 over canonical
  JSON `{runId, planRevisionId, ordered [{relPath, proposedIdentity}],
analysisResult}` — covers the run + plan revision + file identities + the
  canonical analysis result (F4 review #11).
- `proposal_checks`: check_kind, operation_id (link to the recorded execution),
  observed_status/detail, `source` (default `recorded_execution`). A
  `recorded_execution` check REQUIRES a completed operation belonging to the
  proposal's run (F4 review #10). Reviewers reference check IDs; they never
  author check results.
- `reviews`: proposal_id, proposal_digest (bound at record time to the
  proposal's CURRENT digest), reviewer_model, reviewer_invocation_id
  (OPTIONAL, caller-supplied free text), outcome
  (`approved|changes_requested|rejected`), findings JSON
  (`severity`+`message`, optional `evidenceRef`), observed_check_ids JSON
  (membership enforced), limitations, suggested_corrections.
  **No invocation verification, no independence check** (gap G1).

### 2.3 Identity, digest and cycle machinery

- Proposal identity: UUID; assembly consumes only the run's UNCONSUMED intent
  file operations of the proposal's frozen plan revision
  (`file_create|file_edit|file_delete|file_move`); a fix cycle assembles a NEW
  proposal from NEW intents (operation paths are never re-consumed).
- Empty patch REQUIRES an analysis result (analysis-only proposals).
- `REVIEW_CYCLE_LIMIT = 4` (store.ts): RUN-level budget = SUM of per-proposal
  `cycle_count`; `transitionProposal` refuses `changes_requested` at the cap
  (typed 409), and `recordRunReview` pre-checks the same budget inside one
  transaction so the request AFTER the cap PAUSES the run instead. The
  ordinary(2)/extended(2) split and the flow-issue distinction are NOT
  implemented yet (gap G5; configuration decision in
  [ADR 0008](../decisions/0008-review-cycle-and-outage-configuration.md)).
- Command approvals are revision-scoped (`target_plan_revision`, v13) and a
  grant decision links via `granted_decision_id` (v14).
- Run lifecycle: data-driven transition table
  (`src/server/runs/lifecycle.ts`), 16 states; terminal =
  `accepted|failed|cancelled|rejected`; blocker states record resume state +
  reason; `paused` resolves dynamically to the recorded resume state.

### 2.4 Events, idempotency, cancellation

- `events` table: `seq` (autoincrement PK), `event_id` (UUID, unique), `type`,
  `version`, `occurred_at`, `actor`, `causation_id`, `payload`.
  `EVENT_TYPES` registry (`src/server/board/events.ts`) has 13 types, all
  version 1: project.registered, card.created/updated, attempt.started/
  finished, run.created, run.transitioned, plan.revision-submitted,
  plan.revision-frozen, question.asked/answered, decision.recorded.
  **No proposal/review/check/acceptance/invocation events exist yet** (gap G6)
  — F4 state changes are only observable through `run.transitioned` payloads.
- Idempotency ledger (`src/server/board/idempotency.ts`): `idempotency_keys`
  (key PK, intent_hash, resource_type, result, created_at); `runIdempotent`
  (synchronous) and `runIdempotentAsync` (claim-then-apply for provider calls /
  process launches outside the writer transaction; `STALE_CLAIM_MS = 120_000`).
  Duplicate key + identical intent returns the original result; conflicting
  reuse is a typed 409.
- Cancellation: `POST /runs/:id/cancel` -> lifecycle `cancelled` from every
  non-terminal state (including paused). No reviewer-invocation cancellation
  exists (F5-3 owns it).

### 2.5 Provider roles, routing and policy gates

- `PROVIDER_ROLES = ['coordinator', 'worker', 'reviewer']`
  (`src/server/provider/settings.ts`) — the reviewer role ALREADY exists in
  settings: per-role model overrides (`role_overrides_json`) and an ORDERED
  `reviewer_alternatives_json` list ("permitted reviewer alternatives at that
  endpoint"), both validated against configured aliases.
- `resolveModelRouteForRole`: role override ?? default model; routes carry
  `classification` (local/cloud, operator-declared) and `operatorConfirmedLocal`.
- `evaluateLocalOnlyRoute(settings, role)`: allows only a route that is
  classified `local` AND operator-confirmed local; returns
  `{allowed, alias, classification, reason}`. `callRole`
  (`src/server/provider/client.ts`) enforces this per role call, with
  `PROVIDER_CALL_TIMEOUT_MS = 30_000`, `MAX_ROLE_CALL_BODY_BYTES = 256 KiB`,
  `MAX_ROLE_CALL_RESPONSE_BYTES = 4 MiB`.
- Usage: `src/server/provider/usage.ts` records usage with status
  `recorded|missing|invalid` (F5-4 consumes; missing/invalid must render as
  unknown, never zero).
- Fake provider: `startLitellmFake` (`src/server/provider/fake.ts`) binds
  loopback only, port 0, records requests, supports usage modes
  `reported|missing|invalid-cost|invalid-currency`.

### 2.6 Workspace and log protection (F4 surface relevant to F5-6)

- Path guard + snapshot capture/materialization (`src/server/workspace/`):
  baseline capture, private worktree/copy materialization, operation + path
  records; run workspaces default to a re-materializable temp directory
  (`RunRoutesOptions.workspaceRoot`).
- Command gate (`src/server/commands/gate.ts`): fresh exact-payload grant,
  single-use claim, containment fail-closed without a verified adapter
  (production default this milestone), durable operations.
- `src/server/workspace/exclusions.ts` exists for Git-local exclusion handling
  (verify-and-extend for the F5-6 progress log; tracked ignore files must not
  be modified).

### 2.7 Client surface

`src/client/`: `RunsPanel.tsx`, `CommandApprovals.tsx`, `PendingExecution.tsx`,
`runs-api.ts`, `board-api.ts`, `board-polling.ts` (React 19, jsdom-tested).
F5 UI seams: review-verification display, acceptance confirmation with
findings/failed/skipped checks, cycle-cap pause options, metrics dashboard
(F5-4), retention settings (F5-5), progress-log disclosure (F5-6). The client
never calls the worker endpoints (F4 disposition); F5 keeps that property —
worker/invocation endpoints stay service/operator-driven.

### 2.8 Test inventory (merged base)

- `tests/unit/` (~30 files): store/contract units incl. provider client,
  capabilities, CSRF, rate limit, client components (jsdom).
- `tests/integration/` (~39 files): route + store integration incl.
  run-routes, run-idempotency, run-store, workspace-proposals,
  command-orchestration, command-routes, workspace-commands, crash-recovery,
  security, m0-01/m0-02 acceptance.
- `tests/e2e/` + `tests/e2e-dev/` (Playwright): auth, board, runs, smoke.
- `tests/fixtures/`: `harness.ts` (sandbox, synthetic content, git + non-git
  project fixtures, sanitized git env), `build-child.ts`/`child-runner.ts`
  (benign process fixtures), `migrations-concurrency.ts`.
- Time injection: injectable `now?: () => Date` closures throughout (routes,
  stores, orchestration); tests use fixed-date closures (e.g.
  `tests/integration/workspace-proposals.test.ts` DEPS) and `vi.useFakeTimers`
  in client tests. There is NO shared advancable fake-clock fixture yet
  (F5-3 needs one — section 7).
- Provider injection: `RoleCallDeps` (`fetchImpl`/`timeoutMs`/`apiKey`) on
  route options; `startLitellmFake` for endpoint-level tests.

## 3. Seam map (F5 deliverable -> existing seam)

| F5 item                 | Seam on merged F4                                                                                                                                                  | Notes                                                                                                  |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| F5-1 verified reviewer  | new `reviewer_invocations` table (v15+) + `recordReview`/`recordRunReview` + `POST /runs/:id/review` + acceptance gates (`acceptRunProposal`, acceptance decision) | service-owned dispatch via `callRole` with role `reviewer`; `reviewer_alternatives` already configured |
| F5-2 corrections/cycles | `transitionProposal` cycle budget + `recordRunReview` pause path + decisions route                                                                                 | ordinary/extended split + flow issues + pause options are new                                          |
| F5-3 outage/retry       | provider client + idempotency async variant + lifecycle pause edges                                                                                                | needs invocation persistence + fake clock                                                              |
| F5-4 metrics            | `events` table + `EVENT_TYPES` + usage recording                                                                                                                   | needs new event types + interval model                                                                 |
| F5-5 retention          | all F5 tables + existing history; no deletion surface exists                                                                                                       | new authenticated settings + scoped deletion                                                           |
| F5-6 progress log       | `workspace/exclusions.ts` + project registration                                                                                                                   | Git-local exclude; serialize per project                                                               |
| F5-7 integration        | M0-06/M0-07/M0-10 acceptance (development-plan.md lines 39/40/43)                                                                                                  | e2e extension                                                                                          |

## 4. Every path into acceptance and every caller-controlled advancement path

The F5 plan's safety gate requires closing EVERY path by which a
caller-supplied review record can authorize acceptance. Complete inventory on
merged F4 (`16cd236`), verified on merged code:

Paths INTO `awaiting_acceptance`:

1. `POST /api/v1/runs/:id/review` with `outcome: 'approved'` ->
   `recordRunReview` (orchestration.ts) -> `reviewing -> awaiting_acceptance`.
   The review body is FULLY caller-supplied: `reviewerModel` (free string),
   optional `reviewerInvocationId` (free string, never checked), `outcome`,
   `findings`, `observedCheckIds`. There is no reviewer invocation, no route
   or model verification, no independence check, and no binding of the review
   to a service-dispatched invocation. **This is the forged-review path.**

Paths OUT of `awaiting_acceptance` (the acceptance transitions):

2. `POST /api/v1/runs/:id/acceptance` -> `acceptRunProposal` ->
   `awaiting_acceptance -> accepted` (analysis-only). Digest-bound (409 on
   mismatch) and refuses proposals carrying file operations (fail closed),
   but does NOT require any review — verified or not — to exist. Combined
   with path 1, an authenticated caller forges "approved" and accepts.
3. `POST /api/v1/runs/:id/decisions` `kind=acceptance, decision=accept` ->
   `applyDecision` (planner.ts) -> `awaiting_acceptance -> applying`. The
   lifecycle edge is "acceptance bound to the proposal digest (patch
   attempt)", but the implementation does NOT validate `targetDigest` against
   the current proposal (`recordDecision` persists it unchecked; the
   acceptance branch never reads it). No review requirement either. Patch
   APPLICATION (`applying -> accepted`) is F6 and unimplemented; the state
   itself is reachable today.
4. `POST /api/v1/runs/:id/decisions` `kind=acceptance, decision=reject` ->
   `awaiting_acceptance -> executing` (new attempt). Caller-controlled;
   benign direction (does not accept).

Other caller-controlled advancement paths that feed the review chain:

5. `POST /api/v1/runs/:id/worker/proposal` -> `submitRunProposal` ->
   `executing -> reviewing` (assembles the proposal; enforces the command
   completion condition server-side). Caller-triggerable by any authenticated
   session; the F4 disposition is that the worker loop is provider/
   operator-driven and the client never calls it.
6. `POST /api/v1/runs/:id/worker/commands/approval` ->
   `requestNextCommandApproval` (advances the command walk).
7. `recordRunReview` with `outcome: 'changes_requested'` consumes the cycle
   budget and returns the run to `executing`; `outcome: 'rejected'` and
   cap-exhaustion pause with resumeState `awaiting_plan_approval`.

No other route or module calls `transitionRun` into `accepted`, `applying` or
`awaiting_acceptance` (all callers inventoried: orchestration.ts, runs.ts,
planner.ts). There are no privileged/internal (non-HTTP) acceptance paths in
the merged code.

**F5-1 closure requirement:** an unverified review record must not authorize
any acceptance transition, and a verified review authorizes acceptance only
when its outcome is `approved` (ADR 0007, outcome-aware acceptance gate): a
verified `changes_requested` review authorizes only a fix cycle or the cap
pause, and a verified `rejected` review never authorizes acceptance. Legacy
records (paths 1-3 above) must remain visibly unverified and cannot silently
become verified during migration; runs already in flight need a safe
transition (re-review or actionable pause); explicit acceptance of unresolved
findings under the cycle-cap policy is a separately authorized user decision
(digest-bound consent, only at the cap, only for a verified
`changes_requested` outcome) and does not confer verified-review provenance.

## 5. Gap list (mapped to owners)

| #   | Gap                                                                                                                                                                                                                                                                               | Owner                                                    |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| G1  | Reviews are caller-supplied and unverified: no service-owned reviewer invocation, no read-only tool enforcement at dispatch/tool boundaries, no independence from the worker                                                                                                      | F5-1                                                     |
| G2  | Acceptance transitions (analysis-only route + acceptance decision) do not require a verified review of the current digest, and do not distinguish the review OUTCOME (an unverified or non-approved review must not authorize acceptance)                                         | F5-1 (outcome-aware gate), F5-2 (consent path)           |
| G3  | `acceptRunProposal`/`recordRunReview` pick "the run's latest proposal" implicitly; reviews are bound to the digest at record time but advancement does not re-verify proposal identity at completion                                                                              | F5-1/F5-2                                                |
| G4  | Acceptance decision (`kind=acceptance`) does not enforce `targetDigest` against the current proposal digest (reason string claims digest binding; nothing checks)                                                                                                                 | F5-2 (revision-bound decisions), F6 re-verified on apply |
| G5  | Cycle budget is a flat total (4); no ordinary/extended split, no flow issue for extended loops, no pause options (bounded continuation / rejection / explicit acceptance of unresolved outcome)                                                                                   | F5-2 (config per ADR 0008)                               |
| G6  | No durable events for proposals, checks, reviews, invocations, acceptance, cycles or outages — F5-4 metrics and F5-5 retention need them                                                                                                                                          | F5-0 decision (section 6), F5-1..F5-3 emit               |
| G7  | No reviewer-invocation persistence, no retry scheduling, no fallback dispatch, no cancellation of in-flight invocations                                                                                                                                                           | F5-3                                                     |
| G8  | No metrics/flow-issues projections; usage `missing                                                                                                                                                                                        \| invalid` not yet surfaced as unknown | F5-4                                                     |
| G9  | No retention settings, no scoped deletion, no deletion preview                                                                                                                                                                                                                    | F5-5                                                     |
| G10 | No project progress log projection                                                                                                                                                                                                                                                | F5-6                                                     |
| G11 | `docs/dev/status.md` on `origin/develop` still describes F4 as in progress (stale after the merge) — coordinate with the F6 flow before updating to avoid a conflict                                                                                                              | coordination (not an F5 code gap)                        |

## 6. Contract decisions (F5-0)

### 6.1 Legacy review records, in-flight runs, migration compatibility

- **Migration policy:** append-only, new version(s) from v15; applied
  versions are never edited (checksum-enforced). Existing `reviews` rows are
  NOT modified, backfilled or deleted.
- **Legacy records remain visibly unverified:** review provenance is expressed
  by a link to a service-owned invocation (new table + NOT-NULL FK for
  verified reviews, or an explicit verification column). Rows recorded through
  the F4 worker endpoint have NO invocation link and must render as unverified
  in every surface (detail API, UI, reports). A migration must never set a
  verified marker on existing rows.
- **In-flight runs:** a run in `reviewing` or `awaiting_acceptance` whose only
  reviews are unverified cannot advance to acceptance; advancing to acceptance
  additionally requires a verified APPROVED review of the current digest (the
  outcome-aware gate, ADR 0007 — verified `changes_requested`/`rejected`
  reviews do not authorize acceptance). The safe transition for unverified
  history is re-review (a fresh verified invocation) or an actionable pause.
  Explicit acceptance of unresolved findings (cycle-cap policy) is a USER
  decision recorded as a decision + consent (only at the cap, only for a
  verified `changes_requested` outcome); it does NOT convert an unverified
  review into a verified one.
- **API compatibility:** additive only. Existing route shapes and response
  fields stay; new fields (review verification state, invocation data, cycle
  state) are added. The F4 review endpoint is constrained/replaced by the
  verified mechanism (F5-1) — its open caller-supplied form must not remain a
  live path to acceptance after F5-1.
- **Client compatibility:** the client never calls worker endpoints (F4
  disposition); F5 adds display/decision surfaces only.

### 6.2 Reviewer response contract (summary; detail in ADR 0007)

Structured, VERSIONED, bounded: schema version; outcome enum
(approved|changes_requested|rejected); findings[] with severity enum, bounded
message, bounded evidence references; observed check references (must match
recorded check IDs of the proposal); bounded limitations and suggested
corrections. Provider output is validated as UNTRUSTED (zod-style schema
validation at the dispatch boundary; unknown fields rejected; malformed output
is a provider error, NOT a finding). Observed checks (server-recorded,
linked by ID) are kept distinct from reviewer claims (reviewer text).

### 6.3 Event identities and interval boundaries (shared by review, retry, reporting, deletion)

- New event types appended to `EVENT_TYPES` (all version 1 initially), each
  with a stable dotted name and a payload schema owned by its emitting module;
  `event_id` (UUID) + `seq` remain the dedup identity; `causation_id` links
  effects to causes. Proposed initial set (F5-0 decision, emitted by the
  deliverables that own them): `proposal.assembled`, `check.recorded`,
  `review.recorded`, `review.invocation.dispatched`,
  `review.invocation.completed`, `review.invocation.failed`,
  `review.invocation.cancelled`, `review.cycle.cap_reached`,
  `flow_issue.opened`, `flow_issue.resolved`, `retention.deletion_started`,
  `retention.deletion_completed`, `progress_log.updated`.
- Interval model (F5-4 owns computation; F5-0 fixes boundaries): a phase
  interval is `{phase: planning|execution|review|apply, started_at,
ended_at|null, interrupted: bool}` persisted with its run; elapsed time =
  attempt/run creation to terminal time or now; active time = sum of
  NONOVERLAPPING persisted intervals, excluding user waits, queues and outage
  backoff; an interrupted interval without an end uses last confirmed
  activity and is marked partial (never presented as complete).
- Deduplication: cycles/handoffs/retries counted from deduplicated events
  (event_id), not from row counts of invocation tables.

### 6.4 Configuration defaults

Cycle limits and reviewer-outage retry/fallback semantics are settled in
[ADR 0008](../decisions/0008-review-cycle-and-outage-configuration.md)
(ordinary=2 + extended=2 defaults; retries 5/15/30 s then fallback 60 s;
configurable; spec-proposed values, not proven measurements). The verified
reviewer contract is settled in
[ADR 0007](../decisions/0007-verified-reviewer-invocation.md).

## 7. Fixture inventory and test ownership

Existing (reusable): `tests/fixtures/harness.ts` (sandbox, git/non-git
projects, `syntheticContent`, sanitized git env), `startLitellmFake`
(loopback-only; usage modes), injected `now` closures, fixed-date DEPS,
`build-child`/`child-runner` (benign commands), migration-concurrency helper.

F5 additions (ownership):

| Fixture                                                                                                                                                                                       | Owner                             | Notes                                                                                                                                                                            |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Advancable fake clock (deterministic scheduling)                                                                                                                                              | F5-3 (shared with F5-2/F5-4)      | required for retry-window tests; today only fixed closures + `vi.useFakeTimers`                                                                                                  |
| Reviewer-role fake provider responses (valid/malformed/stale-digest)                                                                                                                          | F5-1                              | via `RoleCallDeps` injection + LitellmFake; sanitized content only                                                                                                               |
| Acceptance-gate bypass fixtures (unverified review; verified `changes_requested`/`rejected` review; stale digest; cycle-cap consent without cap / without consent / for a `rejected` outcome) | F5-1 (gate) + F5-2 (consent path) | ordinary acceptance requires a verified APPROVED review; every non-approved and bypass attempt must fail closed (typed refusal, no state change) per ADR 0007 outcome-aware gate |
| Sanitized proposal/check fixtures (no secrets, synthetic identities)                                                                                                                          | F5-1/F5-4                         | derive from `syntheticContent`; adapted upstream scenarios need provenance per [source-reference.md](../source-reference.md)                                                     |
| Invocation dispatch doubles (dispatched/completed/failed/cancelled)                                                                                                                           | F5-1/F5-3                         |                                                                                                                                                                                  |
| Cycle-cap pause-option fixtures                                                                                                                                                               | F5-2                              |                                                                                                                                                                                  |
| Metrics projection fixtures (duplicate events, partial intervals, missing usage/prices, multiple currencies)                                                                                  | F5-4                              |                                                                                                                                                                                  |
| Retention preview/deletion fixtures                                                                                                                                                           | F5-5                              |                                                                                                                                                                                  |
| Progress-log Git/non-Git fixtures                                                                                                                                                             | F5-6                              | extend harness; path/link-swap cases                                                                                                                                             |
| Playwright review/acceptance/metrics flows                                                                                                                                                    | F5-7                              | extend `tests/e2e/runs.spec.ts`                                                                                                                                                  |

Source attribution: any adapted upstream fixture or prompt keeps its license/
provenance notes (AGENTS.md; [source-reference.md](../source-reference.md)).

## 8. F6 dependencies and safe disabled states

- F6 owns patch application (`applying -> accepted`), conflict resolution and
  crash reconciliation. F5 must NOT claim an accepted patch is applied;
  analysis-only acceptance remains the only accepted outcome until F6 proves
  guarded application (the F5-7 acceptance mapping records F6-owned portions
  as open).
- Safe disabled states already present and kept: contained command execution
  fails closed without a verified adapter; file-operation proposals are
  refused at acceptance ("patch application is not implemented yet"); the
  progress log (F5-6) must disable itself on a platform where required safe
  mutation is unproven, recording the limitation.
- F5-5 must preserve unresolved operations/recovery artifacts until
  reconciliation (F6 contract); F5-4 shows only evidence actually available
  for recovery issues.

## 9. Accepted requirements vs open assumptions

Accepted (spec/backlog, binding):

- Every finished proposal receives its own read-only review; reviewer
  invocation and independence from the worker must be verified before a
  review can advance a run toward acceptance (backlog P4, explicit F5
  acceptance criterion; F4 evidence "Known limits").
- Reviewer is read-only: no write or command tool (M0-06); enforcement at
  dispatch and tool boundaries, not only in prompts.
- Correction flow within approved scope; new immutable proposal + new review
  per revision; acceptance bound to the reviewed digest (M0-03/M0-07, spec
  "Review and approval").
- Pause options at the cap: bounded continuation, rejection, or explicit
  acceptance of the unresolved outcome; confirmation shows specific
  findings, failed checks and skipped checks; explicit consent persisted.
- One default model, per-role overrides, ordered permitted reviewer
  alternatives; configurable retry window; one active invocation per role;
  cancel on user request; no default runtime/token/cost quota for local role
  invocations (spec "Review and approval").
- Metrics: elapsed vs active time, partial intervals, unknown usage/prices,
  per-currency sums, filters, flow-issues report (M0-10, spec metrics
  section).
- Retention: history by default, scoped deletion with preview, unresolved
  recovery evidence preserved (spec; F5-5 section of the plan).
- Progress log: app-managed, project-root, Git-local exclude, sanitized,
  serialized, DB authoritative (spec; F5-6 section of the plan).

Open assumptions / decisions still marked proposed (must NOT be treated as
accepted until settled by their deliverable or an ADR):

- The concrete retry/fallback numbers (5/15/30 s, 60 s) are spec-proposed
  defaults — ADR 0008 adopts them as CONFIGURATION defaults with the
  distinction recorded; empirical validation is not claimed.
- The ordinary/extended cycle split (2+2) — already the data-layer total
  (REVIEW_CYCLE_LIMIT=4); ADR 0008 settles the configuration semantics;
  the flow-issue and pause-option behavior is F5-2 implementation.
- Where retry settings persist (provider settings singleton vs per-project) —
  F5-3 decides within ADR 0008's semantics; flagged here so it is not
  silently assumed.
- Event payload schemas for the new event types — fixed at each emitting
  deliverable; F5-0 fixes only identities/boundaries (section 6.3).
- `docs/dev/status.md` staleness (G11) — coordinate with the F6 flow.

## 10. Scope statement

F5-0 delivers this inventory and the contract decisions above; it changes no
production behavior. V5 is NOT complete by virtue of this record: F5-1
through F5-7 remain, each with acceptance-derived tests (red-green),

> =90% line/branch coverage globally and per module, independent review, and
> the M0-06/M0-07/M0-10 acceptance mapping in F5-7. A missing seam is never a
> reason to mark V5 complete or to change accepted scope.
