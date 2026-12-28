# Post-M1 P03 — Execution: Proceed and automatic release of approved work

Base: fresh develop (3b7f7458c64ae76b9b5098c939edbc0f35f36bdd). P02 Manual/YOLO
launchMode and the launch transaction are the foundation; P03 connects
approval to worker execution without a second lifecycle.

## Resume containment and receipt recovery (9a1c4e77)

Remediation for 9a1c4e77-2b6d-4f03-8c5a-d1e9b7f02c64 on 1f52ad0. Independent review pending.

Resume verifies the opened workspace root against its reservation. Each parent
and both opens of the leaf resolve a single component from a held directory.
Linux uses `/proc/self/fd` with numeric read-only and no-follow flags and
`O_DIRECTORY` for directories. macOS uses native `openat` with the same
restrictions. Windows uses `NtOpenFile` with `RootDirectory`, rejects reparse
points and transfers the handle to Node via libuv. A missing required
primitive or anchor stops inspection before worker dispatch. This read-only
adapter uses the existing Koffi dependency and grants no mutation authority.
The ADR 0014 workspace apply gates still govern writes. This supersedes the
historical traversal limitations in the attempt notes below.

The pending inner receipt must match the key, resource type and intent hash.
Submission, reservation settlement and finalization share a transaction.
Failure cleanup releases only the matching pending claim. Tests cover drift,
aborted and ignored updates, rollback after the first intent and replay after
an outer receipt failure across database reopen.

Windows verification: clean `npm ci`, format check, lint, typecheck, build and
distribution smoke passed. The ten targeted files passed (399 passed, 3 skipped).
`npm run test:coverage` and `npm run coverage:check` passed with 4172 passed,
42 skipped, 96.92% lines and 93.21% branches. All 226 production modules met
the 90% gates. The P03 browser job passed 21 cases across Chromium, Firefox
and WebKit using the fake provider. The Windows run exercised native handles.
Linux and macOS native traversal await the OS matrix in CI.

Regression tests: `tests/unit/inspection-open.test.ts`,
`tests/unit/service-evidence-fs.test.ts` and
`tests/integration/release-proceed-routes.test.ts`.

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
    and mode revision at claim time; on mismatch the pending release is demoted to a Manual hold (same id, Proceed preserved), not superseded. No
    background dispatcher is enabled — automatic dispatch remains off
    until an integrated scheduler uses this checked claim.
  - `supersedePendingReleases`: a switch to Manual converts unclaimed pending YOLO releases to `held` (same id); a switch to YOLO leaves held releases held. Approval also decides from the project's current mode/revision, not the intent snapshot.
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
- Finding 5 (worker invocation): after Proceed, `RunsPanel` drives exactly one first worker step keyed deterministically by release id: `POST /worker/commands/approval` (`worker-step-<run>-<release>`); when no command approval is requested the same release-bound chain assembles the proposal (`worker-proposal-<run>-<release>`, executing -> reviewing). Duplicate retries replay the ledger entries. Worker failures surface via the submit error path instead of being swallowed; a released run with no proposal offers a durable `resume-worker-step` next-action on reload. Measured distinction: one release transition, at most one command-approval request, at most one proposal assembly per release. Automatic YOLO dispatch remains claim-gated (no background scheduler).
- Attempt-3 (review 1dbe1d9): release records a version-bound `worker_step_reservations` row (migration v73) atomically before entering `executing`; worker endpoints validate against it when a release exists (legacy unreleased runs stay unbound). Resume goes through `POST /worker/resume-step`, whose ledger key embeds the approval count, so denials/grants advance to the next command instead of replaying the release key. No fabricated `analysisResult` is sent: a command-free plan with no operations surfaces the server empty-patch error honestly and the run stays Executing with the resume control.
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
  converts pending releases to held on Manual switch; held
  Manual releases remain Proceed-able; approval-time stale-authority
  holds are covered by release-proceed tests. existing reviewer/denial/question flows are untouched
  and exercised by run-routes / command-orchestration suites.
- Browser journey: MODE-02 Manual hold/Proceed journey is evidenced
  by `tests/e2e/p03-release.spec.ts` on chromium, firefox and webkit
  (fake provider, compiled server). Two-tab, forced-disconnect,
  service-restart, keyboard-only, 320 px and MODE-01/03–10 browser
  journeys are NOT yet demonstrated and remain open exit gates;
  automatic dispatch is not enabled by this slice, so no background
  scheduler claim is exercised.

## Attempt-2 (review 0c4969102c394dc48c40420c3df82c98)

- Stale authority before approval: `recordApprovedRelease` decides
  from the project's current mode/revision; a YOLO->Manual switch (or
  re-enable) before approval records a Manual hold, not a pending
  YOLO release. Claim mismatch demotes pending releases to held.
- Worker progress: command-free plans now assemble the proposal via
  the release-bound chain (see Finding 5 above); released runs with
  no proposal expose `resume-worker-step` for reload recovery.
- Open: full MODE-01/03-10 browser exit demonstration (two tabs,
  disconnect, restart, keyboard, 320 px) remains an open gate.

## Attempt-4 (review a7a1de5cdad14492b9b8a7a87fe6d67d)

- Real worker output (finding 0): `POST /worker/resume-step` now
  materializes the proposal from the frozen plan via
  `src/server/launch/worker-proposal.ts` — write-kind steps become
  recorded INTENT file operations bound to the plan revision and the
  exact release/step, aggregated into one proposal; write-free plans
  submit a persisted analysis result derived from the approved plan
  itself. The empty-patch error is kept for absent output (no frozen
  revision). Route tests assert the persisted `file_create` operation
  for `src/x.ts` and the persisted plan-derived analysis result.
- Step identity (finding 1): `nextAction.resume-worker-step` carries
  a server-issued `stepId` (`resume-step-<run>-<release>-<approvalCount>`)
  plus `expectedApprovalCount`; the client passes both back. A retry
  with a superseded step replays as a duplicate no-op; a future step
  is refused (409). Route test: denial advances progression, stale
  retry duplicates, future step refused, settled reservation refused.
- Binding and lifecycle (finding 2): named-command execution now
  applies the same live-reservation gate as the worker steps;
  `doRelease` refuses a second live reservation per run (capacity);
  a successful materialized proposal settles the reservation.
- Retention (finding 3): preview counts `execution_releases` and
  `worker_step_reservations` children; live ones (held/pending
  releases, reserved steps, releases with a reserved reservation)
  protect the run row, deletable ones are deleted reservations-first
  before run rows. Integration test
  `tests/integration/retention-releases.test.ts` verifies a terminal
  released run deletes with children while a reserved run is
  preserved, with `PRAGMA foreign_key_check` clean.
- Browser (finding 4): `tests/e2e/p03-release.spec.ts` now clicks
  Resume after reload and asserts Reviewing plus exactly one
  persisted proposal (chromium PASS, 20.1s). WebKit fails before any
  P03 interaction at `project-select` visibility in
  `ensureProjectWithPrefix` (same pre-existing setup failure as
  attempt-3, retry included). MODE-01/03–10 browser journeys,
  two-tab, disconnect, restart, keyboard-only and 320 px remain open
  exit gates.
- Test counts (finding 5): `runs-api-proceed` (2 cases) and
  `runs-panel-proceed` (2 cases) are the focused client suites;
  resume-after-denial / stale / future progression is covered by the
  new resume-step route test.

## Attempt-5 (review 82c99cc173274e418def7b62abce4845)

- Worker output (finding 0): `materializeWorkerProposal` now takes
  explicit `workerOutput`. Analysis-only plans persist the supplied
  `analysis` verbatim, bound to the frozen revision, release and
  step; missing analysis is refused (409). Write plans record
  `workerOutput.changes` (each must exactly match a frozen-plan
  change) as intents; an omitted list falls back to the frozen
  changes. Plan text is never copied forward as analysis.
- Move / dedupe (finding 1): moves record BOTH source and
  destination paths; intent reuse is keyed by the complete change
  identity plus release, step and revision, only against unconsumed
  (`intent`) operations, and a conflicting kind+destination target
  is refused. Unit tests cover move, missing output, out-of-plan
  change refusal with no partial writes, and duplicate-change dedupe.
- Step identity (finding 2): resume-step now requires
  `releaseId` + `stepId` + `approvalCount` (400 when incomplete) and
  validates progression identity before any state shortcut, including
  while awaiting a command approval; a mismatched stepId is refused
  (409), superseded steps replay as duplicates, future steps refused.
- Single progression path (finding 3): the direct
  `POST /worker/proposal` route now settles the live reservation on
  a successful proposal, exactly like materialization, so no orphan
  claim survives a completed worker step.
- Counts (finding 6): verified per file with
  `npx vitest run --testTimeout=30000 --reporter=verbose`:
  release-proceed 19, release-proceed-routes 8, runs-api-proceed 3,
  runs-panel-proceed 2, worker-proposal 5, retention-releases 1,
  retention-deletion 12 (50 total). The denial fixture remains a SQL
  insert in the route test; the grant progression is exercised via
  the resume-step identity tests, not a full grant journey.
- Still open: genuine external worker execution (this slice records
  authorized plan-bound output; no provider worker is dispatched),
  versioned claim/dispatch recheck beyond reservation validation,
  MODE-01/03–10 browser journeys, and WebKit (fails at
  `project-select` visibility in `ensureProjectWithPrefix`, confirmed
  on `origin/develop` — cause not assumed; tracked separately).

## Attempt-6 (review afcb85dee39b4d99a657a1904f7dfc7c)

- Identity before shortcuts (finding 2): resume-step now requires a
  non-negative integer approvalCount (400), a stepId exactly equal
  to the one issued for the supplied (run, release, count) triple,
  and a release that belongs to this run — all validated before the
  stale-replay and awaiting-approval shortcuts. Route tests cover
  foreign release, negative count, wrong stepId, and awaiting
  mismatch. A full two-command denial/grant/explicit-execution
  journey via the API remains open (current denial fixture is still
  a SQL insert).
- Canonical dedupe (finding 1): worker output is canonicalized on
  validated fields only (reordered keys compare equal), validated
  against the frozen plan, deduplicated, and conflict-checked for
  the whole list BEFORE any intent is created — no partial writes,
  moves keep both paths. Unit tests: repeated supplied list,
  repeated frozen fallback, conflict-after-valid with zero leftover
  rows, malformed change.
- Replay before claim (finding 3): both resume-step and direct
  proposal intents bind workerOutput/analysisResult; a completed
  ledger receipt replays (200 duplicate) before the reservation
  gate, so a lost response after settlement returns the stored
  result; changed inputs conflict (409). Route test asserts
  settle-then-retry and changed-output refusal.
- Dispatch recheck (finding 4): `validateWorkerStepReservation`
  now also requires the target revision to still be frozen and no
  unresolved operation (intent/started/failed/recovery_required)
  on the run — a stale owner or abandoned effect holds the claim.
  Automatic admission remains gated; effective assignment/model/
  workspace validation at dispatch is still open.
- Still open (honest partials): finding 0 — no service-owned
  provider invocation exists; browser-authored workerOutput is
  recorded as authorized output, not genuine worker evidence.
  Finding 5 — MODE-01/03–10 browser journeys, double-Start and
  response-loss recovery, two tabs, disconnect, restart,
  keyboard-only and 320 px remain undemonstrated; WebKit
  `project-select` failure is pre-existing on `origin/develop`
  (cause not assumed).
- Corrected test counts (finding 6): verified with
  `npx vitest run --testTimeout=30000 --reporter=verbose`:
  release-proceed 20, release-proceed-routes 13, runs-api-proceed
  3, runs-panel-proceed 2, worker-proposal 11,
  retention-releases 1, retention-deletion 12 — 62 total.

## Attempt-7 (review 54ffd325770941979f7c5772fb0c7b2d)

- Service-owned evidence (finding 0): release-bound resume no
  longer accepts caller-authored worker output — `workerOutput`
  is refused (400) and analysis-only plans require service-owned
  evidence gathered from the frozen revision (read scope, check
  files, per-step digests). Write plans record frozen-plan intents
  only. Still no genuine provider invocation; browser-authored
  evidence is refused, not merely relabeled.
- Identity before shortcuts (finding 1): stale replays require
  the step's own completed receipt (intent-bound, stable evidence
  hash excluding timestamps); the awaiting shortcut requires a
  live reservation or a pending command approval. A crash between
  inner proposal commit and outer ledger finalization replays the
  durable inner receipt.
- Versioned claim (finding 2): migration v74 adds mode_revision
  and workspace_root to worker_step_reservations (backfilled from
  execution_releases/projects); validation rechecks project
  launch_mode_revision and root_path at claim time, one live
  reservation per project.
- Still open (honest): effective assignment/model/workspace
  validation beyond mode+root, MODE-01/03–10 browser journeys,
  two tabs, disconnect, restart, keyboard-only, 320 px, WebKit
  `project-select` (pre-existing on `origin/develop`).
- Corrected test counts: release-proceed 26, release-proceed-
  routes 19, runs-api-proceed 3, runs-panel-proceed 2,
  worker-proposal 7, retention-releases 1, retention-deletion
  12 — 70 total. Full suite 3926 passed / 36 skipped;
  coverage 97.09% lines, all 219 modules ≥90%.

## Attempt-8 (review b656c017ea87456cbf1ea8b738afbd06)

- Finding 0: service evidence now reads inspected paths under
  the project root and hashes file contents (`missing:<path>`
  marker when absent), so changed/missing files alter the
  replay-bound evidence hash.
- Finding 1: the awaiting shortcut requires BOTH the live
  reservation for the release and a pending command approval
  (either alone → 409); a pending outer ledger row whose intent
  hash matches is reconciled from the durable pending approval.
- Finding 3: mode demotion reauthorizes pending YOLO holds at
  the current launch-mode revision and held-release Proceed
  reauthorizes against current authority (release row and
  reservation updated together).
- Finding 4: Chromium e2e fires two overlapping Proceed API
  calls (same release/version) and asserts exactly one 201 and
  one duplicate 200/409; the Proceed control is absent after.
- Still open: effective assignment/model validation beyond
  mode+root, MODE-01/03–10 browser journeys, two tabs,
  disconnect, restart, keyboard-only, 320 px, WebKit
  `project-select` (pre-existing on `origin/develop`).
- Corrected test counts: release-proceed 27, release-proceed-
  routes 22, runs-api-proceed 3, runs-panel-proceed 2,
  worker-proposal 7, retention-releases 1, retention-deletion
  12 — 74 total. Full suite 3930 passed / 36 skipped;
  coverage 97.08% lines, all 219 modules ≥90%.

## Attempt-9 (review c28497c01d9a4d859953755a2b47322e)

- Evidence containment (finding 1): service evidence reads are
  realpath-checked against the real project root, regular-file
  only, 1 MiB-bounded, and checkFiles outside the declared read
  scope are never read (explicit `escape:`, `out-of-scope:`,
  `directory:`, `oversize:`, `non-file:`, `unreadable:`
  markers). Analysis-only proposals require at least one
  actually-read file when inspected paths were declared.
- Pending-ledger reconciliation (finding 2): the first approval
  result persists `approvalId` with the step; reconciliation
  accepts exactly one pending approval for the current frozen
  revision created at/after the claim, never a later approval B
  for step A.
- Stale reservation hygiene (finding 4): resume settles a
  still-reserved row only when authority was invalidated after
  acquisition (mode revision or workspace root moved); transient
  holds (unfrozen revision, unresolved operations) keep it.
- E2E: the overlapping-Starts test was split into its own
  browser test (2 Chromium tests, both passing).
- Still open: effective assignment/model validation beyond
  mode+root; MODE-01/03–10 browser journeys, two tabs,
  disconnect, restart, keyboard-only, 320 px, WebKit
  `project-select` (pre-existing on `origin/develop`).
- Corrected test counts: release-proceed 27, release-proceed-
  routes 27, runs-api-proceed 3, runs-panel-proceed 2,
  worker-proposal 8, retention-releases 1, retention-deletion
  12 — 80 total. Full suite 3936 passed / 36 skipped;
  coverage 97.08% lines, all 219 modules ≥90%.

## Attempt-10 (review b05a0f55c129410a9686ff6c204ac9bb)

- Verified-handle evidence reads: open once, fstat identity
  (dev/ino) against the lstat snapshot, fd-only bounded reads,
  post-read identity+size recheck. Separator normalization
  before scope/escape checks. Authority is validated before
  fresh inspection on historical replays.
- All-readable gate: analysis-only proposals require every
  declared inspected path to be actually read; one readable
  file never masks a failed required check.
- Approval identity (migration v75): `command_approvals.
resume_step_key` is written atomically with the prompt;
  reconciliation prefers the keyed row, falling back to the
  exactly-one revision+created-after rule for legacy rows.
  The reservation uniqueness index is now partial (one live
  reservation per release) so reauthorization can mint a
  fresh row.
- Durable hold: authority invalidation settles the reservation,
  re-holds the release at current authority, and rewinds the
  run to `awaiting_plan_approval` so next-action offers
  Proceed as fresh authorization.
- Browser evidence: MODE-02 double Start reuses the same
  idempotency key (200 duplicate, same runId, one plan).
- Still open: invocation-bound worker-output binding, MODE-01
  and MODE-03–MODE-10 browser journeys, two tabs, disconnect,
  restart, keyboard-only, 320 px, focus/announcements,
  effective assignment/model validation, Firefox/WebKit.
- Corrected test counts: release-proceed 27, release-proceed-
  routes 30, runs-api-proceed 3, runs-panel-proceed 2,
  worker-proposal 8, retention-releases 1, retention-deletion
  12 — 83 total. Full suite 3939 passed / 36 skipped;
  coverage all 220 modules ≥90%.

## Attempt-11 (review 2e2d39253f1d4a61ad9a64b86bba4abc)

- Authority before inspection on both resume paths: the
  current-count path now settles/refuses on authority
  invalidation before reading the root (completed/inner
  receipt replays still work when settling returns false).
- Wrong-approval fail-closed: reconciliation looks the keyed
  approval up across statuses; a decided keyed row refuses
  instead of falling back to a later unkeyed pending row.
- Atomic durable hold: all three hold writes commit in one
  transaction; only executing runs rewind to
  `awaiting_plan_approval`, pending decisions are preserved.
  `doRelease` accepts held+executing as reauthorization.
- Generation binding: step identities and ledger keys carry
  the release generation; a delayed pre-move Resume never
  matches the reauthorized step. Opened-object containment
  is rechecked after the read against the fd and re-resolved
  target.
- Still open: invocation-bound worker-output binding,
  MODE-01 and MODE-03–MODE-10 browser journeys, two tabs,
  disconnect, restart, keyboard-only, 320 px, focus/
  announcements, effective assignment/model validation,
  Firefox/WebKit.
- Corrected test counts: release-proceed 27, release-proceed-
  routes 32, runs-api-proceed 3, runs-panel-proceed 2,
  worker-proposal 8, retention-releases 1, retention-deletion
  12 — 85 total. Full suite 3941 passed / 36 skipped;
  coverage all 220 modules ≥90%.

## Attempt-15 remediation (review 156f6094)

- Receipt binding: `verifiedReceipt` now requires resource type,
  non-pending state, expected intent hash, result shape, and
  persisted-claim binding — requested outer receipts match a
  `command_approvals` row by `resume_step_key` (and `approvalId`
  when present); proposal receipts match a `proposals` row for
  the same run and the reservation's `planRevision`. The raw-JSON
  historical fallback is gone; both durable keys are bound.
- Root-bound inspection: `parentIdentities` walks the authorized
  root itself before any parent segment, and `serviceEvidenceFor`
  takes an injectable `InspectFs` so root replacement, mid-open
  parent/file swaps, and premature EOF fail closed in unit tests.
- Durable-first order: both durable keys resolve (bound) before
  any fresh workspace inspection; live reservation authority is
  checked before evidence on the current-step path, and the
  historical path settles stale authority first, then replays
  bound receipts without inspection.
- Full suite 3965 passed / 36 skipped; coverage all 220 modules
  ≥90% (runs.ts branches 90.2%). Browser: Chromium and Firefox
  P03 specs pass; the combined three-browser run fails on WebKit
  UI timing (`project-select` not visible within 15s) with
  traces retained under `test-results/` — pre-existing, not
  P03 logic.

## Attempt-16 remediation (review 4601a3cd)

- Plan-revision binding by row id: `bindsToClaim` resolves the
  reservation's run-local `planRevision` to its `plan_revisions`
  row for the run before comparing `proposals.plan_revision_id`
  (two runs can both have revision 1 with different row ids).
- Persisted claim binding: resume receipts carry a `claimBinding`
  {runId, releaseId, generation, approvalCount, intentHash}
  written with the receipt on both the outer and inner keys;
  durable lookups verify it (including the intent hash) against
  persisted claim rows without any workspace inspection. The
  direct proposal route binds replays through the latest release
  when the run is release-bound.
- Root identity at authorization: migration 76 adds
  `worker_step_reservations.workspace_root_identity`; releases
  bind the root's device/inode, `settleStaleReservation` compares
  it, and `serviceEvidenceFor` refuses a pre-inspection root
  replacement before opening any file.
- Historical live-claim gate: fresh inspection on the historical
  path requires a still-reserved, authority-valid reservation for
  the exact release; missing/settled/superseded claims 409 with
  no workspace I/O.
- Full suite 3969 passed / 36 skipped; coverage all 220 modules
  ≥90% (runs.ts branches 90.38%). Browser: Chromium and Firefox
  P03 specs pass; WebKit combined-run UI timing failure
  persists (pre-existing).

## Attempt-17 remediation (review da3497c9)

- Resume lookups on generation-bound keys now require complete
  provenance: a receipt without a persisted `claimBinding` (or its
  own intent hash) fails closed instead of falling back to the
  persisted claim rows alone. The `worker-resume-` idempotency-key
  namespace is reserved — direct proposal writers using it get 409.
- Root identity is fail-closed for filesystem-dependent plans
  (non-empty read scope / checkFiles): Proceed holds on an absent
  or unreadable root instead of reserving NULL, and
  `validateWorkerStepReservation` / `settleStaleReservation` reject
  a missing or replaced root identity. `serviceEvidenceFor`
  re-verifies the root before every file's parent walk, so a root
  swapped between two files is refused before opening the second.
- Route tests cover direct-first planted receipts, absent-then-
  created roots, and historical retries against absent / settled /
  superseded reservations with a counting inspectFs spy asserting
  zero opens and reads.

## Attempt-18 remediation (review be2606fe)

- Crash reconciliation now persists the same complete
  `claimBinding` as normal prompt creation, using the verified
  pending claim's intent hash, so retries after repair replay
  durably (verified purely from the ledger, after settlement)
  instead of falling through to fresh inspection.
- `serviceEvidenceFor` samples the root ONCE per file and binds
  that sample into the parent walk; final verification rejects
  root-entry drift in either traversal. Regression: a root
  swapped after the identity observation but before the parent
  snapshot is refused with no replacement digest.
- Direct worker gate: a moved root rejects `/worker/proposal`
  with 409 and no proposal; restoring the original root
  reauthorizes the same reservation through resume-step.

## Final review verdict (full coverage)

- Full-coverage read-only review of base
  `3b7f7458c64ae76b9b5098c939edbc0f35f36bdd` to HEAD
  `75449d9776e677c9fe1ff43f32a875428ced0251` on
  `feat/post-m1-p03-execution` (24 commits, 34 files) returned
  **REVIEW_PASSED** with no findings.
- Review request `f928e66c-5acc-4b98-b3c4-a3743c5913d8`
  (delivered to t3j; reviewer-authored receipt
  `f928e66c-5acc-4b98-b3c4-a3743c5913d8.json` in the run
  mailbox). Merge remains with the operator.

## Attempt 24 (eb7bffcb remediation)

- Repair transaction now rechecks `command_id` and builds receipt from verified transaction row.
- Terminal transitions atomically settle reserved worker-step reservations and supersede held/pending releases (cancellation frees project slot).
- Resume revalidates live reservation at write boundary after async discovery; evidence read adds late-swap root/file re-check before reading descriptor; write plans with declared inspected paths require contentOk service evidence.
- Automatic dispatch remains disabled pending integrated scheduler mode-revision claim check.

## Attempt 25 (534292de remediation)

- Analysis/write proposals with declared paths now require a 64-hex content digest (not plan digests alone); empty inspection no longer reports contentOk.
- Added regressions: command_id change during legacy repair (409, unbound, ledger pending); cancel before Proceed supersedes held release.
- Finding 1 (in-transaction authority revalidation) landed in 663f797. FS handle-relative traversal remains stdlib-unavailable; worker-result/MODE exit demo remains open.

- Attempt 25 (534292de remediation, coverage gate restored): runs.ts capabilities injection for discovery-time authority tests; mode-flip-during-discovery 409 regression; command_approval capabilities test; analysis/write declared-path proposals require 64-hex content digest.

## Attempt 26 (a7ee8e10 remediation, rebased on origin/develop 894bf56)

- Direct `worker/commands/approval` captures the live reservation before
  discovery and revalidates id/releaseId/modeRevision/workspaceRoot/
  planRevision inside the write transaction; `worker/resume-step`
  additionally compares the release generation at proposal write time.
  A mode-revision flip after Proceed now 409s with zero approvals.
- Analysis proposals refuse empty inspection; write plans gate on every
  inspected path (including directories). FS evidence: repeated
  swap/restore across files refuses the swapped file; every opened
  descriptor is closed exactly once on success and on refusal.
- Ordinary-control demonstrations: read-only proposal via Proceed in
  `tests/e2e/p03-release.spec.ts`; question/denial/acceptance flows via
  existing decision routes and `tests/e2e/review-acceptance.spec.ts`;
  independent review via the Tech Lead review-send protocol.
  CORRECTION (attempt 27): the attempt-26 wording overstated the
  browser evidence — `p03-release.spec.ts` then exercised only the
  file-creation plan. Attempt 27 adds ordinary-control cases for a
  read-only proposal (service-owned evidence persisted), a question
  plan (answer control), and denial (reject-plan holds Proceed).
  Independent review here means the persisted proposal is produced
  from service-owned evidence independently of worker output and is
  then reviewed by the Tech Lead; product-level independent review
  remains P04 scope.
  CORRECTION (attempt 28, review 5d82b0f3): attempt 27's question
  case asserted NO question controls and did not demonstrate a
  blocking question or answer. Attempt 28 adds an end-to-end case
  that asks a blocking question through the ordinary questions API,
  answers it through the UI, resumes to a read-only proposal with
  actual service-derived findings, and records an independent
  reviewer reject decision. The question-plan presentation case
  remains as a separate non-execution check.
  CORRECTION (attempt 29, review 5e512351): the attempt-28 wording
  overstated the reviewer demonstration — the reject decision was
  posted by the same signed-in session and the run stayed in
  Reviewing. Attempt 29 instead drives the verified-review
  dispatch (POST /api/v1/runs/:id/review) through ordinary
  controls and asserts fail-closed behavior when the provider
  returns non-review output. A verified review with a provider
  returning a valid review response remains the F5/P04 path, not
  P03 evidence.
  CORRECTION (attempt 31, review 2d6e1b4a): the valid reviewer
  path is now demonstrated through ordinary controls: the
  'valid independent reviewer approves a P03-produced proposal
  through /review' e2e uses the fake provider (reviewer-routed
  response) after Proceed + Resume and asserts completed +
  applied, a completed invocation linked to the exact proposal
  id/digest, and the transition to Awaiting acceptance. The
  fail-closed case below is retained alongside it.
  CORRECTION (attempt 30, review 7f9b7c30): the attempt-29
  fail-closed e2e asserted only `invocation.state`, which does not
  exist on the response — undefined passed vacuously. The e2e now
  asserts `status: 'failed'`, `applied: false`, a defined
  `failureCode`, and `invocation.status: 'failed'`. The valid
  reviewer path (completed + applied, verified review bound to the
  proposal digest) is demonstrated at the dispatch level in
  tests/integration/review-dispatch.test.ts; P03's ordinary-control
  e2e demonstrates fail-closed dispatch only.
- Worker execution (attempt 32, review 8f3c2a91 finding 2): Resume
  now invokes the authorized worker role (`launch/worker-execution.ts`)
  with the frozen plan, read scope, and service-owned evidence. The
  worker must return goal-specific output — a non-empty `analysis`
  for analysis plans, or `changes` exactly matching frozen plan
  changes for write plans (findings must cite inspected digests).
  `materializeWorkerProposal` re-validates and refuses without it;
  malformed/invented output and provider failures return 409 with
  zero proposals/intents. Auto-gathered hashes alone never mint a
  proposal, including for create-only and empty-checkFiles plans.
- Worker execution (attempt 35, review 3e7a9c14): the inner
  `worker-resume-proposal-*` receipt is finalized INSIDE the same
  write transaction as submission + settlement (`innerReceiptKey` +
  `innerClaimBinding` on `materializeWorkerProposal`, update count
  checked) — a crash can no longer leave a committed proposal with
  a pending receipt, and the stored result keeps its claimBinding
  so generation-bound replay still verifies. Resume additionally
  re-validates evidence addressing the frozen plan BEFORE any
  provider I/O. Earlier pathname and platform limitations below are
  historical. The review 3e7a9c14 corrections above supersede them.
- Worker execution (attempt 33, review c4d8f1a2): `executeWorkerStep`
  enforces the frozen launch route — settings-revision drift after
  approval holds with zero fetches, and local-only launches dispatch
  with `localOnly` so the provider client denies a remote worker
  before any request leaves the process. Resume checks command
  completion before any worker I/O; intents, paths, proposal, and
  settlement now commit in one write transaction (nested
  `submitRunProposal`), so a failure after the first intent rolls
  back cleanly. Worker output must equal the complete frozen
  change set as a multiset (reordered complete output accepted;
  omissions and duplicate masking refused).
- Evidence binding (attempt 33, review c4d8f1a2 finding 3): on
  POSIX the leaf is opened through the deepest held parent
  descriptor (`/proc/self/fd/<fd>/<base>`), so a parent re-bound
  after the snapshot cannot redirect the open; an unsupported
  fd-relative open refuses with `unsupported:` rather than falling
  back to a pathname open. Windows has no handle-relative open, so
  there the pathname open remains bracketed by parent/file
  re-verification before and after — the residual below applies
  only to Windows: a foreign object installed before the first
  observation and never reverted, with identical dev/ino/size at
  every sample, is indistinguishable by any pathname API; every
  between-sample swap (parent or leaf, either read) is refused.
- Evidence binding (attempt 32, review 8f3c2a91 finding 1): a new
  fakeFs case holds a foreign parent (stable outside inode 99) whose
  leaf observations see a distinct stable outside file (inode 88,
  FOREIGN bytes) from the first leaf observation onward; the held
  parent descriptor's fstat disagrees with its pre-open snapshot,
  so inspection refuses before any file open (zero foreign opens).
  The residual statement below is unchanged in substance: Node
  exposes no handle-relative open on Windows, so a foreign object
  installed before the first observation and never reverted, with
  identical dev/ino/size at every sample, is indistinguishable by
  any pathname API; every between-sample swap (parent or leaf,
  either read) is refused.
- Evidence binding (attempt 31): `contentDigests` stays parallel
  to `inspectedPaths` (directory identity markers included) so
  findings pair by position without compaction shifts. Evidence
  must address the frozen plan: every declared check file and
  every non-create write source path must be covered by a
  finding — auto-paired hashes for unrelated readable files
  return 409 with zero proposals/intents. FS inspection refuses
  symlinked intermediate components and canonical-path drift
  before opening, and compares each held parent descriptor
  against its pre-open lstat snapshot.
  Residual risk, stated plainly: Node has no handle-relative
  open on Windows, so the final file open is still pathname-
  based. A foreign object consistently visible to every
  observation (first and second read, parent and root) with
  identical dev/ino/size is indistinguishable by any pathname
  API; the double-read + held-descriptor re-verification
  catches replacements between samples, not a replacement
  installed before the first sample and never reverted.
- Evidence binding (attempt 30): evidence is bound to the
  reservation's frozen revision, release, and step end-to-end
  (fresh + historical intents carry releaseId/stepId;
  `materializeWorkerProposal` refuses mismatches and findings
  outside the frozen read scope or paired with a different
  inspected path's digest). FS inspection now double-reads each
  file and refuses on disagreement; parent/root descriptor
  acquisition and the read share one cleanup scope.
- Evidence binding (attempt 29): `serviceEvidenceFor` inspects the
  frozen revision named by the reservation, not the latest frozen
  revision; `materializeWorkerProposal` refuses evidence whose
  planRevision differs from the current frozen revision, evidence
  whose findings are not all among the inspected content digests,
  and (when a release row exists) a release bound to another
  revision. FS anchoring holds parent-directory descriptors
  identity-verified across the read and re-verifies them after
  it; Node has no handle-relative open on Windows, so the final
  file open remains pathname-based (documented limitation).
- Cancellation during a pending approval settles the reservation and
  frees the slot. Automatic dispatch remains disabled until the
  integrated scheduler checks mode revision at claim time.
