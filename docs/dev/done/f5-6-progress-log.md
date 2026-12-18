> **DONE — archived 2026-12-18.** F5 was delivered and merged via PR #19 (`725c6f1`);
> every slice and the final full-head independent verdict are REVIEW_PASSED. Completed
> task record — kept in the `done/` folder per the development-log policy.

# F5-6 project progress log — task record

Milestone: F5-6 (project progress log). Branch:
`feat/f5-0-baseline-contracts` (PR #19, worktree
`D:\DEV\ai-command-center-port\workflows\f5`). Reviewer: Codex (`hc t20`,
F5 mailbox). Contract: ADR 0011
(`docs/decisions/0011-f5-6-progress-log-contract.md`). Sources: the F5-6
queue, the F5 development plan (F5-6 section), `docs/specification.md`,
and the F5-5 acceptance record (`docs/dev/done/f5-5-acceptance.md`).

F5-6 acceptance criterion (development plan): a concise app-managed
project-root log, projected from authoritative database state, with
serialized replacement, path-identity validation, link-write prevention,
Git-local exclude (tracked ignore files untouched), disclosed
service-generated bookkeeping distinct from patch effects, and exclusion
of secrets / full transcripts / model-controlled text. Failures surfaced
and recoverable; database history remains authoritative.

## Slice status

1. **Verify prerequisites and define log contract** — DONE (this record +
   ADR 0011; under exact-HEAD review). Round-1 review (request 8dd528f3,
   2×P1 + 1×P2 — TOCTOU validation/use gap, platform-evidence gating,
   Git-exclude authorization/containment) remediated in the follow-up
   commit: ADR 0011 §6/§7/§8 amended (handle-backed identity preservation
   through temp creation + replacement, pinned root checks, fail-closed
   platforms, deterministic swap tests; F5-6 mutation-evidence gating with
   the Windows F4 resolver evidence as a verified prerequisite; the
   narrowly scoped Git-exclude service operation with fail-closed linked-
   worktree/redirected-metadata handling + layout tests).
2. **Implement safe serialized projection** — DONE (under exact-HEAD
   review). Implemented `src/server/progress-log/` (types.ts,
   safe-write.ts, projection.ts, exclude.ts) against ADR 0011:
   - **projection.ts**: `buildProgressLog` reads the authoritative state
     (project revision + the project runs' events + retention events) and
     produces the allowlist content; sanitization BY CONSTRUCTION (summaries
     from the event type + run id + short validated state labels only — the
     raw payload is never projected; over-long / invalid-character /
     non-string labels and malformed JSON fall back to the event type).
     `publishProgressLog` writes the whole-file projection atomically,
     serialized per project (in-process per-project lock).
   - **safe-write.ts**: the staged identity-verified atomic replacement
     (pinned dev+ino re-verified via lstat at every stage; symlink/junction
     swap or replaced directory FAILS CLOSED; atomic sibling-temp + rename;
     temp cleanup + typed error on any failure; injectable hook points for
     the deterministic swap races).
   - **exclude.ts**: the narrowly scoped Git-local exclude service operation
     (normal checkout appends to `.git/info/exclude`, idempotent; linked
     worktree `.git` FILE / redirected `.git`/`.git/info`/exclude symlink-
     junction FAIL CLOSED; non-Git reports the limitation; tracked ignore
     files never touched; realpath-first redirect detection).
   - **types.ts**: the log types + the typed `ProgressLogError`.
     Tests (TDD red-first): tests/unit/progress-log.test.ts +
     tests/integration/progress-log.test.ts +
     tests/unit/progress-log-coverage.test.ts +
     tests/unit/progress-log-exclude-failures.test.ts (sanitization,
     replacement, serialization, swap races, pre-existing-temp refusal,
     Git/non-Git exclusion, layout refusals, surfaced filesystem failures,
     typed errors). Gates: typecheck 0; lint 0; format clean; build OK;
     coverage all 131 production modules ≥90% line+branch (2051 passed |
     1 skipped, 99/99 files); e2e 60/60 x 3 engines.
     ROUND-1 REMEDIATION (request 665262fb, 4×P1 + 1×P2 — resolved, ADR
     0011 §6 updated): (P1 safe-write) exclusive `wx` temp creation with a
     UNIQUE name + write-through-the-fd + OWNERSHIP-SAFE cleanup (unlink only
     when the temp's dev+ino still matches creation) + re-verification after
     the rename hook — a pre-existing/linked temp entry is never written
     through and its target untouched; the residual pathname-rename window is
     documented as the actual guarantee (enablement stays gated, §7).
     (P1 projection trust anchor) the registered canonical root is validated
     before pinning (realpath must equal the registered root — a redirected
     root is refused) and the F4 target guard refuses a redirected final log
     entry. (P1 exclude identity) metadata traversal/reads/writes are anchored
     to verified identities (root + .git + info realpath-checked + pinned);
     ONLY confirmed absence (ENOENT) is missing — permission/read failures are
     SURFACED (root-unreadable / git-metadata-unreadable / info-unreadable /
     info-create-failed / exclude-read-failed) and an unreadable existing rule
     set is never replaced. (P1 sanitization) transition labels project ONLY
     the closed run-state vocabulary (isRunState) — a token-like or
     model-controlled identifier is not a run state and never reaches the log.
     (P2 retention scoping) retention events are scoped to the project via the
     validated emitter-stored payload.projectId (a project never sees another
     project's retention activity). POSIX-only isSymbolicLink branches were
     replaced with cross-platform realpath checks.
     ROUND-2 REMEDIATION (request 82985080, 3×P1 — resolved): the reviewer
     determined the staged mechanism is NOT a verified equivalent (the parent
     can change after the final check and before the pathname-based
     open/rename). A verified backend requires identity-preserving
     directory-relative operations (openat-style); Node's fs is
     pathname-only, so the backend is UNAVAILABLE on this runtime. Per
     ADR 0011 §6's fail-closed clause + the F4 guard contract,
     `mutation-backend.ts` now gates the writers: `requireMutationBackend()`
     fails BEFORE any filesystem traversal/mutation (typed
     `mutation-backend-unavailable`); the projection + Git exclude are
     DISABLED on the current runtime (limitation recorded; ADR 0011 §6
     round-2 amendment). The staged mechanism is retained as the backend a
     verified platform would drive (capability = single enablement source of
     truth). Publication carries the identity VERIFIED AT VALIDATION TIME
     into the backend + re-verifies after guard setup (an `afterGuardSetup`
     test seam covers the validation→pinning window deterministically).
     Tests: mechanism tests run with the capability MOCKED available (the
     backend design stays covered); `progress-log-capability-gate.test.ts`
     covers the REAL-capability fail-closed behavior (create/replace/cleanup
     boundaries → zero filesystem effect; existing targets untouched; no
     stray temps; root swap at the pre-gate seam rejected with nothing
     outside). Gates: typecheck 0; lint 0; coverage all 132 production
     modules ≥90% (2058 passed | 1 skipped, 100/100 files).
3. **Integrate projection lifecycle and failure recovery** — DONE (under
   exact-HEAD review). Implemented `src/server/progress-log/lifecycle.ts`:
   `mapEventsToProjects` (run-scoped events via the run's project; retention
   events via their validated payload.projectId) + `syncProjectionAfterEvents`
   (the event-driven lifecycle integration point) + `syncAllProjections`
   (restart/recovery sweep). The log stays a PROJECTION — the sync only READS
   the database (history remains authoritative); failures are SURFACED as
   typed per-project records and are never fatal (a bookkeeping failure never
   breaks the mutation or the server); replacement is RECOVERABLE (a failed or
   stale projection is rebuilt from the database on the next sync); updates
   are SERIALIZED per project (publishProgressLog's lock). The Git-local
   exclusion is best-effort per project (refusals/failures recorded, never
   fatal). Server startup (index.ts, following the F4.1/retention startup
   pattern) runs the awaited sweep — failures logged, never crashing the
   server; on Node the writers fail closed (capability gate, slice 2).
   Tests (TDD red-first): tests/unit/progress-log-lifecycle.test.ts (event→
   project mapping, lifecycle connection, per-project scoping, typed failure
   surfacing, recovery after fix, concurrent serialization, restart rebuild,
   path change → new root + old untouched, exclusion refusal recorded,
   redaction, tracked-file integrity) +
   tests/unit/progress-log-lifecycle-exclusion.test.ts (thrown exclusion
   recorded, never fatal) + capability-gate fail-closed lifecycle tests
   (real capability: sync records mutation-backend-unavailable, nothing
   written). Gates: typecheck 0; lint 0; format clean; build OK; coverage all
   133 production modules ≥90% line+branch (2073 passed | 1 skipped,
   102/102 files); e2e 60/60 x 3 engines.
   ROUND-1 REMEDIATION (request 780e0d17, 1×P1 + 1×P2 — resolved):
   (P1 no production caller) the event-driven sync is now WIRED through the
   transaction choke point: `appendEvent` queues each event for post-commit
   dispatch (db/transaction.ts `queueEventForPostCommit`); the OUTERMEST
   `withWriteTransaction` dispatches the queue AFTER a successful COMMIT —
   never after a ROLLBACK (rolled-back state is discarded, never published) —
   with each handler's failure isolated from the mutation result. lifecycle.ts
   registers the post-commit handler (fire-and-forget sync, failure isolated +
   recoverable via the next event/sweep). The event→project mapping was
   broadened (runId → the run's project; payload.projectId; payload.cardId →
   the card's project). Wiring tests (tests/integration/
   progress-log-lifecycle-wiring.test.ts): a production mutation entry point
   (createRun) observes the sync WITHOUT calling the helper; ROLLBACK never
   publishes; EVENT-DRIVEN RETRY (a failed sync is recovered by the next
   event — the projection rebuilds from the database). Handler isolation
   covered (tests/unit/transaction-postcommit.test.ts).
   (P2 startup logging) the boundary log payload is extracted into
   `buildStartupSyncLog` (lifecycle.ts): surfaces project IDs + STABLE
   publication/exclusion status codes (no payloads, no host paths — logPath
   excluded); warns when a publication failed OR an exclusion was
   refused/errored — even when publication succeeded (the counts alone would
   hide it); bookkeeping failures stay nonfatal. index.ts uses it. Covered by
   tests/unit/progress-log-startup-log.test.ts (typed publication failure +
   exclusion refusal with successful publication + benign exclusions +
   exclusion error; asserts no host paths/payloads surfaced).
   Gates after remediation: typecheck 0; lint 0; format clean; build OK;
   coverage all 133 production modules ≥90% line+branch (2081 passed |
   1 skipped, 105/105 files); e2e 60/60 x 3 engines.
   ROUND-2 REMEDIATION (request 8c4caa6b, 1×P1 + 1×P2 — resolved):
   (P1 projection missed card-scoped task events) buildProgressLog now ALSO
   projects project/card-scoped TASK events with a NULL run id
   (`projectScopedTaskEventsForProject`): allowlisted task events whose
   payload.projectId is the project or whose payload.cardId belongs to one of
   the project's cards — so the normal card-creation producer's card.created
   (emitted without a runId) appears in the refreshed log, including for a
   project with no runs. Sanitization is identical (allowlisted summaries
   only; payloads never copied). Test: two projects with NO runs each get
   their own card.created in their own log (no cross-leak) and the secret in
   a card title stays excluded.
   (P2 event-driven outcomes were silent) the post-commit handler now reports
   the resolved SyncReport at the production boundary via the shared logger,
   reusing `buildStartupSyncLog` (the SAME stable project IDs + status codes
   as startup; no payloads, no host paths) and warns on publication failures
   or exclusion refusals; unexpected sync failures surface a stable
   `event-sync-unexpected` code. Tests assert a producer-driven failed
   publication (root-not-found) AND an exclusion refusal (linked-worktree,
   with successful publication) reach the boundary without altering the
   committed mutation and without disclosing paths/payloads.
   Gates after round-2 remediation: typecheck 0; lint 0; format clean; build
   OK; coverage all 133 production modules ≥90% line+branch (2083 passed |
   1 skipped, 105/105 files); e2e 60/60 x 3 engines.
   ROUND-3 REMEDIATION (request 178986b3, 1×P2 — resolved): the event-driven
   reporter's project mapping performed SYNCHRONOUS database lookups before
   returning a promise — a lookup throw escaped the handler's `.catch` and was
   silently swallowed by the transaction dispatcher, so `event-sync-unexpected`
   never fired for that path. Fix: `syncProjectionAfterEvents` and
   `syncAllProjections` are now `async` functions, so the mapping's synchronous
   lookups run INSIDE the same asynchronous error boundary as the sync — a
   lookup throw becomes a rejected promise the handler's `.catch` observes
   (never an escaping synchronous throw). Test: a forced synchronous mapping
   lookup failure through a committed event (the runs-by-id query made to
   throw) verifies the committed mutation SURVIVES and the logger receives ONLY
   the stable `event-sync-unexpected` code (no paths/payloads).
   Gates after round-3 remediation: typecheck 0; lint 0; format clean; build
   OK; coverage all 133 production modules ≥90% line+branch (2084 passed |
   1 skipped, 105/105 files); e2e 60/60 x 3 engines.
4. **Acceptance, platform evidence and independent review** — PENDING.

## Slice 1 — prerequisites verified (inspection record)

Full detail in ADR 0011 §2. Summary:

- **Workspace registration / project persistence**: `projects` table
  (v3: alias/root_path UNIQUE, git_detected, registered_at, revision);
  registration flow in `src/server/workspace/registration.ts`. Retention
  state (settings v28, cleanup intents v29, content claims v30) is
  authoritative state the projection may reference.
- **Path identity**: `src/server/workspace/identity.ts`
  (canonicalizePath/pathsEqual/pathsOverlap) +
  `src/server/workspace/path-guard.ts` (createPathGuard/resolveToolPath;
  component-wise containment; refusal reasons).
- **F4 path/link safeguards — implementation AND tests verified**:
  `tests/integration/workspace-path-guard.test.ts` exercises
  platform-adaptive link fixtures (POSIX symlinks where privileges allow;
  Windows junctions otherwise — both exercised), shape refusals (absolute
  / drive-change / UNC / device-namespace / parent traversal, both
  separator styles), and reparse nodes that do not flag as symlinks. The
  suite runs in CI on the windows/ubuntu/macos matrix (ci.yml).
- **Exclusions**: `src/server/workspace/exclusions.ts` (DEFAULT_EXCLUSIONS
  - ProjectExclusions). Git-local exclude (`.git/info/exclude`): no
    existing code — slice 2 implements it under ADR 0011 §6.
- **F5-5 emitted event contracts**: `retention.deletion_started` +
  `retention.deletion_completed` registered in `src/server/board/events.ts`
  (ADR 0010 §8.6) — eligible projection entry kinds (metadata only).
- **Platform support**: Windows — the F4 path-guard RESOLVER evidence is
  VERIFIED locally (the F4/F5 gate history ran on this host; the
  path-guard suite passes here) — prerequisite evidence for building on
  the guard. Linux/macOS — mechanism exists (ci.yml matrix + adaptive
  tests) but no recorded green run for the current head at record time
  (check-runs pending / API unreachable). Per ADR 0011 §7, enablement is
  gated on platform-specific F5-6 MUTATION evidence — the projection is
  DISABLED on EVERY platform until that evidence is recorded (slice 4).

## Slice 1 — log contract defined (ADR 0011)

- **Location/format**: `<project root>/.ai-progress.log`, UTF-8 JSON
  lines, with a disclosing header (service-generated bookkeeping; the
  database is authoritative).
- **Entry fields (allowlist)**: seq, ts (UTC), kind
  (run_transition | task_event | retention_event |
  projection_replacement), summary (one concise sanitized line), run_id
  (nullable), projection_revision. No payload bodies, no file contents,
  no transcripts.
- **Sanitization (by construction)**: allowlist projection — no
  pass-through field exists, so secrets / full transcripts /
  model-controlled text cannot reach the log; no absolute host paths;
  model prose excluded entirely (an ADR extension would be required to
  change that). Slice-2 tests prove each rule with adversarial fixtures.
- **Replacement/serialization**: whole-file replacement (not append),
  serialized per project (project-scoped writer lock), atomic (sibling
  temp + rename); failures surfaced + recoverable (slice 3); the log is
  never authority.
- **Path identity / containment**: canonical project-root validation
  PINNED to the registered root + F4 path-guard reuse — AND the
  validation/use gap (TOCTOU) is closed per the guard's own contract
  (F4 review #4 P1): the writer preserves the verified directory identity
  through temp creation AND replacement with handle-backed operations (or
  a demonstrated equivalent); pathname-only re-resolution is NOT
  sufficient; fail closed where the platform cannot provide that
  protection. Deterministic root/parent-swap race tests assert no write
  lands outside the verified directory.
- **Git exclusion**: a NARROWLY SCOPED service operation targeting the
  exact local exclude file (the reused guard refuses `.git` — DEFAULT_
  EXCLUSIONS — so this is not a general path-guard operation). Supported
  layout: a normal Git checkout (`.git` directory inside the canonical
  root); linked worktrees / separate Git directories / redirected or
  unverifiable metadata: FAIL CLOSED (recorded limitation; ADR extension
  to support). Tracked ignore files never modified; exclusion failures
  surfaced (slice 3). Tests: normal checkout, linked-worktree refusal,
  redirected-metadata refusal, tracked-ignore preservation.
- **Platform gating**: enablement gated on platform-specific F5-6
  MUTATION evidence (slice 4 records SHA/command/platform/outcomes/skips
  per platform); the Windows F4 resolver evidence is a VERIFIED
  PREREQUISITE, not enablement evidence; the projection is DISABLED on
  every platform until its F5-6 mutation evidence is recorded.

## Acceptance mapping (F5-6 acceptance criteria → tests → observed outputs)

Slice 4 maps every F5-6 acceptance criterion to its tests and the observed
outputs at the final HEAD. Observed outputs are from the local Windows run
at the final reviewed HEAD (the full battery). The F5-6 suite is
platform-adaptive (junction on Windows, directory symlink on Linux/macOS)
and has NO platform skips, so the same suite exercises the
platform-appropriate path/link handling on each OS.

| #   | Acceptance criterion                                                                                                                                                                                           | Tests / record                                                                                                                                                                    | Observed output                                                                                                                                           |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Prerequisites verified: workspace registration, canonical path identity, exclusions, project persistence, F5-5 event contracts, platform support; F4 path/link safeguards verified in implementation AND tests | ADR 0011 §2 (inspection record) + the F4 path-guard suite (part of the full run)                                                                                                  | path-guard suite green within the full run (2084 passed); ADR 0011 §2 recorded                                                                            |
| 2   | Concise project-root log fields + sanitization rules defined                                                                                                                                                   | ADR 0011 §3 (location/format/fields) + §4 (sanitization); progress-log sanitization tests                                                                                         | sanitization tests green (allowlist-only entries; secrets / full transcripts / model text excluded)                                                       |
| 3   | Material decisions recorded                                                                                                                                                                                    | ADR 0011 §8                                                                                                                                                                       | recorded                                                                                                                                                  |
| 4   | Acceptance mapping created                                                                                                                                                                                     | this task record                                                                                                                                                                  | this section                                                                                                                                              |
| 5   | Block any platform whose containment behavior is unproven                                                                                                                                                      | ADR 0011 §7 (gating) + the capability gate (mutation-backend.ts) + capability-gate fail-closed tests                                                                              | projection DISABLED on every platform (capability gate — no verified openat-style mutation backend on Node); fail-closed tests green                      |
| 6   | Safe serialized projection: Git/non-Git, concurrency, path/link swaps, protected paths, failed writes, exclusion setup; red-first                                                                              | progress-log.test.ts, progress-log-coverage.test.ts, progress-log-exclude-failures.test.ts, integration/progress-log.test.ts                                                      | green (within the 86 F5-6 tests); red-first demonstrated (module-missing failure before implementation)                                                   |
| 7   | Lifecycle integration + failure recovery: serialization across concurrent updates, restart, path changes, exclusion failures; redaction; tracked source / tracked ignore files intact                          | progress-log-lifecycle.test.ts, progress-log-lifecycle-exclusion.test.ts, progress-log-lifecycle-wiring.test.ts, progress-log-startup-log.test.ts, transaction-postcommit.test.ts | green (within the 86 F5-6 tests); post-commit wiring verified via production mutation entry points; rollback never publishes; event-driven retry recovers |
| 8   | Acceptance + platform evidence + independent review at the exact final HEAD                                                                                                                                    | this slice (task record + platform evidence below + Codex review)                                                                                                                 | this record + the review at the exact HEAD                                                                                                                |

Required checks at the final HEAD (local Windows): `npm run typecheck` 0
errors; `npm run lint` (--max-warnings 0) 0; `npm run format:check` clean;
`npm run build` OK; `npm run test` 2084 passed | 1 skipped (105 files);
`npm run test:coverage` — coverage:check all 133 production modules ≥90%
line AND branch (no exclusions); `npm run test:e2e` 60 passed
(chromium/firefox/webkit); `npm audit --omit=dev --audit-level=moderate`
0 vulnerabilities; `npm run smoke:dist` OK.

## Platform evidence (slice 4)

Enablement is gated on platform-specific F5-6 MUTATION evidence (ADR 0011
§7). The F5-6 test suite is platform-adaptive (junction on Windows,
directory symlink on Linux/macOS — `process.platform === 'win32' ?
'junction' : 'dir'`) and has NO platform skips, so the same suite exercises
the platform-appropriate path/link handling on each OS.

- **Windows (this host) — VERIFIED locally at the final HEAD**: the F5-6
  suite (`npx vitest run` over the 10 progress-log/transaction test files)
  = 86 passed, 0 skipped (junction variants run natively; no privileged
  file symlinks required). The full battery above is green on Windows.
  Command: `npx vitest run tests/unit/progress-log.test.ts
tests/unit/progress-log-coverage.test.ts
tests/unit/progress-log-exclude-failures.test.ts
tests/unit/progress-log-capability-gate.test.ts
tests/unit/progress-log-lifecycle.test.ts
tests/unit/progress-log-lifecycle-exclusion.test.ts
tests/unit/progress-log-startup-log.test.ts
tests/unit/transaction-postcommit.test.ts
tests/integration/progress-log.test.ts
tests/integration/progress-log-lifecycle-wiring.test.ts`.
- **Linux / macOS (local) — UNAVAILABLE**: no Docker daemon on this host
  (Docker Desktop not installed/launchable — the start attempt was denied)
  and no macOS host, so no local Linux/macOS run was possible.
- **CI matrix — DIAGNOSED and FIXED (slice 4 round-1)**: the `Test
(windows/ubuntu/macos-latest)` and `Coverage gate verification (ubuntu)`
  check-runs were RED while `E2E Tests`, `Lint and Format`, `Capability
probes`, `Container smoke (ubuntu)` and the Backup-interchange jobs were
  GREEN; the red jobs began at slice 2 (02eae1a) — slice 1 (f35f21b) and the
  F5-5 head (6b29841) were green. **Diagnosis** (the repository is PUBLIC, so
  the Actions logs are viewable through the web UI without auth — the API log
  endpoint still returns 403): run `49734398843` at SHA `0d814c1`, job `Test
(ubuntu-latest)` (id `153207870756`), first failed step `Run unit tests` —
  a single AssertionError: the test `REFUSES a redirected final log entry`
  expected `ProgressLogError` code `redirected-target`, but the F4 guard
  refuses a symlink/junction log target FIRST with `target-refused`
  (path-guard.ts refuses symbolic links / reparse points via
  `lstat.isSymbolicLink`; node reports Windows junctions as symbolic links
  too), so the `redirected-target` branch (projection.ts) is unreachable
  defense-in-depth that the guard preempts. The test's file-symlink fixture
  ALSO silently `return`ed on Windows (file symlinks need privilege), so the
  assertion never ran there — the green local count masked it. **Fix**: the
  test now expects the guard's actual refusal (`target-refused`) and uses a
  platform-adaptive fixture (junction on Windows / file symlink on POSIX), so
  the assertion runs on EVERY platform (no silent skip). Verified locally on
  Windows (F5-6 suite green; full battery 2084 passed | 1 skipped, coverage
  133 modules ≥90%, typecheck/lint/format/build green). **Rerun outcome**:
  recorded in the slice-4 round-1 remediation section below.
- **Projection enablement**: the projection write path is capability-gated
  (DISABLED on EVERY platform — Node's `node:fs` is pathname-only, so the
  verified identity-preserving mutation backend required by ADR 0011 §6 is
  unavailable everywhere). Platform test evidence verifies the suite +
  fail-closed behavior per platform but CANNOT enable projection writes
  without a verified openat-style backend (ADR 0011 §6 round-2 amendment;
  §7 gating). No platform is enabled at this record.

## Slice 4 round-1 remediation — CI regression fix + fixture execution

**The CI regression (P1) and its fix.** Diagnosed above: the `Test` job's
single failure was the `REFUSES a redirected final log entry` test expecting
`redirected-target` while the F4 guard refuses the symlink/junction target
first with `target-refused`; the test's file-symlink fixture also silently
skipped on Windows (privilege), masking it locally. Fixed by expecting the
guard's actual refusal and using a platform-adaptive fixture (junction on
Windows / file symlink on POSIX) so the assertion runs on every platform. The
`redirected-target` branch (projection.ts) is retained as unreachable
defense-in-depth (a TOCTOU symlink swap after the guard check); the guard
preempts it in the deterministic path.

**Rerun outcome (final candidate) — GREEN.** CI re-run at the fixed HEAD
`b959a1d` is GREEN: `Test (windows-latest)`, `Test (ubuntu-latest)`,
`Test (macos-latest)` and `Coverage gate verification (ubuntu)` all
`success` (runs `49736476402` / `49736483276`; e.g. Test ubuntu-latest job
`153214665136`, Test windows-latest job `153214665034`, Test macos-latest
job `153214665141`, Coverage gate job `153214665218`). The previously-red
`Test` / `Coverage gate` jobs now pass on EVERY platform — the regression is
resolved. (Before-state for reference: the failing diagnosis above — run
`49734398843` @ `0d814c1`, job `153207870756`, step `Run unit tests`.)

**Fixture execution per platform (P2).** The runner skip count (the full
suite's `1 skipped`) is distinct from conditionally bypassed fixtures. The
two file-symlink fixtures that previously bypassed their assertion on Windows
(file symlinks need `SeCreateSymbolicLink`/Developer Mode) now use
platform-adaptive fixtures so the assertion RUNS on every platform:

- `tests/integration/progress-log.test.ts` "REFUSES a redirected final log
  entry": junction (Windows) / file symlink (POSIX) → the guard refuses
  (`target-refused`) + the redirect target is untouched. Runs on Windows and
  POSIX.
- `tests/unit/progress-log-coverage.test.ts` "refuses to write THROUGH a
  pre-existing LINKED temp entry": junction (Windows) / file symlink (POSIX)
  → O_EXCL refuses (`write-failed`) + the link target is untouched + the
  linked entry is NOT deleted. Runs on Windows and POSIX.

After these fixes NO file-symlink assertion is bypassed on the tested
platforms; the full suite's remaining `1 skipped` is an unrelated
pre-existing skip (not a bypassed F5-6 fixture).

**Mocked mutation coverage vs real fail-closed coverage (P2).** The
acceptance mapping distinguishes the two:

- _Mocked mutation coverage_: the mechanism tests (progress-log,
  progress-log-coverage, progress-log-exclude-failures, lifecycle, wiring)
  run with the mutation capability MOCKED available (`vi.mock` of
  `mutation-backend.js`), exercising the backend MECHANISM (exclusive temp,
  staged identity verification, ownership-safe cleanup, serialization,
  exclusion) that a verified openat-style platform would drive.
- _Real fail-closed coverage_: `tests/unit/progress-log-capability-gate.test.ts`
  uses the REAL capability (no mock) — on Node (every platform) the verified
  backend is unavailable, so these assert the PRODUCTION fail-closed behavior
  (`mutation-backend-unavailable` before any filesystem mutation, zero
  filesystem effect). This is the actual production behavior on Node; the
  mocked tests verify the mechanism, NOT production enablement.

## Resume point

F5-6 slices 1–4 complete pending the slice-4 review: slice 1 APPROVED
f35f21b; slice 2 APPROVED 02eae1a; slice 3 APPROVED b21e46e; slice 4
(acceptance + platform evidence + the CI regression fix) under exact-HEAD
review. The slice-4 round-1 CI regression (the `redirected-target` test
expectation + the Windows file-symlink fixture bypass) is DIAGNOSED and FIXED
above; the rerun outcome for the fixed head is recorded in the remediation
section. NOTE: the projection write path is capability-gated (DISABLED on
every platform until a verified identity-preserving mutation backend exists);
slice-4 platform evidence cannot unblock a platform without such a backend.
