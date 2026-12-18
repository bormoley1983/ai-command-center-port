> **DONE — archived 2026-12-18.** F5 was delivered and merged via PR #19 (`725c6f1`);
> every slice and the final full-head independent verdict are REVIEW_PASSED. Completed
> task record — kept in the `done/` folder per the development-log policy.

# F5-2 — Corrections, cycle limits and user decisions (task record)

Branch: `feat/f5-0-baseline-contracts` (PR #19, same-branch accumulation).
Base head when F5-2 started: `489d1ff` (F5-1 approved at `effcec2`, docs
checkpoint). Spec sources: `docs/first-deliverable-pack/f5-development-plan.md`
(F5-2 section), [ADR 0008](../../decisions/0008-review-cycle-and-outage-configuration.md)
(cycle configuration), [F5-0 baseline inventory](f5-0-baseline-inventory.md)
(gaps G2/G3/G4/G5, sections 4/6.1/6.3).

## Scope (from the plan + ADR 0008)

1. **Ordinary/extended cycle semantics** — the run-level budget stays the
   merged data layer's total of 4 `changes_requested` transitions
   (`REVIEW_CYCLE_LIMIT`), expressed as ordinary = 2 then extended = 2
   (ADR 0008). The split is behavior, not a new total: the first two
   corrections are ordinary; corrections beyond them are EXTENDED and
   require an OPEN FLOW ISSUE — an extended cycle without an open flow
   issue does not start. F5-2 records the flow issue (auto-opened,
   atomically, when the first extended cycle starts).
2. **Durable run-level cycle counters** — consumed budget = SUM of the
   run's per-proposal `cycle_count` (existing); the counted continuation
   extension lives in a new durable `runs.cycle_extension` column; both
   are visible in run history after restart.
3. **Cap pause + exactly three options** — at the cap the run PAUSES
   (existing `reviewing -> paused` edge, resumeState
   `awaiting_plan_approval`, unchanged F4 behavior) and a
   `review.cycle.cap_reached` event marks the pause. Exactly three
   options, each persisted as an explicit digest-bound decision
   (`run_decisions`, new kind `cycle`):
   - `continue` — approve a new BOUNDED CONTINUATION: an explicit,
     counted extension of the budget (`cycle_extension` += 1; never an
     unbounded raise), run resumes into the worker loop
     (`paused -> awaiting_plan_approval -> executing`, both existing
     edges).
   - `reject` — reject the proposal: the candidate proposal moves
     `under_review -> rejected` (existing allowed transition) and the
     run terminates (`paused -> awaiting_plan_approval -> rejected`).
   - `accept-unresolved` — explicitly accept the unresolved outcome:
     bound to the reviewed proposal digest, persisted consent, requires
     a VERIFIED `changes_requested` review of the current digest. The
     run reaches `accepted` via ONE NEW lifecycle edge
     (`paused -> accepted`, trigger documents the consent path). It does
     NOT confer verified-review provenance and does NOT mark findings as
     resolved (the review stays `changes_requested`; the proposal stays
     `under_review`).
4. **Confirmation content** — `GET /runs/:id/cycle-cap` serves the
   confirmation the option must show: the specific findings, the failed
   and skipped recorded checks, the review limitations, and the selected
   proposal digest (plus consumed/budget/extension, the open flow issue
   and any recorded cycle decisions). `POST /runs/:id/cycle-decisions`
   applies an option (idempotent, session-guarded, CSRF-protected,
   expected-state-version checked).
5. **Worker findings delivery** — the run detail gains an additive
   `fixCycle` field while a fix cycle is active (the run's latest
   proposal carries a verified `changes_requested` review): the full
   findings + limitations + suggested corrections, the failed/skipped
   recorded checks, the proposal digest/id and the cycle state. This is
   the permitted route (session-guarded run detail) delivering the full
   findings and the relevant diff pointers to the worker, scoped to the
   CURRENT proposal only (no scope escalation; the proposal detail route
   carries the full operation identities).
6. **Flow-issue lifecycle** — new `flow_issues` table (migration v18):
   open at the first extended cycle, resolved when the run enters a
   TERMINAL state (hooked into `transitionRun`, so every terminal path
   resolves them — reject, accept-unresolved, cancel, fail). Events
   `flow_issue.opened` / `flow_issue.resolved` (F5-0 §6.3 identities).
   F5-3 adds outage types; F5-4 consumes the issues in the report.
7. **New immutable proposal + new reviewer invocation per revision** —
   already satisfied (F4 assembly per cycle; F5-1 dispatch per
   candidate); pinned by tests here.

## Design decisions (recorded)

- **D1 — flow issue auto-open, fail closed.** The extended-cycle gate
  calls `ensureOpenFlowIssue` in the SAME transaction as the cycle
  consumption: if the issue cannot be opened the transaction rolls back
  and the extended cycle does not start (ADR: "an extended cycle without
  an open flow issue does not start"). One open issue per (run, type)
  via a partial unique index.
- **D2 — `type` has no SQL CHECK** (application-level closed vocabulary
  `extended_review_cycle` for now): F5-3 (reviewer outage) and F5-4
  (unresolved recovery) add types without a table rebuild; `status`
  keeps its CHECK ('open'|'resolved'). Documented in the migration.
- **D3 — continuation quantum = +1 per explicit approval.** Each
  `continue` decision adds exactly one counted cycle (ADR: "an explicit,
  counted extension of the budget (never an unbounded raise)"). The
  decision record is the audit trail; the `cycle_extension` column is
  the durable counter.
- **D4 — cap decisions are state-gated, not just digest-gated.** A
  cycle decision applies ONLY when: the run is `paused` with resumeState
  `awaiting_plan_approval`, a `review.cycle.cap_reached` event exists
  for the run (the pause is a cycle-cap pause — not a reviewer-rejected
  pause, which stays F4's "paused for human intervention"), the
  decision's `targetDigest` equals the CURRENT proposal digest (stale →
  409), and `expectedRunVersion` matches (concurrent decisions: the
  first wins, the second gets a typed 409). Idempotency keys duplicate
  with changed intent fail at the idempotency layer (existing).
- **D5 — one new lifecycle edge only.** `paused -> accepted` with the
  trigger documenting the F5-2 consent path. Continue/reject reuse the
  existing dynamic resume edge + `awaiting_plan_approval -> executing`
  / `-> rejected` edges (no semantic table loosening beyond the one
  consent edge). The consent path is the only writer of
  `paused -> accepted`; its gates (cap + verified changes_requested +
  digest + version) live in `applyCycleDecision` and fail closed.
- **D6 — accept-unresolved leaves the proposal `under_review`.** The
  run's acceptance is the outcome; the proposal is immutable and the
  review stays `changes_requested` — acceptance never converts it into
  a verified approval (F5-0 §6.1).
- **D7 — flow issues resolve on ANY terminal transition** (accepted,
  rejected, cancelled, failed) via the `transitionRun` hook, so no
  terminal run keeps a stale open issue; resolution text records the
  terminal state.
- **D8 — the cap pause keeps F4's resumeState** (`awaiting_plan_approval`);
  the `review.cycle.cap_reached` event (not the resumeState) marks the
  pause as a cycle-cap pause, so reviewer-rejected pauses never expose
  cycle options.

## Acceptance criteria (plan) + test map

- Ordinary and extended boundaries: cycles 1-2 consume without a flow
  issue; cycle 3 auto-opens the flow issue (event + row); an extended
  cycle with the issue unopenable does not start (transaction rollback).
- Capped pause: the 5th `changes_requested` pauses the run, emits
  `review.cycle.cap_reached`, records resumeState; the effective budget
  accounts for `cycle_extension`.
- Continuation: `continue` decision (+1 extension, digest-bound)
  resumes the run to `executing`; a later cycle consumes the extension;
  a second continuation needs another explicit decision.
- Rejection: `reject` terminates the run `rejected`, rejects the
  proposal, resolves the flow issue.
- Explicit consent: `accept-unresolved` requires the cap + a verified
  `changes_requested` review of the current digest; reaches `accepted`;
  does NOT confer verified provenance (the review stays unverified for
  acceptance; a later plain acceptance still fails closed); missing
  consent/preconditions fail closed with no state change.
- No scope escalation: the fix-cycle delivery exposes only the current
  proposal's data; a decision bound to an old proposal digest fails
  (409); old-revision decisions, duplicate keys with changed intent and
  concurrent decisions fail safely.
- History and warnings survive restart: decisions, flow issues,
  counters and events are durable (restart/reopen tests).
- Fake provider/clock (injected `now` closures — the existing pattern)
  + keyboard-accessible UI tests (jsdom component tests + Playwright
  e2e for the consent surface).

## Slices

1. Data layer: migration v18 + event types + flow-issues module +
   store updates (cycleExtension, terminal hook, DECISION_KINDS) +
   effective-budget cycle semantics + dispatch gate/cap event.
2. Cap decisions: lifecycle edge + verified changes_requested lookup +
   `cycle-decisions` module + routes (GET cycle-cap / POST
   cycle-decisions) + run-detail `fixCycle`.
3. Client: runs-api + RunsPanel cap-options panel (keyboard-accessible)
   + jsdom tests.
4. Integration/e2e acceptance + task docs + full gates.

## Review protocol (operator directive, 2026-12-12)

Hermes runs ALL tests/builds/QA and provides the evidence; the Tech
Lead reviews the exact commit read-only (no reviewer QA scripts /
shell escalation); missing evidence → the reviewer names the check.
Decisions via the mailbox (`developer-review-journal.jsonl`).

## Implementation status (2026-12-12)

Implemented on `feat/f5-0-baseline-contracts` (this commit). What shipped:

- **Migration v18** (`migrations-cycle-controls.ts`): the `flow_issues`
  table (partial unique index: one open issue per (run, type); `type`
  carries no SQL CHECK — D2) + the durable `runs.cycle_extension`
  counter. Registry pins updated (18 migrations; marker '18').
- **Event types**: `review.cycle.cap_reached`, `flow_issue.opened`,
  `flow_issue.resolved` (F5-0 §6.3 identities).
- **Flow-issue module** (`src/server/review/flow-issues.ts`):
  ensureOpenFlowIssue / getOpenFlowIssue / listFlowIssues /
  resolveOpenFlowIssues.
- **Cycle semantics**: `ORDINARY_CYCLE_LIMIT = 2` + the effective budget
  (`REVIEW_CYCLE_LIMIT` + `runs.cycle_extension`); the dispatch finalize
  auto-opens the flow issue ATOMICALLY with the first extended cycle's
  consumption (fail closed — D1) and emits `review.cycle.cap_reached` at
  the cap pause (the options gate on it — D8).
- **Cap decisions** (`src/server/review/cycle-decisions.ts`):
  `getCycleCapOptions` (the confirmation content), `applyCycleDecision`
  (the three digest-bound options; D4 gates) and `getFixCycleContext`
  (the worker delivery). ONE new lifecycle edge (`paused -> accepted`,
  the consent path's exclusive target — D5); the terminal-resolution
  hook (D7) resolves open flow issues on ANY terminal transition.
- **Routes**: `GET /runs/:id/cycle-cap` + `POST /runs/:id/cycle-decisions`
  (strict body, CSRF-gated, idempotent, resource-check-first) + the
  additive run-detail `fixCycle` field.
- **Client**: runs-api wrappers + the RunsPanel cycle-cap panel (the
  confirmation content; keyboard-accessible options; the explicit consent
  checkbox gates accept-unresolved; a quiet fetch failure keeps Resume).

Bug found + fixed during coverage work: the flow-issue row mapper read
non-aliased column names against an aliased SELECT (runId/proposalId/
timestamps came back undefined) — the default-deps test caught it.

Gates at this head (Hermes-run, per the operator protocol):

- typecheck / lint (max-warnings 0) / build / format:check: PASS.
- test: 69 files, **1478 passed | 1 skipped** (the POSIX-only
  launch-barrier test).
- coverage: **all 95 production modules meet 90%** lines/branches.
- e2e: **39 passed** (chromium + firefox + webkit).
- New tests: `tests/unit/cycle-controls.test.ts` (12),
  `tests/integration/cycle-decisions.test.ts` (19), +10 cycle-cap route
  tests in `command-routes.test.ts`, +13 cycle-cap client tests in
  `runs-panel.test.tsx`; the migration/lifecycle pins were updated for
  v18 + the new consent edge (intended changes).

Review: requested at this exact head (the request id is recorded in
`developer-review-journal.jsonl` at send time) under the read-only
protocol above.

## Review round 2 — remediation (request `c601cdb0`, verdict at `1c52d86`)

The round-1 review (read-only protocol) returned **REVIEW_FAILED** with
2 P1s + 3 P2s (all eight QA gates PASS — the reviewer inspected read-only
per protocol; no reviewer QA was run). All five findings remediated TDD:

- **P1-1 — a historical cap marker authorizing a later pause.** The
  predicate checked for ANY historical `review.cycle.cap_reached` event by
  run id. Fix: the shared `classifyCapPause` predicate (used by BOTH the
  GET confirmation and the POST mutation) binds the decision to the ACTIVE
  pause: the latest marker must bind to the current proposal id (and its
  review id, when present), the latest proposal must still be ELIGIBLE
  (`under_review`/`changes_requested` — rejected/superseded never
  authorize), and the budget must actually be exhausted. Genuine pre-v18
  cap pauses (no marker) qualify through the structural checks — the
  upgrade path keeps its decision surface without reviving historical or
  reviewer-rejected pauses. Covered: the full cap → continuation →
  reviewer-rejection scenario (dispatch path), the synthetic historical-
  marker exclusion, and the pre-v18 structural qualification.
- **P1-2 — one continuation starting two corrections.** `continue` raised
  the budget while `consumed` stayed at 4, so the next changes_requested
  consumed the new unit and re-entered executing (starting a second
  correction without another approval). Fix: the extension is CHARGED at
  approval — the unit is charged to the run-level consumed total at once
  (the current proposal's cycle counter) and the extended cycle's flow
  issue is ensured open in the SAME transaction; the next changes_requested
  finds the budget exhausted and PAUSES. Exactly one worker revision per
  +1. Covered: the rewritten P1-2 regression (two continuations, one
  revision each) + normal behavior after the continuation revision
  (approved → awaiting_acceptance; rejected → human-intervention pause
  with no cap options + generic resume still available).
- **P2-1 — the generic Resume dismissing an active cap pause.** Fix: the
  resume route gates on the shared classification (an active cap pause
  409s — the decision surface is the only exit; ordinary pauses resume
  normally); the run detail exposes `cycleCapPause` (the server-side
  classification) and the client withholds the generic Resume control for
  a cap pause INCLUDING while the confirmation cannot be fetched (the
  classification governs, not the fetch). Covered: route tests (cap resume
  409 + no state change; ordinary resume 200) + client tests (Resume
  withheld for a cap pause, including on fetch failure).
- **P2-2 — consent carrying into a later confirmation.** The consent
  boolean survived a confirmation replacement (a refresh could swap a
  different pause's digest while the checkbox stayed checked). Fix:
  consent is now a KEY bound to the confirmation's identity (run id + the
  confirmation's OWN run version + proposal digest — the confirmation now
  carries `runStateVersion`); a replacement confirmation invalidates the
  older consent, and the decision binds to the confirmation's version
  (never to an independently refreshed detail). Covered: the
  delayed-response component test (consent on paused revision A →
  in-place refresh to paused revision B → the old checkmark no longer
  authorizes; fresh consent required; the request uses B's version +
  digest).
- **P2-3 — the worker handoff without the relevant diff.** Fix: the new
  bounded, revision-scoped diff delivery — `src/server/workspace/fix-diff.ts`
  (content-addressed base/proposed reads from the private store, per-side
  64 KiB bound with truncation markers, LCS line diff capped at 400 output
  lines / 1000 computation lines, unavailable sides MARKED never fatal) +
  `GET /api/v1/runs/:id/fix-cycle/diff` (session-guarded; ONLY the bound
  proposal's own operation paths — previous-revision and out-of-scope
  content never touched). Covered: the full worker-surface test (a real
  file-edit correction through proposeWriteTool → the findings on the run
  detail + the ACTUAL change on the diff route; previous-revision v2 and
  out-of-scope content withheld), the degradation paths (absent/null/
  malformed identities, missing stored objects), the bounds (side + diff
  truncation), and direct computeLineDiff alignment/bound unit tests.

Gates at the remediation head (Hermes-run, per protocol): typecheck / lint
/ build / format:check PASS; test 70 files **1495 passed | 1 skipped**;
coverage **all 96 production modules ≥90%**; e2e **39 passed**.

## Review round 3 — remediation (request `89525cd8`, verdict at `d2e1c1b`)

The round-2 review (read-only protocol) returned **REVIEW_FAILED** with
4 P2s — and confirmed all five round-1 findings fixed + all eight QA gates
PASS (no reviewer QA was run; the protocol held). All four findings
remediated TDD:

- **P2-A — the 64 KiB limit applied AFTER a full `readFileSync`** (unbounded
  at read time). Fix: the shared bounded handle-based reader
  `readBoundedContentBytes` (extracted into `src/server/workspace/content-store.ts`
  from the F5-1 verified-content pattern): the digest is validated as a
  sha256 hex string (CONTAINMENT), the object size is stat-checked BEFORE
  the read, and at most `maxBytes` are read through the handle — an
  oversized object is NEVER fully read. An oversized side is UNAVAILABLE
  (its bounded prefix cannot be verified against the recorded digest, so no
  unverified bytes are delivered); the full bytes stay private for F6. A
  proposal-level work bound (`FIX_DIFF_MAX_OPERATIONS = 500` + an
  `entriesTruncated` marker) bounds the work across the proposal. Covered:
  the oversized-object refusal test (route) + the direct
  `readBoundedContentBytes` unit tests (bounded read, containment refusal,
  missing object, truncated prefix, short-read defensive path via the
  injectable read seam).
- **P2-B — the diff route served bytes without verifying the recorded
  digest/containment.** Fix: a delivered side's bytes are verified against
  the recorded identity digest + strict UTF-8 BEFORE delivery (the same
  verification the reviewer-evidence path uses); a mismatch, a missing
  object, or a semantically invalid identity (a non-sha256-hex digest can
  never become a path component) is UNAVAILABLE, never delivered. Covered:
  the reviewer's two regressions — a benign out-of-store sentinel (the
  store directory is the containment boundary; the sentinel is unreachable,
  no sentinel bytes in the response) and a validly-named object containing
  mismatched bytes (the recorded-digest verification refuses it; the
  substituted bytes are never served).
- **P2-C — the worker diff stayed available after the correction ended**
  (no run-state gate; a terminal run exposed private content). Fix: the
  `isFixCycleActive` gate in `getFixCycleContext` — the fix-cycle delivery
  (the run-detail `fixCycle` findings AND the diff route, the shared gate)
  is available only while the run's correction loop can still proceed (a
  terminal run keeps its records but delivers no private content). Covered:
  the worker-surface test extended to cancel the correction through the
  PUBLIC route → the handoff + the private diff stop being available, while
  the normal active handoff still works.
- **P2-D — the cap classification lacked active-pause evidence.** Fix: cap
  markers now carry `pausedAtVersion` (dispatch emits
  `liveRun.stateVersion + 1` — the state version the pause produces); the
  marker path strictly checks it (a marker bound to an earlier pause never
  authorizes); the markerless path requires POSITIVE legacy evidence (a
  `run.transitioned` to `paused` whose reason records the budget
  exhaustion). Covered: the no-provenance refusal test (an exhausted
  markerless pause with a narrative reason refuses; counter, run state and
  audit history stay untouched) + the genuine legacy cap pause on a
  file-backed database (a real store-chain pause with a persisted VERIFIED
  changes_requested review + the cap-exhaustion transition reason, marker
  stripped to simulate pre-marker data — the decision surface is kept and
  the continuation applies).

Gates at the round-3 head (Hermes-run, per protocol): typecheck / lint /
build / format:check PASS; test 71 files **1503 passed | 1 skipped**;
coverage **all 96 production modules ≥90%**; e2e **39 passed**; the
reviewer's required command
(`npm run test -- tests/integration/fix-cycle-diff.test.ts
tests/integration/cycle-decisions.test.ts tests/integration/command-routes.test.ts`)
→ **106 passed**.

## Review round 4 — remediation (request `a5fae831`, verdict at `d7ac6ad`)

The round-3 review (read-only protocol) returned **REVIEW_FAILED** with
3 P2s — and confirmed the round-2 findings fixed + all nine QA gates PASS
(no reviewer QA was run; the protocol held). All three findings
remediated TDD (new regression file
`tests/integration/f5-round3-regressions.test.ts`):

- **P2-1 — legacy cap evidence could come from a different pause**
  (`cycle-decisions.ts`). `hasLegacyCapTransitionEvidence` accepted ANY
  historical cap transition (to=paused + the cap phrase) without inspecting
  the source state, resume state, or version — a markerless run with an
  older cap event and a later eligible pause could gain Continue/Reject.
  Fix: the legacy evidence is now bound to the transition that produced the
  CURRENT pause version and validated against the genuine legacy shape
  (`from='reviewing'`, `resumeState='awaiting_plan_approval'`,
  `stateVersion === run.stateVersion`, recognized cap reason). The
  classification is restructured to "positive cap provenance for the
  CURRENT pause": a marker bound to the active pause OR legacy evidence
  bound to the current pause version. A persisted marker lacking
  `pausedAtVersion` (a prior-revision record) never binds on its own — it
  qualifies ONLY through the same current-pause evidence. Covered: a
  genuine legacy cap pause qualifies; an earlier pause's cap event never
  authorizes a later eligible pause (the reviewer's scenario); an
  unversioned marker qualifies only via current-pause evidence.
- **P2-2 — the bounded reader followed filesystem links + never required a
  regular file** (`content-store.ts`). Fix: the guarded-open pattern
  (the repository's path-guard containment) applied to the content store —
  the final component is lstat-checked and symbolic links / reparse points
  (node reports Windows junctions as symlinks) and non-regular files are
  REFUSED; the opened handle is then verified against the lstat identity
  (dev/ino) so a path swap between the check and the open is refused (no
  check-then-open race); reads go only through the verified handle.
  Covered: a regular in-store object still succeeds; a benign
  matching-digest out-of-store alias (symlink, or a Windows junction —
  created without elevation and reported by node as a symlink) is refused;
  a non-regular file (a directory at the digest path) is refused.
  PLATFORM LIMITATION: file symlinks need elevation/developer mode on this
  Windows host (EPERM); the junction path exercises the same
  `isSymbolicLink` refusal branch here, and Linux CI exercises real symlinks.
- **P2-3 — the typed worker diff client promised fields the server no
  longer returns** (`runs-api.ts`). `FixDiffEntry` still required
  `baseTruncated`/`proposedTruncated` (the server now omits both) and
  `FixCycleDiff` omitted `entriesTruncated` (the proposal-level marker the
  server sends). Fix: the client contract now matches the server — the side
  truncation markers are removed and `entriesTruncated` is added. Covered:
  the client wrapper consumes `entriesTruncated` + an unavailable side
  through the published `getFixCycleDiff`, and a type-level guard fails to
  compile if the contract drifts.

Gates at the round-4 head (Hermes-run, per protocol): typecheck / lint /
build / format:check PASS; test 72 files **1511 passed | 1 skipped**;
coverage **all 96 production modules ≥90%**; e2e **39 passed**; the
reviewer's required command + the client-contract regressions → **46
passed**.

## Review round 5 — remediation (request `ce85f8ce`, verdict at `2e799e3`)

The round-4 review (read-only protocol) returned **REVIEW_FAILED** with
1 P2 + 1 P3 — and confirmed the round-3 findings fixed + all nine QA gates
PASS (no reviewer QA was run; the verdict-publish dialog resolved itself
without developer approval). Both findings remediated TDD:

- **P2 — the guarded reader still followed an out-of-store DIRECTORY
  junction/symlink** (`content-store.ts`). The round-3 lstat/handle checks
  covered the digest-named LEAF, but if `proposal-content` ITSELF was a
  directory junction/symlink outside the canonical private data root, the
  leaf lstat saw a regular file, the dev/ino check matched, and a matching
  digest served the out-of-store bytes. Fix: the store directory is now
  resolved to its canonical form (`realpathSync`) and verified to resolve
  UNDER the canonical private data root (the workspace guard's
  ancestor-resolution pattern, `path-guard.ts:251`) BEFORE the leaf is
  touched; the leaf is opened THROUGH the resolved store path; the
  regular-file + handle-identity checks are retained. An escaped store
  directory is refused. Covered: a directory junction at `proposal-content`
  (Windows, no elevation) / directory symlink (POSIX) pointing at an
  external target holding a regular benign MATCHING-digest object → refused
  (the matching bytes are NOT served); a regular object under an ordinary
  in-store directory still succeeds (control). The Windows junction case
  EXECUTES on this host (junctions need no elevation); file symlinks still
  need elevation/developer mode (EPERM) — reported separately.
- **P3 — the legacy reason predicate accepted a substring instead of the
  documented prefix** (`cycle-decisions.ts`). The legacy cap-transition
  evidence matched the cap phrase with `instr(...) > 0` (substring), so text
  merely MENTIONING the phrase qualified. Fix: a PREFIX match
  (`LIKE 'review-cycle budget exhausted%'`). Covered: a current-version
  legacy pause (right shape: reviewing → paused, cap resume surface,
  exhausted budget) whose reason only mentions the phrase mid-sentence does
  NOT qualify (the decision 409s; nothing changes).

Gates at the round-5 head (Hermes-run, per protocol): typecheck / lint /
build / format:check PASS; test 72 files **1513 passed | 1 skipped**;
coverage **all 96 production modules ≥90%**; e2e **39 passed**; the
reviewer's required command
(`npm run test -- tests/integration/f5-round3-regressions.test.ts
tests/unit/content-store.test.ts tests/integration/fix-cycle-diff.test.ts`)
→ **48 passed** (with cycle-decisions).

**REVIEW_PASSED at `3b95845`** (request `3f321d55`: qa.status=PASS, 9
checks, 0 findings — the round-4 P2 store-directory containment + P3
cap-reason prefix confirmed resolved; the Windows proposal-content junction
test ran and passed its refusal + regular-store control; the reviewer
supplied no QA — the read-only protocol held). **F5-2 APPROVED** across
rounds 1–5 (requests `c601cdb0`, `89525cd8`, `a5fae831`, `ce85f8ce`,
`3f321d55`). PR #19 remains open/unmerged (the operator's merge action).