# F5-1 — Verified read-only reviewer: task record

Status: implemented; all gates green at commit `42339450a84e98c73517e1c021c55b5a6fc34eda`
(typecheck, lint, test 67 files / 1311 passed | 1 skipped, build, coverage — all 90
production modules ≥90%, chromium E2E 13 passed, `git diff --check` clean).
REVIEW_REQUEST emitted (flow request `30b622e8`); awaiting independent review.
Session continuity: [f5-session-handoff.md](f5-session-handoff.md).
Branch: `feat/f5-0-baseline-contracts` (same branch/MR as F5-0 — PR #19 carries the
accumulated F5-0 + F5-1 scope per the operator directive; see Delivery shape).
Plan: `docs/first-deliverable-pack/f5-development-plan.md` (approved commit `d5289f8`),
section F5-1. Decisions: ADR 0007 (verified reviewer invocation), ADR 0008 (review
cycle + outage configuration). Inventory: `docs/dev/f5-0-baseline-inventory.md`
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
   `docs/dev/f5-0-baseline-inventory.md`) is included in this range.
4. **Context bound.** The reviewer context is bounded structurally: `callRole`'s
   256 KiB body cap fails closed (a provider-error invocation failure) rather
   than truncating what the reviewer sees. Pathological proposal sizes surface
   as recorded failures, not silent information loss.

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
  four migration-assertion files (v15 registry/markers).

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
