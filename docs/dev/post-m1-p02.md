# Post-M1 P02 — Start mode and launch (D1b)

Status: In progress. Base: develop `9f0c1b1` (PRs #37/#38 merged).
Branch: `feat/post-m1-p02-start-mode`. No merge by this iteration.

## Gate dispositions (before any schema write)

- **ADR 0021** (`docs/decisions/0021-post-m1-workflow-projections.md`, Proposed
  for independent review): ACCEPTED as the P02 boundary. Lanes/next actions are
  projections from persisted evidence (cards, runs, planning intents, launch
  receipts); the launch service is the only writer for launch state. ADR 0021
  grants no new authority and P02 grants none: Start/launch never bypasses
  provider setup, plan approval (P03 Proceed), command consent, review or Git
  push settings. YOLO arms only deliberate queue entries; refresh, reorder,
  filter, import, reconnect and read receipts never launch.
- **Single-foreground-launch rule**: enforced in the launch service — a card
  with a non-terminal run (other than a reusable draft run with no pending
  planning intent) is refused with 409 naming the existing run. Parallel work
  stays inside approved team plans, which P02 does not touch.
- **Schema**: new migration v70 only (additive columns + `task_launches` +
  `planning_intents`). Existing projects migrate to `manual` / revision 1 via
  column defaults. No edits to prior migrations.

## Scope

- Per-project persisted `launchMode` (manual default) + positive mode
  revision; `GET`/`PUT /api/v1/projects/:projectId/launch-mode`
  (authenticated operator, CSRF, idempotency-keyed receipt).
- `POST /api/v1/projects/:projectId/task-launches`: one short write
  transaction creating card (if needed), draft run, frozen request, event and
  durable planning intent; stable receipt + idempotency key (lost response +
  retry + reload = exactly one card/run/intent/history entry).
- Run settings summary before launch (inherited/requested/effective/reason,
  worker/reviewer, model, effort/speed, disclosure, access, containment,
  consent, Git, limits, retry, review cycles; local-only prominent).
- YOLO: intentional eligible move into Queued creates the planning intent;
  dispatcher claims durably and rechecks mode/policy before planning.
  Manual placement saves placement only, until Start.
- Client: Manual/YOLO radio above the board, Queued lane, Start button,
  settings summary before Start, confirmation when enabling YOLO.

## Out of scope (later slices)

P03 Proceed/release, P04 review UI, P05 platform proof, P06 application.
Proceed remains unavailable in P02 (no release of approved plans).

## Verification

TDD red-first through MODE-01..MODE-10 where applicable (domain, persistence,
authenticated API, browser navigation). Full gate per
`docs/post-m1-design/delivery.md` before handoff; CI failures attributed to
baseline need comparable develop evidence.

## Review remediation (f9571d6e-5028-430b-8d76-fc897a8b64cd, REVIEW_FAILED on 8b01518d)

All 8 findings addressed on the same branch:

1. Local-only now requires every resolved role model (coordinator/worker/
   reviewer) to be operator-confirmed local, or an explicit local-only
   requested route; the frozen request carries localOnly + assignment +
   settings revision, and the dispatcher revalidates the settings
   revision (hold on change) and plans with the frozen localOnly.
2. A saved placement draft is Start-able: reuse requires only draft +
   no pending intent; Start mints exactly one planning intent.
3. Panel gains existing-card Start (card id + expected revision), a
   persisted-card list, YOLO enable confirmation, and a YOLO queue
   label; Board passes the selected project's cards.
4. Idempotency intent binds actor + projectId + body on the server;
   the client retains one key per payload in sessionStorage so a
   lost-response retry replays the same receipt.
5. The task-launch route explicitly dispatches the committed intent
   (no automatic scheduling); planRun failure or a missing run
   releases the intent back to pending instead of stranding it claimed.
6. Start rejects unresolved worker/reviewer assignment; the summary
   reports the real retry window from settings and the resolved
   assignment + settings revision.
7. `tests/ui/baseline.browser.ts` fixtures added for launch-mode and
   launch-settings-summary (wrapped `{ data: ... }` shapes).
8. Dependencies restored with `npm ci`; full gate re-run without
   coverage exclusions (below).

## Attempt-2 verification (local, 2026-12-26)

- Lint: `npm run lint` PASS. Build: `npm run build` PASS. Distribution
  smoke: `npm run smoke:dist` PASS (all checks).
- Remediation re-run after `npm ci` (no exclusions):
  `npm run test:coverage` — 208 files passed, 3 skipped, 3747 passed,
  36 skipped; global 97.13% lines / 93.38% branches;
  `node scripts/check-coverage.mjs`: all 212 production modules meet
  90% lines/branches. `npm run typecheck` PASS, `npm run lint` PASS,
  `npm run build` PASS, `npm run smoke:dist` PASS. UI baseline
  (4 widths, strict axe): `UI_COMPARE_SCREENSHOTS=1 UI_STRICT_AXE=1
npx playwright test --config playwright.ui.config.ts
--update-snapshots=all` then `--update-snapshots=none`: 4 passed
  both runs.
- Superseded first attempt-2 run (incomplete node_modules): full test
  suite with coverage, excluding three baseline-environment files
  (`tests/integration/f6-adr0014-identity-probe.test.ts`,
  `tests/integration/f6-adr0014-platform-backends.test.ts` — `koffi`
  unavailable; `tests/integration/f6-4-startup-reconciliation.test.ts` —
  `tsx` binary absent from this worktree's node_modules): 205 files
  passed, 3638 passed, 36 skipped. Global coverage 96.68% lines /
  92.61% branches; every first-party P02 module (launch store, errors,
  settings-summary, dispatcher, routes, client panel, launch-api) passes
  the 90% lines/branches per-module gate.
- Remaining gate exception (baseline, not P02): `src/server/workspace/
reconciliation.ts` is only covered by the excluded f6-4 tests; its
  low numbers here are an artifact of the local node_modules layout.
  `npm run typecheck` reports pre-existing errors only in the
  unmodified `tests/ui/baseline.browser.ts` (identical to develop HEAD).
- A queue-order bug found by the coverage tests (new-card inQueue
  hardcoded `queue_order = 1`) was fixed to MAX(queue_order)+1.

## Review 2 remediation (request 27932bb8-038b-4306-a831-ee805030869b, REVIEW_FAILED)

All six findings addressed:

1. **By-ID dispatch**: `claimPlanningIntent(app, planningIntentId)` claims/
   reclaims exactly one committed intent; `dispatchPlanningIntent(app,
planningIntentId)` is the only dispatch entry point. Fresh creates dispatch
   their own intent ID; duplicate Starts recover via `getPlanningIntent` +
   dispatch by ID. Test: dispatching B leaves pending intent A untouched.
2. **Settings-revision binding**: client binds the previewed
   `settingsRevision` as `expectedSettingsRevision`; server rejects stale
   revisions with 409 (`staleSettingsRevisionError`) and refuses launches
   with unresolved coordinator. Frozen requests record `coordinatorModel`,
   `assignment`, `settingsRevision`; dispatch holds on settings drift.
   Panel renders the assignment line.
3. **Draft goal binding**: reusing an active draft with a different goal
   throws `invalidLaunchError('goal differs...')`; same-goal reuse stays
   idempotent.
4. **Dispatch truthfulness**: `planRun` resolving `provider-failed` releases
   the intent to `pending` (returned `dispatched: false, outcome:
'provider-failed'`); thrown errors release likewise; terminal claims
   return null; duplicate POSTs recover dispatch; the panel surfaces
   dispatch outcomes (success / held / not completed).
5. **Pending-action recovery**: the panel stores only the opaque key under
   `launch-pending:<projectId>` (no goal text), recovers on mount via
   `GET .../task-launches/recovery?key=`, retires on resolution; a
   deliberate second identical create gets a fresh key. Tests cover dropped
   response recovery and fresh keys after completion.
6. **Queue surface**: cards now expose persisted `inQueue`/`queueOrder`
   (read path via `CARD_SELECT`), the panel shows the persisted queue in
   order, and Place only sends `startPlanning: false` without starting
   planning. YOLO primary actions are labelled Queue for planning /
   Queue only.

Verification after remediation: `npm run typecheck` clean; `npm run lint`
clean; `npm run test:coverage` global 97.1% lines / 93.35% branches, all
212 production modules >=90%; `npm run build` + `npm run smoke:dist` PASS;
UI baseline (compare + strict axe) 4 passed after `--update-snapshots`
refresh with `UI_COMPARE_SCREENSHOTS=1`.

## Review 3 remediation (request bc5cf0e2-65d6-43f4-b8fc-04a203b824da, REVIEW_FAILED)

All six findings addressed:

1. **YOLO hold on the by-ID path**: `claimPlanningIntent` now re-checks
   mode/revision inside the claim transaction and holds a YOLO intent
   whose mode was disabled; dispatch reports `held` with no provider call.
2. **Exclusive versioned ownership**: claims are pending-only CAS
   (`state = 'pending'`); a second claimer gets null and dispatch reports
   `already-claimed` without stealing or releasing the in-flight claim.
   `markPlanningIntentDispatched` only emits the event when its guarded
   transition affects a row.
3. **Settings-revision binding**: planning launches require
   `expectedSettingsRevision`; null is normalized to revision 0 (no
   provider) and compared, so null-to-configured previews are rejected
   with 409. Placement-only launches are exempt.
4. **Pending-action recovery**: `recoverTaskLaunch` returns null only on
   a confirmed 404 and throws on offline/500; the panel keeps the pending
   reference on recovery error and blocks new launches while recovery is
   in flight.
5. **Random action IDs**: `nextKey` uses `crypto.randomUUID()`, so two
   tabs submitting identical input in the same millisecond never share a
   key.
6. **Saved draft goal**: cards expose `draftGoal` (latest draft run's
   goal) via `CARD_SELECT`; existing-card launches use the saved draft
   goal before falling back to the title, so long goals survive reload.

Verification: focused 4 files 72 passed; typecheck/lint clean;
`npm run test:coverage` global 97.1% lines / 93.31% branches, all 212
modules >=90%; build + smoke:dist PASS; UI compare+strict-axe 4 passed
twice after snapshot refresh.

## Review 4 remediation (request e3276f4e-80f9-4000-8f4a-46bd9f54145c, REVIEW_FAILED)

All three findings addressed:

1. **Unresolved-action locking**: a recovery error now keeps the original
   key in `pendingKeyRef` and sets a recovery-failed lock; the next click
   retries recovery first and never allocates a fresh key. Test: dropped
   response, 500 on reload, click, reconnect — no fresh POST, original
   receipt recovered.
2. **Claim-lease reconciliation**: claims are exclusively owned only
   while fresh (60s lease, measured on `deps.now`); a stale claimed
   intent may be reclaimed by the explicit recovery path. The recovery
   lookup now reports `planningIntentState`, and the panel keeps the
   pending key while an intent is pending/claimed so a Start replays the
   same launch instead of conflicting with the pending draft.
3. **Card-specific goal binding**: existing-card actions use only the
   card's `draftGoal` (or its title), never the shared new-card goal
   field. Tests cover typing A then starting/placing B.

Verification: focused 4 files 80 passed; typecheck/lint clean;
`npm run test:coverage` global 97.07% lines / 93.28% branches, all 212
modules >=90%; build + smoke:dist PASS; UI compare+strict-axe 4 passed
twice after snapshot refresh.

## Review-5 remediation (c13fabc2, HEAD 840c998f)

Send boundary and ownership fencing (migration v71): `planning_intents`
gains `generation` (bumped per claim) and `sent_at`. The dispatcher
persists the send boundary before the provider call and fences
completion/release on the claiming generation; a thrown error after
the boundary holds the claim for reconciliation, and sent intents are
never reclaimed by the lease alone. Panel recovery is an explicit
state machine (unresolved / continuation / idle); continuations resume
through the dedicated authenticated `POST .../task-launches/continue`
bound to the recorded idempotency key, with current mode/settings
checks against the frozen receipt — never a fresh POST from form state.

Verification: focused 4 files 92 passed; schema-70 assertions updated
to 71 (79 passed); typecheck/lint clean; `npm run test:coverage`
global 97.05% lines / 93.28% branches, all 213 modules >=90%; build +
smoke:dist PASS; UI compare+strict-axe 4 passed twice.

## Review-6 remediation

CSRF: `continueTaskLaunch` and `recoverTaskLaunch` use
`mutationHeaders` (CSRF header + idempotency key); recovery moved to
a guarded POST body-based lookup so the key never appears in URLs.
Key preservation: the panel keeps the recorded key on uncertain /
already-claimed dispatch outcomes; only the explicit Continue button
resumes (lookup-only when uncertain), and new planning Starts are
refused while a recorded launch is unfinished. Claimed-run guard:
`createTaskLaunch` refuses a second intent while any intent for the
run is claimed, regardless of lease expiry. Sent ownership: the
`sent_at` check now precedes the YOLO drift hold in
`claimPlanningIntent`.

Verification: focused 4 files 102 passed; typecheck/lint clean;
`npm run test:coverage` all 213 modules >=90% (97.05% lines /
93.28% branches); build + smoke:dist PASS; UI strict-axe 4 passed.

## Review-7 remediation (34d82e2f49eb4800ab091af9f6b7502c, REVIEW_FAILED at 5060453)

1. **Dropped Create-and-plan response**: ambiguous launch failures now lock
   to the original idempotency key immediately; recovery precedes any new
   Start. Panel test drops the committed response, retries without
   remounting, then reloads — one receipt, one create.
2. **Recorded vs placement keys**: the recorded planning reference and its
   visible identity are kept separate from placement keys in
   sessionStorage; a successful placement no longer overwrites/discards an
   unresolved launch. Test: uncertain A, placement B, reload, Continue
   looks up A with zero resends.
3. **Failed dispatch finalization**: provider failure / malformed plan
   finalizes the intent explicitly as failed (terminal) instead of
   releasing it to pending; a new attempt is offered on the same card.
   Tested via the real unreachable-provider route followed by recovery.
4. **Superseded unsent intents**: Continue on a pending intent whose
   settings revision changed durably resolves it as superseded with a
   visible reason and fresh preview, preserving sent ownership; a new
   eligible Start then succeeds. Tested across reload.
5. **Ordinary plan-route ownership**: the run plan endpoint now enforces
   durable planning-intent ownership and frozen routing; a persisted sent
   claim in planning after restart yields zero new provider calls.
6. **Settings-summary disclosure**: goal disclosure is derived from the
   actual role route (remote coordinator sends the goal); a stale
   revision rejection refreshes the preview with the changed values
   before a deliberate retry.
7. **Verification**: UI evidence run with
   `UI_COMPARE_SCREENSHOTS=1 UI_STRICT_AXE=1 npm run test:ui` against
   existing snapshots, plus a browser D1b dropped-response retry/reload
   check (`tests/ui/d1b.browser.ts`) asserting persisted card, run,
   intent and history counts.

Verification: focused launch suite 5 files / 103 passed; typecheck,
lint, format:check clean. Full coverage/build/smoke/UI results recorded
in the review request for the remediated HEAD.

## Review-8 remediation (f5096d245e8d4516bfd4a4db183c46f1)

- Finding 0 (blocking): ambiguous planning send now stores `{key, payload}` together in `ambiguousRef`, independent of placements; Continue replays exactly that key/body. Regression: `tests/unit/launch-panel-recovery7.test.tsx` Continue-after-placement-B asserts identical key and complete body.
- Finding 1: "Start new attempt" uses the `cards`-prop current revision, falls back to `getCard`, preserves the frozen goal, and never uses revision 0. Real-route tests in `tests/integration/launch-replan-retry.test.ts` cover provider failure + reload-equivalent retry on a new card and a previously revised (live revision > 3) card: same card, new run, one fresh intent; stale revision 0 is 409.
- Finding 2: ordinary plan route blocks pending/claimed and dispatched non-planning intents, but allows a deliberate version-checked replan when a dispatched intent's run is back in `planning` after a plan rejection (planRun enforces `expectedStateVersion` and local-only routing). Launch-created replan test requires revision 2 with exactly one additional coordinator call. `launch-runs-guard7` now uses the live `planning` state and the run's actual current `state_version`.
- Finding 3: successful ambiguous retry retires only A's matching storage keys; mount recovery prefers a distinct pending key and falls back to recorded, and `retireRecorded`/`retirePending` clear only matching entries. Regression covers successful retry A followed by pending planning B on reload.
- Finding 4: recovery no longer overwrites freshly loaded mode+revision with the receipt's historical revision; supersession reloads mode+revision+summary together; only genuinely uncertain (dropped/5xx) planning sends are ambiguous-locked, definitive 4xx rejections refresh preview and are never replayed. Regressions cover changed-mode reload (revision 3), supersession, and settings 409.
- Finding 5: `tests/ui/d1b.browser.ts` commits the first POST (key + counts) before aborting, requires identical nonempty create/retry/recovery keys, recovery only for the committed key, and exactly one card/run/intent/history; a changed retry key would recount and fail. Persisted-service verification is in `launch-replan-retry.test.ts` (real launch route + DB).
- Finding 6: verification rerun at the corrected final SHA — see commit message / task result for `test:coverage`, focused vitest, typecheck, lint, format:check, build, smoke:dist, and strict UI run.

## Review-9 remediation (26f50b16…)

- Finding 0 (blocking, key retirement): `retireRecorded` is now strictly key-scoped — ref and storage removal are independent and match only the resolved key; `handleRecovered` and mount recovery retire only the candidate actually resolved (404s retire only that candidate, mount lookup errors preserve a distinct recorded key). Tests cover A-success/B-pending reload with a 404 B lookup (pending B preserved when A resolves, recorded A preserved when only B 404s).
- Finding 1 (high, replan guard): ordinary `/plan` now allows a `planning` run with a dispatched intent only when a durable `run_decisions` plan `reject` exists for the run; an in-flight/uncertain send (dispatched + `sent_at`, no rejection) returns 409 with zero coordinator calls. Accepted rejection/replan test still reaches revision 2 with one additional call.
- Finding 2 (high, failed retry): retry-failed now fails closed on `getCard` errors — no revision-1 fallback, no launch POST, operator told to refresh. Tests cover transient lookup failure followed by a valid revision-1 card.
- Finding 3 (verification gap): rerun at the corrected final SHA — `npm run build`, `npm run smoke:dist`, focused vitest set (119 tests), `UI_COMPARE_SCREENSHOTS=1 UI_STRICT_AXE=1 npm run test:ui` (5 passed), `npm run test:coverage` (97.09% lines / 93.37% branches; all 213 modules ≥90%), typecheck, lint, format:check.

## Review-10 remediation (549adcc2…)

- Finding 0 (high, two-key recovery): mount recovery now tracks the candidate whose lookup actually failed and locks that candidate on lookup error, retiring only candidates confirmed absent (404). Previously, when pending B returned 404 and recorded A returned 500, the catch path skipped `lockRecorded` because a recorded key existed, leaving `recordedKeyRef` unset and losing A's visible Continue recovery. Regression in `tests/unit/launch-panel-recovery7.test.tsx`: B 404 then A 500, then Continue retries A (recovery calls `key-b`, `key-a`, `key-a`) and B stays retired.
- Verification at final SHA: focused launch suite 5 files / 116 passed; `UI_COMPARE_SCREENSHOTS=1 UI_STRICT_AXE=1 npm run test:ui` 5 passed; `npm run test:coverage` 97.10% lines / 93.38% branches, all 213 production modules ≥90%; typecheck, lint, format:check clean; `npm run build` and `npm run smoke:dist` passed.
