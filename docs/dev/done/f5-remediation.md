> **DONE — archived 2026-12-18.** F5 was delivered and merged via PR #19 (`725c6f1`);
> every slice and the final full-head independent verdict are REVIEW_PASSED. Completed
> task record — kept in the `done/` folder per the development-log policy.

# F5 full-scope remediation (PR #19)

Source verdict: the independent full-scope Tech Lead review
(`f5-full-scope-tech-lead-review-report.md`, REVIEW_FAILED at
`ee9fa1b90f4ff0ebcbe3d3e538db9db68134d3cc`). The remediation queue and
runner state are machine-local (HerdrFlows); this file is the durable
task record. Hermes owns changes and evidence; the Tech Lead owns
independent verdicts and verifies dispositions. Work continues on PR #19
(`feat/f5-0-baseline-contracts`, worktree `workflows/f5`) as the
authorized continuation of the existing F5 task.

## Slice 1 — Unify the acceptance policy (finding 2, P1)

**Status: implementation complete; independent review pending.**

### Original finding

Finding 2 (P1): the generic decision endpoint bypasses patch refusal.
The dedicated acceptance endpoint (`acceptRunProposal`) returns a typed
400 for patch-bearing proposals, but the generic decision endpoint
(`POST /api/v1/runs/:id/decisions`, kind `acceptance`) recorded
acceptance and entered `applying` with a verified current digest WITHOUT
checking for operations or establishing F6-1 intent and preflight. An
integration test expected that transition; the browser spec used the
dedicated endpoint only.

### Delivered change

- **One acceptance policy** — new `src/server/runs/acceptance-policy.ts`
  (`evaluateAcceptancePolicy`): current-proposal check, digest binding
  (required for an accept), PATCH REFUSAL (typed 400) before any
  persistence or state advancement, then the ADR 0007 outcome-aware
  verified-review gate (typed 409). The check order is part of the
  policy: digest binding first, patch refusal second, verified-review
  gate third — the same order on both routes.
- **Both routes through the same policy:**
  - `acceptRunProposal` (the dedicated endpoint) now delegates its
    proposal/digest/patch/verified-review checks to the policy (behavior
    unchanged — it was already correct; it now shares the implementation).
  - `applyDecision` (the generic decision route) evaluates the policy
    BEFORE `recordDecision` for kind `acceptance` + decision `accept`
    while the run is `awaiting_acceptance`: a patch-bearing (or
    otherwise un-acceptable) decision is refused before persistence or
    state advancement — nothing is recorded, nothing moves. The accept
    branch now lands on the terminal `accepted` state (the lifecycle
    edge "analysis-only acceptance (no file application)") with the
    proposal transitioning alongside the run — the premature
    `awaiting_acceptance -> applying` transition is gone; `applying`
    stays reserved for F6's authorized patch attempt (its lifecycle
    trigger is literally "patch attempt").
- **Preserved semantics:**
  - Analysis-only acceptance: unchanged on the dedicated route; the
    generic route now matches it (same terminal state, same proposal
    transition, digest-bound decision recorded).
  - Acceptance `reject` (patch rejection -> `executing`, new attempt)
    and its stale-digest 409 binding: unchanged.
  - Cycle-cap consent (`applyCycleDecision` accept-unresolved): the
    separate explicitly-authorized ADR 0008 path — digest-bound consent
    at the cap pause, `paused -> accepted`, no verified provenance, NO
    application authority. It deliberately does not route through the
    policy and never applies a patch; a new regression pins exactly
    that.
- **Docs:** ADR 0007 gains the "One acceptance policy across the entry
  points" bullet (the governing contract for this remediation).

### Changed entry points

- `src/server/runs/acceptance-policy.ts` (new — the shared policy)
- `src/server/commands/orchestration.ts` (`acceptRunProposal` delegates
  to the policy)
- `src/server/runs/planner.ts` (`applyDecision`: pre-persistence policy
  evaluation; accept -> `accepted` + proposal transition; docs)
- `docs/decisions/0007-verified-reviewer-invocation.md` (contract bullet)
- Tests: `tests/integration/review-acceptance.test.ts`,
  `tests/unit/run-planner.test.ts`,
  `tests/integration/cycle-decisions.test.ts`,
  `tests/e2e/review-acceptance.spec.ts`

### Regressions (derived before the implementation — red first)

Both decision routes, covering response, run state, proposal state,
decision history and original bytes:

- Generic route, patch-bearing + verified approved review + matching
  digest: typed 400 (`file operation`); run stays `awaiting_acceptance`
  at the SAME state version; proposal not accepted; NO decision row and
  NO `decision.recorded` event; the target workspace file's bytes
  UNCHANGED. (Service-level + HTTP-level e2e.)
- Generic route, patch-bearing WITHOUT a verified review: the specific
  400 patch refusal precedes the review gate (same policy order on both
  routes).
- Generic route, stale digest on a patch-bearing proposal: typed 409,
  nothing recorded.
- Generic route, analysis-only accept: `accepted` + proposal `accepted`
  - the digest-bound decision recorded (service-level, unit and e2e).
- Dedicated route, patch-bearing refusal: strengthened — the refusal now
  also pins run/proposal/decision-history/bytes unchanged.
- Cycle-cap consent on a PATCH-BEARING proposal (new fixture): the
  consent is recorded, the run reaches `accepted` via the F5-2 edge,
  the proposal stays `under_review`, no verified provenance is
  conferred, and the workspace bytes stay UNCHANGED — the unified
  refusal does not leak into the consent path and the consent path has
  no application authority.
- BOTH routes refuse a run WITHOUT a proposal (typed 400, nothing
  recorded): the dedicated route, the generic accept and the generic
  reject (the shared policy's current-proposal check + the reject
  branch's binding check).

### Test evidence (this worktree)

- Red first (pre-implementation): the new generic-route regressions
  failed for the expected reasons — the patch-bearing accept SUCCEEDED
  (no throw), the patch-without-review case returned 409 (review gate
  first, no operations check), and the analysis-only accept landed on
  `applying`. Round 1 red: the three state-precondition regressions
  failed with "expected a throw" (the accept was recorded in `reviewing`).
- `npx vitest run tests/integration/review-acceptance.test.ts tests/unit/run-planner.test.ts tests/integration/cycle-decisions.test.ts tests/integration/run-routes.test.ts` — PASS (100 tests).
- `npm run typecheck` — PASS. `npm run lint` — PASS. Prettier on all
  changed files — PASS.
- `npm run test` — PASS (2094 passed | 1 skipped; +10 vs the prior
  2084 — the new regressions incl. the round-1 state-precondition set).
- `npm run build` — PASS.
- `npm run test:e2e` — PASS (81 passed, 37.4s — 27 specs × chromium/
  firefox/webkit, incl. the two generic-route scenarios and the two
  round-1 invalid-state scenarios).
- `npm run test:coverage` + `scripts/check-coverage.mjs` — PASS: all
  134 production modules meet the 90% lines/branches thresholds
  (the new `acceptance-policy.ts` module included).

### Observations and remaining limitations

- The reviewer-dispatch path fails closed on operations WITHOUT complete
  recorded identities/content (`buildReviewerContext` — "the proposed
  identity is not recorded"). That is the intended fail-closed behavior
  (a verified review must reflect the actual change), observed while
  building the patch-bearing cap-pause fixture, which therefore uses
  the proven direct store chain (the same production stores the dispatch
  and the F5-7 e2e seeding use). No change made — out of this slice's
  scope; recorded for the F6 worker-loop work.
- Guarded patch application (authorized intent + three-way preflight +
  verified postimages) remains F6-1/F6-2-owned; until then BOTH
  acceptance routes refuse patch-bearing decisions fail closed.
- Findings 1, 3 and 4 of the full-scope review are separate slices
  (worker correction handoff, production retry timing, integration and
  PR evidence) — not addressed here.

### Review round 1 — request `e7ad4791-8136-47bf-a0f4-96afa1cfc9f4`, REVIEW_FAILED at `670a3bdabd637d22d2dc0e0f7cb43ec862a21a4f`

One P1 finding: the generic route still persisted patch-bearing
acceptance OUTSIDE `awaiting_acceptance` — the pre-persistence policy
evaluation only ran in that state, and `recordDecision` ran
unconditionally afterwards (the reviewer's scenario: a patch-bearing
proposal, the run in `reviewing`, the current run version and the patch
digest → the decision was recorded with no transition). The dedicated
route already refuses the wrong state before policy evaluation.

Remediation (red first — the new state-precondition regressions failed
with "expected a throw"):

- `applyDecision` now fails closed for EVERY ordinary generic accept
  outside `awaiting_acceptance` BEFORE `recordDecision`, with the SAME
  state precondition (and message) as the dedicated route. Generic
  rejection and the ADR 0008 cycle-cap consent semantics are unchanged.
- Regressions added: service-level (patch-bearing accept in `reviewing`
  → typed 400, run/version/proposal unchanged, no decision row or
  `decision.recorded` event, target bytes identical; analysis-only
  accept in `reviewing` even WITH a verified approved review → 400;
  the dedicated route's wrong-state refusal pinned) and HTTP-level
  (the acceptance browser spec, both endpoints, patch-bearing and
  analysis-only invalid-state fixtures). The former unit test pinning
  the record-only behavior was replaced by the refusal regression.
- ADR 0007 bullet extended with the state precondition.

Re-review requested at the remediation SHA (new request ID); verdict
recorded in the mailbox + journal.

### Review linkage

Review requested through the F5 developer mailbox (Tech Lead t20) at
the remediation SHA; the request ID, verdict and dispositions are
recorded in the dispatch result and the developer review journal, per
the remediation queue's handoff contract. The Tech Lead verifies BOTH
routes at the remediation SHA against the original report's finding 2.

**Verdict: REVIEW_PASSED** — request `5a66e80b-79f6-483f-ac80-923397016ca1`
at `c05674c0525eaa91f562f6492dc286c2c3d7e529` (round-1 remediation head):
both endpoints refuse ordinary acceptance outside `awaiting_acceptance`
BEFORE recording a decision; inside the window both use the same
patch-refusal policy; analysis-only acceptance and cycle-cap consent
remain intact (Tech Lead verified the test evidence without rerunning
the suites; the verdict is in the mailbox + journal; journaled
REVIEW_PASSED_CONSUMED). Slice 1 closed; findings 1, 3 and 4 + the
final full-head verdict remain open (slices 2-4).

## Slice 2 — Complete the worker correction handoff (finding 1, P1)

**Status: review round 1 REVIEW_FAILED at `0f9c98e` — remediation pending
(2×P1, 2×P2 + follow-ups; see the review round 1 section below).**

### Original finding

Finding 1 (P1): the correction loop never delivers its inputs to a
worker invocation. Actionable findings return the run to `executing`;
the run detail and fix-cycle diff endpoints expose the revision-bound
inputs to signed-in HTTP callers; production provider calls cover only
planning and review; the tests validate endpoint fetching and drive
subsequent revisions via fixtures. The session-endpoint interpretation
has no identified scope approval. Spec requirement (technical
specification): "On actionable findings, send the full findings and
relevant diff to the worker through the permitted provider route,
constrain fixes to the approved scope and review the next proposal."
Plan F5-2: "Create a new immutable proposal and a new reviewer
invocation for each revision."

### Delivered change

- **One policy-gated worker handoff** — new `src/server/worker/`
  module (`correction-handoff.ts` + `correction-response.ts` +
  `errors.ts`), migration v31 (`worker_handoffs` durable record),
  `POST /api/v1/runs/:id/worker/correction` (async claim-then-apply,
  strict body) + `POST /api/v1/runs/:id/worker/correction/cancel`
  (the explicit recovery path). ADR 0012 records the contract.
- **Delivery through the permitted provider route:** the handoff
  delivers the FULL findings + limitations + suggested corrections,
  the failed/skipped recorded checks, the bounded revision-scoped diff
  (the SAME content-verified builder the diff route uses — only the
  bound proposal's own operations), the approved (frozen) plan and the
  current-proposal binding through the WORKER provider role — gated
  exactly like the reviewer dispatch (provider configured, route
  resolved, local-only policy, capability probe; denials fail closed,
  probe/capability denials recorded auditable on the handoff).
- **Fresh immutable revision:** the worker's response is validated as
  untrusted output (versioned bounded contract); the validated
  correction becomes the FRESH IMMUTABLE proposal (new digest, run ->
  `reviewing`) in the SAME transaction as the handoff completion
  (all-or-nothing). The handoff record carries the result + the new
  proposal binding. The SEPARATE review of that revision is the
  existing verified reviewer dispatch (a new reviewer invocation for
  each revision) — the loop stays operator-driven step by step; no
  automatic chaining. The handoff NEVER applies file changes (guarded
  application is F6-owned; the workspace bytes are asserted unchanged).
- **Barrier + restart + cancellation:** single active handoff per run
  (partial unique index — the database-level barrier; a second dispatch
  conflicts); the durable row is the restart evidence — the startup
  reconciliation (wired into the server entry) NEVER auto-re-dispatches
  (a dispatched row with a newer proposal was applied through another
  path — recorded completed; otherwise the barrier holds and the
  explicit cancellation is the recovery). The run-cancel boundary
  requests the handoff cancellation atomically; the in-flight call is
  aborted AFTER the transaction commits (K4); a late response is NEVER
  applied (the finalize re-checks the claim, the bound candidate and
  the run state — the stale-completion gates).
- **Lean failure semantics (documented deviation, ADR 0012):** a local
  settlement without an observed response records a terminal
  `provider_settlement_uncertain` failure instead of the reviewer's
  durable uncertainty barrier — the handoff's only effect is an internal
  record (no external side effect to reconcile), so releasing the
  barrier is safe (a retry can never duplicate state).
- **Run detail:** additive `workerHandoff` field (the barrier holder,
  visible regardless of run state).

### Changed entry points

- `src/server/worker/correction-handoff.ts` (new — the handoff service
  - store + reconciliation), `correction-response.ts` (new — the
    untrusted-output contract), `errors.ts` (new — the typed 409)
- `src/server/db/migrations-worker-handoffs.ts` (new — v31) +
  `migrations-baseline.ts` (registered)
- `src/server/board/events.ts` (the `worker.handoff.*` event types)
- `src/server/routes/runs.ts` (the two routes; the run-cancel
  integration; the run-detail field)
- `src/server/index.ts` (the startup reconciliation)
- Schema pins updated for v31: `auth-migrations`, `sqlite-driver`,
  `board-persistence`, `workspace-registration`, `retention-inventory`
  (the 35-table inventory — `worker_handoffs` added, no retention
  category of its own)
- Tests: `tests/integration/worker-correction-handoff.test.ts` (new —
  33 service-level tests), `tests/integration/worker-correction-routes.test.ts`
  (new — 11 route tests), `tests/unit/worker-correction-response.test.ts`
  (new — 16 parser tests)
- Docs: `docs/decisions/0012-worker-correction-handoff.md` (new),
  this record, the M0-06 evidence update (f5-7-integration-evidence.md)

### Regressions (derived before the implementation — red first)

The new-feature red was the module-missing import failure + the route
404s; the behavior regressions then drove the implementation:

- ALLOWED route: the worker role call carries the FULL findings +
  limitations + suggested corrections + the revision-scoped diff entry
  (the bound proposal's own path) + the approved frozen plan + the
  current-proposal binding; the validated correction submits the FRESH
  immutable proposal (new digest; the original kept; the run ->
  `reviewing`); the workspace bytes UNCHANGED; the events record the
  chain. The NEXT revision receives a SEPARATE verified review bound to
  the NEW digest (a new reviewer invocation — the existing verified
  path).
- DENIED routes: local-only denial (403, before the claim), unconfigured
  provider (409, before the claim), capability denial (recorded on the
  handoff with probe evidence; run stays usable), outside the fix-cycle
  window (typed 409/400, no claim), unknown run (404).
- NO DUPLICATES: a second dispatch while one is active conflicts (the
  barrier); the claimed row survives a restart; the reconciliation
  NEVER auto-re-dispatches (a newer proposal -> recorded completed;
  otherwise the barrier holds); the explicit cancellation is the
  recovery (a fresh dispatch then proceeds).
- CANCELLATION: a run cancelled during the handoff terminalizes it;
  the late response submits NOTHING; a handoff cancelled DURING the
  call (with or without a transport failure) reports not-applied; the
  run-cancel boundary cancels the active handoff atomically (post-commit
  abort).
- STALE completion: a competing proposal before/during the call blocks
  the completion (`stale_candidate` pre-send / finalize); a direct run
  cancellation fails `stale`; a settings change (revision bump or
  hand-edited same-revision drift: policy revoked / route changed /
  route unresolvable) fails closed (`settings_drifted` /
  `policy_revoked`).
- INVALID worker output: recorded `invalid_output`, never a proposal,
  never a finding; the run stays usable (the barrier released).
- Provider failures: observed transient (503) -> `provider_transient`;
  observed permanent (400) -> `provider_error`; auth-infrastructure
  probe failure -> `provider_error`; local settlement without an
  observed response -> `provider_settlement_uncertain` (terminal,
  barrier released); unreachable endpoint -> `probe_error`.
- The response contract: every rejection branch + bounds pinned
  (16 unit tests — unknown fields, schema version, bounds, types).
- HTTP wiring: the guards (401/403/400/unknown-field), the duplicate
  replay, the local-only dispatch, the cancel route (no-active refusal,
  in-flight cancellation, run-cancel integration), the run-detail
  field.

### Test evidence (this worktree)

- `npx vitest run` (the three new suites): **62 passed**.
- `npm run test`: **2156 passed | 1 skipped (2157)** (+62 vs the prior
  2094 — the new handoff suites; no regressions; the schema pins for
  v31 updated).
- `npm run test:coverage` + `scripts/check-coverage.mjs`: **all 138
  production modules meet the 90% lines/branches thresholds** (the new
  worker modules: correction-handoff 90.7% branches / 96% statements
  after the defensive-branch cleanup — the remaining uncovered
  branches are provably unreachable defensive paths documented in the
  module; correction-response 100%/100%).
- `npm run test:e2e`: **81 passed** (27 specs x chromium/firefox/webkit —
  no e2e changes; the handoff is evidenced at the integrated-API level,
  the provider-less e2e environment cannot drive a provider role call
  through the UI — recorded in the M0-06 evidence).
- `npm run typecheck` 0 errors; `npm run lint` (--max-warnings 0) 0;
  Prettier on all changed files; `npm run build` OK.

### Observations and remaining limitations

- **Usage consumption is NOT persisted for handoffs** in this slice:
  the `invocation_usage` registry is reviewer_invocations-specific
  (FK); extending usage recording to handoffs needs a migration +
  decision (recorded as a follow-up in the M0-06 evidence).
- **The handoff is operator-triggered** (no UI control yet) — the route
  surface + the production service wiring are the slice's deliverable;
  the UI trigger is recorded as a follow-up.
- The loop stays operator-driven (no automatic chaining of the review
  dispatch after the handoff) — consistent with the product's
  approval-heavy design (plan approval, command grants, review dispatch
  and acceptance are each explicit steps).
- Current-candidate determination inside the handoff module uses ROWID
  order (the `(created_at, id)` order has an arbitrary UUID tiebreak
  under clock ties); under a pathological tie with the reviewed
  fix-cycle context the handoff fails closed (stale candidate), never
  applying the wrong revision.
- Guarded patch application remains F6-1/F6-2-owned; the handoff never
  applies file changes.
- Findings 3 and 4 + the final full-head verdict remain separate slices.

### Review linkage

Review requested through the F5 developer mailbox (Tech Lead t20) at
the remediation SHA; the request ID, verdict and dispositions are
recorded in the developer review journal, per the remediation queue's
handoff contract. The Tech Lead verifies the production wiring (the
route + the service + the startup reconciliation) against the original
report's finding 1 and the M0-06 evidence update.

### Review round 1 — request `9fceff8d-566d-4bf3-8133-bcdcc73ffb55`, REVIEW_FAILED at `0f9c98e1c2e21cabec3673f3efa8e0346a4b5c04`

The reviewer confirmed the route wiring (the authenticated/CSRF-gated
route reaches `dispatchWorkerCorrection` and `callRole('worker')` with
the revision-scoped diff, findings, recorded checks and frozen plan;
GitHub confirms PR #19 at the exact candidate + base; `git diff
--check` clean) and the analysis-only submission path — but "the
complete correction loop and M0-06 claim remain open". Findings:

1. **P1 — a patch correction can drop the entire patch.** The
   correction contract is prose-only; for a patch-bearing candidate
   with no other pending intents, even a valid answer assembles a new
   ANALYSIS-ONLY proposal (the proposal assembler excludes the
   consumed intents and picks up unrelated pending intents or an empty
   patch) — there are no corrected proposed bytes to review. Required:
   carry machine-validated corrected intents/content through the
   approved-scope proposal machinery, bound to this handoff, assembled
   atomically as those exact intents; workspace bytes untouched; an
   integrated HTTP test with a patch-bearing input + corrected
   non-empty immutable output + a separate review of its ACTUAL
   corrected diff/digest; out-of-scope output refusal. Until then,
   qualify the M0-06 row as provider delivery + analysis-only revision
   evidence.
2. **P1 — the claim binds a plan ID, but send/finalize do not establish
   that it is still the current approved plan / execution epoch.** A
   replan + return to executing while the probe or provider response is
   outstanding can transmit old-scope context or accept its result
   under a different plan without a new candidate appearing. Required:
   pin the execution version + current frozen plan at claim; revalidate
   before transmission AND transactionally at completion; bind the
   submission to that same plan; replan/reapproval regressions (with
   the current proposal unchanged) at BOTH boundaries.
3. **P2 — restart fabricates successful completion from unrelated
   proposal activity.** The reconciliation marks a dispatched handoff
   completed using ANY different latest proposal, with no evidence the
   worker returned or that its response produced that proposal (the
   current restart test pins the false attribution). Required: preserve
   the unresolved barrier OR record a distinct SUPERSEDED disposition
   with no worker-result claim; a restart regression with a pre-send
   claim + an independent proposal submission (no re-dispatch, no
   fabricated completion). (Cancellation-after-commit + status-based
   rejection of late responses: verified in source. Terminal provider
   settlement uncertainty: acceptable for a tool-less call IF the
   explicit retry's possible duplicate provider spend is preserved and
   restart never silently retries.)
4. **P2 — new worker records bypass retention.** `worker_handoffs`
   (no-FK table; model output + probe/failure evidence + proposal
   links) is omitted from the retention preview/count/deletion rules
   (ADR 0010 categories cover reviewer rows only). Required: extend the
   ADR 0010 category, preview/count + deletion protection rules, with
   authenticated deletion + recovery retention regressions.

Follow-ups recorded by the reviewer: usage persistence is REQUIRED
where the provider supplies usage (technical specification) — the
reviewer-specific FK explains the work but is not approval to omit
worker usage from F5 metrics; track an owner + acceptance disposition
before final F5; test observed + missing worker usage in metrics.
Browser-driven M0-06 + usable UI triggering remain open for integration
or explicit scope disposition (the HTTP operator trigger is sufficient
for reviewing the route wiring in this slice). The M0-06 update
currently overstates patch correction and treats the metrics gap as
settled (qualify per finding 1).

After fixes: rerun worker-correction-handoff, worker-correction-routes,
worker-correction-response, retention routes/lifecycle + metrics suites
plus the full gate; request independent review against the new SHA.
(The reviewer ran no suites and edited no project files; the verdict is
in the mailbox + journal.)

### Remediation round 1 — implemented (request `9fceff8d` findings)

**Status: implemented; independent re-review pending.** All four findings +
the usage follow-up are addressed (ADR 0012 amendment + ADR 0010 amendment
record the contract changes):

- **P1-1 (patch corrections travel through the proposal machinery):** the
  correction response contract is schema version 2 — an optional `operations`
  array (`file_create`/`file_edit`/`file_delete`; content corrections only —
  a move is structural and refused). Every relPath is machine-validated
  against the APPROVED SCOPE (the bound proposal's recorded paths + the
  frozen plan's change paths + move destinations) — out-of-scope output is
  refused (`out_of_scope_output`, nothing recorded). A patch-bearing
  candidate MUST carry corrected operations (a prose-only response would
  drop the patch → `invalid_output`); an analysis-only candidate MUST NOT
  add file operations. The corrected intents/content are recorded through
  the production machinery (`recordOperationIntent`/`recordOperationPaths`/
  `storeProposedContent` — workspace bytes UNTOUCHED) and assembled EXACTLY
  via the assembler's new explicit `operationIds` selection (validated:
  exists / belongs to the run / file operation of THIS plan revision /
  unconsumed — fail closed). Bounds: ≤50 ops, ≤256 KiB content each, ≤2 MiB
  total, safe relative paths.
- **P1-2 (plan/execution-epoch binding):** the claim PINS the run's
  `stateVersion` + the current approved (frozen) plan revision (migration
  v32 columns); the pre-transmission AND the transactional finalize rechecks
  compare against the pins (`stale_epoch`/`plan_drifted`, BOTH boundaries —
  regressions: a replan cycle during the probe → stale_epoch; a new frozen
  revision during the probe → plan_drifted; the same two DURING the call →
  the finalize fails closed). The context delivers the PINNED current
  approved plan; the corrected intents are recorded under the pinned
  revision; the submission assembles under the latest frozen revision (the
  pin equates them at completion).
- **P2-3 (restart never fabricates a completion):**
  `reconcileWorkerHandoffsOnStartup` no longer completes a stranded handoff
  from unrelated proposal activity — every dispatched row keeps its barrier;
  the explicit cancellation is the only recovery; a restart never silently
  re-dispatches. The startup hook recognizes + counts stranded rows.
  Regression: a pre-send claim + an INDEPENDENT proposal submission → the
  row stays dispatched (no result-proposal claim), no re-dispatch, the
  cancellation recovers (the old test pinned the false attribution —
  rewritten).
- **P2-4 (retention coverage):** `worker_handoffs` + `worker_handoff_usage`
  join the ADR 0010 contract — terminal rows are deletable with the
  project's terminal history (preview counts + deletion rules); dispatched
  rows are PRESERVED (their runs are protected from eligibility — the
  `protectedRunNotExists` worker_handoffs clause).
- **Usage follow-up:** worker usage IS persisted (migration v32
  `worker_handoff_usage`; the finalize persists the provider's usage verdict
  atomically with the completion — statuses recorded/missing/invalid; the
  absence of a row is the legacy `missing` verdict). Regressions: observed
  (recorded + tokens), missing, invalid-cost. The METRICS inclusion of
  non-reviewer (planning + worker handoff) usage is tracked with an OWNER +
  ACCEPTANCE DISPOSITION before final F5: owner = TechLead (the M0-10
  metrics model is reviewer-invocation-centric — token aggregation/model
  filters/phase timing key off reviewer invocations); acceptance = the final
  full-head F5 verdict must either include worker (and planning) usage in
  the metrics projection or record an explicit accepted-gap disposition.
  The service-level usage-persistence regressions are the testable part
  landed now.
- **Contract/test surface:** the worker system prompt teaches the v2
  contract (operations + scope rules); the integrated HTTP test covers the
  reviewer's required scenario (patch-bearing input → corrected non-empty
  immutable output → separate review of its ACTUAL corrected diff/digest);
  the parser unit suite covers every operations rejection branch; the
  `privateDataDir` test-injection pass-through (handoff deps + route opts)
  isolates the corrected-content recording in the in-memory test
  databases.

Evidence (this worktree): the worker suites (service + route + parser) +
retention + metrics suites green; `npm run test:coverage` — **all 139
production modules meet the 90% lines/branches thresholds**
(correction-handoff 90.3% branches / 95.4% statements; correction-response
100%/100%). Next: independent re-review at the new SHA.

### Review round 2 — request `d6fa5c94-9dc1-47f2-a234-4cb9e6018a16`, REVIEW_FAILED at `e64a8005c457448e86baa0856670b6d0ebf49008`

The reviewer verified the PR #19 head/base + parent through GitHub/Git,
`git diff --check` clean, the patch-to-patch route + separate review
present, P1-2 resolved (the execution-version/current-plan drift checks at
correction-handoff.ts:893/:910/:1116/:1133), P2-3 resolved (startup counts
stranded rows, retains the barrier, no completion inference :587), P2-4's
core SQL present (counts/deletes terminal worker rows, protects dispatched).
FIVE findings remain (round-2 remediation):

1. **P1 — corrected-operation authorization is path-only and can widen the
   approved operation** (correction-handoff.ts:1219-1250): any allowed
   response kind at any path in the union of the old proposal + current plan
   (including move destinations). The established gate distinguishes
   approved operation/path/destination (workspace/tools.ts:498, :872-899):
   an edit-approved path must not become delete; a path found only in a
   SUPERSEDED proposal must not carry a new intent under the current frozen
   plan. The direct recording also uses `absent` for any unbound path, gives
   edits mode 0644 and emits no explicit absent postimage for deletes
   (:1283-1320) — incorrect identities for supported existing-file
   edits/deletes + lost executable metadata. Required: enforce the current
   approved action/path contract using the existing operation authorization
   + identity rules; preserve the correct base + mode; require explicit
   approval for structural changes. Tests: wrong-kind on an approved path,
   old-scope-only paths following a replan, edit/delete base + postimage,
   executable mode through HTTP. M0-06 cannot claim complete approved-scope
   validation yet.
2. **P1 — analysis-only correction can assemble unrelated pending patch
   intents**: :1198 rejects response operations for an analysis-only input,
   but :1332 OMITS operationIds when the correction generated none →
   proposals/store.ts:465-495 collects ALL unconsumed file intents for that
   plan by default — a pending intent staged independently becomes part of
   the handoff's result. Required: ALWAYS pass the explicit operation ID
   set, including []; API regression: a pending intent → the resulting
   proposal stays analysis-only + the pending intent remains unconsumed.
3. **P2 — corrected content bypasses the content-store registration fence**:
   :1290-1311 publishes bytes via storeProposedContent but omits
   `contentStore: true` on the after identity (operations.ts:507-521,
   :538-554 + workspace/tools.ts:930-945 convention). Required: reuse the
   marked identity publication + registration path; correction-specific
   content claim/reuse + cleanup regression with byte readback.
4. **P2 — retention preview hides the stranded handoffs it protects**:
   preview.ts:170-174 excludes every run with a dispatched handoff from
   eligibleRuns, then :364-372 counts dispatched handoffs only among
   eligibleRuns → the unresolved_worker_handoffs exclusion always reports
   zero. Required: compute the exclusion from the scoped history BEFORE the
   protection filter; authenticated preview/delete tests demonstrating a
   nonzero protected count + survival of dispatched handoff evidence +
   terminal handoff/usage cleanup. Correct the M0 evidence attribution until
   those tests exist.
5. **P2 — worker usage is persisted only for successful proposal completion**:
   :1023 captures observed usage, but :1150-1250 + the earlier stale gates
   can settle the handoff after the provider responds WITHOUT storing it
   (the only persistence is at :1350). Required: preserve observed usage
   with the applicable terminal verdict (as the reviewer path does); test
   observed usage on invalid or refused output. M0-10 tracking has an owner
   + explicit final acceptance point and SATISFIES the tracking request but
   does not close the projection gap — require inclusive metrics evidence or
   recorded scope approval at the final F5 gate; browser/UI evidence remains
   open.

The reviewer inspected the source + tests, ran no suites, made no project
edits. Next: round-2 remediation of the five findings, then independent
re-review at the new SHA.

### Remediation round 2 — implemented (request `d6fa5c94` findings)

**Status: implemented; independent re-review pending.** All five findings +
the usage follow-up are addressed (ADR 0012 round-2 amendment records the
contract changes):

- **P1-A (the corrected-operation authorization was path-only):** the
  handoff now enforces the ESTABLISHED operation-authorization rule
  (`workspace/tools.ts` requireApprovedChange/matchesChange) — every
  corrected operation must match an approved change of the CURRENT frozen
  plan (the change operation AND the folded path). An edit-approved path
  cannot become delete; a SUPERSEDED-proposal-only path carries no new
  intent (`operation_not_approved`); structural changes (move) are never
  authorized by a correction. The identity rules follow the established
  beforeIdentity/mode conventions: the base = the bound proposal's base or
  the real workspace file's FACTS (existence + mode — never `absent` for an
  existing-file edit/delete); an edit PRESERVES the source mode (the
  executable bit follows); a create uses the default; a delete carries the
  EXPLICIT `{kind:'absent'}` postimage. The workspace guard is created
  LAZILY (an analysis-only correction never touches the workspace
  filesystem).
- **P1-B (analysis-only corrections could sweep unrelated pending intents):**
  the submission ALWAYS passes the explicit operation set — including `[]`
  for an analysis-only correction (the fresh proposal stays analysis-only;
  the unrelated pending intent remains unconsumed).
- **P2-C (corrected content bypassed the content-store registration fence):**
  the proposed after identity carries the `contentStore: true` provenance
  marker (the retention fence + claim release scope to marked identities).
- **P2-D (the retention preview hid the stranded handoffs it protects):**
  the `unresolved_worker_handoffs` exclusion is now computed from the
  project's SCOPED HISTORY (all its runs) BEFORE the terminal/protection
  filters — a dispatched handoff on an in-progress run is recognized
  (non-zero protected count); its evidence survives, terminal handoffs/usage
  are cleaned with the terminal history.
- **P2-E (worker usage persisted only on successful completion):** the
  observed usage verdict is persisted IMMEDIATELY at response time (every
  terminal path settles with the usage already recorded; a call that threw
  observed nothing). The METRICS inclusion of non-reviewer usage remains
  tracked with an owner + acceptance disposition before final F5 (owner =
  TechLead; acceptance = the final full-head F5 verdict must include it or
  record an explicit accepted-gap disposition).

Tests (this worktree): the worker suites grow to 62 service + 12 route +
16 parser tests — the operation-authorization regressions (wrong-kind on an
approved path, SUPERSEDED-scope-only after a replan, the directory-target
refusal, the mode preservation + the mode-undefined fallback, the
absent/real base identities), the P1-B analysis-only no-sweep regression,
the P2-E usage-on-invalid/refused-output regressions, the abort-controller
hit, and the P2-D retention preview/delete regressions (non-zero protected
count + dispatched-evidence survival + terminal cleanup). `npm run test`
**2197 passed | 1 skipped** (108 files, no regressions);
`test:coverage` — **all 139 production modules meet the 90% lines/branches
thresholds** (correction-handoff ≥90% branches; the remaining uncovered
branches are the documented unreachable defensive paths + the platform-
specific executable-bit / case-folding sides covered on the Linux CI).
typecheck 0 / lint 0 / prettier clean / build OK / e2e 81 passed.

Next: independent re-review at the new SHA (the five findings + the
follow-up dispositions).

### Review round 3 — request `b8d2b461-f018-4502-a750-8afe7ae7c3b8`, REVIEW_FAILED at `719c62ab02de4acd5388ac4be7dab11ee1792fa6`

The reviewer verified the PR #19 head/base + parent through GitHub/Git and
`git diff --check` clean. **VERIFIED FIXED:** P1-B (the submit always
supplies `operationIds` — `correction-handoff.ts:1492`; the test pins an
empty result alongside an unconsumed pending intent); P2-C (the proposed
after identity carries `contentStore:true` via `recordOperationPaths`
`:1453`); P2-D (scoped-history counting precedes the eligible-run early
return; `project-retention-routes.test.ts:713-821` verifies the nonzero
protected count + preservation + terminal cleanup); P2-E (usage persisted
before the stale/output disposition `:1115`, with invalid/refused coverage);
P1-A's operation-kind + current-plan path check is present; the metrics
owner + final acceptance checkpoint satisfy the tracking follow-up (actual
inclusive projection or explicit scope approval remains required at the
final F5 gate; UI/browser integration remains open).

**TWO new P1 findings remain (round-3 remediation):**

1. **P1 — the new existing-file fallback produces edit/delete revisions the
   verified reviewer cannot review** (`correction-handoff.ts:713-727`): it
   records only METADATA when a current-plan edit/delete targets a file
   absent from the previous proposal, but `review/dispatch.ts:529-564`
   requires a valid base SHA-256 digest + corresponding stored bytes for
   every file base — even an ordinary small regular file following the
   fallback yields a revision that fails verified reviewer context
   construction. The existing workspace identity path captures a verified
   handle read + digest + marked private snapshot for a bounded base
   (`workspace/tools.ts:792-846`). Required: reuse the production
   base-evidence path (including content-store provenance + the
   registration fence) OR fail the handoff before revision submission if
   reviewable evidence cannot be captured; add integrated production HTTP
   coverage from a patch-bearing candidate through an approved
   existing-file edit/delete on a path absent from the bound proposal + a
   separate successful review receiving the correct base bytes + corrected
   digest. Until then the M0-06 row is QUALIFIED (see
   `f5-7-integration-evidence.md`) to distinguish the covered bound-base
   path from the broken fallback.
2. **P1 — guard refusals can become absent preimages + already-bound paths
   skip the guard entirely** (`correction-handoff.ts:713-717` conflates
   `!resolved.ok` with `!resolved.exists`; `:1418-1424` resolves only when
   no stored base exists). The guard explicitly refuses protected paths +
   invalid file identities (`path-guard.ts:206+`), while the standard
   writer resolves every target, requires existence for edit/delete +
   refuses an existing create target (`tools.ts:872-899`). The new path
   recognizes the current plan's action/path match but can still record a
   proposal for an approved edit/delete with an absent or refused target,
   or a create at an existing target. Required: run the operation-aware
   path guard for EVERY corrected target before publishing/recording
   intents, propagate refusals separately from absence, enforce the
   create/edit/delete target conditions, use the guard-canonical path
   consistently (incl. folded bound-base lookup on case-insensitive
   filesystems); preserve the original base evidence where applicable
   without treating it as evidence the current path satisfies the guard;
   preserve unchanged original bytes; add regressions for bound + unbound
   invalid targets (protected/link refusal, missing edit/delete, existing
   create) + a case-folded base match.

The reviewer inspected the source + tests, ran no suites, edited no tracked
files. Next: round-3 remediation (the production base-evidence path + the
operation-aware guard for every target), then the worker-correction /
workspace-tools / review-dispatch / content-registration suites + the full
coverage gate at the new SHA, then independent re-review before closing
slice 2.

### Remediation round 3 — implemented (request `b8d2b461` findings)

**Status: implemented; independent re-review pending.** Both round-3 P1
findings are addressed (ADR 0012 round-3 amendment):

- **P1 — the existing-file fallback produced unreviewable revisions:** the
  handoff now REUSES the PRODUCTION base-evidence path (`workspace/tools.ts`
  `beforeIdentity` — `readVerifiedFile` verified handle read + content
  digest + the base bytes published to the content store + the `contentStore`
  marker), so the verified review path can deliver an identity-verified base
  snapshot (`review/dispatch.ts` requires a valid base digest + stored bytes
  for every file base). A non-regular target / above-bound base / vanished /
  identity-raced file / content-store failure is a typed refusal — the
  handoff FAILS BEFORE submission (never an unreviewable revision).
  `readVerifiedFile` is EXPORTED from tools.ts for the reuse (no
  reimplementation of the security-critical verified read).
- **P1 — guard refusals could become absent preimages + bound paths skipped
  the guard:** the operation-aware path guard (`resolveToolPath` with the
  per-operation existence requirement) now runs for EVERY corrected target
  (bound or unbound) BEFORE recording — the guard's refusals (protected
  paths, link/symlink/hard-link/special-file identities, shape; for
  edit/delete a MISSING target) propagate SEPARATELY from an absence (typed
  `operation_not_approved`, never an `absent` preimage); the create/edit/
  delete target conditions hold (edit/delete MUST exist; a create at an
  EXISTING target is refused); the bound-base lookup is FOLDED
  (case-insensitive); the original base evidence is preserved where
  applicable without treating it as evidence the current path satisfies the
  guard; the original workspace bytes are never modified. The recording was
  restructured into a VALIDATION pass (guard + target conditions + base-
  evidence capture for every operation — a failure records NO intent) then
  a RECORDING pass (no orphaned pending intents on a failed operation).

Tests: the worker suites are at 66 service + 12 route + 16 parser tests —
the round-3 regressions (the production base evidence for an existing
unbound target — digest + stored bytes + marker; the MISSING edit/delete
guard refusal; the EXISTING create refusal; the base that cannot be
published (no private dir) / above the write bound; the DIRECTORY-target
refusal) + the INTEGRATED HTTP test (patch-bearing candidate → approved
existing-file edit on a path absent from the bound proposal → separate
successful review). `npm run test` **2202 passed | 1 skipped** (108 files,
no regressions); `test:coverage` — **all 139 production modules meet 90%
lines/branches** (correction-handoff ≥90% — the remaining uncovered branches
are the documented unreachable defensive paths + the platform-specific
executable-bit / case-folding sides the Linux CI covers). typecheck 0 / lint
0 / prettier clean / build OK / e2e 81 passed. The M0-06 evidence
qualification (the broken fallback) is LIFTED (the fallback now captures the
production base evidence, verified by the integrated HTTP test).

Next: independent re-review at the new SHA (the two round-3 P1 findings),
then the final full-head F5 verdict.

### Review round 4 — request `c59d03c8-4d25-478a-8dcc-a26d2ed31bce`, REVIEW_FAILED at `18d882a240476890f338c3119c67107401f45e2a`

GitHub confirms the exact PR #19 head + base `e334d9f`; local parent
`eeca614`; `git diff --check` clean. **RESOLVED:** the round-3 unbound-base
finding is resolved for the reviewed path — `captureBaseEvidence` uses the
existing verified handle reader, publishes bounded base bytes with SHA-256 +
content-store provenance, and refuses failed captures; the
worker-correction-routes HTTP test (:593) demonstrates a fresh edit on an
existing unbound path + original bytes unchanged + a separate verified
review. The metadata-only fallback qualification is LIFTED for that path.
The second round-3 finding is PARTIAL: the guard runs for bound + unbound
targets + handles missing edit/delete + occupied create separately; folded
lookup exists — but guard success alone does not guarantee a regular file.

**ONE new P1 remains (round-4 remediation):**

- **A directory replacement at a bound edit/delete target passes the new
  validation** (`correction-handoff.ts:1463-1532`): `path-guard.ts:346-388`
  returns `ok:true` for directories; the validation checks guard success +
  create existence, then takes a STORED base at `:1504-1509` WITHOUT
  requiring the current resolved target to be a regular file (only
  `captureBaseEvidence` `:751-760` — the unbound fallback — checks isFile).
  If a previously reviewed regular file is replaced by a directory before a
  correction, the bound-base branch can record an edit/delete proposal for
  that directory (the reviewer can still read the old stored file evidence;
  the original bytes are not mutated, but the proposal violates the
  regular-file target contract). Also `:1532` + the recording loop retain
  the provider's path spelling rather than the guard-normalized relPath.
  Required: validate regular-file status for EVERY edit/delete BEFORE
  choosing a base, keep guard refusals separate, and carry the
  guard-normalized path into lookup + recording. Add bound edit + delete
  regressions using a directory replacement (typed refusal, no corrected
  intent/proposal, unchanged workspace) + a supported normalized-path case;
  retain the existing missing/existing-target tests. **Keep M0-06 qualified
  for the remaining target-validation gap** (see `f5-7-integration-evidence.md`).

The reviewer ran no suites + edited no project files. Next: round-4
remediation (the regular-file validation for every edit/delete + the
guard-normalized path), then the worker-correction / workspace-tools /
review-dispatch / content-registration suites + the full coverage gate at
the new SHA, then independent re-review.

### Remediation round 4 — implemented (request `c59d03c8` finding)

**Status: implemented; independent re-review pending.** The round-4 P1
(directory replacement at a bound edit/delete target) is addressed (ADR 0012
round-4 amendment):

- **Regular-file validation for EVERY edit/delete BEFORE the base selection:**
  the guard resolves directories `ok`, so a previously reviewed regular file
  REPLACED by a directory before the correction is now refused by a
  regular-file validation placed BEFORE the base selection (the bound-base
  branch no longer takes the stored base for a directory target). The
  refusal is a typed target condition (`operation_not_approved`), separate
  from the guard's own refusals — never collapsed into an `absent` preimage.
- **The guard-canonical (normalized) relPath is carried into the bound
  lookup AND the recording** — the provider's path spelling is no longer
  retained (the guard normalizes backslashes / `./` / redundant separators;
  e.g. `src\x.ts` → `src/x.ts`).

The recording remains restructured into the VALIDATION pass (guard + target
conditions + base-evidence capture for every operation — a failure records
NO intent) then the RECORDING pass.

Tests: the worker suites are at 69 service + 12 route + 16 parser tests —
the round-4 regressions (the bound EDIT directory replacement, the bound
DELETE directory replacement — both typed refusals with no corrected
intent/proposal + unchanged workspace — and the guard-normalized relPath
case, the provider's backslash spelling normalizing to the forward-slash
path); the existing missing/existing-target tests are retained. `npm run
test` **2205 passed | 1 skipped** (108 files, no regressions);
`test:coverage` — **all 139 production modules meet 90% lines/branches**
(correction-handoff ≥90%). typecheck 0 / lint 0 / prettier clean / build OK
/ e2e 81 passed. The M0-06 evidence qualification (the round-4
directory-replacement gap) is LIFTED (the regular-file validation now guards
every edit/delete target before the base selection).

Next: independent re-review at the new SHA (the round-4 finding), then the
final full-head F5 verdict.

### Review round 5 — request `bdff95fb-53a1-4a72-a1c6-20b4de16a11b`, REVIEW_PASSED at `3c1e784a60a7cfc448f9ad1849eb6541688c502e` — SLICE 2 CLOSED

The reviewer verified the live PR #19 head `3c1e784` + base `e334d9f`
(GitHub metadata) + parent `e1dfbc8` (local); `git diff --check` passed.
**The round-4 P1 is RESOLVED** — `correction-handoff.ts:1499-1559`: the
operation-aware guard is followed by a regular-file requirement for EVERY
edit and delete BEFORE the folded bound-base lookup or unbound base capture;
failure settles the handoff with `operation_not_approved` before creation of
any correction intent; the guard refusal and the create-target precondition
remain separate; the guard-normalized relPath is used in the lookup and
carried into both content and delete recording branches (`:1588-1660`). The
added bound edit + bound delete directory-replacement regressions + the
normalized-path regression were reviewed; the prior unbound base-evidence
HTTP regression + separate verified review remain. **NO BLOCKING FINDINGS
remain in this slice at the exact SHA.**

**Slice 2 (finding 1 — the worker correction handoff) is CLOSED** (REVIEW_
PASSED at `3c1e784`; slice 1 closed earlier at `c05674c`). The M0-06
directory-replacement qualification is lifted (its guard/normalization
claims match the service evidence; for precision the integrated HTTP
corrected-revision + distinct reviewer cases live in
worker-correction-routes.test.ts, the service regressions in
worker-correction-handoff.test.ts).

**OPEN (tracked, out of slice 2):** the M0-06 browser/usable-UI evidence,
the M0-10 inclusive usage projection or explicit approved disposition, and
the guarded application (F6-owned). The verdict closes SLICE 2 only — the
reviewer directs: continue the remaining remediation (the original review's
findings 3 and 4) + obtain the final full-head independent F5 verdict.

**SLICE 4 UPDATE (finding 4 + the M0-06/M0-10 reconciliation):** the OPEN
items tracked above are addressed in `docs/dev/done/f5-7-integration-evidence.md`
(the slice-4 section): the CI attribution is corrected (Actions-API-verified),
the evidence is recorded by entry point and revision, the merge-sequencing
deviation + ADR 0009 disposition are reconciled, and the F6-owned /
platform-limitation / unverified buckets are kept distinct. The M0-06
browser/usable-UI evidence, the M0-10 inclusive usage projection, and the
integrated browser lifecycle + keyboard consent e2e were SURFACED as criteria
requiring an explicit scope decision; the owner (TechLead) directed **"proceed"
(2026-12-17)**, approving the recommended OWNER-APPROVED DISPOSITION for each
(deferred items tracked as OPEN follow-ups — f5-7-integration-evidence.md
section 5; never claimed as delivered). Slice 3 (finding 3, the production
retry timing) is COMPLETE — REVIEW_PASSED at `40264ed` (round 2, request
`1f848465`; the round-1 findings remediated at `3ab8ddc`). **Slice 4 (finding
4 + the M0-06/M0-10 reconciliation) is COMPLETE — REVIEW_PASSED at `bc95258`
(round 3, request `7eb93e4b`):** the round-2 CI finding (`efb827a`) was
investigated + resolved as a transient runner glitch (f5-7-integration-evidence.
md section 2a) and the exact-head PR-comparison CI at `bc95258` is green (run
`50107855493`, all 15 jobs incl. macOS). QUALIFICATION carried into the final
evidence: the specific junction/filesystem-timing explanation + the macOS
cancellation causes remain UNVERIFIED (fail-fast:false rules out only the
Test-matrix cascade). The guarded application remains F6-owned. Remaining: the
final full-head independent F5 verdict (slice 5).
