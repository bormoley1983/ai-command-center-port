# F6-0 — Baseline and fault model (integration and recovery)

Status: **baseline recorded** — documentation-only slice; no production code changed.
Task branch: `feat/f6-integration-recovery` from `origin/develop` (dispatch `f6-0`, attempt 1).

## 1. Prerequisite verification (exact baseline)

| Item | Value | Verified how |
|---|---|---|
| Worktree | `D:\DEV\ai-command-center-port\workflows\f6`, clean at baseline-record time | `git status --short` (empty) |
| Branch | `feat/f6-integration-recovery` | `git branch --show-current` |
| HEAD at F6-0 start | `418eb45e0c98fbd0295c0d3c22ae558b8b956a51` — "docs: archive completed F5 records and mark F6 next in line" (#24) | `git log` |
| F4 merge | `16cd23683a1657dc3f970ab3e152c2dd40d38029` (PR #14) — ancestor of HEAD | `git merge-base --is-ancestor` |
| F5 merge | `725c6f1c9527db107b22a8deaf13c679dc19eec0` (PR #19) — ancestor of HEAD | `git merge-base --is-ancestor` |
| Delta F5 merge → HEAD | docs-only (record archival) — no code or migration change | `git diff --stat 725c6f1..418eb45` |
| Migration registry | `allMigrations` in `src/server/db/migrations-baseline.ts`; latest version **33** (`src/server/db/migrations-retry-config.ts`); checksum-enforced, append-only. **Next free version: 34** | registry read |
| Test baseline | 2084 tests passing (F5 final verdict REVIEW_PASSED round 3) | archived F5-7 integration evidence |

Reconciliation with the F5 plan: the F5-0 baseline inventory (`docs/dev/done/f5-0-baseline-inventory.md`) remains the record for F4-era contract details; this document does not duplicate it and instead pins the **F6-specific** seam map, operation/state model, capability matrix, fault boundaries and acceptance ownership. The F5-7 "F6 handoff" section (items 1–8) is the authoritative list of F6-owned open items and is extended, not replaced, here.

## 2. Merged contract inventory (what F6 builds on)

All paths verified present in the merged tree:

### 2.1 Persistence (SQLite, migrations ≤ 33)

- `reservations` (v7, owner_pid v9): `state` ∈ `held|released|stale`; `acquireReservation`, `getReservation`, `listHeldReservations`, `releaseReservation`, `reconcileReservationOwnership`, resource registry (`acquireResources`, `releaseResources`), `isProcessAlive(pid)`, `reconcileStaleReservations` — `src/server/workspace/reservations.ts`.
- `operations` (v7): `status` ∈ `intent|started|completed|failed|reconciled` (`OperationStatus`); `intent_at` persisted **before** any mutation; `authorized_input_identity`, `owner_evidence`, `output_json`, `reconciliation_status` — **F6 completes this field** — `src/server/workspace/operations.ts`.
- `operation_paths` (v7): `state` ∈ `pending|applied|restored|unchanged|uncertain` (`OperationPathState`), UNIQUE(`operation_id`,`rel_path`), before/after identity snapshots; API: `recordOperationPaths`, `updateOperationPath`, `listOperationPaths`, `markOperationStarted/Completed/Failed`, `recordOperationChildIdentity`.
- `proposals`: `status` ∈ `proposed|under_review|changes_requested|accepted|rejected|superseded`; `base_digest`, `proposal_digest` (review binding = sha256 over canonical JSON `{runId, planRevisionId, ordered[{relPath, proposedIdentity}]}`); `cycle_count` with `REVIEW_CYCLE_LIMIT=4` (run-level).
- `proposal_checks` require a completed operation with `source=recorded_execution`.
- `events`: `seq` PK, `event_id` UUID unique, `type`, `version`, `occurred_at`, `actor`, `causation_id`, `payload`; `appendEvent` + post-commit lifecycle dispatch — `src/server/board/events.ts`.
- `retention_content_claims` (v30): protects digests referenced by application intent from previewed deletion.
- Worker handoff tables (v31/v32).

### 2.2 Idempotency — `src/server/board/idempotency.ts`

- `runIdempotent` (sync), `runIdempotentAsync` (claim-then-apply), `STALE_CLAIM_MS = 120_000`, conflicting key reuse → typed 409. F6 apply/reconciliation commands **must** route through this ledger with caller-supplied keys.

### 2.3 Run lifecycle — `src/server/runs/lifecycle.ts`

- States include `applying`, `recovery_required`, `conflicted`, `awaiting_acceptance`; `TERMINAL = accepted|failed|cancelled|rejected`.
- Relevant edges already defined: `awaiting_acceptance → applying` ("acceptance bound to the proposal digest (patch attempt)"), `applying → accepted` ("application verified"), `applying → failed` ("application failure (rollback verified)"), `recovery_required → failed` ("reconciliation failed"). Unknown stored state has **no edges** (fail closed). `paused` resolves dynamically from `resume_state`.

### 2.4 Guarded mutation primitives (existing, F4)

- Path guard: `createPathGuard(root, options)`, `resolveToolPath` — refuses protected paths, links (symlink/hardlink), reparse points, special files, directory targets for edit/delete; normalizes backslashes — `src/server/workspace/path-guard.ts`.
- Baseline snapshots: `captureBaseline`, `materializeBaseline`, `compareSnapshotToLive`, `recordSnapshot`, `minimalGitEnv` — `src/server/workspace/snapshot.ts`. **Reusable for the F6 three-way preflight.**
- Proposed-content store: `storeProposedContent` → `<privateDataDir>/proposal-content/<sha256>`, digest-addressed, with retention claim — `src/server/workspace/content-store.ts`. F6 applies content from this store, not from review-supplied bytes.
- Process ownership: in-memory `ownershipRegistry` (operationId → `{child, pid, launchedAt, serviceInstance}`), duplicate registration throws; termination only through held handles (`killChildTree`: POSIX `kill(-pid)` group kill, Windows `taskkill /T` with child.kill fallback; never raw pid kill — pid-reuse guard); `releaseOwnership`, `clearOwnershipRegistry` test hook, `minimalCommandEnv()`, `externallyTerminated` set — `src/server/commands/process.ts`. **Gap: registry is in-memory; F6-4 must persist ownership before any release/reconciliation.**

### 2.5 The F6 seam — acceptance path

- `acceptRunProposal` (`src/server/commands/orchestration.ts:600`) refuses patch-carrying proposals with typed 400 ("patch application is not implemented yet — only analysis-only proposals can be accepted"), checked **before** the verified-review gate. This is the single seam F6-2 replaces with guarded application. E2E evidence of the refusal exists (`tests/e2e/review-acceptance.spec.ts`).

### 2.6 Events — F4/F5 registry (39 types), no F6 types yet

`proposal.assembled`, `check.recorded`, `review.recorded`, `review.invocation.*`, `review.cycle.cap_reached`, `flow_issue.*`, `reviewer.retry.*`, `reviewer.outage.*`, `review.dispatch.replayed`, `retention.deletion_started/completed`, `worker.handoff.*`. **F6-1 introduces the apply/rollback/recovery event vocabulary** (see §4).

### 2.7 Retention protection (ADR 0010)

- Preview excludes unresolved operations and recovery artifacts; cleanup keeps F6-owned recovery categories protected (`src/server/retention/`). F6-0 adds **no** new retention requirement beyond honoring these exclusions; F6 apply intent must create a content claim (§2.1) before touching the workspace.

### 2.8 Disabled write path (ADR 0011)

- `src/server/progress-log/mutation-backend.ts`: `getMutationCapability()`, `requireMutationBackend()` throws `mutation-backend-unavailable`. Node `node:fs` is pathname-only — no verified identity-preserving mutation backend exists on any platform today. **F6-0 item 3 (OS primitive selection) is the prerequisite to enabling any real apply path, including the progress-log projection write path.**

## 3. Capability matrix (OS-specific primitives)

Existing machinery: `src/server/capabilities/index.ts` — `CapabilityStatus = supported|unsupported|unproven`, `runCapabilityProbes({probeDir})`, `allProbes`; probes: `probeCanonicalIdentity`, `probeHardlinks`, `probeSymlinks`, `probeCaseSensitivity`, `probeReparseDetection`, `probeProcessSpawn`, `probeOrdinaryTermination`, `probeDetachedTermination`, `probeGroupTermination`, `probeContainment`, `probeGit`. Policy: fail-closed (only `supported` enables a mode; `unproven` disables it). `npm run capabilities:report`; CI job "Capability probes" runs on Windows/Linux/macOS. **fs results are scoped per probed directory — consumers must re-probe with `probeDir=workspace` before enabling any workspace mode.**

F6 capability requirements (what must be selected/proven per platform; none is proven for mutation yet):

| # | Required capability | Purpose in F6 | Existing probe | Windows status | Linux status | Notes |
|---|---|---|---|---|---|---|
| C1 | Canonical identity (file id + volume, stable across rename/move) | three-way preflight, postimage match on rollback | `probeCanonicalIdentity` | **unproven for apply** (probe exists; workspace-scoped re-probe required) | same | Must return an identity `snapshot.ts` can compare against `operation_paths` snapshots |
| C2 | Identity-preserving content replacement (write-in-place or rename-over with verified pre/post identity; no unlink window on failure) | guarded apply (F6-2) | none | **missing — must be specified/proven (F6-0 → F6-2)** | same | Candidate designs: temp-file + rename-over (needs same-volume + directory semantics per OS), or in-place write with mode-bit preservation. ADR required before enabling |
| C3 | Safe deletion with ancestor-identity verification | delete ops in apply/rollback | none | **missing** | same | Must refuse if ancestor chain identity changed since preflight |
| C4 | Ancestor/target identity check (directory chain not swapped, no reparse point) | preflight at each mutation | `probeReparseDetection`, path guard | partially covered by path guard (reparse refusal) | same | F6-2 must call guard + C4 at every step, not once |
| C5 | Case/collision semantics (case-insensitive FS, rename collisions) | create/rename collision handling | `probeCaseSensitivity` | supported-as-probe | probe exists | Matrix must record per-FS behavior; collision ⇒ new proposal, never silent overwrite |
| C6 | Absent-marker / tombstone semantics | delete-then-recreate races | none | **missing** | same | |
| C7 | Durable process ownership (pid + start-time/session identity surviving restart) | F6-4 reconciliation | `probeProcessSpawn`, `isProcessAlive` | **in-memory only today — F6-4 must persist; Windows pid-reuse guard exists in `process.ts`** | same | Ownership must be recorded before child launch and cleared only after verified termination |
| C8 | Child-tree termination with ownership proof | F6-4 | `probeOrdinaryTermination`, `probeDetachedTermination`, `probeGroupTermination` | Windows: `taskkill /T` path exists in `process.ts` | POSIX: `kill(-pid)` | Enabled modes governed by probe results; never raw pid kill |
| C9 | Git worktree/index isolation (no shared-index corruption during apply) | apply inside Git projects | `probeGit` | to be proven in fixtures | to be proven | Git staging/branch state must survive rollback; **staging ≠ sandbox** (invariant) |

Rule carried from F0: unsupported/unproven ⇒ mode disabled with a recorded reason; evidence (probe + fixture test) required before enabling. **No mode may be enabled by assumption that a Git repo, a process group, or a temp directory provides containment or atomicity.**

## 4. Versioned operation and state model (specified here, implemented F6-1/2/4)

### 4.1 Durable intent record (F6-1)

One `operations` row (existing) per guarded application, plus an F6 intent extension recorded via a **new migration (version 34)** or an events-based journal — decision deferred to F6-1 with an ADR. Minimum durable fields: authorized decision id, proposal digest accepted (exact), reservation id, three-way preflight result (baseline digest vs proposal base vs live identity), intent event with causation id, expected postimage digests per path. **Never synthesize a verified decision**: the intent references an existing accepted decision bound to the exact proposal digest; if the digest no longer matches, the run goes to `recovery_required` and the proposal is superseded (new proposal + new review + new acceptance — the plan invariant).

### 4.2 Per-path state machine (extends `OperationPathState`)

`pending → applied → (postimage verified) → completed`, with failure branches `pending → restored` (rollback verified: live identity + content match recorded postimage), `pending → uncertain` (precondition unverifiable — run to `recovery_required`, no automatic retry), `applied → restoring → restored` / `applied → uncertain`. Transaction boundary rule: **each path mutation is individually journaled before execution**; the operation-level transition `intent → started` happens once, before the first mutation; DB commit of path state and filesystem mutation are **not** atomic, so crash reconciliation (F6-4) re-derives live state from identity/content comparison, never from the ledger alone.

### 4.3 Event vocabulary (F6-1 adds; names proposed, ADR-confirmed in F6-1)

`operation.intent.recorded`, `operation.preflight.passed/failed`, `operation.path.applied`, `operation.path.restored`, `operation.path.uncertain`, `operation.completed`, `operation.failed`, `reconciliation.started/completed/failed`, `run.recovery_required`. All carry `causation_id` chaining to the acceptance decision.

### 4.4 Covered operation classes (F6-0 scope statement — spec only, no code)

create (with C5 collision rules), edit, delete (C3/C6), move/rename (C1/C5, case-rename collisions), mode-bit preservation, absent markers. Concurrent attempts: two operations on one path ⇒ second fails preflight on base mismatch; same-key idempotent replay ⇒ ledger returns recorded result (`runIdempotentAsync` semantics).

### 4.5 Legacy / in-flight F4/F5 runs (migration or pause decision)

At F6 startup, any `operations` row with `status ∈ {intent, started}` and `reconciliation_status` unresolved, or any run in `applying`/`recovery_required` created before the F6 apply path existed, is **paused, not migrated**: reconciliation classifies it (F6-4) and either completes (postimage verified), rolls back (identity+content match), or marks `uncertain → recovery_required` for operator review. No synthesized decisions, no automatic replay of pre-F6 intents.

## 5. Fault model and fault-injection boundaries

Fault classes to be injected by F6-1+ tests (matrix owner per class):

| Boundary | Faults | Injection point |
|---|---|---|
| **DB / journal** | crash between intent commit and first mutation; crash between path-mutation and path-state commit; DB write failure mid-apply; checksum failure on migration | transaction wrappers in F6-1 code; existing `crash-recovery.test.ts` patterns |
| **Filesystem** | mutation fails halfway (partial write); target swapped between preflight and mutation (TOCTOU); unlink succeeds but rename fails; postimage content mismatch; directory replaced by link/reparse | fixture harness fault hooks over `snapshot.ts`/guard; non-Git sandbox fixtures |
| **Process / OS** | child exits after launch before ownership recorded; ownership record lost after restart; pid reused; child tree partially killed; group-kill unsupported on platform | `process.ts` registry + `probeProcessSpawn` family; benign `tests/fixtures/build-child.ts` runners |
| **Concurrency** | two accepts racing on one proposal; reservation released stale mid-apply (`STALE_CLAIM_MS` boundary via advancable clock); idempotency-key conflict | `runIdempotentAsync` + reservations; `tests/fixtures/advancable-clock.ts` |
| **Review / digest** | acceptance bound to digest X, proposal content changed after acceptance (must refuse → supersede); verified-review gate bypass attempt (must stay ordered before apply) | proposal digest machinery; `acceptRunProposal` seam |

Upstream reconciliation (U4/U5): the Modes/Approvals staged-edit and reservation scenarios from the upstream reference (Apache-2.0, revision `91cad1c8f82579df35cc81f33a08ed49f6217dbd`) map onto the DB/filesystem/process rows above; adaptation uses **sanitized fixtures only**, with provenance recorded per test (triage: `docs/upstream-test-triage.md`). No upstream code copied; license notices preserved.

## 6. Fixtures and test ownership

Existing fixture assets (all under `tests/fixtures/`): `harness.ts` (sandbox, `syntheticContent`, sanitized Git env — `sanitizedGitEnv` allowlist, no inherited `GIT_*`/credential overrides, deterministic identity, `LC_ALL=C`; verified by `tests/integration/fixture-harness.test.ts`), `build-child.ts` / `child-runner.ts` (benign process fixtures), `advancable-clock.ts`, `migrations-concurrency.ts`.

F6 fixture requirements (to be created by owning slices, specified here):

1. **Git fixture** — real repo in sandbox: clean tree, dirty unrelated files, staged changes, case-collision pair, symlink planted mid-flight (F6-1/F6-2 owner).
2. **Non-Git fixture** — plain directory workspace with mode bits and absent markers (F6-2 owner).
3. **Fault-injection harness** — hooks per §5 table; must fail the suite deterministically when the guard is bypassed (F6-1 owner; extend `crash-recovery.test.ts` patterns).
4. **Stale-ownership fixture** — recorded pid + dead process + reused pid simulation (F6-4 owner).
5. **Digest-drift fixture** — accepted digest vs mutated proposal content (F6-2/F6-3 owner).

Ownership map: F6-1 (journal/intent/preflight + fixtures 1–3), F6-2 (guarded apply/rollback + fixture 1/2 apply paths), F6-3 (conflict proposals), F6-4 (reconciliation/process ownership + fixture 4), F6-5 (recovery UI/runbook), F6-6 (M0-01–11 acceptance evidence). Every new behavior follows TDD red→green with the affected slice; coverage rule: ≥90% lines and branches globally **and per first-party module**, instrumentation on TypeScript source.

## 7. Gap list (carried into slices, with owners)

| Gap | Owner | Evidence required |
|---|---|---|
| G1 `acceptRunProposal` patch 400 refusal is the only seam; no apply implementation | F6-2 | apply path + refusal regression test stays green for analysis-only |
| G2 No C2/C3/C6 primitives specified or proven; progress-log mutation backend disabled everywhere | F6-0→F6-2 (this doc specifies; ADR + probes prove) | capability probe + fixture per platform; CI capability-report artifacts |
| G3 Process ownership in-memory only; not restart-durable | F6-4 | durable ownership record + fixture 4 |
| G4 `operations.reconciliation_status` never written by any code path yet | F6-4 | reconciliation writes + tests |
| G5 No F6 event types; causation chain ends at acceptance | F6-1 | event registry additions + causation tests |
| G6 Legacy in-flight operations/runs have no defined startup treatment in code | F6-4 (spec in §4.5) | pause-and-classify test |
| G7 Conflict/resolution proposal path undefined | F6-3 | schema + idempotency/expected-version route tests |
| G8 Windows-specific apply semantics (rename-over, taskkill tree, pid reuse) unproven | F6-2/F6-4 | Windows CI job evidence |

## 8. Accepted vs assumed

- **Accepted (verified in merged code):** everything in §2 with a file path; capability policy and probe list (§3); lifecycle edges (§2.3); retention exclusions (§2.7); mutation-backend-disabled state (§2.8).
- **Assumed / deferred decisions (must not be treated as implemented):** F6-1 intent storage mechanism (new migration 34 vs events journal); exact F6 event names (§4.3); C2 replacement design (temp+rename-over vs in-place); legacy-run treatment detail beyond §4.5 pause rule; route schemas for conflict proposals (F6-3 ADR).
- **Not claimed:** no F6 mode is enabled; no capability beyond existing F0 probes is proven for workspace mutation; M0 acceptance is not approached by this slice.

## 9. Verification record for this slice

Documentation-only change: no production source, no migrations, no routes. `git diff` limited to `docs/dev/`. Test/coverage thresholds not applicable to this slice; the §6 ownership map and §5 matrix are the verification plan for the slices that do change code. Review: dispatched to Codex reviewer `t20` (f6/TechLead) after commit, per protocol; outcome recorded in the developer-review journal and `result.json`.