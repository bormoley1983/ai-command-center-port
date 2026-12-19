# F6-4 — Startup reconciliation and process ownership (task record)

> **Status: IMPLEMENTED, awaiting independent review.** Branch
> `feat/f6-integration-recovery` (PR #25). New module
> `src/server/workspace/reconciliation.ts` + integration tests
> `tests/integration/f6-4-startup-reconciliation.test.ts` (63 tests). Full
> vitest suite green (2754 passed | 10 skipped), per-module coverage gate
> passes (reconciliation.ts 96.35% lines / 94.26% branches), `tsc --noEmit`
> and `eslint --max-warnings 0` clean. No mutation path is enabled by this
> slice: reconciliation is a **pure classifier** and never applies, rolls
> back, launches, or releases holds.

## Scope (plan `docs/first-deliverable-pack/f6-development-plan.md` §F6-4)

Reconcile durable operation records, reservations, pending approvals and
process identities at startup **before** conflicting work is allowed, and
verify recorded OS process identity/ownership before any termination.
Acceptance (plan §F6-4 / decision table): _crash-boundary tests, verified
ownership, conservative startup classification, no duplicate launch or
mutation._ Deps: F6-0 baseline + F4 ownership contracts; F6-1/F6-2 for apply
integration. Carries the F6-0 open item (b): the **post-restart
process-ownership proof** stays open under F6-4.

## Design

### New module — `src/server/workspace/reconciliation.ts`

A **pure, idempotent classifier**. It reads durable state, classifies each
in-flight operation and each referenced path against the _live_ filesystem,
records the classification in `operations.reconciliation_status`, and reports
explicit safe next steps. It performs **no** apply, rollback, launch,
terminate, or reservation release. Durable conflict blocking
(`blocksConflictingWork` / `hasUnresolvedEvidence` from `conflicts.ts`) stays
authoritative and is independent of the recorded classification.

Public API:

- `reconcileStartupOperations(app, deps?): StartupReconciliationResult` — the
  startup hook. Reconciles operations in `IN_FLIGHT_STATUSES`
  (`intent`, `started`, `recovery_required`); terminal operations
  (`completed`/`failed`/`reconciled`) are left untouched. Result carries
  `reconciledCount`, per-operation `operations[]`, `pausedOperationIds[]`,
  `resumableOperationIds[]`, and the durable `heldReservations` /
  `pendingApprovals` counts (reported, never altered).
- `classifyPath(plan, current): { classification, evidence }` — per-path
  classification against the live `FileIdentity`.
- `classifyProcessOwnership(app, operationId, deps?): ProcessOwnershipClassification`
  — verifies the recorded child identity before any termination decision.
- `probeProcessOwnership(pid)` / `classifyKillError(error)` — signal-0 liveness
  (`ESRCH`→`absent`, `EPERM`→`alive-no-permission`, other→`indeterminate`),
  extracted as pure functions for deterministic branch testing.
- `parseChildIdentity(ownerEvidence)` — reads the durable launch record.
- `readLiveIdentity(absPath): FileIdentity` — bounded, symlink-aware,
  never-followed current-state read; any read failure degrades to
  conservative `uncertain` (never a crash, never a guess).

Injectable deps (`StartupReconciliationDeps`): `now`, `isProcessAlive`,
`readCurrentIdentity`, `resolveProjectRoot`, `hasOwnership`/`getOwnership` —
tests drive every branch deterministically; production uses real PID liveness
and the real workspace.

### Conservative classification rules

Per-path (`PathClassification`), comparing the live digest against the
recorded images, **preferring the observed checkpoint digests**
(`preimage_digest` / `applied_digest`) over the intended identities
(`before_identity` / `after_identity`):

- `confirmed-postimage` — live matches the recorded postimage (or the recorded
  postimage is `absent` and the path is absent → a delete was applied).
- `confirmed-preimage` — live matches the recorded preimage (or both absent →
  never created). A no-op (preimage digest == postimage digest) is safe
  preimage.
- `uncertain` — live matches neither, an absent path has no absent marker, the
  current state is a directory/non-file with no digest, or no evidence exists.

Operation-level (`OperationClassification`): `intent-only`,
`preimage-verified` (resumable), `postimage-verified` (evidence complete but
**never auto-completed** — completion is F6-2's verified release),
`partial-application` (mixed pre/post paths → PAUSE), `uncertain` (PAUSE),
`unverifiable` (a `started` operation with no recorded paths → PAUSE).

A known file state alone never establishes completion of a multi-file
operation: **one uncertain path pauses the whole operation** even if every
other path is verified.

### Pause policy (the load-bearing decision)

```
pausing = PAUSING_CLASSIFICATIONS.includes(classification)   // partial-application | uncertain | unverifiable
          || ownership === 'live-unowned-reused-pid';
```

Ownership pauses **only** the dangerous case: a _live_ child PID with **no
held handle** (possibly a reused PID) that must never be terminated by raw
PID. `unknown` ownership — a `file_apply` operation launches **no** child, or
liveness is indeterminate — does **not** by itself pause; the file evidence
(qualification) governs resumption and ownership is recorded as evidence and
drives the safe-next-steps text. This was a real design correction during
development: the first cut paused every `started` file operation (which has no
child → `unknown` ownership); the fix scopes the pause to the raw-PID reuse
risk only.

### Process ownership (verify before terminate)

`ProcessOwnershipClassification`: `absent` (recorded PID gone), `live-owned`
(a held handle matches the recorded PID — the **only** safe-termination
state), `live-unowned-reused-pid` (no handle, PID alive — never terminate by
raw PID; PAUSE), `unknown` (missing/malformed evidence, handle/PID
contradiction, or indeterminate liveness). A stale PID alone is never
sufficient; descendant cleanup is **unavailable** (see Limits).

### Startup wiring — `src/server/index.ts`

`reconcileStartupOperations` is called in `createServer()` immediately after
`reconcileStaleReservations` (F4.1) and before the F5 handoff/retention
reconciliation, inside a `try/catch` (non-fatal: a reconciliation failure must
not prevent the server from booting into a conservative state). It logs
reconciled/paused/resumable counts and the durable reservation/approval
counts.

## Acceptance criteria mapping (plan §F6-4)

| Acceptance                          | Evidence                                                                                                                                                                                                                                                                   |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Crash-boundary tests                | `crash-boundary fault matrix` describe (kill before launch / after intent / after ownership / before+after mutation / before+after checkpoint / during rollback / during reconciliation; multi-file uncertain pauses) + `real restart (durable file-backed store reopen)`. |
| Verified ownership                  | `classifyProcessOwnership (injected liveness)` (unknown/absent/live-unowned-reused-pid/live-owned/contradiction) + `process ownership at startup` (live orphan pauses & is never killed; gone child → absent; live-owned is the only safe-termination state).              |
| Conservative startup classification | `classifyPath` (preimage/postimage/uncertain/no-op/malformed/absent) + `reconcileStartupOperations classification` + `blocking predicate consistency`.                                                                                                                     |
| No duplicate launch or mutation     | `idempotency and no duplicate effect` (repeated restarts → identical classification; never mutates files/status/path-states/holds; no duplicate operations or path rows).                                                                                                  |

## Verification results (actual)

- `npx vitest run tests/integration/f6-4-startup-reconciliation.test.ts` →
  **63 passed**.
- Per-module coverage (`--coverage.include=src/server/workspace/reconciliation.ts`):
  **96.35% lines, 94.26% branches, 100% functions, 96.35% statements** —
  passes the ≥90% lines+branches gate (`scripts/check-coverage.mjs`).
- Full suite `npx vitest run` → **127 files, 2754 passed | 10 skipped, 0
  failed** (no regressions from the `index.ts` wiring).
- `npx tsc --noEmit` clean; `npx eslint --max-warnings 0` clean on the new
  module, `index.ts`, and the test file.

## Limits / carried forward

- **Unproven platform branches (documented, fail-closed).** `readLiveIdentity`
  lines 310 (lstat non-`ENOENT`, e.g. `EACCES`), 314-319 (symlink branch —
  Windows symlink creation is `EPERM` without developer mode/admin), 326
  (oversized-file refusal), 336 (`other` kind — FIFO/device) are not exercised
  on this host. Each degrades to conservative `uncertain`/refusal rather than
  guessing. The symlink test uses the established `plantSymlink` helper and is
  a **recorded skip, not a pass**, where the platform refuses (matches
  `f6-primitives.test.ts`). These branches are covered structurally and on
  platforms where the OS permits the operation; M0-11 real/offline Windows
  acceptance must confirm them.
- **Descendant cleanup unavailable.** Termination is per recorded PID and only
  when `live-owned`; the module never walks or kills process trees (spec:
  "unsupported ownership or descendant-cleanup remains unavailable").
- **Production apply integration is not enabled by this slice.**
  `apply.ts`/command-gate do not yet call `classifyProcessOwnership` before a
  gated launch; reconciliation _consumes_ the `owner_evidence` that
  `process.ts registerOwnership` persists before release. The
  persist-ownership-before-release wiring is existing F5/command-gate behavior;
  F6-4 verifies it conservatively at startup. Crash-sensitive apply remains
  gated behind the F6-2 platform proof (ADR 0014) and all mutation modes stay
  disabled until then.
- **Post-restart process-ownership proof (F6-0 open item (b))** is addressed by
  this slice's startup classification + ownership-verification contract, and is
  refined by review; the full per-advertised-platform proof remains part of
  F6-4 acceptance / M0 evidence.
- Liveness is signal-0 PID liveness; ownership **cannot** be proven across a
  restart from a PID alone, so a live PID with no held handle is conservatively
  `live-unowned-reused-pid` (never terminated).

## Remediation of review 50a13de5 (attempt-2)

- **Finding 1 (guarded reads):** `readLiveIdentity(rootPath, relPath)` now uses
  the workspace path guard + `captureLiveFile` verified-handle capture
  (pre-read size bound, dev/ino verification, symlink/special-file refusal);
  every unsafe outcome throws and is classified `uncertain`.
- **Finding 2 (observed evidence):** `gatherEvidence` prefers observed
  checkpoint facts — `preimage_digest` / `applied_digest` (or
  `applied_identity`) alone define their image sets, so intended-only bytes
  cannot confirm a postimage against a contradictory checkpoint. Recorded
  mode/identity executable evidence (`preimage_mode`, `applied_mode`,
  identity `executable`) is retained; digest match with executable drift is
  `uncertain`.
- **Finding 3 (ownership):** handle proof now also requires
  `serviceInstance` agreement with the durable child identity;
  `recovery_required` operations are probed like `started`; child-capable
  operations (`kind !== 'file_apply'`) with `unknown` ownership pause and are
  never advertised resumable.
- **Finding 4 (crash-boundary proof):** added a file-backed DB close/reopen
  restart test with a real spawned child (registry cleared on restart →
  `live-unowned-reused-pid`, paused, child still alive), plus approval
  preservation across reconciliation. A true multi-process server restart
  harness remains an M0-11/platform-evidence item; fault states remain
  simulated by arranging durable rows/files in the other matrix tests.

## P2 closure (review ec7f46e3, attempt-4)

- The crash harness now writes its ready marker from INSIDE the production
  release hook: the gate persists the durable child identity (onChildSpawned),
  then calls release(), which verifies the durable identity, writes the
  ready marker, and blocks until the test SIGKILLs the owner. The child never
  executes in the crash case.
- Post-restart execution decisions on a fresh connection now run as four
  independent cases with exact gate errors: (A) consumed single-use claim
  refusal ("already authorizes a launch"); (B) revocation — fresh exact-payload
  grant followed by a later exact-payload denial ("invalidated by a later
  denial"); (C) stale binding — an independent second run with a grant bound
  to a different payload ("do not bind the exact resolved payload"); (D)
  changed revision — a new frozen revision with the command absent ("not in
  the CURRENT approved (frozen) plan revision"). Operation count stays 1
  throughout. There is no expiry column on `command_approvals`; "expiry" at
  startup is therefore proved as preservation of the durable binding (pending
  status + revision) across restart, and at execution time as revocation/
  supersession (Case B/D).

## P2 closure (review c5c1d432, attempt-3)

- Real multi-process restart evidence added:
  `tests/fixtures/f6-4-restart-child.ts` runs in a separate tsx process,
  owns a file-backed DB, persists gated ownership before release, registers
  an in-memory handle, records a pending approval bound to
  `target_plan_revision` + payload digest, and spawns a detached gated
  child. The test SIGKILLs the harness process only, then reconciles in a
  fresh process: orphan child is `live-unowned-reused-pid`, paused,
  idempotent on re-run, never terminated, and the approval's status and
  binding survive untouched. There is no expiry column on
  `command_approvals`; "expiry" at startup is therefore proved as
  non-mutation/preservation of the durable binding, while execute-time
  revision/digest binding remains the gate's responsibility.
