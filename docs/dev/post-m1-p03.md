# Post-M1 P03 — Execution: Proceed and automatic release of approved work

Base: fresh develop (3b7f7458c64ae76b9b5098c939edbc0f35f36bdd). P02 Manual/YOLO
launchMode and the launch transaction are the foundation; P03 connects
approval to worker execution without a second lifecycle.

## Inventory (service-owned transition drivers)

- `src/server/launch/store.ts` — launch mode/revision, task-launch
  transaction, `planning_intents` (pending/claimed/held/dispatched/failed/
  superseded, generation, sent_at). `claimPlanningIntent` /
  `claimNextPlanningIntent` already re-check YOLO mode + mode revision at
  the ownership boundary and hold mismatches.
- `src/server/launch/dispatcher.ts` — planning dispatcher, explicit
  Start/Continue by intent ID only; no global sweep.
- `src/server/runs/planner.ts` `applyDecision` — previously froze an
  approved plan and transitioned straight to `executing`, regardless of
  mode. This was the only missing gate.
- `src/server/routes/runs.ts` — existing worker actions bound to the
  service: plan, decisions (plan/command/acceptance), questions,
  worker/commands/approval, worker/proposal, worker/correction,
  review dispatch. Reused unchanged; no P04/P06/P07/P08 surfaces added.

## Change

- Migration v72 `execution_releases`: durable release bound to run,
  frozen plan revision, approving decision, launch mode + mode revision.
- `src/server/launch/release.ts`:
  - `recordApprovedRelease` (inside `applyDecision`'s transaction, after
    freezing): launch-owned runs get a release instead of an immediate
    transition — `held` under Manual, `pending` under YOLO. Runs with no
    dispatched planning intent keep the historic approve → executing.
  - `getNextAction`: typed read — `release-approved-step` (with
    releaseId + expectedRunVersion), `open-decision`,
    `inspect-resume`, `inspect-result`, `inspect-activity`, `none`.
  - `proceedRelease`: CAS `held|pending → released` + re-check of run
    state/version and frozen plan, then one transition to `executing`.
    Duplicate Proceed is idempotent.
  - `claimRelease`: automatic YOLO claim only; re-checks current mode
    and mode revision at claim time, supersedes on mismatch. No
    background dispatcher is enabled — automatic dispatch remains off
    until an integrated scheduler uses this checked claim.
  - `supersedePendingReleases`: mode switches supersede unclaimed
    pending YOLO releases (held Manual releases stay Proceed-able).
- Routes: `GET /runs/:id/next-action`, `POST /runs/:id/proceed`,
  `POST /runs/:id/release-claim`; `GET /runs/:id` now includes
  `nextAction`. Client: `proceedRun` + a Proceed button rendered from
  the server-supplied next action.
- Event types `execution.release-recorded|released|superseded`
  registered in `src/server/board/events.ts`.

## Attempt-2 review remediation (findings from reviews b3497829 / cd7f6cbb)

- Finding 1 (run binding): `proceedRelease`/`claimRelease` now take the URL `runId` and refuse a release belonging to another run inside the transaction, before any return or mutation. Regression test: mismatched run refused with no state change.
- Finding 2 (stale revision): `doRelease` binds to the run's latest plan revision; plan reject/reject-terminate supersedes unreleased releases; a new approval supersedes older unreleased releases. Regression test: reject supersedes the held release.
- Finding 3 (Manual hold on YOLO→Manual): mode switch to Manual converts pending YOLO releases to `held` (same id) instead of superseding; switching to YOLO leaves held releases held. `claimRelease` still re-checks mode + revision. Test: claim refused, exactly one Proceed.
- Finding 4 (claimed-intent window): `recordApprovedRelease` treats `dispatched`, `claimed`, `held` and `pending` intents as launch ownership; only absent/terminal intents fall back to legacy approve → executing. Test: claimed-intent approval holds.
- Finding 5 (worker invocation): after Proceed, `RunsPanel` drives exactly one first worker step (`POST /worker/commands/approval`) keyed deterministically by release id (`worker-step-<run>-<release>`), so retries replay the ledger entry. No worker call before Proceed. Component test asserts ordering and single invocation. Automatic YOLO dispatch remains claim-gated (no background scheduler).
- Finding 6 (browser evidence): `tests/e2e/p03-release.spec.ts` (fake provider, real UI approve → hold → Proceed → executing, planner-call counts) runs under `playwright.p03.config.ts` with `ACC_E2E_P03=1` — PASS on chromium, firefox and webkit (3 passed). The full start-mode exit demonstration (two tabs, forced disconnect, service restart, keyboard-only, 320 px, MODE-01/03–10 browser journeys) remains an open gate and is recorded as such below.

## MODE coverage

- MODE-01/04/05/09/10: unchanged P02 behaviour — covered by existing
  launch-routes / launch-runs-guard7 suites (placement never launches,
  stale revisions refused). MODE-02/03: new
  `tests/integration/release-proceed.test.ts` — Manual approval holds
  with no worker progress until Proceed (exactly one transition,
  stale version refused, duplicate Proceed idempotent); YOLO pending
  release refuses claim after a mode-revision change.
- MODE-06/07/08: claim CAS and mode-revision checks; mode switch
  supersedes pending releases while held Manual releases remain
  Proceed-able; existing reviewer/denial/question flows are untouched
  and exercised by run-routes / command-orchestration suites.
- Browser journey: MODE-02 Manual hold/Proceed journey is evidenced
  by `tests/e2e/p03-release.spec.ts` on chromium, firefox and webkit
  (fake provider, compiled server). Two-tab, forced-disconnect,
  service-restart, keyboard-only, 320 px and MODE-01/03–10 browser
  journeys are NOT yet demonstrated and remain open exit gates;
  automatic dispatch is not enabled by this slice, so no background
  scheduler claim is exercised.
