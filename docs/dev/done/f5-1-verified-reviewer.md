> **DONE — archived 2026-12-18.** F5 was delivered and merged via PR #19 (`725c6f1`);
> every slice and the final full-head independent verdict are REVIEW_PASSED. Completed
> task record — kept in the `done/` folder per the development-log policy.

# F5-1 — Verified read-only reviewer: task record

Status: **REVIEW_PASSED — F5-1 APPROVED** for commit
`effcec2f94218fbaa808fa96899806d5b38b1d7c` (round-6 re-review, request
`7938fe1a`; reviewer QA: all six host gates + an independent byte-boundary
probe PASS; no open findings). The path there: round 6 (request `2438ae56`,
at `8a815da`) dispositioned the round-5 findings FIXED but returned one P2
BLOCKER (the response bound was not enforced DURING consumption:
`response.text()` buffered whole bodies and counted UTF-16 code units
against a BYTE cap) and one non-blocking test gap; both are addressed below
("Review round 6 — remediation"). Original implementation gates were green
at
`42339450a84e98c73517e1c021c55b5a6fc34eda` (pre-rebase).
Session continuity: [f5-session-handoff.md](f5-session-handoff.md).
Branch: `feat/f5-0-baseline-contracts` (same branch/MR as F5-0 — PR #19 carries the
accumulated F5-0 + F5-1 scope per the operator directive; see Delivery shape).
Plan: `docs/first-deliverable-pack/f5-development-plan.md` (approved commit `d5289f8`),
section F5-1. Decisions: ADR 0007 (verified reviewer invocation), ADR 0008 (review
cycle + outage configuration). Inventory: `docs/dev/done/f5-0-baseline-inventory.md`
(inventory v2 approved with conditions — reviewer JOB_DONE, request `592275ad`).

## Scope delivered (one secure deliverable — six slices, no partial acceptance path)

- **F5-1a** — Schema + provenance data layer: migration **v15**
  (`src/server/db/migrations-reviewer-invocations.ts`): `reviewer_invocations`
  (service-generated id; run/proposal/plan-revision/digest binding; route alias/model/
  classification + operator-confirmation snapshot; settings revision; probe-evidence
  snapshot; lifecycle `dispatched|completed|failed|cancelled`; typed failure code/
  reason; validated result), the **partial unique single-active index**
  (`uq_reviewer_invocation_active ON reviewer_invocations(run_id) WHERE status =
'dispatched'`), and the nullable `reviews.verified_invocation_id`. Registry append
  only — applied migrations never edited (runner checksums enforce).
- **F5-1b** — Structured versioned bounded response contract
  (`src/server/review/response.ts`): schema version literal 1; outcome enum
  (`approved|changes_requested|rejected`); bounded findings (count/message/
  evidenceRef), bounded severity ladder, bounded observedCheckIds, bounded
  limitations/corrections; strict (unknown fields rejected); control characters
  rejected in every string. Validated as **untrusted** at the dispatch boundary;
  a parse failure is an invocation failure, never a finding.
- **F5-1c** — Service-owned dispatch (`src/server/review/dispatch.ts`): explicit
  per-candidate proposal binding (id + immutable digest at claim); policy gate
  (local-only evaluated **before** any claim — F3 plan-route precedent); capability
  gate via a **fresh** probe at dispatch; read-only context (proposal identities +
  recorded checks only); JSON-mode role call with the response contract in the
  system prompt; tool-boundary enforcement is structural (no tool grant, no action
  surface in the response schema) — never inferred from the probe.
- **F5-1d** — Outcome-aware advancement gates: `acceptRunProposal` (analysis-only
  route) and the acceptance **decision** (`applyDecision kind=acceptance`) both
  require a **verified approved** review bound to the CURRENT proposal digest
  (closes F5-0 gap **G4**: the decision previously persisted `targetDigest`
  unchecked — it is now required for `accept` and enforced for both decisions when
  supplied; a stale digest is a typed 409 on every path). The old caller-supplied
  `POST /runs/:id/review` form is **replaced** (old bodies → 400; `recordRunReview`
  removed). Legacy/in-flight runs stay safe: acceptance is refused (typed 409 with
  an actionable message pointing at the existing safe transitions — acceptance
  rejection starts a new attempt; rejecting the run ends it); runs in `reviewing`
  re-dispatch through the verified path. **No new lifecycle edge was added** (the
  existing edges already provide the safe paths).
- **F5-1e** — Restart/replay safety + events: uncertain invocations are never
  assumed completed and never replayed; the cancel route is the operator recovery
  for a stuck `dispatched` invocation; a late provider response after
  cancellation/state change is recorded as not-applied and **never** revives the
  invocation or advances the run. Events (G7): `proposal.assembled` +
  `check.recorded` emitted at their actual durable creation points;
  `review.invocation.dispatched/.completed/.failed/.cancelled` + `review.recorded`
  emitted atomically with the state they describe (cancellation only for a real
  cancellation transition). Versioned bounded payloads, stable event identities,
  causation links (completed ← dispatched), replay/dedup via the existing event
  log (cursor reads, unique event ids).
- **F5-1f** — Integration tests, surface audit, this record, full battery.

## Reviewer condition dispositions (JOB_DONE request `592275ad`)

- **G1 (identity bundle)** — The claim validates run exists, proposal belongs to the
  run, plan revision + current digest match, atomically (a refusal leaves no claim);
  completion re-verifies the invocation is still dispatched and the run still
  `reviewing`; `recordVerifiedReview` re-validates the full bundle (completed
  invocation, proposal identity, CURRENT digest, run, plan revision, non-null
  result); the acceptance gate re-derives verification. Tests: missing/mismatched
  identities cannot advance at claim, completion, and acceptance
  (`review-invocations.test.ts`, `review-dispatch.test.ts`, `review-acceptance.test.ts`).
- **G2 (single active + atomicity)** — Database-level enforcement: the partial
  unique index covers **all non-terminal statuses actually used** — `dispatched`
  is the only non-terminal status in the F5-1 vocabulary; the migration documents
  the CONSTRAINT that F5-3 must extend the index if it introduces another
  non-terminal status. Failure and cancellation transitions have the same
  atomicity as completion (terminal primitives write their event in the same
  transaction; completion is coupled with the review, transitions, and the
  completed event in one finalize transaction). Races convert to typed conflicts
  (pre-check + UNIQUE-violation catch); a late response never revives a cancelled
  invocation (terminal transitions refuse non-`dispatched`; the finalize re-checks
  the active invocation). Tests: concurrent claim refusal, cancel-mid-call,
  late-completion-after-cancel, terminal-transition refusal.
- **G3 (evidence references)** — Policy defined explicitly: `observedCheckIds` are
  the VERIFIED evidence links (integers that must resolve to the proposal's
  recorded checks — membership enforced at finalize; a mismatch fails the
  invocation as `invalid_evidence`); `finding.evidenceRef` is a bounded INERT
  free-text claim (never fetched, never resolved, never interpreted; control
  characters rejected at the boundary; rendered escaped — React default, no
  innerHTML path in the client). Provider-controlled references are NEVER fetched
  by the service. Tests: wrong-run/unknown check ids, hostile markup
  (`<script>` + control chars rejected), oversized refs.
- **G4 (surface visibility)** — Audit re-run on this branch: **no client surface
  renders review records** (all `review` matches in `src/client/` are historical
  review-finding comments; `RunsPanel` displays only the run failureReason; no
  client file imports the reviews data). The additive API surface carries the
  visible unverified status: every review payload now includes `verified` +
  `verifiedInvocationId` (legacy rows: `false` + `null` — visibly unverified), and
  the run detail includes the active `reviewerInvocation` while reviewing.
  **F5-2 obligation:** any UI built on these payloads must render the unverified
  state; no blanket exemption. No F5-2 confirmation screens were built.
- **G5 (CRITICAL — capability gate)** — The **existing provider role gate is
  retained as-is**: `probe.ts:469-492` permits a role only when ITS OWN alias's
  probes show BOTH tool-calling AND structured-output `supported`, the alias is
  offered by the endpoint, and there is no resolution problem. F5-1 dispatch
  consumes this gate for role `reviewer` unchanged — no weakening, no bypass, no
  reviewer-specific gate change (the v2 inventory's functional statement that
  tool-calling is not needed for a single structured call is superseded by this
  condition). Freshness rule (auditable): the probe runs **at dispatch** (evidence
  is fresh by construction); the invocation persists the evidence snapshot
  (probedAt, endpoint, role alias, classification, per-check statuses) and the
  settings revision; unknown/unproven/unsupported evidence fails closed with a
  RECORDED denial (`capability_denied` / infrastructure checks → `provider_error`)
  and an actionable state (the run stays `reviewing`; re-dispatch allowed — F5-3
  owns retry/fallback scheduling). The JSON-mode probe is evidence only of what it
  exercises; **every response is validated independently** against the response
  contract. Policy+identity are re-checked at completion (active-invocation,
  run-state, digest invariants); the acceptance gate re-derives the full
  verification set, so settings drift mid-call cannot confer acceptance.
- **G6 (per-candidate immutable binding)** — Dispatch binds the EXPLICIT candidate
  proposal id + immutable digest at claim (replacing the old "latest proposal"
  lookup at review time); each candidate reaches its own invocation through the
  fix cycle. Stale completion is refused at EVERY acceptance path
  (`findVerifiedApprovedReview` checks the CURRENT digest; the acceptance decision
  enforces `targetDigest`; `acceptRunProposal` keeps the F4 digest binding).
  Tests: stale digest, mismatched binding, simultaneous candidates (one active at
  a time).
- **G7 (event ownership)** — Resolved per the reviewer: F5-1 emits
  `proposal.assembled` (submitRunProposal's existing transaction — the sole
  production creation point) and `check.recorded` (inside `recordCheck`'s own
  transaction — the function IS the creation point), plus the five
  review/invocation events. Versioned bounded payloads; stable identities;
  causation; atomic state+event writes; replay/dedup covered. **Pre-F5-1 event
  gap (documented, not invented):** proposals/checks/reviews recorded before F5-1
  have NO events; F5-1 does not backfill or fabricate history. **F5-4 decision
  point:** F5-4 owns the explicit reconciliation/backfill decision for the
  pre-F5-1 gap and consumes these events for metrics/flow-issues projections.
  Remaining event coverage not claimed by F5-1: retry/outage events (F5-3),
  retention/deletion events (F5-5), progress-log events (F5-6).
- **G8 (final design record)** — Recorded here: the nullable FK
  (`reviews.verified_invocation_id`) is **representation only**; verification is
  **derived** and requires the full invariant set (completed invocation,
  review/result association, matching run, plan revision, proposal identity and
  CURRENT digest, outcome, non-null result). A non-null link alone NEVER confers
  verification. The link is written **only** by `recordVerifiedReview` (the
  service-owned completion path) after the invariants pass — caller-chosen
  linkage is impossible; the legacy `recordReview` never sets the link, and the
  route layer never passes one. Attribution correction: the
  nullable-FK-vs-verification-column language is F5-0 inventory §6.1 (lines
  324-325), NOT ADR 0007 (whose Binding bullet requires the review→invocation
  link and the full binding set) — the earlier Q5 misattributed it. Legacy
  history preserved (NULL = unverified; the migration never backfills).
- **G9 (process)** — This record + TDD evidence below + full battery + PR +
  independent review. The six slices ship as ONE secure deliverable on one
  branch/commit range — no intermediate commit enables a partial acceptance path
  (the acceptance gate, the replaced review route, and the verified dispatch land
  together).

## Findings

1. **Fastify strict-body stripping (security-relevant platform behavior).**
   In this stack (fastify 5.12.8 / Node 26), a route schema with
   `additionalProperties: false` **strips unknown properties instead of
   rejecting them** (verified empirically: an old-format review body reached the
   handler as `{}`; a `required` violation still 400s). Consequence: schema-level
   strictness is unreliable here. The F5-1 review route enforces its strict body
   contract with an explicit `preValidation` guard (session check first, then
   unknown-field rejection → 400), because a silently reinterpreted
   caller-supplied review body would be a security-relevant API surprise.
   **Follow-up recommendation (out of F5-1 scope):** audit the other
   `additionalProperties: false` routes (decisions, acceptance, command
   approvals, board, settings) for the same stripping behavior and decide
   whether explicit guards are warranted. Tracked as a F5 follow-up item, not a
   F5-1 deliverable.
2. **Severity ladder rationale (bounded enum).** F4 allowed arbitrary
   non-empty severity strings; the F5-1 contract needs a bounded enum for
   untrusted output. Chosen ladder: `info | warning | error | critical` — a
   conventional four-rung ladder, sortable, and distinct from the proposal/
   review OUTCOME enum (no vocabulary collision). Documented here as the
   contract decision; changing it is a reviewed schema-version bump.
3. **Same-branch delivery shape.** Per the operator directive, F5-1 continues on
   `feat/f5-0-baseline-contracts` (PR #19 = accumulated F5-0 + F5-1 scope)
   instead of the plan's separate-branch expectation. Consequences: the MR diff
   includes the approved F5-0 docs commit (`8870357`, reviewer-approved
   separately); the F5-1 review covers the delta; the deferred G8 pipe-escape fix
   (dispositioned in the F5-0 review to land in the first F5 commit touching
   `docs/dev/done/f5-0-baseline-inventory.md`) is included in this range.
4. **Context bound.** The reviewer context is bounded structurally: `callRole`'s
   256 KiB body cap fails closed (a provider-error invocation failure) rather
   than truncating what the reviewer sees. Pathological proposal sizes surface
   as recorded failures, not silent information loss.

## Review round 1 — remediation (REVIEW_FAILED, request `811705e9`, at `d1bb366`)

The reviewer's independent review of the delta `8870357..d1bb366` returned
REVIEW_FAILED with five implementation findings plus QA gate results. All five
findings are remediated below with acceptance-derived regression tests (TDD: the
new tests were confirmed RED at the pre-fix head first). The QA gate failures
were environment-specific and are diagnosed under "QA gate failures".

### Findings and dispositions

1. **P1 — Reviewer cannot inspect patch content** (the context carried
   `analysisResult`, paths and base/proposed IDENTITY metadata only; the stored
   proposed bytes were never delivered). **Fixed (P1-1):** the dispatch reads the
   stored proposed content from the private content store, verifies it — sha256
   against the recorded proposed identity, the recorded size, strict UTF-8 — and
   delivers it per operation in the reviewer context with `changeKind`
   (`create | change | delete | move | move-source | unspecified`),
   `proposedContent`, `proposedContentDigest`, `proposedContentSize`. Delivery
   problems fail the invocation closed with typed, actionable failures — the
   reviewer is NEVER sent identities alone and nothing partial is ever sent:
   - `proposal_content_unavailable` — the stored object is missing/unreadable or
     the private content store is unavailable;
   - `proposal_content_tampered` — digest or size mismatch, non-UTF-8 bytes, a
     corrupt identity record, an unrecognized identity kind, or a file identity
     without a valid sha256 digest;
   - `proposal_content_too_large` — the total proposed content exceeds
     `REVIEW_PROPOSAL_CONTENT_LIMIT_BYTES` (192 KiB; the role-call transport caps
     at 256 KiB — the bound keeps identities/checks/contract inside it).
   Moves carry no content (the content is unchanged by definition; the source
   digest is never stored for moves); an 'absent' row whose path is a move source
   is classified `move-source`; a path without a recorded proposed identity is
   delivered as `unspecified` with an explicit reason (never silence).
   **Base-content treatment (recorded decision):** base bytes are NOT held in the
   private content store (F4.5 stores PROPOSED content content-addressed; base
   identities are the recorded before-metadata — content digest where computed
   within the write bound). The reviewer receives the exact digest-verified
   proposed bytes plus the base identity and change kind, and the context carries
   an explicit `proposalContentNote` stating this. A verified review therefore
   always reflects content the reviewer actually received.
2. **P1 — Cancellation during capability probing still sends review data and
   permits overlapping external calls** (the probe await was followed directly by
   the role call; probe/provider errors after cancellation called
   `failReviewerInvocation` on a terminal record — a conflict). **Fixed (P1-2):**
   every asynchronous boundary rechecks the active claim and the run state before
   proposal data can be transmitted: after the probe, in the probe-error catch,
   in the provider-error catch, and in finalize. A lapsed claim (cancelled or
   replaced) yields `not-applied` (`cancelled_during_call` /
   `replaced_during_call`) and NEVER rewrites terminal state. A run that left
   `reviewing` during the probe fails the invocation `stale` WITHOUT
   transmitting. Proposal data leaves the service only while the claim is active
   and the run is `reviewing`; a cancelled flow can never overlap a replacement
   dispatch with a transmission.
3. **P1 — Policy/settings can change while the fresh probe runs** (the role call
   used the settings captured at dispatch; finalize checked only the run state;
   the acceptance query revalidates nothing). **Fixed (P1-3):**
   `revalidateSettingsForDispatch` runs immediately BEFORE transmission and again
   in finalize BEFORE applying the result: the settings revision must be
   unchanged, the reviewer route must still resolve to the claimed alias, and a
   local-only task must still be allowed by the CURRENT policy — hand-edited
   same-revision drift is caught by the route/policy re-resolution. Fail-closed
   recorded outcomes: `settings_drifted` (settings removed / revision changed /
   route changed or unresolvable) and `policy_revoked`. The role call itself uses
   the REVALIDATED settings. (Disposition: the acceptance query is NOT extended
   to revalidate CURRENT settings — the verification chain binds the settings
   revision at claim and revalidates at finalize, so a verified review records
   the settings under which it was performed; later settings drift does not
   retroactively invalidate a review that was validly performed. Recorded for
   the reviewer's judgment.)
4. **P2 — Persisted capability evidence is not the reviewer's per-alias
   evidence** (the snapshot stored the report's headline checks — the DEFAULT
   model's results — alongside the role alias). **Fixed (P2-4):**
   `ProbeRoleGate.aliasCapabilities` exposes the role ALIAS's own probe results
   (additive; the gate logic is unchanged — the existing both-capabilities rule
   is retained as-is, per the approved G5 condition). The persisted
   `probeEvidence` now carries `roleAlias`, `aliasAvailable`, `permitted`,
   `classification`, `localOnlyAllowed`, `settingsRevision`, `endpoint`,
   `probedAt`, `capabilityEvidence` (the alias's own tool-calling /
   structured-output statuses + details) and `defaultModelChecks` — the headline
   checks (default model) are recorded SEPARATELY, clearly labelled, never as the
   reviewer's capability. Denials are now recorded WITH their evidence snapshot
   (`failReviewerInvocation` persists `probeEvidence`).
5. **P2 — A stale candidate can advance the run** (finalize rechecked only the
   invocation and the run state; `recordVerifiedReview` compares against the
   ORIGINAL proposal, not the run's current candidate). **Fixed (P2-5):** finalize
   re-checks — atomically, inside the finalize transaction — that the bound
   candidate is STILL the run's current candidate (id + digest + plan revision).
   A new proposal assembled during the in-flight call (pause -> resume -> new
   worker proposal, the original invocation never cancelled) fails the
   invocation `stale_candidate` WITHOUT advancing the run. The acceptance
   query's latest-proposal gate remains a second layer, not a substitute.

### New failure-code vocabulary (recorded on the invocation)

`proposal_content_unavailable`, `proposal_content_tampered`,
`proposal_content_too_large`, `settings_drifted`, `policy_revoked`,
`stale_candidate` — in addition to the existing `probe_error`, `provider_error`,
`capability_denied`, `invalid_output`, `invalid_evidence`, `stale`.
`cancelled_during_call` / `replaced_during_call` remain the not-applied codes
(they never rewrite terminal state).

### QA gate failures at `d1bb366` (reviewer run) — diagnosed, environment-specific

The reviewer's isolated checkout failed `tests/unit/capabilities.test.ts:533`
and `:571` (process-group probes reported `unsupported` where `supported` /
`unproven` was expected) and its chromium e2e run did not finish (>1 min,
interrupted). Both signatures match the reviewer's SANDBOX environment: the
round-3 review already required a permission to "rerun the test suite outside
the sandbox to verify Windows process-tree termination, which reported
unsupported inside the sandbox" — the same process-group operations. In the
developer worktree (normal Windows environment) the FULL suite — including
these two tests — passes at the remediated head, and the F5-1 diff does not
touch process-group code. The re-review request carries this diagnosis; the
gates must still be re-verified by the reviewer (outside the sandbox) for a
REVIEW_PASSED.

### Gate evidence (remediated head)

Recorded per review round in the re-review request (the gates re-run per round):
typecheck, lint, test, build, test:coverage and chromium e2e at the exact
remediated SHA, plus `git diff --check`.

## Test evidence (TDD)

- Red first: new-module suites failed on module resolution before implementation
  (`Failed to load url .../review/response.js` — captured during development);
  the existing suites were updated only after the new contracts landed.
- New suites (all passing): `tests/unit/review-response.test.ts` (contract:
  strictness, bounds, control characters, evidenceRef policy),
  `tests/integration/review-invocations.test.ts` (migration v15, legacy
  preservation, single-active, terminal transitions, derived verification),
  `tests/integration/review-dispatch.test.ts` (happy paths, fail-closed gates,
  cancellation, restart, events), `tests/integration/review-acceptance.test.ts`
  (outcome-aware gates on both acceptance paths, digest binding).
- Updated suites: `command-routes.test.ts` (new dispatch/cancel route contracts,
  auth/CSRF/idempotency boundaries, acceptance gate at the route layer),
  `command-orchestration.test.ts` (recordRunReview block replaced by the
  verified-chain helper), `run-planner.test.ts` (acceptance decision fixtures),
  migration-assertion files (registry/markers — v15, extended for v16).

## Review round 2 — remediation (request `0075b427`, commit `a36d617`)

The reviewer's round-2 independent QA was fully green outside the sandbox —
all six gates PASS at `a36d617` (typecheck, lint, test 1349 passed | 1
skipped, build, coverage 90 modules ≥90% global 98%/95%, chromium e2e 13
passed 28.1s, diff-check clean) — confirming the round-1 QA gate failures
were sandbox-environment-specific. Two blocking findings remained; both are
remediated below with acceptance-derived regression tests (RED confirmed
first, then green).

**P1-A — the review still cannot inspect the actual change for edits,
deletes and moves** (base content excluded; only the new side delivered):

- `proposeWriteTool` now stores the BASE bytes content-addressed at intent
  time (`beforeIdentity` — same private store, content-addressed dedup;
  create has no base; a store failure propagates, never swallowed).
- The dispatch delivers BOTH sides for edits (`baseContent` +
  `proposedContent`, each digest-verified), the removed content for
  deletions (a deletion row without verifiable base evidence fails closed),
  and the unchanged verified content for moves (source + destination
  rows). A file base without a verifiable digest (e.g. above the write
  bound) fails closed — a verified approval is never issued without base
  evidence. Pre-round-2 proposals (no base snapshot) fail closed with an
  actionable reason (re-record the proposal).
- Hardening (reviewer advisory): content objects are read through a
  BOUNDED handle path — the object is refused above the 192 KiB delivery
  bound BEFORE any bytes are read (the stated bound now limits memory
  use), digest/size/strict-UTF-8 verified before use.
- Tests: real propose-write → assemble → dispatch chain delivers distinct
  old/new sensitive content; delete delivers the removed content; move
  delivers the unchanged content + move-source context; base-storage tests
  (edit/delete/move store the base bytes; create stores none); missing
  base, tampered base, base without digest, unrecognized base kind,
  deletion without base, move destination without digest, total and move
  pair over the delivery bound — all fail closed with the typed code.

**P1-B — cancel during an in-flight role call released the single-active
slot while the external call was still outstanding** (a replacement could
overlap an uncertain call):

- New non-terminal status `cancelling` + migration v16 (`reviewer-
  cancellation`): the partial-unique single-active index now covers
  `status IN ('dispatched', 'cancelling')` — the barrier holds at the
  database level until the previous external call settles.
- The dispatch registers a per-invocation AbortController BEFORE the
  final pre-transmission recheck; `callRole` composes the caller signal
  with its timeout (`AbortSignal.any`) — an operator cancellation aborts
  the in-flight request. The invocation settles TERMINAL (`cancelled`)
  when the call completes (late response/error never applied, no terminal
  conflict); the barrier releases exactly then.
- Cancel semantics: in-flight call → `cancelling` + abort (replacement
  dispatch refused 409 until settled); no live call (restart orphan) →
  immediate/confirmed terminal cancel; `cancelling` + live call →
  conflict (no double cancellation); `cancelling` orphan after restart →
  confirmed terminal (the call cannot outlive the process).
- Events: `review.invocation.cancelling` (new type) + `cancelled` on
  settlement.
- Tests: cancel during in-flight role call holds the slot (redispatch
  refused 409), late valid response and late error both settle terminal
  without conflict, fresh dispatch succeeds after; second cancel
  conflicts; `cancelling` survives restart (file-backed DB), blocks
  claims, cancel confirms terminal, redispatch works; the v16 index
  predicate + database-level refusal (bypassing the store pre-check);
  transport aborts (mid-flight + already-aborted signal, no request
  leaves; normal call unaffected).

Round-2 gates at the remediated head: typecheck PASS; lint PASS; test 67
files, 1368 passed | 1 skipped; build PASS; coverage 91/91 production
modules ≥90% lines AND branches; chromium/webkit/firefox e2e 39 passed;
format clean.

## Review round 3 — remediation (request `e06c94ae`, commit `01b78d4`)

The reviewer's round-3 independent QA was fully green outside the sandbox —
all six gates PASS at `01b78d4` — and P1-A was dispositioned as MATERIALLY
IMPROVED (valid edit/delete/move records deliver both sides, digest-verified,
with bounded reads). Two blocking findings remained; both are remediated
below with acceptance-derived regression tests (RED confirmed first).

**P1 — the cancellation barrier equated LOCAL request termination with REMOTE
provider termination** (a local abort/timeout does not prove the remote
provider stopped processing; a process-local controller map is not proof of
ownership or external termination, across processes or after a restart):

- Durable uncertainty model: a NEW non-terminal status `uncertain` +
  migration v17 (`reviewer-uncertain`) extending the partial-unique
  single-active index to `status IN ('dispatched', 'cancelling', 'uncertain')`
  — the barrier holds at the database level until remote uncertainty ends.
- `callRole` classifies transport failures (`roleCallFailureKind`:
  `local_abort` / `local_timeout` / `request_failed`) — a fetch rejection
  (any kind) means NO response was observed. Errors thrown after an observed
  response (auth/HTTP/parse) carry NO kind: the remote settled.
- The dispatch is now phase-aware: PRE-transmission stops (probe-phase /
  during-build) terminalize a requested cancellation safely (nothing was
  sent); an IN-FLIGHT local settlement without an observed response records
  DURABLE UNCERTAINTY (`markUncertainReviewerInvocation` — non-terminal,
  barrier holds); a RESPONSE-OBSERVED late settlement terminalizes
  'cancelled' (the late result is never applied).
- The cancel REQUEST never terminalizes an invocation whose remote settlement
  is unobserved: 'dispatched' -> 'cancelling' (+ abort of a live local call);
  'cancelling'/'uncertain' -> conflict (no second cancellation). A process-
  local Map lookup is never proof of external termination — including across
  service processes and after a restart.
- The documented, explicitly authorized recovery decision:
  `abandonUncertainReviewerInvocation` (+ `POST /api/v1/runs/:id/review/
  abandon`, strict body `{ reason }`) — the operator explicitly accepts that
  the provider may have completed the request, that the outcome is NEVER
  applied, and that a fresh invocation may be dispatched; the decision is
  persisted (reason + actor) and recorded (`review.invocation.abandoned`).
  A dispatched claim is waited on or cancelled — never abandoned.
- Events: `review.invocation.cancelling` / `.uncertain` / `.abandoned` (+
  existing `.cancelled`).
- Tests: a fake provider that CONTINUES processing after the client
  disconnects (no second external call while uncertain — the redispatch is
  refused BEFORE any request reaches the provider; the remote's later
  completion never changes the uncertain state); a LOCAL timeout (uncertain +
  barrier holds); a cancel from a DIFFERENT service process (the request is
  recorded; only the owning flow's observed response terminalizes; the
  database barrier spans processes); an externally-recorded uncertainty
  stops the in-flight flow; a TERMINAL provider failure when an HTTP error
  response IS observed (remote settled — never uncertainty); store-level
  barrier tests (request/idempotence/mark/abandon/cancel transitions,
  reason bounds, event chain, single-active refusal in every non-terminal
  state); transport failure-kind classification (abort/timeout/network/
  observed-response/non-callRole).

**P2 — missing proposal identities could still produce a verified review
without complete change evidence** (a null proposed identity was delivered
as 'unspecified'; a null base was silently classified as a create):

- Incomplete operation identity combinations now FAIL CLOSED with an
  actionable typed failure: a missing proposed identity is never delivered
  (the reviewer is never called; no review is recorded); a missing base is
  never silently treated as a create — a create is accepted ONLY when the
  recorded base evidence establishes the base was absent
  (`{ kind: 'absent' }`).
- The test fixtures now carry the PRODUCTION record shape (proposeWriteTool
  records a base identity for every path row).
- Tests: the unspecified-path test now asserts no role call + no verified
  review; an edit row whose base identity is missing fails closed; the
  legacy/incomplete-proposal cases fail closed.

Round-3 gates at the remediated head: typecheck PASS; lint PASS; test 67
files, 1396 passed | 1 skipped; build PASS; coverage 92/92 production
modules ≥90% lines AND branches; chromium/webkit/firefox e2e 39 passed;
format clean; `git diff --check` clean.

## Review round 4 — remediation (request `29b2df75`, commit `5da0c5d`)

The reviewer's round-4 independent QA was fully green outside the sandbox —
all six gates PASS at `5da0c5d` — and the round-3 P2 (incomplete identities)
was dispositioned ADDRESSED (fail-closed confirmed; absent base explicit;
the `uncertain` state + v17 index confirmed; P1-A base-content and
bounded-read remediation remains in place; no new client-controlled approval
path). Two blocking findings remained, both at the RECOVERY boundary; both
are remediated below with acceptance-derived regression tests (RED confirmed
first).

**P1 — an interrupted response BODY could release the barrier while remote
work was still active** (fetch resolves on response HEADERS, not body
completion: a provider that flushes 200 headers then delays/disconnects the
body — or declares an oversized body refused before consumption — produced
an unclassified error read as proof of remote settlement; a terminal failure
then released the unique-index slot and a replacement call could overlap the
still-running provider):

- `callRole` now distinguishes receipt of headers from a FULLY completed
  response: a new transport-failure kind `response_incomplete` marks a body
  that failed mid-read (network/abort/timeout during consumption) or a
  declared-oversize body refused BEFORE consumption — both are LOCAL
  settlements with the remote outcome unconfirmed.
- The dispatch routes `response_incomplete` through the existing durable-
  uncertainty path (the barrier holds; no second provider call starts until
  verified settlement or an explicit recovery decision). Errors thrown AFTER
  a fully observed response (auth/HTTP status/parse/schema/post-read size)
  carry NO kind — the remote settled (terminal failure, separately
  testable).
- Tests: a REAL HTTP provider that flushes 200 headers and then delays the
  body — a timeout DURING the body read and a declared-oversize body both
  record durable uncertainty; the provider receives exactly ONE request and
  is still processing; an immediate redispatch is refused BEFORE any request
  reaches the provider; the documented recovery decision releases the
  barrier. A completely observed terminal error response (503) stays a
  TERMINAL provider failure (never uncertainty) with a safe re-review path.
  Client-level classification tests: declared-oversize + failed body read ->
  `response_incomplete`; observed auth/HTTP error -> no kind.

**P2 — the explicit abandonment decision was not bound to the invocation
the operator reviewed** (a stale decision prepared against invocation A could
abandon a NEW uncertain invocation B that became the barrier holder after A
settled; and `getActiveReviewerInvocation` (dispatched-only) made the
recovery target disappear from run detail after cancellation/uncertainty/
restart):

- `abandonUncertainReviewerReview` now REQUIRES `invocationId` and compares
  it atomically (same transaction) with the run's CURRENT barrier holder — a
  stale decision (reviewed invocation settled; a different one holds the
  barrier) is REFUSED (typed 409), never applied to a different invocation.
- The abandon route's body is `{ reason, invocationId }` (both required;
  strict-body enforced); the invocation binding is part of the idempotency
  intent — a duplicate key with a changed target is a conflict, never a
  silent replay.
- The run detail now exposes the BARRIER-HOLDING invocation ('dispatched',
  'cancelling' OR 'uncertain') — the recovery target stays visible after
  cancellation/uncertainty/restart.
- Tests: a delayed A decision against B (A settles, B uncertain -> the stale
  A decision is refused, B is NOT abandoned; the B-bound decision succeeds);
  a duplicate key with a changed invocationId conflicts (409) while the same
  intent replays (duplicate); the run detail surfaces the 'cancelling' and
  'uncertain' recovery target.

Round-4 gates at the remediated head: typecheck PASS; lint PASS; test 67
files, 1406 passed | 1 skipped; build PASS; coverage 92/92 production
modules ≥90% lines AND branches; chromium/webkit/firefox e2e 39 passed;
format clean; `git diff --check` clean.

## Review round 5 — remediation (request `0e3cc190`, verdict at `fc3dcbb`)

The reviewer's round-5 independent QA was fully green outside the sandbox —
all six gates PASS at `fc3dcbb` — but two recovery-boundary findings remained.
The reviewer also sent an ADVISORY (request `9d6d2132`, ANSWER event —
explicitly not implementation approval) with the fix approach; both findings
are remediated below per the verdict + advisory, with acceptance-derived
regression tests (TDD: RED confirmed first — 11 new tests failed at the
pre-fix head for exactly the findings' reasons — then green).

Branch note: before round 5 the branch was rebased onto the relocated
`develop` (`e334d9f`, PR #22 moved task worktrees to `workflows/`);
pre-rebase SHAs are superseded (the round-4 remediation content is now
`f6273b5`, + the `ab1a49d` worktree-path docs commit). The round-5 review
target is the new exact head recorded in the round-5 re-review request.

**P1 — Non-success HTTP headers were still treated as a fully observed
response without reading the body** (`client.ts` threw for 401/403 and other
non-2xx BEFORE `readBounded`; those errors carried no `response_incomplete`
classification, so the dispatch recorded a terminal provider failure and
released the single-flight barrier — a proxy or provider that flushes error
headers and continues processing could have a replacement call overlap an
uncertain external invocation; the same header/body distinction round 4
fixed was open on the 2xx-branch counterpart):

- `callRole` now routes ALL response statuses through the SAME bounded,
  cancellation-aware body consumption before the response counts as
  complete: fetch resolves on response headers; only once the body was
  FULLY observed does the status decide — the existing sanitized 401/403 or
  HTTP provider error (terminal, no kind — the remote settled) or the parsed
  success. The timeout/abort signal composition and the error classification
  are retained; provider body text is NEVER surfaced as an error or a
  finding; the independent reviewer outcome and policy gates are unchanged.
- An error body that was NOT fully consumed — a failed mid-read (network/
  abort/timeout/disconnect) or a declared-oversize body refused BEFORE
  consumption — is classified `response_incomplete` for ANY status: the
  dispatch's existing durable-uncertainty path (`roleCallFailureKind` ->
  `markUncertainReviewerInvocation`) holds the single-active barrier until
  verified settlement or a documented recovery decision.
- Tests: a REAL HTTP provider that flushes 401, 403 and 503 headers, holds
  the body open and records that it is still processing — a timeout during
  the error body read, a mid-body DISCONNECT and a declared-oversize non-2xx
  all record durable uncertainty (`response_incomplete`), with no review
  recorded, no run-state advancement and an immediate redispatch conflicting
  before a second reviewer request reaches the provider. Separately, a
  COMPLETELY consumed 503 / 401 error body stays a TERMINAL provider failure
  (never uncertainty) with a safe re-review path. Client-level classification
  tests cover the non-2xx failed-read and declared-oversize cases; the round-4
  2xx-interruption, late-cancel and fully-read tests are retained unchanged.

**P2 — The recovery target disappeared when the run left `reviewing`** (run
detail included `getNonTerminalReviewerInvocation` only while
`run.state === 'reviewing'`; the public cancel route allows
reviewing -> cancelled while a reviewer call is in flight — the
barrier-holding 'cancelling'/'uncertain' invocation's ID and state vanished
from the run detail precisely when the newly invocation-bound abandonment
decision needs them; paused and other non-reviewing states had the same
visibility problem):

- The run detail now exposes the BARRIER-HOLDING invocation ('dispatched',
  'cancelling' OR 'uncertain') REGARDLESS of the run state; the field is
  omitted when the run has no barrier-holding invocation. The session guard
  is unchanged and no extra secrets are exposed. The field NEVER claims the
  remote invocation settled — a terminal run does NOT imply the external
  call completed (that is what the documented recovery decision is for).
- Tests: a run cancelled through the PUBLIC cancel route while a
  'dispatched' invocation holds the barrier still exposes it (and shows
  'uncertain' after an unconfirmed local settlement); the invocation-bound
  abandonment decision works on the cancelled run while a stale decision is
  refused (409) — the round-4 binding invariant; a PAUSED run (the
  reviewing -> paused lifecycle edge exists) keeps the target visible
  ('dispatched' then 'uncertain'); the target SURVIVES A REAL SERVICE
  RESTART (file-backed database reopen) with the bound/stale decisions
  behaving correctly afterwards; the anonymous GET is 401 (no recovery-
  target leak); the no-holder case omits the field (the round-4
  state-independent exposure test updated accordingly).

Round-5 gates at the remediated head: see the "Gate evidence" section /
the round-5 re-review request (the gates re-run per round at the exact head).

## Review round 6 — remediation (request `2438ae56`, verdict at `8a815da`)

The reviewer's round-6 independent QA was fully green outside the sandbox —
all six host gates PASS at `8a815da` (typecheck/lint/test 1420 passed | 1
skipped/build/coverage 92 modules ≥90%/e2e 39/format/diff-check) — and the
round-5 findings were dispositioned FIXED (the timeout, disconnect and
declared-oversize error cases keep the durable uncertainty barrier; ordinary
complete error bodies allow a new dispatch; the authenticated run detail
exposes its barrier holder regardless of state and omits the field when no
holder exists; the cancelled and paused cases and the stale-decision refusal
passed). One P2 BLOCKER and one non-blocking test gap remained; both are
addressed below with acceptance-derived regression tests (TDD: RED confirmed
first — 4 new behavior tests failed at the pre-fix client for exactly the
finding's reasons — then green).

**P2 BLOCKER — round 5 extended unbounded response buffering to every
non-success provider response** (`readBounded` sent non-2xx bodies through
`response.text()`, which buffers the FULL body before checking the
JavaScript string length and compares UTF-16 code units against a BYTE cap:
a streamed body without Content-Length can exceed the 4 MiB cap while the
request is still open — memory grows throughout the window and only the
timeout bounds waiting — and a multibyte body can exceed the cap in bytes
while staying under it in code units. The reviewer's independent
deterministic fixture on the exact commit's compiled client: a 503 with no
Content-Length delivered 6,291,456 bytes against the configured 4,194,304-
byte limit while the call stayed pending; on closing the stream it returned
the ordinary terminal HTTP 503, since the UTF-8 content decoded to 3,145,728
code units. The reader behavior pre-dated round 5 for success responses;
the round-5 delta newly applied it to error responses that formerly skipped
body buffering):

- The body consumption now uses a SHARED BYTE-COUNTING STREAMING reader for
  ALL statuses: chunks are counted in exact BYTES (no UTF-16 code-unit
  drift), and the moment the cap is crossed BEFORE end-of-body the reader
  FAILS CLOSED — it CANCELS (closes) the local stream and throws the typed
  payload error marked `response_incomplete` (the dispatch records durable
  uncertainty; the single-active barrier holds). A body that completes
  WITHIN the cap is fully consumed (settled — the status decides: the
  sanitized terminal 401/403/HTTP error or the parsed success). The
  declared-oversize refusal BEFORE consumption, the composed
  timeout/caller cancellation signal and the sanitized errors (no body
  content surfaced anywhere) are retained. The old "fully-read oversize =
  terminal, no kind" classification is SUBSUMED: any body over the cap now
  trips the byte counter before end-of-body and fails closed (strictly
  safer — the bound now limits memory use during consumption, as stated).
- Tests (RED first): a REAL HTTP provider streaming a 503 with CHUNKED
  encoding (no Content-Length) — 5 x 1 MiB chunks (5 MiB > the 4 MiB cap)
  then HOLDING the connection open (the remote keeps processing): the client
  fails closed on the cap crossing (`response_incomplete`, 'exceeds the
  bound') well before the call budget while the provider is still
  processing; the dispatch records `provider_settlement_uncertain` with the
  cap-crossing classification, the invocation is 'uncertain', no review and
  no run-state advancement, and redispatch conflicts (the barrier holds). A
  MULTIBYTE body over the byte cap (1,500,000 '€' characters = 1,500,000
  code units — under the cap — but 4,500,000 UTF-8 bytes — over the cap)
  fails closed on BYTES (the old code-unit check would have ACCEPTED it —
  the reviewer's fixture). A within-bound multibyte completion split across
  irregular chunk boundaries decodes exactly (the streaming reader's decode
  path). The stub-based read-failure tests now exercise real erroring body
  streams.

**Non-blocking test gap — the file-backed restart test reopened a run that
remained 'reviewing'** (the round-6 review note). The restart test now
COMBINES public cancellation, restart and recovery in ONE scenario (the
reviewer's suggestion, which directly verifies the previous round's
non-reviewing restart case): phase A seeds a file-backed database, drives
the run to 'reviewing', claims an invocation, CANCELS THE RUN through the
PUBLIC cancel route (reviewing -> cancelled while the invocation holds the
barrier) and records the unconfirmed settlement ('uncertain'); phase B
reopens the database, rebuilds the service and verifies the recovery target
is STILL visible on the CANCELLED (non-reviewing) run, the bound recovery
decision works after the restart while a stale decision is refused, and the
field is omitted once no holder remains.

Round-6 gates at the remediated head: see the "Gate evidence" section /
the round-6 re-review request (the gates re-run per round at the exact head).

## Gate evidence

- typecheck / lint / test / build / coverage / e2e: see the REVIEW_REQUEST event
  details for the exact results at the final commit SHA (recorded there because
  the gates re-run per review round).

## Backlog

- P4 (verified independent reviewer + digest-bound acceptance): the verified
  reviewer path and digest-bound acceptance land with this deliverable; P4
  acceptance evidence is complete for the F5-1 scope (patch application remains
  out of scope — analysis-only acceptance is unchanged).
- F5 follow-ups recorded above: strict-body audit (Finding 1); F5-4 event
  reconciliation (G7); F5-3 index-extension constraint (G2).
