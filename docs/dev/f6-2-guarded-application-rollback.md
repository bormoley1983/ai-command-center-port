# F6-2 task record — guarded application and rollback

Status: IN PROGRESS (branch `feat/f6-integration-recovery`, PR #25; per operator
instruction m03851 the remaining F6 scope ships on this branch without per-subtask
PRs or confirmations).

Design authority: ADR 0014 (`docs/decisions/0014-f6-os-primitive-selection-and-proof.md`),
baseline §3/§4 (`docs/dev/f6-0-baseline-fault-model.md`), ADR 0013/0015.
Plan: `docs/first-deliverable-pack/f6-development-plan.md` §F6-2.

## Scope

Consume the F6-1 authorized intent (operation kind `file_apply`, run in
`applying`, per-path journal with pre/post identities) and apply it under
the verified per-OS identity/atomicity contract, or refuse without
touching anything.

1. Stage private content; persist each target's expected pre/post-image and
   operation order (migration 35 extends `operation_paths`).
2. Revalidate each target AND its ancestor chain (C4 `lstat`, never `stat`)
   at its mutation boundary; existing path guard stays.
3. Checkpoint actual outcomes, bytes (digests) and supported metadata (mode)
   per path; mark an operation complete only after EVERY expected post-image
   is verified (verified-release condition, baseline §4).
4. Sensitive contents stay out of logs; respect private artifact retention
   (C10 owner records = operation ids; cleanup only after the §4.4 release
   rule; F6-4 wires the startup sweep).
5. On failure: reverse-order rollback ONLY for app-owned post-images whose
   identity AND content are still verified; record per-path
   applied/restored/unchanged/uncertain; hold the reservation and enter
   `recovery_required` (typed `recoveryRequiredError`, ADR 0015) for
   incomplete rollback, failed verification, or ambiguous effects; never
   mark the whole operation successful from a subset.
6. Production gate: capability re-probe (workspace-scoped) + ADR 0014 §3
   enablement gate — on the current Node runtime production apply REFUSES
   with a typed error before any mutation (identity-bound primitive
   unavailable). Engine logic is fully tested through the backend seam with
   real OS primitives in sandbox fixtures + injected faults
   (`createFaultInjector`, `plantSymlink`, `createF6GitFixture`,
   `createF6NonGitFixture` — extend, never replace).

## Sub-slices (each verified before commit)

- [x] S1 ADR 0014 + this record.
- [x] S2 migration 35 (`operation_paths` plan/checkpoint columns) + registry
      (`src/server/db/migrations-baseline.ts`) + TS vocabulary extension in
      `src/server/workspace/operations.ts` (full migration-34 DB state list;
      `recovery_required` operation status) + red→green schema tests.
      Done 2026-12-18: commits b2426fe (migration 35) + f5eb040 (pins → head 35).
- [x] S3 apply engine (`src/server/workspace/apply.ts`): backend seam
      (bytes+mode, hooks at mutation boundaries), ancestor revalidation,
      pre-image capture+staging (C10 owner record), post-image verification,
      checkpointing, completion rule; typed production refusal.
      Done 2026-12-18: evidence below.
- [x] S4 rollback engine: reverse order, ownership+content verified,
      restored/unchanged/uncertain recording, `recovery_required` + holds
      preserved, intervening-edit preservation.
      Done 2026-12-18: evidence below.
- [x] S5 test matrix (plan §F6-2): exact bytes/modes for
      create/edit/delete/move; absent paths; Git + non-Git; concurrent edit
      before write; ancestor/link swaps; case + mode collisions; injected
      failure after each mutation/checkpoint; reverse rollback; filesystem/DB
      failures + restart; branch/index/unrelated-changes intact; C3/C6
      delete-op + tombstone proofs; coverage gate ≥90% lines AND branches
      (global + per first-party module).
      Done 2026-12-18: evidence below.

## S3 completion evidence (2026-12-18)

- Engine: `src/server/workspace/apply.ts` — `applyOperation(app, operationId, deps)`;
  backend resolution FIRST (`requireApplyBackend` → typed
  `applyBackendUnavailableError` 409 before any journal/FS mutation; production
  refuses until ADR 0014 §3 platform proof); `deps.backend` seam
  (`ApplyBackend`: writeFile/removeFile/moveFile with `MutationBoundaryHooks`
  beforeMutation/afterMutation); `deps.now` clock injection; per-plan dispatch
  create/edit/delete/move in `order_index` order; ancestor walk
  (`assertNoSymlinkedAncestors`, dangling-link refusal C3/C6) + guard
  realpath containment; preimage capture+staging before mutation (C10 owner
  records); post-mutation verification is truth (backend hook failure after a
  verified mutation still completes); deterministic no-effect failures surface
  the original error with the path pending; unverifiable effects →
  `markUncertain` → operation `recovery_required` (blocking, no auto-retry,
  ADR 0015); completion only after EVERY path verified.
- Mode policy: `modeSignalIsPlatformExact()` — Windows verifies only the
  writable/read-only signal (ADR 0014 C2), POSIX exact perm bits; requested
  mode always journaled (`applied_mode`).
- Tests: `tests/integration/f6-2-apply.test.ts` — 54 contract tests (real temp
  filesystems + migrations stack; `RecordingBackend` failure injection at
  every mutation/hook boundary, garbage-content, silent no-op, missing
  backend; precondition refusals; order; reopen persistence; ancestor
  dangling-link + in-root junction resolution pins; no-effect propagation;
  uncertain/recovery paths; custom clock; default content options).
  `tests/unit/workspace-errors.test.ts` — typed error constructors/codes.
- Verification (this HEAD):
  - `npx vitest run tests/integration/f6-2-apply.test.ts`: 54 passed.
  - Full suite `npx vitest run`: 119 files passed, 2464 passed | 6 skipped.
  - `npx tsc --noEmit`: exit 0. `npx eslint --max-warnings 0` on all changed
    files: exit 0. `npm run build`: OK.
  - Coverage: `src/server/workspace/apply.ts` branches 154/159 = 96.86%,
    statements 95.73% — clears the ≥90% global+per-module gate.
    Remaining 5 uncovered branches are defensive and unreachable through the
    public API: nlink>1 double-check in delete (path guard refuses nlink>1
    first at `src/server/workspace/path-guard.ts:340`), `lstatOrNull` non-ENOENT
    rethrow (needs EPERM-on-lstat, not portable), backend-resolution/mode-signal
    ternaries (no-line locations), `assertNoSymlinkedAncestors` root break.
  - Coverage gate state: 14 violations remain, ALL pre-existing upstream
    (develop CI red since the vitest 5.1.2 upgrade 949a695; violating files
    untouched by F6 since merge-base 418eb45, per merge recon). F6 adds no
    violations. `src/server/routes/runs.ts` (87.17%): proven instrumentation
    artifact — every uncovered branch lies outside F6-1's added route code
    (ab3685b hunk = lines 1825-1905, fully covered); recorded, not silently
    fixed (scope rule above).

## S4 completion evidence (2026-12-18)

- Engine: exported `rollbackOperation(app, operationId, deps)` plus automatic
  best-effort `attemptRollback` inside `applyOperation`'s failure path (the
  original error always propagates). Targets = path rows in `completed` or
  crash-orphaned `restoring`, rolled back in reverse `order_index` order.
  Verification gate per path: current identity AND content must still match
  the recorded postimage (`isFile`, `nlink === 1`, digest ===
  `applied_digest`); anything else is preserved untouched and recorded
  `uncertain`. Per-type restoration: create → remove + absence verify; edit →
  rewrite the staged preimage bytes + digest verify; delete → recreate the
  staged preimage bytes + digest verify; move → inverse rename + source digest
  verify (+ destination preimage restore when one was captured). Each
  restoration checkpoints `restoring` first (crash-orphan rows are
  re-drivable); idempotent retries mark `restored` without re-mutating.
- Holds: rollback never releases reservation or content holds (ADR 0015).
  Terminal state: any unresolved row (`uncertain`/`recovery_required`/
  `restoring`) holds the operation in `recovery_required`; a clean full
  rollback of a `started` operation ends `failed` (never `completed` from a
  subset); nothing applied leaves the operation retryable (`started`).
- Documented limitation (recorded, not silently widened): preimage MODE bits
  are not journaled (migration 35 records preimage identity/digest only), so
  `derivedPreimageMode` restores the best available mode signal from the F6-1
  base identity's `executable` flag (POSIX 0o755/0o644; Windows writable
  signal). Exact preimage-mode restoration requires a future schema addition
  — tracked as follow-up, out of S4 scope.
- Tests: `tests/integration/f6-2-rollback.test.ts` — 23 contract tests: reverse-order
  rollback; uncertain-path rollback + `recovery_required`; intervening-edit
  preservation (edit and create; diverged postimages never clobbered, zero
  backend calls); delete recreation with exact bytes + mode signal; move
  inverse rename (with and without destination preimage); rollback backend
  failure → uncertain + recovery_required; unchanged paths not rolled back;
  reopen persistence; standalone entry points (recovery_required hold,
  backend-unavailable refusal, terminal refusal, missing project, unknown
  operation type, idempotent absence, silent-removal residual, NULL order
  index, garbage-write verification failure, NULL expected digest).
- Verification (this HEAD):
  - `npx vitest run tests/integration/f6-2-rollback.test.ts
tests/integration/f6-2-apply.test.ts`: 77 passed.
  - Full suite: 120 files passed, 2487 passed | 6 skipped.
  - `npx tsc --noEmit`: exit 0; `npx eslint --max-warnings 0` changed files:
    exit 0.
  - Coverage: `src/server/workspace/apply.ts` branches 265/274 = 96.72%,
    statements 97.29% — gate ≥90% met; the coverage gate is back to the 14
    pre-existing upstream violations (apply.ts off the list).
  - Remaining 9 uncovered branches are defensive/unreachable through the
    public API (backend/mode ternaries, `modeMatches` null-actual guard,
    ancestor-walk root break, delete nlink double-check — the path guard
    refuses nlink>1 first — `attemptRollback` status guard, `?? 0` sort
    fallbacks).

## Key existing contracts (do not re-derive)

- Journal: `src/server/workspace/operations.ts` — `OperationStatus`,
  `OperationPathState`, `recordOperationPaths`, `updateOperationPath`,
  `listOperationPaths`, `markOperationStarted/Completed/Failed`,
  `recordOperationChildIdentity`; migration-34 columns on `operations`
  (`proposal_digest`, `decision_id`, `preflight_result`).
- Blocking predicate: `src/server/workspace/conflicts.ts` —
  `blocksConflictingWork`, `hasUnresolvedEvidence`,
  `ACTIVE_CLAIM_PATH_STATES`, `UNRESOLVED_EVIDENCE_PATH_STATES`,
  `VERIFIED_RELEASE_PATH_STATES` (`completed`/`restored`/`unchanged`).
- Staging: `src/server/workspace/content-store.ts` — `storeProposedContent`,
  `claimContent`, `readProposedContent`, `readBoundedContentBytes`.
- Reservations/holds: `src/server/workspace/reservations.ts` —
  `acquireReservation`, `releaseReservation`, `reconcileStaleReservations`.
- Intent entry: `src/server/runs/apply-intent.ts` — `FILE_APPLY_OPERATION_KIND
= 'file_apply'`, `applyIntent(app, {runId, proposalDigest, expectedRunVersion}, deps)`.
- Schema: `operations.status` has NO CHECK (any status persists);
  `operation_paths.state` CHECK (migration 34) = pending, applied, completed,
  restoring, restored, unchanged, uncertain, recovery_required, skipped.
  Migration registry: `src/server/db/migrations-baseline.ts`.
- Mechanism: `src/server/progress-log/safe-write.ts` (string-content,
  gated) — F6-2's backend seam is bytes+mode equivalent with the same
  hook/verification discipline (ADR 0014 §2 C2).

## Verification commands

- `npx tsc --noEmit`; `npx eslint src tests --max-warnings 0`;
  `npx vitest run tests/integration/f6-2-*.test.ts`;
  full suite + `npm run coverage` gate (pre-existing upstream violations on
  develop remain tracked separately — record, do not silently widen scope).
- Independent review: per AGENTS.md, arrange reviewer after checks; until
  then task status is "awaiting review" (never label self-review independent).

## S5 completion evidence (2026-12-18)

- Matrix suite: `tests/integration/f6-2-fixture-matrix.test.ts` (5 tests,
  canonical F6-0 fixtures — extend, never replace):
  1. Git fixture apply (create+edit+delete+move): only planned paths mutate
     with exact bytes; `.git/HEAD`, `.git/index` hash and `git ls-files
--stage` unchanged; unrelated dirty (`src/app.txt`) and untracked
     (`scratch/notes.txt`) user changes byte-identical after apply.
  2. Git fixture rollback after a deterministic precondition failure
     (stale before_identity): created path `restored`+absent, target
     `pending`+unchanged, repository (branch/index/staged/dirty/untracked)
     untouched, operation `failed`.
  3. Case-collision capability C5 pin: on case-collapsed filesystems the
     collision is refused (engine precondition or path guard) with zero
     backend calls and no mutation; on case-sensitive filesystems both
     spellings coexist — F6 never assumes either behavior.
  4. non-Git fixture: exact bytes + mode signal for edit
     (`bin/tool.sh` → 0o755 POSIX exact / writable signal Windows), create
     at absent marker (`deleted/legacy.txt`, backend creates parent
     dirs), all other fixture files unchanged.
  5. Database-failure pin: file-backed DB closed mid-apply via backend
     hook → apply throws; after reopen the journal claims NO completion
     (operation and path not `completed`) while the real FS effect stays
     discoverable for F6-4 startup reconciliation.
- Plan-requirement mapping: exact bytes/modes ✓(1,4); absent paths ✓(4);
  Git+non-Git ✓(1,2,4); concurrent edit before write ✓(f6-2-apply S3
  precondition tests); ancestor/link swaps ✓(S3 dangling-symlink/junction
  tests); case+mode collisions ✓(3,4; S3 mode-signal tests); injected
  failure after each mutation/checkpoint ✓(S3 failAt/hook tests, S4);
  reverse rollback ✓(S4); filesystem/DB failures+restart ✓(S3/S4/S5-5);
  branch/index/unrelated intact ✓(1,2); C3/C6 delete-op+tombstone ✓(S3
  tombstone + refusal tests); coverage gate ✓(below).
- Verification (2026-12-18): `npx vitest run
tests/integration/f6-2-fixture-matrix.test.ts` → 5 passed; full suite
  `npm run test:coverage` → 121 files, 2492 passed | 6 skipped; global
  statements 97.31%, branches 93.36%, functions 99.11%, lines 97.29%;
  apply.ts 96.86% branches (≥90 ✓); eslint --max-warnings 0 clean; tsc
  --noEmit exit 0. Coverage check reports the SAME 14 pre-existing
  upstream violations as merge-base (LoginForm, RetentionPanel, RunsPanel,
  board-polling, commands/gate, db/transaction, progress-log/mutation-
  backend, provider/client, review/dispatch, review/retry-dispatch,
  routes/runs [vitest-5.1.2 instrumentation artifact; F6-1 hunk lines
  1825-1905 fully covered], runs/planner, worker/correction-handoff,
  workspace/snapshot) — tracked upstream, not widened here.
- Limitations: DB-failure pin covers a closed-DB mid-apply failure, not
  disk-full/IO-error injection (backend-hook simulation covers FS faults;
  real IO-error injection deferred to F6-4 fault matrix); real-FIFO
  blocking proof remains POSIX-only (ADR 0014, informational per F6-1
  review).

## Round-10 identity-safety remediation (review e432841b, 2026-12-18)

Review e432841b-1b72-4f51-8bb0-07079a4ea63d returned REVIEW_FAILED at
695546c9db852405605318a7a2b4326e8d96c9c8 with 4 P1 findings. All four
are remediated below; migration 36 (`f6-apply-identity`) adds
`operation_paths.applied_identity TEXT` + `preimage_mode INTEGER` and
bumps app_meta schema_version to '36'.

### Finding → remediation map

- **F1 (ownership identity at the mutation boundary; apply.ts:1004-1010
  old)**: completed rows now journal the OBSERVED post-mutation identity
  (`applied_identity`: dev/ino/nlink/size/modeBits/modeExact/platform via
  `identityRecord`). `parseAppliedIdentity` gates rollback: a missing,
  unparsable or mismatching record fails closed (uncertain). The backend
  seam carries identity-bound expectations (`expectedIdentity` /
  `sourceIdentity` / `destIdentity`) and `assertMutationIdentity`
  re-verifies dev/ino/nlink at the syscall boundary; ambiguous
  replacements stay uncertain. Rollback `postimageVerified` now requires
  digest + nlink===1 + dev/ino/nlink/modeBits agreement.
- **F2 (delete/move preimage revalidation; apply.ts:584-623, 692-728
  old)**: delete re-validates the recorded `before_identity` against live
  state before removal (kind/digest/size/nlink/mode; absent-recorded but
  appeared → refuse; concurrent edit → refuse). Move re-validates the
  recorded destination preimage before rename-over (appeared / absent /
  kind / digest / size / nlink / mode mismatches → refuse without
  mutation). Edit re-checks the recorded preimage digest.
- **F3 (exact preimage mode; apply.ts:967-983, 1040-1089 old)**: the
  exact observed pre-mutation mode is journaled (`preimage_mode`) at
  every mutation and destination-preimage capture. Rollback restores the
  journaled mode and fails closed (uncertain) when it was never journaled
  (legacy rows) — no more 0755/0644 guessing, no digest-only "restored".
- **F4 (move unchanged-while-source-exists; apply.ts:704-719 old)**: the
  'unchanged' shortcut is gone. A destination already holding the
  postimage while the source exists is NOT a verified move: the engine
  performs the real rename-over, capturing and journaling the destination
  preimage first (stays reversible). Pinned by the rewritten
  'rename-over' test in f6-2-apply.test.ts.

### Test changes

- NEW tests/integration/f6-2-identity-safety.test.ts — 15 tests: F1
  (legacy no-identity → uncertain; tampered ino → uncertain; post-apply
  hardlink divergence → uncertain; positive control restored; unit
  assertMutationIdentity + parseAppliedIdentity), F2 (delete digest
  mismatch / appeared-after-recording; edit concurrent digest; move dest
  appeared / dest absent), F3 (edit+delete rollback fail closed without
  preimage_mode; exact mode restore 0o755; delete recreation mode).
- RecordingBackend / FixtureBackend / EnforcingBackend all enforce the
  identity-bound expectations (single shared `assertMutationIdentity`).
- Null-expectedMode tests updated: the journal now pins the OBSERVED
  post-mutation mode (F1), not the planned value.
- Migration pins bumped 35→36 in 7 test files plus count/array pins
  (auth-migrations version array + toHaveLength(34→35); sqlite-driver
  toHaveLength(35→36) ×2, skipped 35→36, backup/restore version array).
- Windows lesson (pinned in test comments): `st.ino + 1 === st.ino` on
  Windows (large file-index floats) — tamper tests use a DIFFERENT real
  file's ino, never arithmetic.

### Verification (2026-12-18, round 10)

- F6-2 suites (identity-safety, apply, rollback, fixture-matrix,
  migration): 102 passed.
- auth-migrations + sqlite-driver: 50 passed.
- Full suite `npm run test:coverage`: vitest green (vitest run --coverage
  exited 0; ~2507 passed | 6 skipped).
- `npx tsc --noEmit` exit 0; `npx eslint --max-warnings 0` clean on all
  edited files (post --fix curly normalization in apply.ts).
- Coverage gate: SAME 14 pre-existing upstream violations (tracked at
  merge; none in F6-2 files; apply.ts ≥90% branches).

### Dispositions (mailbox order)

1. F1 ownership identity — RESOLVED: applied_identity journal +
   assertMutationIdentity boundary enforcement + fail-closed rollback
   gate (identity-safety F1 tests).
2. F2 delete/move preimage revalidation — RESOLVED: revalidation blocks
   refuse changed/appeared/absent originals before any mutation
   (identity-safety F2 tests; backend.calls empty on refusal).
3. F3 exact preimage mode — RESOLVED: preimage_mode journaled at every
   mutation, restored exactly, fail-closed when absent (identity-safety
   F3 tests).
4. F4 move unchanged-while-source-exists — RESOLVED: shortcut removed;
   real rename-over with journaled destination preimage (rewritten move
   test + move F2 tests).

Review round 11 requested at the remediation HEAD (request id in the
mailbox journal); disposition carry-forward per protocol.

## Round-11 receipt remediation (review 7ce2fbf1, 2026-12-18)

### Finding → remediation map

1. F1 capture-to-application race — RESOLVED: `assertMutationIdentity`
   compares digest and mode signals (dev/ino/nlink) against the captured
   base at every boundary; two deterministic unit tests added
   (in-place rewrite → /content changed since capture/ with same-inode
   assertion; chmod 0o444 → /mode changed since capture/).
2. F2 executable-bit divergence — RESOLVED: `recordedPreimage.executable`
   compared against `liveExecutable(facts)` in both the edit and delete
   required-record checks; two integration tests added (record
   executable:true vs live 0o644 file → refuses with
   /differs from the recorded preimage identity/, backend.calls empty,
   content untouched). Divergence seeded in the record because Windows
   cannot set execute bits — the comparison path is platform-identical.
3. F3 move source mode — RESOLVED: `applyMove` source precondition
   compares `modeMatches(facts.mode, planned expectedMode)` before any
   mutation; integration test added (expectedMode 0o100444 vs writable
   source → /move source mode differs from the planned postimage mode/,
   backend.calls empty, source intact, destination not created).

### Verification (2026-12-18, round 11)

- F6-2 suites (identity-safety, apply, rollback, fixture-matrix,
  migration): 107 passed (107).
- Full suite: 122 files passed, 2512 passed | 6 skipped (2518).
- Coverage gate: 14 violations — all pre-existing upstream client/gate/
  review/routes files; none in changed files (apply.ts not listed).
- `npx tsc --noEmit` clean; `npx eslint --max-warnings 0` on changed
  files clean.

Review round 12 requested at this remediation HEAD; the round-11
request (7ce2fbf1) dispositions are carried in the review record.

## Round-12 review remediation (review 4e8e7566, 2026-12-18)

Review 4e8e7566 returned REVIEW_FAILED at cc4c6d3 with two P1 findings.

### Finding → remediation map

1. F1 capture race — validated snapshot not carried to the boundary —
   RESOLVED: `captureMutationIdentity` no longer re-reads the live digest;
   it carries the ALREADY-VALIDATED snapshot digest (`currentDigest` /
   `deleteDigest` / `sourceDigest` / `destDigest`) into the boundary
   expectation. Each staging site now asserts the staged preimage equals the
   validated digest (`preimageDigest !== currentDigest` → refuse) so an
   in-place edit between validation and staging can no longer journal
   unapproved bytes as the rollback base. Three deterministic boundary-race
   tests added (a `RacingBackend` rewrites the target in place — same inode —
   before the production F1 check): edit → fails closed and the approved
   content is NOT committed; delete → fails closed and the target is still
   present; move (source race) → fails closed, source present + dest absent.
2. F2 accepted-vs-required identity contract mismatch — RESOLVED:
   `parseRequiredRecordedIdentity` required mode/nlink/executable on every
   file, but F6-1 preflight (preflight.ts:135-145) accepts a file base with
   digest+size alone (`executable` optional) and apply-intent.ts:335 persists
   that accepted base unchanged — so a minimal F6-1-accepted identity was
   rejected malformed by F6-2 on every run. The required core is now
   kind='file'+size; mode/nlink/executable are OPTIONAL and only enforced
   when the approved base carries them (the edit, delete and move-destination
   comparisons each guard with `!== undefined`). Three contract tests added:
   edit/delete/move accept the minimal `{kind:'file',digest,size}` identity
   and apply (EnforcingBackend: content committed / target removed /
   rename-over completed). F6-1's acceptance of digest+size is the
   pre-existing preflight contract this aligns F6-2 to.

### Verification (2026-12-18, round 12)

- F6-2 suites (identity-safety, apply, rollback, fixture-matrix,
  migration): 113 passed (113).
- Full suite: 122 files passed, 2518 passed | 6 skipped (2524).
- Coverage: apply.ts 94.98% stmts / 93.78% branch / 100% funcs (module gate
  pass); 14 coverage violations — all pre-existing upstream files (last
  touched by F4 #14 / the develop merge); none in changed files.
- `npx tsc --noEmit` clean; `npx eslint --max-warnings 0` on changed files
  clean.

Review round 13 requested at this remediation HEAD; the round-12
request (4e8e7566) dispositions are carried in the review record.

## Round-13 review remediation (review e2d0c922, 2026-12-18)

Review e2d0c922-ffed-464a-b416-ba80e8b3b489 returned REVIEW_FAILED at
f1e6b0227d8ea4006c507e2d9266da9b466af258 with one P1 finding. The reviewer
independently ran the five targeted F6-2 suites (113 passed) and confirmed the
validated digest is carried to the boundary and minimal file identities are
accepted, but flagged that an executable-metadata mismatch remained in that
compatibility path. Production mutation stays disabled.

### Finding → remediation map

| #   | Finding (review e2d0c922)                                                                                                                                                                                                                                                                                                                                                                                                | Remediation                                                                                                                                                                                                                                                                                                                                                           |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P1  | `apply.ts` edit/delete/move-destination skipped the executable re-validation whenever the accepted base omitted `executable`. F6-1 `preflight.ts:265-275` interprets an omitted executable field as `false`, so a minimal `{kind:file,digest,size}` base passes F6-1 for a non-executable file; an intervening `chmod` then makes it executable and F6-2 accepted the changed metadata (edit / delete / move-overwrite). | Normalize an omitted `executable` to `false` at all three comparison sites — `(recordedPreimage.executable ?? false)`, `(recordedDelete.executable ?? false)`, `(recordedDest.executable ?? false)` each compared against `liveExecutable(facts)` — matching F6-1's interpretation, so the exec bit is always re-checked and a post-plan chmod that flips it refuses. |

This supersedes the round-12 note that `executable` was "only enforced when the
approved base carries them": `mode`/`nlink` remain optional-skip, but
`executable` is now always compared (omitted ⇒ `false`).

### Test changes

Three end-to-end minimal-base chmod regressions added to
tests/integration/f6-2-identity-safety.test.ts, one per affected operation
(edit, delete, move-destination). Each seeds the minimal F6-1-accepted base
`{kind:'file',digest,size}` (executable omitted), records the apply plan, then
`chmodSync(target, 0o755)` flips only the exec bit and asserts the operation
refuses with `/differs from the recorded preimage identity/`, the backend made
no writes, and the target bytes are unchanged. Gated
`it.skipIf(process.platform === 'win32')` — Windows lstat mode never carries
0o111, so the live-chmod drift is not constructible there; the record-seeded
comparison path stays covered cross-platform by the 'recorded executable bit
diverges' tests.

### Verification (2026-12-18, round 13)

- identity-safety suite: 25 passed | 3 skipped (28) — the 3 skips are the
  POSIX-only chmod regressions on this Windows host.
- Full suite: 122 files passed, 2518 passed | 9 skipped (2527).
- Coverage: apply.ts 94.98% stmts / 93.82% branch / 100% funcs (module gate
  pass; no regression from the round-12 94.98 / 93.78).
- `npx tsc --noEmit` clean; `npx eslint --max-warnings 0` on changed files
  clean.

Review round 14 requested at this remediation HEAD; the round-13
request (e2d0c922) disposition is carried in the review record.
