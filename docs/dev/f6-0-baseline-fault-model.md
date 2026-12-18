# F6-0 — Baseline and fault model (integration and recovery)

Status: **baseline recorded** — review remediation applied (round 1: 4 High + 1 Medium findings, all resolved in this revision); documentation + test-fixture slice; no production runtime behavior changed.
Task branch: `feat/f6-integration-recovery` from `origin/develop` (dispatch `f6-0`). Review request `deb229de15a4474087bcdada777ae340` (reviewer `t20`, f6/TechLead) supersedes the invalid attempt-1 reference `f6-0-r1b`; the reviewer-authored receipt for the prior verdict is in `F6-mailbox\deb229de15a4474087bcdada777ae340.json`.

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
- `proposals`: `status` ∈ `proposed|under_review|changes_requested|accepted|rejected|superseded`; `base_digest`, `proposal_digest`. The **review-binding digest** (`reviewBindingDigest`, `src/server/proposals/store.ts:350`) is the sha256 over the canonical JSON `JSON.stringify({runId, planRevisionId, operations: [{relPath, identity}], analysisResult})`, where each `identity` and the `analysisResult` are `JSON.parse`d before re-stringification (canonical form). The analysis result is **part of the digest** (F4 review #11 P2): two analysis-only outcomes in the same run must not collapse to one digest. `cycle_count` with `REVIEW_CYCLE_LIMIT=4` (run-level).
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
- Process ownership: in-memory `ownershipRegistry` (operationId → `{child, pid, launchedAt, serviceInstance}`), duplicate registration throws; termination only through held handles (`killChildTree`: POSIX `kill(-pid)` group kill, Windows `taskkill /T` with child.kill fallback; never raw pid kill — pid-reuse guard); `releaseOwnership`, `clearOwnershipRegistry` test hook, `minimalCommandEnv()`, `externallyTerminated` set — `src/server/commands/process.ts`. **Baseline correction (review round 1, finding 4):** gated child identity is **already persisted durably before release** — `src/server/commands/gate.ts:699` calls `markOperationStarted` with `ownerEvidence: {kind: 'service_instance', serviceInstance, launchToken, serverPid}` before `runCommandProcess`, and a failed persist fails the launch CLOSED (F4 review #3 P1); command reconciliation outcomes are written to the ledger. The in-memory `ownershipRegistry` in `process.ts` is the launch-time handle registry, not the only ownership record. **Remaining gap: proving OS identity and ownership after restart** (pid reuse, session identity) — F6-4's job is post-restart identity proof, not first persistence.

### 2.5 The F6 seam — acceptance path (two entry points; both refuse patches BEFORE persisting a decision)

Review round 1 (finding 1) corrected an earlier single-seam claim. **Both** ordinary acceptance entry points share one policy and refuse patch-bearing proposals **before persisting any decision or advancing state**:

- **Dedicated route:** `acceptRunProposal` (`src/server/commands/orchestration.ts:600`) → `evaluateAcceptancePolicy` (`src/server/runs/acceptance-policy.ts:91`): checks the `targetDigest` binding (mismatch ⇒ `proposalConflictError`), then `listProposalOperations` — any count > 0 ⇒ typed `invalidProposalError` ("patch application is not implemented yet — only analysis-only proposals can be accepted at this stage"), then the verified-review gate (`findVerifiedApprovedReview` — outcome `approved` bound to the CURRENT proposal digest; missing ⇒ `unverifiedReviewError`).
- **Generic decisions route:** `src/server/runs/planner.ts:348` — acceptance is evaluated only at the acceptance surface (run must be `awaiting_acceptance`), via the same `evaluateAcceptancePolicy({requireDigest: true, targetDigest})`, then `recordDecision` in **one transaction**; the expected-run-version check lives inside `recordDecision`, so a stale decision is refused before anything is recorded or any transition applied.
- **Cycle-cap consent is a separate path:** acceptance without a verified approved review is refused; the cycle-cap consent path is F5-2's separate explicitly-authorized decision (no partial acceptance path).

**F6-1 obligation:** changing only `acceptRunProposal` would leave the generic decisions route outside the new contract. F6-1 must specify how a current, verified, digest-bound acceptance decision **and** the durable apply intent are recorded **atomically** (one transaction, shared by both entry points' policy), and must document the cycle-cap consent path separately. E2E evidence of the refusal exists (`tests/e2e/review-acceptance.spec.ts`).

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
| C7 | Durable process ownership (pid + start-time/session identity surviving restart) | F6-4 reconciliation | `probeProcessSpawn`, `isProcessAlive` | **first persist EXISTS** (`gate.ts:699` ownerEvidence before launch, fail-closed) — **gap is proving OS identity/ownership after restart** (pid reuse); Windows pid-reuse guard exists in `process.ts` | same | Ownership is recorded before child launch and cleared only after verified termination; F6-4 must add post-restart identity proof, not first persistence |
| C8 | Child-tree termination with ownership proof | F6-4 | `probeOrdinaryTermination`, `probeDetachedTermination`, `probeGroupTermination` | Windows: `taskkill /T` path exists in `process.ts` | POSIX: `kill(-pid)` | Enabled modes governed by probe results; never raw pid kill |
| C9 | Git worktree/index isolation (no shared-index corruption during apply) | apply inside Git projects | `probeGit` | to be proven in fixtures | to be proven | Git staging/branch state must survive rollback; **staging ≠ sandbox** (invariant) |
| C10 | Temporary private artifact lifecycle (ownership, cleanup, crash recovery) | `<privateDataDir>/proposal-content/<sha256>` store, staged apply content, rollback temps | retention claim exists (`retention_content_claims` v30); **no cleanup/crash-recovery owner today** | **unowned — F6-1/F6-2 must specify and prove** | same | Every temp artifact needs: a durable owner record (operation id), a cleanup trigger, and a startup crash-recovery sweep; orphans must be recoverable or provably reclaimable, never silently leaked. **Cleanup-trigger rule (finding 3):** triggers fire ONLY after the §4.4 release rule is satisfied (verified terminal state or explicit operator resolution) — a terminal-looking state WITH unresolved evidence must NOT trigger cleanup, and artifacts of `uncertain`/`recovery_required` operations stay protected across restarts |

**Selection and proof obligation (review round 1, finding 4):** deferring selection is not acceptable. F6-0 records the required decision now: for C2 the candidate designs are (a) same-volume temp file + rename-over with verified pre/post canonical identity, or (b) in-place write with mode-bit preservation; the required ADR (ADR 0014, §6.1) must select one per platform and define the proof — a capability probe plus a fixture test demonstrating exact postimage bytes/metadata and no unlink window under an injected failure at `beforeMutation`/`afterMutation`, run on each advertised platform in CI. C3 (safe deletion with ancestor-identity verification) and C6 (absent-marker semantics) must be specified with the same probe+fixture evidence before any delete-op mode is enabled. Until then those modes stay disabled under the fail-closed policy.

### 3.1 Selected primitives and actual proof (review round 2, finding 1)

Selection is RECORDED now, with actual proof on this host (Windows) and an explicit disabled-mode record for everything unproven. Proof tests: `tests/integration/f6-primitives.test.ts` (7 passed, 2 skipped for symlink privilege on this host; skips are recorded, never counted as passes).

| # | SELECTED primitive | Proof on Windows (this host) | Linux/macOS status |
|---|---|---|---|
| C2 | **Same-volume temp file + rename-over** (`fs.renameSync`; libuv ⇒ `MoveFileExW(REPLACE_EXISTING)` on Windows, `rename(2)` on POSIX), with digest verification of the exact post-image. Precedent: shipped SQLite staged-replace (`src/server/database.ts:290-312`). In-place write (design b) is REJECTED: mode/owner metadata and partial-failure windows are harder to verify. Cross-volume rename is out of scope: the temp file is always created in the target's directory | `f6-primitives.test.ts` "replaces content atomically with exact post-image verification" + "rename-over preserves the target path even when content is identical" — exact post-image bytes verified by sha256; pre/post digest mismatch detection demonstrated | **UNPROVEN ⇒ mode DISABLED** until the same tests pass in the Linux/macOS CI jobs |
| C3 | **`fs.unlinkSync` gated on ancestor-chain identity verification** recorded at preflight and re-verified immediately before the unlink; refuses when any ancestor is a symlink/junction or its identity (dev+ino+mtimeMs via `lstat`) changed | "deletes a file when the ancestor chain still matches the record" PASS; swap-refusal tests SKIP on this host (no symlink privilege) — recorded as unproven-for-swap on Windows until a privileged/CI run proves refusal | **UNPROVEN ⇒ delete-op mode DISABLED** until CI proves both accept and refuse paths |
| C4 | **`lstat`-based ancestor identity chain** (never `stat`, which follows links) at every mutation step, in addition to the existing path guard | "lstat does not follow a symlinked ancestor while stat does" — link detection via `lstatSync().isSymbolicLink()`; EEXIST refusal on re-planting | same probe must pass per platform (capability probes already cover reparse detection) |
| C6 | **Durable absent-marker (tombstone)** recorded in the operation journal at deletion time; verification compares live state to the tombstone and fails closed on recreation | "accepts the tombstone while the path is still absent" + "fails closed when the path is recreated out-of-band after deletion" — expected-absent vs live detection demonstrated | **UNPROVEN ⇒ delete-then-recreate protection DISABLED** until CI proves |
| C7 | **Persisted `ownerEvidence` `{serviceInstance, launchToken, serverPid}` written BEFORE child release** (shipped F4 gate, `gate.ts:699`, fail-closed) + liveness via `process.kill(pid, 0)` (ESRCH ⇒ dead, any other error ⇒ alive; `reservations.ts` `isProcessAlive`) + the pid-reuse guard in `src/server/process.ts` | Proof-by-existing-shipped-tests (F4 gate persistence + liveness tests). **Post-restart identity (proving a recycled pid is not the original owner) has NO selected+verified primitive on this host** | **Auto-reconciliation of child processes across restart stays DISABLED** until F6-4 supplies post-restart identity proof (e.g. Windows process creation time / POSIX boot-id + start-time), per §3's fail-closed rule |

Rule carried from F0: unsupported/unproven ⇒ mode disabled with a recorded reason; evidence (probe + fixture test) required before enabling. **No mode may be enabled by assumption that a Git repo, a process group, or a temp directory provides containment or atomicity.**

## 4. Versioned operation and state model (specified here, implemented F6-1/2/4)

### 4.1 Durable intent record (F6-1)

One `operations` row (existing) per guarded application, plus an F6 intent extension recorded via a **new migration (version 34)** or an events-based journal — decision deferred to F6-1 with **ADR 0013** (§6.1). Minimum durable fields: authorized decision id, proposal digest accepted (exact, per the corrected §2.1 formula including canonical `analysisResult`), reservation id, three-way preflight result (baseline digest vs proposal base vs live identity), intent event with causation id, expected postimage digests per path.

**Atomicity requirement (review round 1, finding 1):** the current, verified, digest-bound acceptance decision and the durable apply intent must be recorded in **one transaction**, and the recording must be visible to **both** acceptance entry points (§2.5) — a decision persisted without its intent, or an intent without a verified decision, is a crash-recovery case F6-4 must classify, never a state F6-1 may create. The cycle-cap consent decision (F5-2's separate explicitly-authorized path) is recorded distinctly and can never substitute for a verified digest-bound acceptance.

**Never synthesize a verified decision**: the intent references an existing accepted decision bound to the exact proposal digest; if the digest no longer matches, the run goes to `recovery_required` and the proposal is superseded (new proposal + new review + new acceptance — the plan invariant).

### 4.2 Per-path and per-operation state machine (extends `OperationPathState`)

Review round 1 (finding 2) corrected two errors of the first revision. **A postimage match proves rollback ELIGIBILITY, not restoration**: `restored` requires verifying the **preimage** (live identity + content equal the recorded preimage) after rollback. Path-level transitions:

- `pending → applied` (mutation executed under a verified guard),
- `applied → completed` only after the **expected postimage is verified for every path** of the operation,
- `applied → restoring → restored` (rollback executed **and preimage verified**),
- `pending/applied → unchanged` ONLY when verification PROVES the live state already equals the expected outcome (recorded postimage digest/identity match); an `unchanged` path counts toward operation completion only with that verification recorded. **A path skipped by policy is NOT `unchanged`** (review round 2, finding 2): policy-skipped paths are excluded from the operation's path set at intent time, or recorded `skipped` with a reason that BLOCKS completion until resolved — they may never be labeled `unchanged` and counted toward completion without verifying the expected outcome.
- `pending/applied → uncertain` (precondition or effect unverifiable — **hold the reservation**, run to `recovery_required`, no automatic retry). `uncertain` is a **blocking condition** (finding 3): it blocks competing work on overlapping paths and keeps reservations and C10 artifacts protected across restarts; it is never transitioned to `failed`/`reconciled` in a way that releases protection.
- `applied → restoring` ONLY after verifying the **app-owned postimage** (live identity + content equal the recorded postimage) immediately before reversal (finding 2); if that verification fails the path goes to `uncertain`, never to `restoring`.
- After reversal, `restored` requires verifying the **preimage**; any mismatch after a rollback attempt is judged against the **preimage** (the expected state post-reversal), ⇒ `uncertain`, never `restored` (finding 2 corrected the earlier postimage-after-rollback wording).

Operation-level transitions (defined separately from path-level): `intent → started → completed | failed | reconciled` (existing `OperationStatus`). An operation is `completed` only when **every** path is `completed` or a documented `unchanged`; any `uncertain` path forces `failed`/`reconciled` with the reservation **held**. Transaction boundary rule: **each path mutation is individually journaled before execution**; the operation-level transition `intent → started` happens once, before the first mutation; DB commit of path state and filesystem mutation are **not** atomic, so crash reconciliation (F6-4) re-derives live state from identity/content comparison, never from the ledger alone.

### 4.3 Event vocabulary (F6-1 adds; names proposed, ADR-confirmed in F6-1)

`operation.intent.recorded`, `operation.preflight.passed/failed`, `operation.path.applied`, `operation.path.restored`, `operation.path.uncertain`, `operation.completed`, `operation.failed`, `reconciliation.started/completed/failed`, `run.recovery_required`. All carry `causation_id` chaining to the acceptance decision.

### 4.4 Covered operation classes and concurrency (F6-0 scope statement — spec only, no code)

Operation classes: create (with C5 collision rules), edit, delete (C3/C6), move/rename (C1/C5, case-rename collisions), mode-bit preservation, absent markers.

**Concurrency rules (review round 1, finding 3):** preflight alone does not serialize anything — two requests can both pass preflight before either mutates. Therefore:

- Competing applies on overlapping path sets are serialized **at the durable intent boundary**: the intent transaction (per §4.1) claims the operation/path set; a second intent whose paths collide with a non-terminal operation fails preflight on the durable record, not on an in-memory check.
- Retries must **consult the existing operation and its reconciliation state before any writes**: an idempotency-key replay returns the recorded result only for a COMPLETED ledger row; a `PENDING_SENTINEL` row older than `STALE_CLAIM_MS` (120 s, `src/server/board/idempotency.ts:181`) is reclaimed and the callback **re-invoked** (`idempotency.ts:241` area) — dangerous for non-idempotent mutations, so the F6 apply path must never rely on stale-claim reclamation as its safety net; reclamation is only safe when the re-invoked callback first re-reads durable operation state and finds it terminal or `uncertain`.
- Reservation startup reconciliation checks **owner liveness**, not intent completion (`src/server/workspace/reservations.ts:460,481`: owner provably dead ⇒ `stale`; owner alive or NULL ⇒ LEFT HELD, conservative). **Conflict recorded (finding 3):** a dead owner process does NOT mean the operation is resolved — startup reconciliation may stale-mark a reservation whose owner died, but a reservation tied to an `uncertain`/`recovery_required` operation must keep its path reservations and C10 artifact holds INTACT across the restart; F6-4 must implement that interaction explicitly (stale-marking records the dead owner without releasing protection).
- **Release/reclaim rule (finding 3):** reservations and C10 artifacts are released ONLY on (a) a verified terminal state — `completed` with every path's expected outcome verified, or `restored` with preimage verified — or (b) explicit operator resolution recorded in the durable journal. No timeout, clock boundary, or startup sweep may release an unresolved operation's protection.
- **Overlap checking (finding 3):** a second intent fails preflight when its paths collide with ANY operation in `intent`, `started`, `uncertain`, `recovery_required`, or `failed`-with-unresolved-evidence state — the collision set is defined by unresolved evidence, not merely by a non-terminal status flag.
- Same-key replay with identical intent ⇒ ledger returns the recorded result without starting another operation; same-key with a different intent hash ⇒ typed 409 (`idempotencyConflictError`).

### 4.5 Legacy / in-flight F4/F5 runs (migration or pause decision)

At F6 startup, any `operations` row with `status ∈ {intent, started}` and `reconciliation_status` unresolved, or any run in `applying`/`recovery_required` created before the F6 apply path existed, is **paused, not migrated**: reconciliation classifies it (F6-4) and either completes, rolls back, or marks `uncertain → recovery_required` for operator review. No synthesized decisions, no automatic replay of pre-F6 intents.

**Evidence sufficiency (review round 1, finding 2):** legacy completion **cannot be inferred from a verified postimage alone**. Completion requires (a) a durable authorization record for the operation and (b) verification of **every** path's expected outcome — postimage match proves eligibility for rollback only (§4.2). Where the evidence is incomplete (no durable authorization, missing per-path snapshots, ambiguous live state), reconciliation must mark the operation `uncertain`, **hold the reservation**, and route to `recovery_required`; it must never mark complete or restored on a subset of evidence.

## 5. Fault model and fault-injection boundaries

Review round 1 (finding 5) required **distinct injection points** around each file mutation and checkpoint, gated child release, rollback and startup reconciliation. These now exist as code: `tests/fixtures/f6-workspace.ts` exports `FAULT_POINTS` = `beforeMutation`, `afterMutation`, `beforeCheckpoint`, `afterCheckpoint`, `beforeChildRelease`, `afterChildRelease`, `beforeRollback`, `duringRollback`, `beforeStartupReconciliation`, `duringStartupReconciliation` and a deterministic `createFaultInjector` (verified by `tests/integration/f6-fixtures.test.ts`, 12 tests). **Review round 2, finding 5:** faults may also be keyed by an optional `path` selector and an exact `occurrence` number, so a suite can crash on the SECOND path after the first completed, or on the Nth invocation of a point — a point-keyed-only fault fires on the first invocation and cannot express the interrupted-second-operation case. Duplicate registrations for the same point+path+occurrence selector throw. F6-1+ tests register faults per point (and per path/occurrence where the scenario needs it); a guard bypass fails the suite deterministically because the fault fires (or fails to fire) exactly where registered.

Fault classes to be injected by F6-1+ tests (matrix owner per class):

| Boundary | Faults | Injection point(s) |
|---|---|---|
| **DB / journal** | crash between intent commit and first mutation; crash between path-mutation and path-state commit; DB write failure mid-apply; checksum failure on migration | `beforeMutation` / `afterCheckpoint` hooks in F6-1 transaction wrappers; existing `crash-recovery.test.ts` patterns |
| **Filesystem — per mutation** | mutation fails halfway (partial write); target swapped between preflight and mutation (TOCTOU); unlink succeeds but rename fails; postimage content mismatch; directory replaced by link/reparse | `beforeMutation` + `afterMutation` around EVERY path mutation; `plantSymlink` mid-flight swap on the F6 Git/non-Git fixtures; fault hooks over `snapshot.ts`/guard |
| **Filesystem — per checkpoint** | checkpoint write lost; checkpoint written but state commit crashed; postimage verification fails after checkpoint | `beforeCheckpoint` + `afterCheckpoint` distinct per path (not one global hook) |
| **Process / OS** | child exits after launch before ownership recorded; crash AFTER child released but before ownership confirmed; ownership proof lost after restart; pid reused; child tree partially killed; group-kill unsupported on platform | `beforeChildRelease` (gated release boundary) + `afterChildRelease` (crash after release, per finding 5 — hooks BEFORE each operation alone left the interrupted-after-release case untested); `process.ts` handle registry + `probeProcessSpawn` family; benign `tests/fixtures/build-child.ts` runners |
| **Rollback** | rollback fails halfway; crash MID-rollback (after postimage re-verification, during inversion, after inversion before preimage verification); preimage mismatch after rollback (⇒ `uncertain`, never `restored`); intervening edit during rollback | `beforeRollback` + `duringRollback` (finding 5) + fault hooks over preimage verification (§4.2) |
| **Startup reconciliation** | stale intent found at boot; crash MID-reconciliation; owner alive vs dead vs NULL; evidence-incomplete legacy operation; reservation of an unresolved operation surviving owner-dead stale-marking (§4.4) | `beforeStartupReconciliation` + `duringStartupReconciliation` (finding 5); reservation owner-liveness rules (`reservations.ts:460,481`); §4.5 evidence-sufficiency rule |
| **Concurrency** | two accepts racing on one proposal; two intents claiming overlapping paths (including `uncertain`/`recovery_required` operations, §4.4); idempotency-key conflict; stale-claim reclamation re-invoking a non-idempotent callback; `STALE_CLAIM_MS` boundary on the idempotency ledger via advancable clock | durable intent boundary (§4.4); `runIdempotentAsync` + reservations; `tests/fixtures/advancable-clock.ts`. **Correction (finding 3):** `STALE_CLAIM_MS` governs idempotency-ledger PENDING claims ONLY — the earlier claim that it stales RESERVATIONS is removed; reservations are governed by owner liveness and the §4.4 release rule |
| **Review / digest** | acceptance bound to digest X, proposal content changed after acceptance (must refuse → supersede); verified-review gate bypass attempt (must stay ordered before apply); cycle-cap consent misused as acceptance | proposal digest machinery (corrected §2.1 formula); BOTH acceptance entry points (§2.5) |

### 5.1 Upstream reconciliation (U4/U5) — individual scenario mapping

Upstream reference: `Modes.swift` (Apache-2.0, revision `91cad1c8f82579df35cc81f33a08ed49f6217dbd`); triage row `docs/upstream-test-triage.md:77` (V5/P2). Each upstream scenario maps to a named adapted test obligation:

| Upstream scenario | Adapted test obligation (F6 owner) | Fixture / injection |
|---|---|---|
| `checkStagedEdits` | F6-1 preflight: eligible-file capture from a dirty working tree; base/current/proposed three-way comparison per path; ALL conflicts found before any write | `createF6GitFixture` (staged + dirty + untracked); no injection needed |
| `checkFolderVerification` | F6-2: folder/ancestor-level verification before and after each mutation (C4); incomplete verification ⇒ `uncertain` + reservation held | `createF6NonGitFixture` + `plantSymlink` swap; `beforeMutation`/`afterMutation` |
| `checkPlanningDoesNotReserveFolder` | F6-1: planning/preflight must NOT reserve folders as a side effect; reservations bind only to authorized intent | Git + non-Git fixtures; assert reservation table unchanged after preflight |
| (row acceptance criteria) guarded rollback, incomplete-rollback handling | F6-2: reverse-order rollback verified by PREIMAGE match (§4.2); incomplete rollback ⇒ reservation held + `recovery_required` | `beforeRollback` + postimage-mismatch injection |

Adaptation rules: sanitized fixtures only; no upstream code copied; scenario names adapted to F6 operation/path vocabulary; revision, license and modifications recorded per test (this table + triage doc). License notices preserved.

## 6. Fixtures and test ownership

Existing fixture assets (all under `tests/fixtures/`): `harness.ts` (sandbox, `syntheticContent`, sanitized Git env — `sanitizedGitEnv` allowlist, no inherited `GIT_*`/credential overrides, deterministic identity, `LC_ALL=C`; verified by `tests/integration/fixture-harness.test.ts`), `build-child.ts` / `child-runner.ts` (benign process fixtures), `advancable-clock.ts`, `migrations-concurrency.ts`.

F6 fixture requirements — **items 1–3 are CREATED by this slice** (review round 1, finding 5: F6-0 must create them, not defer):

1. **Git fixture — CREATED**: `createF6GitFixture` in `tests/fixtures/f6-workspace.ts` — committed baseline, dirty unrelated tracked file (unstaged), staged index entry, untracked file, and a recorded per-filesystem case-collision outcome (`both`/`collapsed`, capability C5 — never assumed); `plantSymlink` plants mid-flight swaps (records platform refusal instead of failing). Verified by `tests/integration/f6-fixtures.test.ts`, including a poisoned-parent-`GIT_DIR` sanitization test (fixture Git runs through `sanitizedGitEnv`). F6-1/F6-2 extend, not replace.
2. **Non-Git fixture — CREATED**: `createF6NonGitFixture` — plain directory (no `.git`), executable file with observable mode bits (`modeBits` recorded; POSIX asserts 0o755, Windows records observed mode since chmod only toggles the write bit), and recorded absent markers (delete-op targets that must never exist). F6-2 owns the apply paths over it.
3. **Fault-injection harness — CREATED (core)**: `createFaultInjector` + `FAULT_POINTS` (§5) with deterministic registration, firing-order recording, typed `InjectedFaultError` carrying the point, and `reset()` for suite independence. F6-1 wires the points into transaction wrappers and extends `crash-recovery.test.ts` patterns; the harness fails the suite deterministically when a guard is bypassed.
4. **Stale-ownership fixture** — recorded pid + dead process + reused pid simulation (F6-4 owner; to be created there).
5. **Digest-drift fixture** — accepted digest vs mutated proposal content (F6-2/F6-3 owner; to be created there).

Ownership map: F6-0 (fixtures 1–3 created here), F6-1 (journal/intent/preflight + wiring fixtures 1–3 into routes), F6-2 (guarded apply/rollback + fixture 1/2 apply paths + fixture 5), F6-3 (conflict proposals + fixture 5), F6-4 (reconciliation/process ownership + fixture 4), F6-5 (recovery UI/runbook), F6-6 (M0-01–11 acceptance evidence). Every new behavior follows TDD red→green with the affected slice; coverage rule: ≥90% lines and branches globally **and per first-party module**, instrumentation on TypeScript source (test/fixture files are excluded per AGENTS.md).

### 6.1 Route contracts, typed errors, replay behavior and required ADRs (review round 1, finding 5)

**Routes (specified now; implemented by F6-1/2/3 — schemas are contracts, not yet code):**

| Route | Method/body | Typed errors | Expected-version / replay |
|---|---|---|---|
| `POST /api/v1/runs/:id/acceptance` (dedicated acceptance, **EXISTING** — `src/server/routes/runs.ts:1772`) | body `{proposalDigest}` (required, `additionalProperties: false`); CSRF via `assertCsrf`; idempotency key via `idempotencyKeyHeader(request)` | 404 unknown run (checked FIRST); 409 `proposalConflictError` (digest mismatch / stale or changed proposal); 400 `invalidProposalError` (patch-bearing proposal — analysis-only acceptance reaches terminal `accepted`; proposals WITH file ops are refused until F6-2); `unverifiedReviewError` (no verified approved review bound to the current digest) | `proposalDigest` binds **proposal content**; refusal happens before persistence (§2.5). Synchronous `runIdempotent` with `resourceType: 'run.acceptance'` and intent `{runId, proposalDigest}` |
| `POST /api/v1/runs/:id/decisions` (generic, **EXISTING** — `src/server/routes/runs.ts:526`) | body required `[kind, decision, expectedRunVersion]`; optional `targetPlanRevision`, `targetDigest`, `reason`, `grant` | `invalidRunInputError` (state precondition), `invalidDecisionError` | `expectedRunVersion` guards **run state** (optimistic concurrency), checked inside `recordDecision` (one transaction; stale ⇒ refused before recording) |
| `POST /api/v1/runs/:id/apply-intent` (F6-1, new) | body `{proposalDigest, expectedRunVersion}`; `Idempotency-Key` header REQUIRED | all acceptance errors above + 409 `idempotencyConflictError` (same key, different intent hash) + 409 `idempotencyInProgressError` (pending row) + typed recovery-required error (name per ADR 0015) | decision + intent recorded in ONE transaction (§4.1); replay of a COMPLETED key returns the recorded result; stale pending reclamation is NOT a safety net (§4.4) — the re-invoked callback re-reads durable operation state first |
| Conflict/resolution proposal routes (F6-3, new) | schema CONTRACT specified now (details in ADR 0016): conflict payload exposes `{base, current, proposed}` per path as digests/identities without secret content; resolution creates a NEW immutable proposal (new digest) that invalidates the prior acceptance; the resolution decision carries `expectedRunVersion` plus the new proposal's digest | typed conflict errors (names per ADR 0016) | replay through the SAME shared `runIdempotent` wrapper; an acceptance bound to the superseded digest must be refused (supersede rule, §2.5) |

**Shared authorization + replay contract (finding 4):** all three routes share ONE contract — guard preHandler (run existence + state authorization), `assertCsrf`, idempotency-key enforcement through the shared `runIdempotent`/`runIdempotentAsync` wrapper, and one typed-error mapping. F6-1 must not introduce a second authorization or replay semantic: the dedicated acceptance route already runs through synchronous `runIdempotent` (`resourceType: 'run.acceptance'`), and apply-intent extends the same wrapper.

**Digest vs version (finding 4):** `proposalDigest` protects **proposal content** (acceptance binding, supersede detection); `expectedRunVersion` protects **run state** (concurrency). They protect different state and must never be conflated: a valid digest on a stale run version is still refused, and a current run version does not cure a digest mismatch.

**Atomic decision+intent (finding 4 correction):** §4.1's one-transaction requirement applies to the F6 apply path: for the dedicated acceptance route, F6-1 extends the existing acceptance handler so the verified decision and the durable apply intent are recorded in ONE transaction — the intent references a decision verified within that same transaction, never a synthesized or pre-existing one (§4.1 "never synthesize" means exactly this). The generic decisions route keeps `recordDecision` transactional; F6-1 adds intent recording there through the same shared policy.

**Required ADRs (numbering continues from 0012):**

- **ADR 0013 — F6 durable intent storage**: migration 34 extension vs events-based journal; must cover the §4.1 atomicity requirement (decision + intent in one transaction, both entry points).
- **ADR 0014 — OS primitive selection and proof (C2/C3/C6)**: per-platform design selection (temp+rename-over vs in-place; safe deletion; absent markers) with the probe+fixture proof obligation from §3; gates enabling any mutation mode.
- **ADR 0015 — F6 event vocabulary and causation**: the §4.3 names (confirmed/renamed), causation chaining from acceptance decision, and the typed recovery-required error contract.
- **ADR 0016 — Conflict/resolution proposal routes (F6-3)**: schemas, idempotency/expected-version behavior, retention protection of resolution artifacts.

**Retention protection:** the apply intent must create a `retention_content_claims` row (§2.1/§2.7) for every digest it references BEFORE touching the workspace; C10 (§3) governs temp private artifact cleanup afterwards.

## 7. Gap list (carried into slices, with owners)

| Gap | Owner | Evidence required |
|---|---|---|
| G1 Apply implementation absent. The refusal seams are the dedicated `/acceptance` route AND the generic `/decisions` route (both flow through `evaluateAcceptancePolicy`); F6-1 must wire intent recording into BOTH, not one (§2.5, §6.1) | F6-1/F6-2 | apply path + refusal regression tests green at BOTH entry points for analysis-only |
| G2 C2/C3/C4/C6 primitives SELECTED and proven on Windows (§3.1, `tests/integration/f6-primitives.test.ts`); Linux/macOS UNPROVEN ⇒ modes disabled until CI evidence; progress-log mutation backend disabled everywhere | F6-0→F6-2 (ADR 0014 ratifies the selection) | CI capability-report + primitives tests green per platform |
| G3 Process ownership: durable child identity EXISTS (`gate.ts:699`, fail-closed); gap is proving OS identity/ownership AFTER RESTART (pid reuse, session identity) — review round 1 finding 4 corrected the overstated baseline | F6-4 | post-restart identity proof + fixture 4 |
| G4 `operations.reconciliation_status` never written by any code path yet | F6-4 | reconciliation writes + tests |
| G5 No F6 event types; causation chain ends at acceptance | F6-1 | event registry additions + causation tests |
| G6 Legacy in-flight operations/runs have no defined startup treatment in code | F6-4 (spec in §4.5) | pause-and-classify test |
| G7 Conflict/resolution proposal path undefined | F6-3 | schema + idempotency/expected-version route tests |
| G8 Windows-specific apply semantics: rename-over PROVEN (§3.1); taskkill tree and pid reuse still unproven for F6-4 | F6-2/F6-4 | Windows CI job evidence |
| G9 Temporary private artifact lifecycle unowned: no cleanup trigger, no crash-recovery sweep for `<privateDataDir>/proposal-content/<sha256>` and apply temps (capability C10, review round 1 finding 4); cleanup-trigger rule now specified (§3 C10 row, §4.4 release rule — finding 3) | F6-1/F6-2 | owner record + cleanup/crash-recovery sweep tests + fixture |

## 8. Accepted vs assumed

- **Accepted (verified in merged code):** everything in §2 with a file path; capability policy and probe list (§3); lifecycle edges (§2.3); retention exclusions (§2.7); mutation-backend-disabled state (§2.8).
- **Created by this slice (review rounds 1–2 remediation):** sanitized Git fixture, non-Git fixture, fault-injection harness core with path/occurrence selectors and 10 distinct injection points (§6 items 1–3, §5); primitive selections with Windows proof tests (§3.1, `tests/integration/f6-primitives.test.ts`); corrected acceptance-route contracts (existing `/acceptance` + `/decisions`), digest-vs-version distinction, shared auth/replay contract, atomic decision+intent semantics (§6.1); corrected state model (verified `unchanged`, rollback preconditions, `uncertain` as blocking), reservation/artifact protection and release rule (§4.2, §4.4).
- **Assumed / deferred decisions (must not be treated as implemented):** F6-1 intent storage mechanism (ADR 0013); exact F6 event names (§4.3, ADR 0015); ADR 0014 ratification of the §3.1 selections and the Linux/macOS CI proofs; ADR 0016 conflict-route schema details; fixtures 4–5 (F6-4/F6-2 owners).
- **Not claimed:** no F6 mode is enabled; no capability beyond existing F0 probes is proven for workspace mutation; M0 acceptance is not approached by this slice.

## 9. Verification record for this slice

Original commit `b0da55e` was documentation-only; remediation revisions add test fixtures/harness code under `tests/` (no production source, no migrations, no routes — production behavior unchanged). Verification:

- `npx vitest run tests/integration/f6-fixtures.test.ts` — 12/12 PASS (fixture shapes, sanitization, case-collision recording, symlink planting, 10-point fault-point distinctness, deterministic firing, path/occurrence selectors, duplicate-selector refusal, typed error, reset independence).
- `npx vitest run tests/integration/f6-primitives.test.ts` — 7 PASS, 2 SKIP (skip = symlink-privilege-dependent swap tests on this host; recorded in §3.1, never counted as passes).
- `npx tsc --noEmit` and `npx eslint` on the changed files — clean on the remediation commit before push (recorded in the task result).
- Coverage thresholds: not applicable to test-only additions (fixtures are excluded per AGENTS.md); the §6 ownership map and §5 matrix remain the verification plan for code-changing slices.

Review history: round 1 request `f6-0-r1b` (attempt 1) returned REVIEW_FAILED (4 High + 1 Medium) at `b0da55e`; receipt reconciliation used request `deb229de15a4474087bcdada777ae340`. Round 2 request `9ddd718abf4c465d9ea67d4f725891e3` returned REVIEW_FAILED (4 High + 1 Medium) at `35f6bed`; this revision remediates all five round-2 findings (primitive selection+proof §3.1, state model §4.2, reservation/artifact protection §4.4+C10, route contracts §6.1, fault-harness selectors+boundaries §5); re-review of the new HEAD is requested with a fresh UUID request id per protocol.