# F6-6 attempt-6 — M0-06/M0-07/M0-09/M0-10 evidence at candidate 40f4bc7

- Candidate HEAD: `40f4bc7d8c0fdfc7a5103a7985fb6365bcbb7134` (branch `feat/f6-6-closeout`, PR #31).
- Host/platform: Windows (node 26.15.1, Playwright 1.65.2; chromium/firefox locally; macOS WebKit only via CI run 50641836799 at e826478, all 14 jobs success including E2E Tests (macos-latest)).
- No production code changed in this slice; only this evidence document was added. M0-03 and M0-11 remain operator/provider-gated and are NOT claimed here.

## Execution provenance (this turn, at 40f4bc7)

- E2E legs (chromium + firefox): `npx playwright test tests/e2e/board.spec.ts tests/e2e/review-acceptance.spec.ts tests/e2e/metrics.spec.ts tests/e2e/retention.spec.ts tests/e2e/runs.spec.ts tests/e2e/recovery.spec.ts --project=chromium --project=firefox` — **46 passed**.
- Integration/unit: `npx vitest run tests/integration/crash-recovery.test.ts tests/integration/f6-4-startup-reconciliation.test.ts tests/integration/f6-5-recovery-routes.test.ts tests/integration/review-acceptance.test.ts tests/integration/worker-correction-routes.test.ts tests/integration/worker-correction-handoff.test.ts tests/integration/cycle-decisions.test.ts tests/integration/metrics-api.test.ts tests/integration/retention-lifecycle.test.ts tests/integration/project-retention-routes.test.ts tests/unit/metrics-adapter.test.ts` — **11 files, 281 passed**.
- Additional integration run at `70e7bf9`: `npx vitest run tests/integration/f6-3-conflict-resolution.test.ts tests/integration/workspace-proposals.test.ts tests/integration/f6-2-apply.test.ts tests/integration/review-dispatch.test.ts` — **282 passed** (4 files).
- `npm run lint` — exit 0. `npm run typecheck` — exit 0.

## M0-07 — Git/non-Git browser assertions (PARTIAL → recorded)

Separately recorded at this candidate via the E2E legs above:

- `board.spec.ts:62` "registers a Git fixture AND a non-Git directory through the UI": Git fixture shows `git-badge` "Git repository" and `.git` in exclusions; a second non-Git directory registered through the Add-project form shows "Not a Git repository"; switching back restores the Git strategy.
- `review-acceptance.spec.ts` (7 tests): analysis-only acceptance succeeds and reads back; patch-carrying acceptance refuses the patch operation and the patch stays unapplied with target bytes unchanged (dedicated and generic decision endpoints); acceptance without a verified approval fails closed with no decision and no workspace change.
- `tests/integration/review-acceptance.test.ts`, `f6-3-conflict-resolution.test.ts`, `workspace-proposals.test.ts`, `f6-2-apply.test.ts` (integration set above) cover API/filesystem assertions.
- Remaining gap (unchanged): accept-and-compare-exact-resulting-bytes, index/branch recheck, and unresolved-findings/failed-checks consent warning are verified at API/filesystem level only; the browser acceptance flow does not apply a patch (by design — acceptance refuses patch application), so byte-level applied-patch comparison stays API-level. This is recorded, not upgraded.

## M0-10 — dashboard UI assertions and deletion run (PARTIAL → recorded; restore open)

- `metrics.spec.ts` (2 tests): dashboard identifies PARTIAL and UNKNOWN values (never zero-as-fact); a rejected filter keeps the form available. `tests/integration/metrics-api.test.ts` + `tests/unit/metrics-adapter.test.ts` cover task/project/global totals against known event fixtures, absent token info, unknown prices, mixed currencies, downtime and retry deduplication.
- `retention.spec.ts` (5 tests): preview → confirmation shows scope → confirm → success; protected + in-progress history survives; cancellation issues no request; stale confirmation yields visible 409 and deletes nothing; denied (403) and partial-cleanup outcomes are visible. `tests/integration/retention-lifecycle.test.ts` + `project-retention-routes.test.ts` cover deletion API and persistence across restart.
- Remaining gaps (unchanged): no restore test or transcript is cited — retention evidence covers deletion and persistence only, so browser/API **restore evidence is OPEN**; Linux/macOS dashboard/retention runs not collected locally (covered by three-platform CI at e826478/aaec15b).

## M0-06 — provider-backed full-lifecycle browser E2E (GAP — precisely recorded)

- What exists: `runs.spec.ts` covers the provider-less precondition path — run creation, unconfigured-provider typed 409 surfaced in the error strip, state unchanged, cancel to terminal. `review-acceptance.spec.ts` drives the production invocation/review stores (claim → complete → recordVerifiedReview) and the production acceptance API from the signed-in browser — the E2E environment is deliberately provider-less (fake provider unnecessary per the F5-7 reviewer's option (a)).
- Stub-provider integration evidence: `worker-correction-routes.test.ts`, `worker-correction-handoff.test.ts`, `cycle-decisions.test.ts` cover correction/outage/fallback/cancellation with stub providers (in the 281 passing tests above); `review-dispatch.test.ts` is included in the additional 282-test run at `70e7bf9` above.
- Missing precondition: no real or local mock provider is wired into the E2E webServer; a provider-backed full-lifecycle browser run (plan → approve → worker attempt → review correction/outage/fallback → acceptance) therefore cannot be collected in this environment. This gate remains **OPEN**; closing it requires wiring a configured provider (real LiteLLM/Ollama or an approved local stub) into the E2E environment and re-running the lifecycle legs. Not claimed.

## M0-09 — crash continuation (PARTIAL — ADR 0020 investigation-only)

- `crash-recovery.test.ts` + `f6-4-startup-reconciliation.test.ts` + `f6-5-recovery-routes.test.ts` (in the 281 passing tests above): classification/idempotency only — crash-boundary fault matrix, reconcile-once, stale-PID/live-orphan/pending-approval classification, DB crash and simultaneous-start recovery, durable-store reopen.
- ADR 0020 (`docs/decisions/0020-...`) is investigation-only: there is no supported exactly-once continuation for partial/uncertain external operations after a real crash. Real SIGKILL restart on Linux/macOS was not collected in this turn.
- Remaining gap (unchanged): executing a supported continuation exactly once after a real crash, including after-child-release and after-file-mutation boundaries. Recorded as a limitation; exactly-once real-crash continuation is NOT claimed.

## Open gates after this slice

M0-03 real-model plan approval, M0-11 offline operator demo, M0-06 provider-backed full-lifecycle browser E2E, M0-09 real crash continuation, M0-07 applied-patch byte comparison in browser, M0-10 browser restore + Linux/macOS dashboard/retention, seeded per-path recovery browser evidence, and the operator merge decision.
