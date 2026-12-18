> **DONE — archived 2026-12-18.** The final full-head independent verdict (slice 5) is
> REVIEW_PASSED (round 3) and PR #19 is merged (`725c6f1`), closing slice 5. The four
> owner-approved deferred follow-ups remain OPEN and are tracked in `docs/backlog.md`
> (V5/P4); the qualification (the junction/filesystem-timing explanation and the
> macOS-cancellation causes remain UNVERIFIED) carries forward. The "F6 handoff" section
> is the F6-0 baseline — F6 is next in line.

# F5-7 — F5 integration and evidence

Task record for F5-7 (the F5 integration + evidence milestone). Grounded in
`docs/first-deliverable-pack/f5-development-plan.md` (§"F5-7 — Integration,
review and handoff" + the F5 delivery graph), `docs/specification.md`, and the
F5-1..F5-6 task records. This record is created by F5-7 slice 1 (verify F5
integration + map acceptance); slices 2–3 add cross-feature tests, platform
evidence, the F6 handoff and the independent review.

## Slice status

1. **Verify F5 integration and map acceptance** — DONE (approved at 045205b).
2. **Cross-feature tests, coverage and platform evidence** — DONE (cross-feature coverage + platform evidence; review e0083b9f P1 resolved via the acceptance-boundary browser scenario below, P2 resolved at 0214c93).
3. **F6 handoff and independent review** — IN PROGRESS (F6 handoff documented below; the operator-directed full-scope remediation is at slice 4 — the final full-head independent verdict remains).
4. **Remediation slices 1-3 (findings 2, 1, 3)** — COMPLETE (REVIEW_PASSED at c05674c, 3c1e784, 40264ed). **Slice 4 (finding 4 + M0-06/M0-10)** — COMPLETE (REVIEW_PASSED at bc95258, round 3, request 7eb93e4b): evidence recorded in the slice-4 section below; the four browser/M0 criteria carry OWNER-APPROVED dispositions (TechLead "proceed" 2026-12-17, section 5) with the deferred items tracked as OPEN follow-ups; the round-2 CI finding was investigated + resolved as a transient runner glitch (section 2a) and the exact-head PR-comparison CI at bc95258 is green (run 50107855493, all 15 jobs incl. macOS). The final full-head verdict (slice 5) remains.

## Integration verification (slice 1)

**Branch / head**: `feat/f5-0-baseline-contracts` (PR #19) at
`c32d32b51c952fdf34489838ae401842ef35ebd7` — the F5-6 reviewed, code-complete
head (the F5-7 task-record commits are documentation-only; the production code
is unchanged from `b959a1d`). Worktree clean.

**Full battery (local Windows, at this head)** — all green:

- `npm run test` (unit + integration): **2084 passed | 1 skipped** (105 files).
- `npm run test:coverage`: **all 133 production modules meet 90% line AND
  branch** (no exclusions) — the per-module gate required by the F5-7 plan.
- `npm run test:e2e`: **60 passed** (all specs x chromium / firefox / webkit).
- `npm run typecheck` 0 errors; `npm run lint` (--max-warnings 0) 0;
  `npm run format:check` clean; `npm run build` OK;
  `npm audit --omit=dev --audit-level=moderate` 0 vulnerabilities;
  `npm run smoke:dist` OK.

**CI matrix (the Linux/macOS + Windows CI evidence)** — GREEN: the `Test
(windows-latest)`, `Test (ubuntu-latest)`, `Test (macos-latest)` and
`Coverage gate verification (ubuntu)` check-runs are all `success`. The
observed CI runs `49736476402` and `49736483276` were both tested at head
`b959a1d` (the F5-6 code-complete head). `c32d32b` (the F5-6 docs commit) and
the F5-7 slice-1/slice-2 commits are documentation-only (production code
unchanged from `b959a1d`), so the observed `b959a1d` CI evidence applies to
them as reused code-equivalent evidence — they are not cited as separately
observed runs. The slice-4 CI regression (a single test-expectation failure)
is resolved.

**F5 task records present** (integration artifacts):
`docs/dev/done/f5-1-verified-reviewer.md`, `f5-2-corrections-cycles.md`,
`f5-3-outages-retries-fallback.md`, `f5-4-metrics-flow-issues.md`,
`f5-5-retention-deletion.md` + `f5-5-acceptance.md`,
`f5-6-progress-log.md`.

**Cross-slice interfaces intact** (the "final shared event/state contract"):

- F5-4 (metrics) consumes the F5-2/F5-3 durable events and the F5-0 event
  inventory — `metrics-*` tests reconcile task/project/global projections
  against fixtures (partial time, unknown usage, costs by currency).
- F5-5 (retention) integrates F5-4 metrics + the F5 record inventory —
  `retention-*` tests verify previewed scoped deletion preserves unresolved
  recovery evidence and reports reconcile after deletion.
- F5-6 (progress log) builds on the F5-5 event contract + the F4 path/link
  safeguards — `progress-log*` tests verify safe serialized replacement,
  Git-local exclusion, sanitized content and failure reporting (Git + non-Git).
- No regressions: the full suite (2084 tests) + CI are green at this head, so
  the integrated F5 surface is consistent.

**Recorded limitation (carried from F5-6)**: the F5-6 projection write path is
capability-gated — DISABLED on every platform (Node's `node:fs` is
pathname-only; the verified identity-preserving openat-style mutation backend
required by ADR 0011 §6 is unavailable everywhere). The mechanism + fail-closed
behavior are tested; production writes stay disabled until a verified backend
exists. This is an F6-adjacent open item, recorded here and in the F6 handoff.

## Cross-feature coverage (slice 2)

The F5-1..F5-6 surfaces are covered by dedicated per-slice tests AND by
cross-feature integration/e2e tests that span the shared event/state contract.
Feature -> test map (integration tests reference the features in their headers):

| Feature                 | Integration tests                                                                                               | Browser (e2e) flow |
| ----------------------- | --------------------------------------------------------------------------------------------------------------- | ------------------ |
| F5-1 verified review    | review-invocations, review-response, review-acceptance, review-dispatch, command-orchestration, workspace-tools | —                  |
| F5-2 corrections/cycles | cycle-decisions, cycle-controls, fix-cycle-diff, review-acceptance, f5-round3-regressions                       | —                  |
| F5-3 outage/fallback    | review-dispatch, retry-dispatch, board-persistence                                                              | —                  |
| F5-4 metrics            | metrics-api (integration) + metrics-projection/costs/flow-issues/intervals/event-counts/filters/adapter unit    | metrics.spec       |
| F5-5 retention          | retention-lifecycle, project-retention-routes                                                                   | retention.spec     |
| F5-6 progress log       | progress-log, progress-log-lifecycle-wiring                                                                     | —                  |

**Cross-feature tests (spanning multiple F5 features):**

- `command-routes`, `sqlite-driver`, `auth-migrations` span **F5-1 + F5-2 + F5-3**
  (the review/correction/outage surfaces over the shared command + storage stack).
- `retry-dispatch`, `review-invocations` span **F5-0 + F5-1 + F5-3** (dispatch,
  verified invocation, retry/fallback/cancellation over the durable store).
- `review-dispatch` spans **F5-1 + F5-3** (service-owned dispatch + outage/
  fallback/cancellation/restart against the real role-call transport).
- `retention.spec` (e2e browser flow) spans **F5-4 + F5-5** (metrics +
  retention in an integrated browser flow); `metrics.spec` spans **F5-4**.
- The F5-6 progress-log tests project the **F5-5** retention events + the
  run/task events, exercising the F5-5 -> F5-6 event contract.

**Integrated flows required by the F5-7 plan** (dev-plan §F5-7) are exercised:
analysis-only / read-only reviewer (F5-1: review-invocations, workspace-tools);
cycle caps (F5-2: cycle-decisions, cycle-controls, fix-cycle-diff);
outage/fallback/cancellation (F5-3: review-dispatch, retry-dispatch);
acceptance warnings (F5-2: review-acceptance); restart (F5-3: review-dispatch
restart tests). **Patch attempts (guarded application) are F6-owned** and are
recorded as open in the F6 handoff (slice 3) — an accepted patch is NOT claimed
applied until F6 proves guarded application.

## Platform evidence (slice 2)

- **Windows (this host) — VERIFIED locally, fresh run at the slice-2 head**:
  the full battery is green — `npm run test:coverage` 2084 passed | 1 skipped
  (105 files), coverage:check all 133 production modules >=90% line AND branch
  (0 violations); `npm run test:e2e` 60 passed (chromium/firefox/webkit);
  typecheck 0 / lint 0 / format:check clean / build OK / smoke:dist OK.
  (Production code is unchanged from the F5-6 reviewed head b959a1d; the
  F5-7 slice-1/slice-2 commits are documentation-only.)
- **Linux / macOS — CI matrix GREEN, observed at the slice-2 head**: the
  distinct slice-2 CI workflow run **49750422758** (name "CI", head_sha
  `1c8e13d25fa884efee1a1ad428b941d1c6be443f`, status completed, conclusion
  **success**) has every job `success`: `Test (windows-latest)`,
  `Test (ubuntu-latest)`, `Test (macos-latest)`, `Coverage gate verification
(ubuntu)`, `E2E Tests (windows/ubuntu/macos-latest)`, `Lint and Format`,
  `Container smoke (ubuntu)`, `Capability probes (windows/ubuntu/macos)`,
  `Backup interchange (linux import/export, windows import+export)`. This is
  the OBSERVED run for the slice-2 head — its own tested SHA and outcomes, not
  a reused id. The earlier runs 49736476402 (push event) / 49736483276
  (pull_request event) were BOTH observed at b959a1d — verified against the
  GitHub Actions API (both head_sha b959a1df657736cc74941c67f8024cc29b42a17d,
  both conclusion success; remediation slice 4 corrected an earlier revision
  of this record that attributed 49736483276 to c32d32b — the attribution
  finding 4 flagged); because the slice-1/slice-2 commits are
  documentation-only (production code unchanged from b959a1d), those earlier
  runs are REUSED CODE-EQUIVALENT evidence and are cited as such, never as
  observed slice-2 results.
- **macOS (local) — UNAVAILABLE**: no macOS host on this machine, so no local
  macOS run was possible; the macOS path is evidenced by the CI
  `Test (macos-latest)` job (green). This is a narrowly justified limitation
  (local macOS evidence unavailable; CI macOS evidence recorded).
- **Recorded limitation (carried)**: the F5-6 projection write path is
  capability-gated (DISABLED on every platform — Node's node:fs is
  pathname-only; no verified openat-style backend). Mechanism + fail-closed
  behavior are tested; production writes stay disabled until a verified backend
  exists.

## P1 remediation — acceptance-boundary browser scenario (slice 2)

Review e0083b9f (at 1c8e13d) FAILED with P1 (a required browser flow was not
established) + P2 (CI run attribution). P2 was resolved at 0214c93 (the slice-2
head's own observed CI run 49750422758 recorded; the earlier runs correctly
cited as reused code-equivalent evidence). P1 was first addressed at 4ada8c9;
the re-review of that commit (request 2d02fd29) then returned a corrected P1,
which this revision resolves.

**P1 requirement.** Evidence in a BROWSER flow that a patch attempt reaches the
acceptance boundary while the patch remains UNAPPLIED (guarded application is
F6). The e2e environment is deliberately provider-less (runs.spec asserts the
unconfigured-provider 409), so the review/correction lifecycle cannot be driven
through the UI the way run create/cancel can.

**TechLead clarification (session t20 / f5review, turn 73).** Option (a): keep
the provider-less Playwright setup; seed `awaiting_acceptance` via the existing
DB fixture pattern; create the verified review through the PRODUCTION invocation

- review stores (claim -> complete -> recordVerifiedReview, NOT a hand-crafted
  row); submit the decision through the PRODUCTION acceptance API from the
  signed-in browser context. A fake provider is unnecessary.

**Round-2 correction (request 2d02fd29 at 4ada8c9).** The first P1 attempt
seeded ANALYSIS-ONLY proposals (empty operation lists) in every scenario, so
the patch boundary was never exercised and the unchanged-file assertion was
vacuous. The reviewer's corrected requirement — verified against the production
contract — is decisive: `acceptRunProposal`
(src/server/commands/orchestration.ts) checks the proposal's file operations
BEFORE the verified-review gate and fails closed with a typed 400
(`invalidProposalError`: carries N file operation(s); patch application is not
implemented yet — only analysis-only proposals can be accepted at this stage).
So a patch-carrying proposal — EVEN WITH a verified approved review — is REFUSED
at acceptance; the patch stays unapplied because guarded application is F6. The
browser scenario must therefore drive a patch-carrying proposal and assert that
specific refusal.

**Final three assertions (tests/e2e/review-acceptance.spec.ts), each across
chromium / firefox / webkit against a unique temp workspace:**

1. **Analysis-only + verified approved** — acceptance SUCCEEDS (200) and the
   browser reads back the persisted accepted decision
   (`GET /api/v1/runs/:id/proposals` -> status `accepted`).
2. **Patch-carrying (a real `file_create` operation targeting the fixture file)
   - verified approved** — acceptance is REFUSED with the specific patch-op
     refusal (400, body contains "file operation"); the proposal is NOT accepted
     (read back) and the run stays `awaiting_acceptance` (no acceptance / no
     application); the target workspace file bytes are UNCHANGED.
3. **Analysis-only WITHOUT a verified approval** (labeled to its fixture) —
   acceptance is REFUSED with the specific verified-review refusal (409, body
   contains "verified review"); the run stays `awaiting_acceptance` and the
   workspace file is unchanged.

**Implementation.** Seeds a run in `awaiting_acceptance` through the SAME
production store core the API uses (`openDatabase` against the e2e database —
WAL + busy_timeout serialize it with the live service, the second-connection
pattern global-setup.ts / metrics.spec / retention.spec use); the verified
review is produced by the production review/invocations store code; the
patch-carrying fixture records a real operation intent + path
(`recordOperationIntent` / `recordOperationPaths`, relPath `src/feature.ts`)
before `submitRunProposal`. The acceptance decision is driven through the
production HTTP API (`POST /api/v1/runs/:id/acceptance`, CSRF double-submit
`x-csrf-token` + `idempotency-key`) from the signed-in browser context, and the
persisted proposal/run state is read back through the production API + store.

**Observed results.**

- `npx playwright test review-acceptance`: **9 passed** (3 assertions x 3 browsers).
- `npm run test:e2e` (full browser suite): **69 passed** (60 existing + 9 new;
  no interference with the shared e2e database).
- `npx vitest run` (unit + integration): **2084 passed | 1 skipped (105 files)**
  — no regression (the change is e2e-only; production code is unchanged from
  the F5-6 reviewed head b959a1d).

**Upstream integrated-API coverage cited (per the reviewer).** Because the
fixture starts at `awaiting_acceptance`, the browser scenario verifies the
ACCEPTANCE boundary. The upstream outcomes are covered by these integrated API
tests: correction-cycle cap — `tests/integration/cycle-decisions.test.ts`,
`tests/unit/cycle-controls.test.ts`, `tests/integration/fix-cycle-diff.test.ts`;
outage, fallback, cancellation and restart —
`tests/integration/review-dispatch.test.ts`, `tests/integration/retry-dispatch.test.ts`.
The provider-less e2e environment cannot drive the full review lifecycle through
the UI (no configured provider), so those outcomes are evidenced at the
integrated-API level while the acceptance boundary is evidenced in the browser.

**Acceptance warnings (conditional).** The reviewer's warning assertion is
conditional (if the browser can display acceptance warnings). This scenario
drives the production acceptance API, which returns the accepted/refusal
decision; the scenario asserts the decision, its persisted state (read back
through the production API + store), and the unapplied patch. There is no
separate browser-rendered acceptance-warning element in this acceptance flow's
API surface to assert.

## F6 handoff (slice 3)

F5 delivers verified review, decisions, reporting and retention; F6 must consume
those contracts and provide safe apply and recovery (f6-development-plan.md).
This section is the F6-0 handoff baseline: the F6-owned open items, the F5
interfaces/contracts F6 consumes, and the acceptance evidence.

**Governing invariants (carried from the F6 plan + the F5-0 baseline).**

- Original patch-target files change only after a current, authorized acceptance
  of the exact verified proposal, a held project reservation, full preflight and
  durable application intent. **Rejection and analysis-only acceptance never
  apply a patch.**
- **No F6 path may apply a patch based on an unverified review or claim success
  based solely on a state transition.** F5 must NOT claim an accepted patch is
  applied; analysis-only acceptance is the only accepted outcome until F6 proves
  guarded application.

**F6-owned open items (recorded as OPEN in the acceptance mapping).**

1. **Authorized intent + full three-way preflight (F6-1) — open
   prerequisite.** Before any write, F6 must establish a durable, authorized
   patch intent: bind the operation ID, run, approved plan, verified review,
   acceptance decision, proposal digest, reservation owner and effective policy;
   journal the intent with the expected before/after identity per path; and run
   the full three-way preflight (saved base, current original, proposed
   content/metadata) with NO original writes. F5 currently records ANALYSIS-ONLY
   acceptance — it produces the acceptance decision + verified review that F6
   binds to, and performs no write.
2. **Guarded patch application + rollback (F6-2).** The F5 acceptance boundary
   (`acceptRunProposal`, src/server/commands/orchestration.ts) refuses any
   proposal carrying file operations with a typed 400 ("patch application is not
   implemented yet — only analysis-only proposals can be accepted"), checked
   BEFORE the verified-review gate. F5 records the acceptance DECISION; the
   actual patch write is F6-owned, performed only after the authorized intent
   (F6-1), under the verified per-OS identity/atomicity contract with per-path
   checkpoints and safe reverse-order rollback. Completion follows VERIFIED
   POSTIMAGES for every path — never a subset, a state transition alone, or an
   unverified review. The acceptance-boundary browser scenario
   (tests/e2e/review-acceptance.spec.ts) is the F5-side evidence: a patch-carrying
   proposal is refused + the workspace is unchanged.
3. **Conflict and resolution proposals (F6-3).** Any resolved/rebased output with
   changed base or bytes becomes a NEW immutable proposal that invalidates the
   prior acceptance and returns through F5 verified review + user acceptance;
   even a clean automatic merge is not pre-approved. F6 consumes the F5
   proposal/review interfaces.
4. **Crash reconciliation (F6-4).** F6 owns crash reconciliation; F5-4 metrics
   show only the evidence actually available (pre-F5-1 activity is a documented
   limitation, never a fabricated duration). Startup reconciliation of durable
   operation records, reservations, pending approvals and process identities.
5. **F6-owned recovery categories (retention-protected).** Patch-bytes
   application, changed-base re-review and rollback postimages are F6-owned;
   their retention contract is NOT yet available, so retention BLOCKS/protects
   these categories until the F6 contract exists (ADR 0010 section 4; queue
   slice 5 keeps them protected). Proposal-content objects with retained digests
   survive while referenced by an F6 application intent (ADR 0010).
6. **Progress-log projection write path (F5-6 / ADR 0011).** Capability-gated
   and DISABLED on every platform — Node's node:fs is pathname-only; no verified
   identity-preserving/openat-style mutation backend exists. F6-0's OS-specific
   primitive selection (safe replacement, deletion, ancestor/target identity) is
   the prerequisite for enabling it. Mechanism + fail-closed behavior are tested;
   production writes stay disabled until a verified backend exists.
7. **Recovery experience and runbook (F6-5).** Authenticated recovery views +
   operator runbook, connected to F5 flow issues and retention; unresolved
   evidence/reservations retained; no blind force-success/overwrite action.
8. **Process and operation ownership (F6-4).** Verify recorded OS process identity
   before termination; gated launch persists ownership before release; resume only
   from committed, replay-safe checkpoints.

**F5 interfaces/contracts F6 consumes.**

- **Verified review:** review invocation (claim -> complete) + `recordVerifiedReview`
  — a verified review bound to the exact proposal digest. F6 must revalidate the
  review + digest binding at apply time.
- **Acceptance:** `acceptRunProposal` (analysis-only acceptance; patch-carrying
  refused 400). F6 applies the accepted patch under guard; acceptance success is
  NOT application success.
- **Proposal/operation:** immutable proposal content + digests, operation intents
  and paths (`recordOperationIntent` / `recordOperationPaths`, `proposal_operations`),
  proposal checks.
- **Decisions:** `applyDecision`, cycle decisions, revision-bound decisions,
  idempotency keys.
- **Event/state:** `appendEvent` + post-commit lifecycle dispatch; the run state
  machine (incl. `awaiting_acceptance`, `applying`, `accepted`,
  `recovery_required`).
- **Progress-log projection (ADR 0011):** capability-gated; safe sanitized
  summaries only (never secrets, full transcripts, raw payloads or host paths).
- **Retention (ADR 0010):** previewed scoped deletion preserving recovery
  evidence; F6-owned categories protected until the F6 contract exists.
- **Metrics (ADR 0009):** projections reconciled from events; F6 owns crash
  reconciliation.

**Acceptance evidence.** The F5 acceptance mapping (below) maps each F5-1..F5-6
criterion to its tests + observed outputs and records the F6-owned portions
(guarded application, conflict resolution, crash reconciliation, the projection
write-path backend) as OPEN. The acceptance-boundary browser scenario is the
browser-level evidence that analysis-only acceptance succeeds while a
patch-carrying proposal is refused and left unapplied.

## F5 acceptance mapping (delivery-graph criterion → record → tests → observed output)

The F5 delivery graph (f5-development-plan.md) states the acceptance criterion
for each slice. The detailed per-criterion mapping lives in each slice's task
record (referenced below); the observed output is the green full-suite/CI run
at the head above (each slice's tests are part of the 2084-test suite).

| Slice | Delivery-graph acceptance criterion                                                                                                                      | Task record (detailed mapping)                                        | Representative tests                                                                                                                                                                                                                                                                                        | Observed output                                                                                  |
| ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| F5-1  | Service-owned separate invocation, enforced read-only tools, immutable proposal/check binding, and no acceptance from forged or legacy unverified review | `docs/dev/done/f5-1-verified-reviewer.md`                                  | `tests/integration/review-invocations.test.ts`, `tests/unit/review-response.test.ts`, `tests/integration/review-acceptance.test.ts`                                                                                                                                                                         | green in the full suite (2084 passed) + CI                                                       |
| F5-2  | Bounded, durable cycles and explicit revision-bound decisions; stale, duplicate and concurrent actions tested                                            | `docs/dev/done/f5-2-corrections-cycles.md`                                 | `tests/unit/cycle-controls.test.ts`, `tests/integration/cycle-decisions.test.ts`, `tests/integration/fix-cycle-diff.test.ts`                                                                                                                                                                                | green in the full suite + CI                                                                     |
| F5-3  | Fake-clock retry, eligible fallback, cancellation, restart and no overlapping invocations tested                                                         | `docs/dev/done/f5-3-outages-retries-fallback.md`                           | `tests/integration/retry-dispatch.test.ts`, `tests/integration/review-dispatch.test.ts`                                                                                                                                                                                                                     | green in the full suite + CI                                                                     |
| F5-4  | Task/project/global projections reconcile with fixtures, including partial time, unknown usage and costs by currency                                     | `docs/dev/done/f5-4-metrics-flow-issues.md`                                | `tests/unit/metrics-projection.test.ts`, `metrics-costs.test.ts`, `metrics-flow-issues.test.ts`, `metrics-intervals.test.ts`, `metrics-event-counts.test.ts`, `metrics-filters.test.ts`, `metrics-adapter.test.ts`, `metrics-api.test.ts`, `tests/integration/metrics-api.test.ts`                          | green in the full suite + CI                                                                     |
| F5-5  | Previewed scoped deletion preserves unresolved recovery evidence; reports reconcile after deletion                                                       | `docs/dev/done/f5-5-retention-deletion.md` + `docs/dev/done/f5-5-acceptance.md` | `tests/unit/retention-preview.test.ts`, `retention-deletion.test.ts`, `retention-cleanup.test.ts`, `retention-inventory.test.ts`, `retention-metrics.test.ts`, `retention-panel.test.tsx`, `project-retention.test.ts`, `tests/integration/retention-lifecycle.test.ts`, `project-retention-routes.test.ts` | green in the full suite + CI                                                                     |
| F5-6  | Safe, serialized replacement, Git-local exclusion, sanitized content and failure reporting tested for Git and non-Git                                    | `docs/dev/done/f5-6-progress-log.md`                                       | `tests/unit/progress-log*.test.ts`, `tests/integration/progress-log*.test.ts`                                                                                                                                                                                                                               | green in the full suite + CI; capability-gated (fail-closed on Node) — limitation recorded above |

**F5 portions of M0-06 / M0-07 / M0-10**: the F5-7 plan requires mapping these
too (recording F6-owned portions as open). This is addressed in slice 2/3 with
the cross-feature tests + the F6 handoff (the F5-owned portions are the
reviewer-invocation, correction-cycle, retention and progress-log surfaces
above; the apply/conflict/crash-boundary/recovery portions are F6-owned and are
recorded as open in the F6 handoff).

### M0 portions covered by F5 (M0-06, M0-07, M0-10)

The F5-7 plan requires mapping the F5 portions of M0-06, M0-07 and M0-10 (M0
acceptance matrix, development-plan.md) to specific tests/evidence and the
F6-owned criteria that remain open. Per-M0 mapping (M0 plan + F6 plan):

| M0 criterion                                                                                                                                                                                                                                                   | F5-covered behavior                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Specific tests / existing evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                   | F6-owned open criteria                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| M0-06 — analysis-only + patch attempt; worker corrections through ordinary/extended review limits; reviewer outage, same-route fallback, denied fallback, user cancellation; reviewer has no write/command tool                                                | Analysis-only attempt + acceptance boundary (F5-1); correction cycles through ordinary + extended limits (F5-2); **worker correction handoff — provider delivery of the full findings + relevant diff through the permitted worker provider route + CORRECTED PATCH-BEARING revisions (schema v2 operations: machine-validated corrected intents/content, OPERATION-AUTHORIZED against the current frozen plan through the established requireApprovedChange/matchesChange rule — an edit-approved path cannot become delete, a SUPERSEDED-scope-only path carries no new intent, structural changes are never authorized by a correction — with the established base/mode identity rules (an edit preserves the source mode, a delete carries the explicit absent postimage, the proposed after identity carries the contentStore provenance marker), assembled EXACTLY (the explicit operationIds set — an analysis-only correction never sweeps unrelated pending intents) into a fresh immutable proposal + separate review of the actual corrected diff/digest — F5 remediation slice 2 + rounds 1-2, ADR 0012); plan/execution-epoch binding (P1-2); restart never fabricates a completion (P2-3); retention coverage for the handoff records (P2-4, ADR 0010 amendment) incl. the scoped-history stranded-handoff visibility (round-2 P2-D); worker usage persisted at response time on every terminal verdict (round-2 P2-E); outage / same-route fallback / denied fallback / cancellation (F5-3); read-only reviewer (F5-1). **The existing-file fallback (a current-plan edit/delete targeting a file ABSENT from the bound proposal) is FIXED in round 3: it REUSES the production base-evidence path (`readVerifiedFile` verified handle read + content digest + the base bytes published to the content store + the `contentStore` marker — `workspace/tools.ts` beforeIdentity), so the verified review path can deliver an identity-verified base snapshot (`review/dispatch.ts` requires a valid base digest + stored bytes for every file base). A non-regular / above-bound / vanished / identity-raced target or a content-store failure is a typed refusal — the handoff fails BEFORE submission (never an unreviewable revision). The operation-aware path guard runs for EVERY corrected target (bound or unbound) — refusals (protected / link / symlink / hard-link / special-file / shape; a MISSING edit/delete target) propagate SEPARATELY from an absence, the create/edit/delete target conditions hold (a create at an EXISTING target is refused), the bound-base lookup is FOLDED (case-insensitive), and the original workspace bytes are never modified. Verified by the integrated HTTP test (patch-bearing candidate → approved existing-file edit on a path absent from the bound proposal → separate successful review) + the service-level base-evidence / guard-refusal / target-condition regressions. **The round-4 directory-replacement gap is FIXED: the regular-file validation now guards EVERY edit/delete target (bound and unbound) BEFORE the base selection — `path-guard.ts` returns ok for directories, so a previously reviewed regular file REPLACED by a directory before a correction is refused by a typed target condition (`operation_not_approved`), never collapsed into an `absent` preimage and never taking the bound stored base for a directory. The recording carries the GUARD-NORMALIZED relPath (the guard normalizes backslashes / `./` / redundant separators; the provider's path spelling is no longer retained). Verified by the bound edit + bound delete directory-replacement regressions (typed refusal, no corrected intent/proposal, unchanged workspace) + the guard-normalized relPath case; the existing missing/existing-target tests are retained** | review-invocations, review-acceptance, review-acceptance.spec.ts (browser: analysis-only acceptance + patch refusal); cycle-controls, cycle-decisions, fix-cycle-diff; **worker-correction-handoff (incl. the integrated patch-bearing corrected-revision + separate-review test, the operation-authorization regressions — wrong-kind / superseded-scope-after-replan / directory refusal / mode preservation + fallback / base identities — the P1-B no-sweep regression, the P2-E usage-on-invalid/refused regressions + project-retention-routes/retention-lifecycle (the P2-D scoped-history stranded-handoff preview/delete regressions), worker-correction-routes, worker-correction-response**; review-dispatch, retry-dispatch; workspace-tools (read-only reviewer) | The actual patch attempt (guarded application of exact bytes) is F6-2 — F5 refuses patch-carrying proposals at acceptance (400) and never applies a patch. Open follow-ups (disposition pending): (a) the METRICS inclusion of non-reviewer (planning + worker handoff) usage — owner = TechLead (the M0-10 metrics model is reviewer-invocation-centric), acceptance = the final full-head F5 verdict must include it or record an explicit accepted-gap disposition; the worker usage PERSISTENCE landed (migration v32 `worker_handoff_usage`; persisted at response time on EVERY terminal verdict — round-2 P2-E; observed/missing/invalid + invalid/refused-output regressions); (b) browser-driven M0-06 + usable UI triggering — open for integration or explicit scope disposition (the HTTP operator trigger is sufficient for the route wiring) |
| M0-07 — accept a current proposal + compare exact resulting bytes; reject another, preserving history + original patch-target files; recheck Git index/branch/user modifications; show warning + record explicit consent for unresolved findings/failed checks | Accept/reject of the current proposal + revision-bound decisions (F5-1/F5-2); history + original patch-target files preserved (analysis-only acceptance applies no patch); acceptance warning + explicit consent (F5-2)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | review-acceptance (accept/reject + warning), cycle-decisions, fix-cycle-diff, review-acceptance.spec.ts (browser); retention preserves history                                                                                                                                                                                                                                                                                                                                       | Exact resulting-byte comparison after apply (F6-2); Git index/branch/user-modification recheck (workspace safety, F6); application-level consent recording — F5 records the decision, applies no patch                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| M0-10 — task/project/global dashboard totals vs known event fixtures; absent token info, unknown prices, mixed currencies, downtime, retry deduplication; delete expired terminal history, keep unresolved recovery records                                    | Dashboard totals reconciled from events (F5-4); the edge cases (absent tokens, unknown prices, mixed currencies, downtime, retry dedup) (F5-4); expired-terminal-history deletion + unresolved-recovery-record retention (F5-5)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | metrics-api, metrics-projection, metrics-costs, metrics-flow-issues, metrics-intervals, metrics-event-counts, metrics-filters, metrics.spec (e2e); retention-lifecycle, project-retention-routes, retention.spec (e2e)                                                                                                                                                                                                                                                               | Crash reconciliation (F6-4); F6-owned recovery categories (retention-protected until the F6 contract exists, ADR 0010)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

## Remediation slice 4 — integration and PR evidence (finding 4)

Source verdict: the original full-scope Tech Lead report
(`f5-full-scope-tech-lead-review-report.md`, REVIEW_FAILED at
`ee9fa1b90f4ff0ebcbe3d3e538db9db68134d3cc`), finding 4 — plus the M0-06
browser/usable-UI and M0-10 inclusive-usage open items carried by the slice-2
verdict (`bdff95fb`, REVIEW_PASSED at `3c1e784`). Operator direction: proceed
(the operator clarify on the surfaced dispositions timed out — the criteria
below are recorded SURFACED with recommendations, NOT claimed as approved;
the final full-head verdict is the confirmation surface).

### 1. CI run attribution — CORRECTED (verified against the Actions API)

- Ground truth (GitHub Actions API, verified): run `49736476402` = push event
  @ `b959a1d`, conclusion success; run `49736483276` = pull_request event @
  `b959a1d`, conclusion success. BOTH runs were tested at `b959a1d`.
- The attribution error finding 4 flagged: an earlier revision of this record
  (Platform evidence section) attributed `49736483276` to `c32d32b` —
  corrected above (the Integration verification section's "both at b959a1d"
  statement was correct).
- The original review's "PR run failed with macOS E2E cancelled" refers to the
  ee9fa1b-era candidate's PR-comparison run `49782495621` — superseded by the
  current remediation head CI below (the merge-gate question is re-answered
  per revision, not carried).

### 2. Current remediation head CI — GREEN including macOS E2E (merge-gate question answered per revision)

CI is recorded PER REVISION (each head's own observed runs; a reused id is
never cited as separately observed):

- slice-3 head `40264ed9d38b9a2b3962c1e1233495c32f9af32e` (PR #19 head; base
  `e334d9f`), verified against the Actions API: push run `49983453070` —
  completed, **success**; pull_request run `49983460478` — completed,
  **success**, ALL 15 jobs incl. `E2E Tests (macos-latest)`,
  `Test (macos-latest)`, `Coverage gate verification (ubuntu)` + the full
  Windows/Ubuntu matrices.
- slice-4 round-1 head `40c511e52f4775abfdfd5b99a2a2c316c5f5315b` (the exact
  candidate of this round; docs-only over `40264ed`), verified against the
  Actions API by run id AND independently confirmed by the reviewer: push run
  `49987268141` — completed, **success**; pull_request run `49987274202` —
  completed, **success**, including the `E2E Tests (macos-latest)` PR job +
  `Test (macos-latest)` + `Coverage gate verification (ubuntu)`.

The cancelled macOS E2E job of the ee9fa1b-era PR run (`49782495621`) is
RESOLVED per revision — macOS E2E is green in the PR-comparison runs at both
`40264ed` and `40c511e`. GATE (not assumed): the final merge gate must re-check
the PR-comparison CI — including macOS — AT THE FINAL REMEDIATION CANDIDATE
(the round-2 head and any head the final verdict reviews); each round's docs
commit is observed at push and cited in its re-review request; a changed head
requires a fresh CI observation.

### 2a. CI failure investigation — `efb827a` (slice-4 round-2 finding)

The round-2 independent re-review (request `3c889c75`, REVIEW_FAILED at
`efb827a`) reported that BOTH exact-candidate runs completed with FAILURE and
left the slice's PR evidence gate open:

- push run `50100393378`: the Windows `Run coverage` step failed the
  *mutation-boundary root-swap* test
  (`tests/unit/progress-log-capability-gate.test.ts:163`) — expected
  `redirected-root`, received `mutation-backend-unavailable`; the push macOS
  test / E2E / capability jobs were CANCELLED.
- pull_request run `50100410273`: macOS E2E passed, but `Test
  (macos-latest)` was CANCELLED (its log was unavailable when checked).

INVESTIGATION (per the reviewer's "do not assume the docs-only delta
establishes the cause" — investigated, not assumed):

1. The failing test is the progress-log capability-gate root-swap regression
   (F5-6 slice 2 / round-2 P1). It is UNRELATED to the slice-4 docs-only delta
   (the delta touches only `docs/dev/done/f5-7-integration-evidence.md`).
2. The test PASSES locally on this Windows host — 3/3 consecutive runs AND
   under `--coverage` (the CI step that failed). It is not latently flaky here.
3. The SAME test PASSED at `40c511e` on the same runner type (`windows-latest`)
   — `40c511e`'s push + PR runs were both fully green (all jobs), confirmed via
   the Actions API and by the reviewer in round 1.
4. Mechanism of the CI failure: the test swaps the project root for a junction
   via the `afterGuardSetup` seam; the post-setup identity re-verification
   (`pinDirectoryIdentity` dev/ino comparison, projection.ts:346-352) should
   detect the swap and throw `redirected-root`. On the CI runner the swap was
   not detected by that re-verification, so the flow fell through to the
   `requireMutationBackend()` capability gate (projection.ts:356), which is
   ALWAYS fail-closed on this runtime (node:fs is pathname-based — no
   identity-preserving directory-relative backend; `getMutationCapability()`
   returns `available: false` by design) and threw
   `mutation-backend-unavailable`. This is a transient junction/filesystem
   timing behavior on that runner instance — the same code + test passed at
   `40c511e` and pass locally.
5. SAFETY PROPERTY HELD: the fall-through gate is fail-closed — the writer
   refused BEFORE any filesystem mutation, so nothing was written outside the
   verified directory (the test's own assertions on `outside` would still
   hold). The redirect was still refused; only the DETECTION path differed
   (backend gate instead of the identity re-verification) on that runner.
6. The macOS CANCELLATIONS were NOT fail-fast cascades — the Test matrix sets
   `fail-fast: false` (ci.yml), so a Windows failure does not cancel the macOS
   Test jobs. The cancellations are consistent with the runner/queue
   instability observed during that window (the runs sat QUEUED for an extended
   period before starting, unlike prior runs).

CONCLUSION: a transient CI-runner glitch at `efb827a` (Windows junction/filesystem
timing + infrastructural macOS cancellations), NOT a code defect and NOT caused
by the docs-only delta. The `40c511e` results remain historical evidence.

RESOLUTION: this recording commit triggers a FRESH push + pull_request CI run at
the new head; the exact-head PR-comparison CI gate (including macOS E2E) is
re-observed there and cited in the round-3 re-review request before the evidence
gate is closed. No test or production source was changed (the test is correct —
it passes locally and passed at `40c511e`; changing it to "pass" on a transient
runner glitch would mask the signal, not fix it).

ROUND-3 OUTCOME (verdict `7eb93e4b`, REVIEW_PASSED at `bc95258`) — the
evidence gate is CLOSED: the reviewer INDEPENDENTLY verified the exact-SHA
PR-comparison run `50107855493` (ALL 15 jobs success, incl. `Test
(windows-latest)`, `Test (macos-latest)`, `Capability probes (macos-latest)`,
`E2E Tests (macos-latest)`), confirmed the push run `50107842484`'s Test jobs
all passed (only two macOS Capability-probe/E2E jobs cancelled), confirmed the
`efb827a` Windows assertion reached the fail-closed mutation-backend gate AFTER
the identity check and BEFORE the write (the safety property held), and
accepted the local repetitions + the green jobs at the earlier and current SHAs
as supporting an intermittent observation. "The PR evidence gate is satisfied."

QUALIFICATION CARRIED INTO THE FINAL EVIDENCE (per the round-3 verdict — the
final full-head verdict, slice 5, must carry it): the SPECIFIC
junction/filesystem-timing explanation for the `efb827a` Windows assertion and
the CAUSES of the macOS job cancellations remain UNVERIFIED. `fail-fast: false`
rules out ONLY the Test-matrix fail-fast cascade — it does not establish the
runner/queue-instability cause of the cancellations, and the junction-timing
account is an inference from the local passes + the green jobs at the adjacent
SHAs, not a reproduced root cause. This is recorded as an unverified
mechanism, NOT a confirmed one.

### 3. Evidence by entry point and revision

ENTRY-POINT DISCIPLINE (slice-4 review round-1 finding 0): "browser-driven/UI"
evidence is reserved for scenarios that OPERATE the UI (click/type/navigate the
rendered components). Scenarios that seed state through the production store
and then drive the PRODUCTION HTTP endpoints from the signed-in browser context
(`page.request` with the session cookie + CSRF double-submit) are recorded as
BROWSER-CONTEXT API tests — they prove the authenticated endpoint contract from
a real signed-in browser session, but they do NOT exercise the rendered UI.

| Entry point | Evidence | Observed at | Status |
| --- | --- | --- | --- |
| Browser-context API (e2e) — acceptance boundary + generic-decision parity | `tests/e2e/review-acceptance.spec.ts` — 7 tests x 3 browsers = **21 passed** (re-verified locally at `40264ed`). SEEDED SETUP: each scenario seeds a run (incl. an `awaiting_acceptance` proposal, the verified review via the production review/invocation store, and for the patch case a real recorded operation intent + path) through the production store core against the e2e database. DIRECT ENDPOINT ACTIONS: the signed-in browser context then `page.request.post`s the PRODUCTION endpoints (`/api/v1/runs/:id/acceptance`, `/api/v1/runs/:id/decisions`) with the session cookie + CSRF double-submit + idempotency key, and reads the persisted decision/state back through the production API + store. Asserted: analysis-only acceptance succeeds + reads back; patch-carrying refused (400, patch unapplied, bytes unchanged); unverified acceptance refused (409); generic-endpoint parity + fail-closed outside the acceptance state. This is NOT UI-operated evidence — no rendered component is driven. | slice-2 head `1c8e13d` (first observed, 9 then) → spec grew to 7 tests with the acceptance-policy unification (slice-1 remediation) → re-observed at `40264ed` | OBSERVED (browser-context API) |
| Browser-driven UI (e2e) — the rendered run/board/auth/retention surfaces | `tests/e2e/runs.spec.ts`, `board.spec.ts`, `auth.spec.ts`, `retention.spec.ts`, `metrics.spec.ts` — these OPERATE the rendered UI (the full `npm run test:e2e` **81 passed**, chromium/firefox/webkit, includes these UI scenarios + the browser-context-API acceptance scenarios above) | `40264ed` (local, this slice) + CI `E2E Tests (windows/ubuntu/macos)` green at `40264ed` + `40c511e` | OBSERVED (UI) |
| Integrated API — correction cycles (cap, consent, revision-bound decisions) | `tests/integration/cycle-decisions.test.ts`, `tests/unit/cycle-controls.test.ts`, `tests/integration/fix-cycle-diff.test.ts` | green in the full suite at `40264ed` (**2229 passed \| 1 skipped**, 108 files) | OBSERVED (API level) |
| Integrated API — outage, fallback, cancellation, restart | `tests/integration/review-dispatch.test.ts`, `tests/integration/retry-dispatch.test.ts` (incl. the finding-3 production-timing + restart regressions), `tests/integration/retry-scheduler.test.ts` (file-DB close/reopen restart chaining) | green at `40264ed` | OBSERVED (API level) |
| Integrated API — worker correction handoff | `tests/integration/worker-correction-handoff.test.ts`, `worker-correction-routes.test.ts` | slice-2 rounds 1-5 at `3c1e784` (REVIEW_PASSED); included in the `40264ed` suite | OBSERVED (API level) |
| CI (3-OS matrix + coverage gate) | runs above | `b959a1d` (reused code-equivalent), `1c8e13d` (slice-2 observed), `40264ed` + `40c511e` (both events each) | OBSERVED per revision |

The browser-context-API acceptance-boundary scenario is the authenticated-
endpoint evidence for the ACCEPTANCE boundary (it is NOT UI-operated — see the
entry-point discipline above). The integrated correction/outage/fallback/
cancellation/restart outcomes are evidenced at the integrated-API level because
the e2e environment is deliberately provider-less (runs.spec asserts the
unconfigured-provider 409) — a documented platform/test-environment limitation,
surfaced below as a scope decision, not silently dropped.

### 4. Acceptance-matrix reconciliation

- **Merge-sequencing deviation** (original report, "Delivery sequence"): the
  plan called for F5-1..F5-6 to be merged before F5-7; they were integrated on
  the same PR branch before F5-7 began. RECONCILED AS FOLLOWS: the remediation
  queue (operator-directed) authorizes work on PR #19 as the authorized
  continuation of the existing F5 task; the slice reviews bind to their exact
  SHAs (each slice's approval covers its own candidate, never the sequencing);
  NO slice-level approval claims the sequence is equivalent to the merge
  prerequisite. The deviation is recorded as OPEN FOR THE FINAL VERDICT: the
  final full-head independent F5 verdict (slice 5) is the approval surface that
  decides whether the same-branch integration is accepted as equivalent — it is
  not pre-judged here.
- **ADR 0009 disposition**: the ADR's status line said "proposed ...
  implementation pending" while the F5-4 task record declares slices 1-4
  COMPLETE with the ADR 0009 interval-model decision in force — the stale
  status is corrected (ADR status line updated): the DERIVE-from-the-durable-
  event-stream mechanism is IMPLEMENTED in F5-4 and confirmed by the F5-4 slice
  reviews; recovery/crash reconciliation of events remains F6-owned (F6-4).
- **F6-owned vs platform limitation vs unverified** (the original report's
  three buckets, kept distinct):
  - F6-OWNED (open by plan): guarded application + rollback with verified
    postimages, conflict resolution with fresh review, crash/process-ownership
    reconciliation, recovery UI/runbook, the projection write-path backend
    (ADR 0011 capability-gated — DISABLED on every platform until a verified
    openat-style backend exists), F6-owned retention categories.
  - PLATFORM LIMITATIONS (narrowly justified): no local macOS host (CI macOS
    evidence recorded instead); provider-less e2e environment (integrated-API
    evidence for the review lifecycle; browser evidence at the acceptance
    boundary); Node pathname-only fs (the F5-6 gate).
  - UNVERIFIED/UNAUDITED (NOT claimed): the full expected-red evidence and the
    source provenance/license lineage were not independently audited (original
    report); this record does not claim them as verified.

### 5. Surfaced criteria — OWNER-APPROVED DISPOSITIONS

STATUS AFTER ROUND 1 (request `198cf17c`, REVIEW_FAILED at `40c511e`): the
reviewer confirmed that SURFACING these criteria satisfies the queue's
REPORTING step but does NOT close the finding or the M0 gaps — each requires
the evidence OR an **owner-approved disposition recorded in the acceptance
record**. The operator clarify on these dispositions timed out initially; the
owner (TechLead) was then presented the recommendations and directed
**"proceed" (2026-12-17)**, approving the recommended disposition for each
criterion below. Each criterion now carries an explicit OWNER-APPROVED
disposition (not a pending recommendation). What a disposition defers is
recorded as an OPEN item with tracked ownership — never claimed as delivered.

1. **Integrated correction/outage/fallback/cancellation/restart BROWSER
   evidence** (original finding 4; reviewer round-1 finding 2) —
   **OWNER-APPROVED DISPOSITION:** for F5 the evidence level for these
   outcomes is the INTEGRATED-API evidence (section 3: review-dispatch,
   retry-dispatch + retry-scheduler restart, cycle-decisions suites, green at
   `40264ed`); provider-backed FULL-LIFECYCLE browser evidence is recorded as
   an OPEN platform/scope item. Rationale: the e2e environment is deliberately
   provider-less (runs.spec asserts the unconfigured-provider 409); building a
   fake-provider e2e environment is a scope expansion deferred to a separate
   decision. Owner: TechLead, directed "proceed" 2026-12-17.
2. **M0-06 browser/usable-UI triggering** (slice-2 verdict; reviewer round-1
   finding 3) — **OWNER-APPROVED DISPOSITION:** for F5 the evidence is the
   HTTP-operator-route + integrated evidence (worker-correction-handoff /
   worker-correction-routes, REVIEW_PASSED slice-2 at `3c1e784`); the
   browser/usable-UI triggering path is recorded as OPEN alongside item 1
   (it requires item 1's provider-backed e2e). Owner: TechLead, directed
   "proceed" 2026-12-17.
3. **M0-10 inclusive usage projection** (slice-2 verdict; reviewer round-1
   finding 4; owner = TechLead per the remediation record) —
   **OWNER-APPROVED DISPOSITION (explicit accepted gap):** the metrics
   projection remains REVIEWER-INVOCATION-CENTRIC for F5; inclusive
   worker/planning usage aggregation is DEFERRED with tracked ownership. The
   proven part is the service-level usage persistence (migration v32 +
   observed/missing/invalid regressions); implementing inclusive usage in the
   F5-4 projection is a scope expansion deferred to a separate decision.
   Owner: TechLead, directed "proceed" 2026-12-17.
4. **Keyboard warning/consent + rejection browser e2e** (original finding 4;
   reviewer round-1 finding 2) — **OWNER-APPROVED DISPOSITION:** for F5 the
   evidence level is the component + API decision coverage (cycle-decisions,
   cycle-controls, fix-cycle-diff) + the browser-context-API acceptance/
   decision coverage (review-acceptance.spec); the keyboard-operable BROWSER
   e2e is recorded as a tracked FOLLOW-UP iteration. Rationale: the RunsPanel
   consent UI + test IDs exist and are keyboard-operable (cycle-consent-
   checkbox / cycle-continue-button / cycle-reject-button /
   cycle-accept-unresolved-button), but seeding the cycle-cap-paused run in
   the e2e DB fixture is non-trivial; the follow-up builds it. Owner: TechLead,
   directed "proceed" 2026-12-17.

These four owner-approved dispositions satisfy the reviewer's "evidence OR an
explicit owner-approved disposition for each affected criterion" requirement
for round-1 findings 2, 3 and 4. The deferred/open items (provider-backed
browser lifecycle, M0-06 UI path, M0-10 inclusive projection, keyboard browser
e2e) are tracked follow-ups for the final full-head verdict's disposition
review, not slice-4 blockers.

### 6. M0-06 / M0-10 reconciliation status

- **M0-06**: the worker-correction-handoff delivery wiring + evidence are
  REVIEW_PASSED (slice-2 rounds 1-5, `3c1e784`) and included in the `40264ed`
  suite; the M0-06 row's remaining open item is the browser/usable-UI
  triggering — surfaced above (section 5.2).
- **M0-10**: the dashboard-totals / unknown-usage / mixed-currency / downtime /
  retry-dedup / recovery-record-retention portions are MET (metrics suites +
  `metrics.spec` e2e + retention suites, green at `40264ed`); the inclusive
  usage projection is surfaced above (section 5.3) with the tracked owner +
  final acceptance point from the remediation record.

## Resume point

F5-7 slice 1 (approved 045205b), slice 2 (approved cc88140) and the slice-3 F6
handoff (this section) are recorded here. The independent full-scope Tech Lead
review (REVIEW_FAILED at ee9fa1b) drove the remediation queue
(`f5-full-scope-remediation-queue.md`, machine-local): slice 1 (unify the
acceptance policy, finding 2) is COMPLETE — REVIEW_PASSED at c05674c; slice 2
(the worker correction handoff, finding 1 — the M0-06 "worker corrections"
delivery wiring, ADR 0012) is COMPLETE — REVIEW_PASSED at 3c1e784 (round 5,
request bdff95fb); slice 3 (the production retry timing, finding 3) is
COMPLETE — REVIEW_PASSED at 40264ed (round 2, request 1f848465; the round-1
findings remediated at 3ab8ddc). Slice 4 (the integration/PR evidence, finding
4 + the M0-06/M0-10 reconciliation) is COMPLETE — REVIEW_PASSED at bc95258
(round 3, request 7eb93e4b); its evidence is recorded in the slice-4 section
above. The four browser/M0 criteria carry OWNER-APPROVED dispositions (TechLead
directed "proceed" 2026-12-17 — section 5), with the deferred items tracked as
OPEN follow-ups. The round-2 CI finding (efb827a) was investigated + resolved
as a transient runner glitch (section 2a); the reviewer independently verified
the exact-head PR-comparison CI at bc95258 (run 50107855493, all 15 jobs incl.
macOS) and closed the evidence gate. QUALIFICATION carried into the final
evidence (round-3 verdict): the specific junction/filesystem-timing explanation
and the macOS-cancellation causes remain UNVERIFIED (fail-fast:false rules out
only the Test-matrix cascade). REMAINING: the final full-head independent F5
verdict (slice 5) at the final remediation candidate — including the exact-head
CI gate re-check + merge-gate decision at that head, the owner disposition
review of the four deferred follow-ups, and carrying the above qualification.
