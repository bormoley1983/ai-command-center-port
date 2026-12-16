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
  + the digest-bound decision recorded (service-level, unit and e2e).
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