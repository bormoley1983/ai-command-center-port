# ADR 0014 — F6 OS primitive selection and proof obligation (C2/C3/C4/C6/C10)

- Status: Accepted (2026-12-18)
- Scope: the mutation primitives F6-2 guarded application and rollback are
  allowed to use, per platform; the proof that gates enabling any mutation
  mode; the private-artifact lifecycle rules. Records the selection F6-0
  baseline §3 required and the operator-approved scope decision
  (commit a656975) transferring item-3 safety-contract proof to F6-2.
- Does NOT define: crash reconciliation (F6-4), the event channel
  (ADR 0015 owns it), or the durable-intent schema (ADR 0013 / migration 34).

## 1. Context

The [F6-0 baseline](https://github.com/bormoley1983/ai-command-center-port/blob/8f8223add6fdaf6d392f7f8a49f9d2f88208d521/docs/dev/f6-0-baseline-fault-model.md) (§3) recorded the
capability matrix C1–C10. C2 (identity-preserving content replacement), C3
(safe deletion) and C6 (absent-marker semantics) were **missing** and the
baseline required this ADR before any of those modes could be considered
(§3.1, review round 1 finding 4: "deferring selection is not acceptable").

Runtime constraint (F5-6, `src/server/progress-log/mutation-backend.ts`):
Node's `node:fs` exposes **pathname-based** operations only — there is no
openat/renameat/unlinkat — so an identity-preserving directory-relative
backend is unavailable on this runtime, and `requireMutationBackend()`
fails closed BEFORE any filesystem mutation. The staged mechanism in
`src/server/progress-log/safe-write.ts` (`safeWriteFileVerified`: unique
temp name, exclusive `openSync 'wx'` create, write through the fd,
`beforeTemp`/`beforeRename` hook seams each followed by identity
re-verification, ownership-safe `unlinkOwned` cleanup, atomic
`renameSync` replacement, six-stage root-identity verification) is the
mechanism a verified platform would drive; it is gated off here.

## 2. Decision — per-capability primitive selection

### C2 — content replacement (create/edit)

**SELECTED: design (a) — same-volume temp file + rename-over**, via
`fs.renameSync` (libuv ⇒ `MoveFileExW(REPLACE_EXISTING)` on Windows,
`rename(2)` on POSIX/macOS), with **digest verification of the exact
post-image** after replacement. Precedent: the shipped SQLite
staged-replace (`src/server/database.ts:290-312`). The temp file is ALWAYS
created in the target's own directory (same-volume guarantee);
cross-volume rename is out of scope.

**REJECTED: design (b) — in-place write with mode-bit preservation.**
Mode/owner metadata and partial-failure windows are harder to verify; a
truncate-then-write window exposes partial reads and cannot demonstrate
"no unlink window" under injected failure.

**Known limitation (baseline round-3 finding 1, binding):** rename-over
replaces the pathname; it does NOT bind the verified source identity to
the target path. The post-image digest check happens AFTER the
replacement, so a swap between staging and rename is detected after the
fact (digest mismatch ⇒ `uncertain`), not prevented. The check-then-act
boundary is not race-free with pathname-based primitives.

### C3 — safe deletion

`fs.unlinkSync` **gated on ancestor-chain identity verification** recorded
at preflight and re-verified immediately before the unlink: refuses when
any ancestor is a symlink/junction or when its identity
(`dev`+`ino`+`mtimeMs` via `lstat`) changed since preflight.

**Known limitation:** the re-verification and the `unlinkSync` are separate
pathname operations — a swap in the interval is not prevented by this shape
alone.

### C4 — ancestor/target identity chain

**`lstat`-based ancestor identity chain (never `stat`, which follows
links) at EVERY mutation step**, in addition to the existing path guard
(reparse refusal). EEXIST refusal on re-planting. Capability probes:
`probeReparseDetection` + workspace-scoped re-probe (`probeDir` = the
target workspace — probe results are per-probed-directory; a probe of a
temp dir never enables a workspace mode).

### C5 — case/collision semantics

Per-filesystem behavior is RECORDED by `probeCaseSensitivity`
(`both`/`collapsed` — never assumed). Collision ⇒ a NEW immutable proposal,
never a silent overwrite.

### C6 — absent-marker (tombstone) semantics

A **durable absent-marker (tombstone) in a JSON journal file on disk**
(location: `<privateDataDir>/f6-tombstones.json`, per the F6-2 task
record), written at deletion time. Verification (including after a
simulated restart = re-reading the journal from disk) compares live state
to the tombstone and **fails closed on recreation** (mismatch recorded
with the pre-deletion digest). The race between the deletion and the
journal write remains subject to the §3.1 note (unproven mutation
boundary).

### C10 — private artifact lifecycle

Every temp/staged artifact needs: a **durable owner record (operation
id)**, a **cleanup trigger**, and a **startup crash-recovery sweep**
(F6-4 wires the sweep). Orphans must be recoverable or provably
reclaimable — never silently leaked.

**Cleanup-trigger rule (baseline finding 3, binding):** triggers fire
ONLY after the baseline §4.4 release rule is satisfied — a verified
terminal state (`completed` with every path's expected outcome verified,
or `restored` with pre-image verified) or an explicit operator resolution
recorded in the durable journal. A terminal-LOOKING state WITH unresolved
evidence must NOT trigger cleanup; artifacts of `uncertain` /
`recovery_required` operations stay protected across restarts. No
timeout, clock boundary, or startup sweep may release an unresolved
operation's protection.

## 3. Proof obligation and enablement gate

The required proof (baseline §3.1): **a capability probe plus a fixture
test demonstrating exact post-image bytes/metadata and no unlink window
under an injected failure at `beforeMutation`/`afterMutation`, run on
each advertised platform in CI.**

A mutation mode may be ENABLED for a platform only when ALL of:

1. **An identity-bound mutation primitive is selected and proven** for
   that platform. On the current Node runtime this is UNAVAILABLE
   (pathname-based `node:fs`; no openat-class API) — production apply
   therefore refuses with a typed error before any mutation, on every
   platform, until an identity-bound primitive (native/openat-class
   evidence or a runtime API change) exists. This is the honest,
   contract-compliant state — not a claimed "equivalent" (F5-6
   precedent).
2. The behavior fixtures above pass in the Linux/macOS/Windows CI jobs
   (the "Capability probes" job pattern), including: exact post-image
   bytes/metadata for create/edit/delete/move; "leaves the target at its
   pre-image when the replacement is interrupted before rename" (orphan
   temp reclaimable via C10); no unlink window (rename atomicity);
   delete-op accept AND refuse paths for C3; tombstone journal survives
   restart and fails closed on recreation for C6.
3. The workspace-scoped capability re-probe (`probeDir` = target
   workspace) passes for the enabling platform.

**Until (1)–(3) hold: modes stay DISABLED under the fail-closed policy.**
F6-2 therefore ships the fully journaled apply/rollback engine, tested
through its backend seam with real OS primitives in sandbox fixtures and
injected faults, while the production path refuses and mutates nothing.

### Proof progress (m1-5-adr0014-identity-proof, Windows 11 / Node 26.15.1)

- **Handle identity proven on Windows:** `src/server/workspace/identity-probe.ts`
  (`WindowsHandleIdentity`, koffi → `CreateFileW` +
  `GetFileInformationByHandle`) verifies through the open handle that
  (volumeSerial, fileIndex, links) == lstat (dev, ino, nlink); refuses
  reparse points via `FILE_FLAG_OPEN_REPARSE_POINT` +
  `FILE_ATTRIBUTE_REPARSE_POINT`; rename-over is refused (EPERM) while a
  handle is open, and a fresh handle after close reports the new identity.
  Fixture: `tests/integration/f6-adr0014-identity-probe.test.ts` (5 tests).
- **Race window demonstrated, not fixed:** a `beforeMutation` hook that
  swaps the target lets `SafeApplyBackend`'s pathname rename-over silently
  replace the swapped file (fixture test), while a `beforeMutation`
  failure leaves the pre-image intact. This proves obligation (1) is NOT
  met by rename-over/unlink alone.
- **POSIX still unavailable:** Node `node:fs` exposes no `openat` and no
  `O_NOFOLLOW` constant on this runtime; `probeIdentityBoundPrimitive`
  reports `available: false` there.

### Proof progress (attempt-2, Windows 11 + WSL Ubuntu / Node 26.15.1)

- **Windows backend proven** (`src/server/workspace/windows-apply-backend.ts`,
  koffi → kernel32/ntdll): identity via `GetFileInformationByHandle` on an
  open handle for every check; deletion fully handle-bound via
  `NtSetInformationFile` (FileDispositionInformationEx); replacement stages
  via `CreateFileW(CREATE_NEW)` + `WriteFile` through the handle, verifies
  staged identity/digest through the handle and the target identity through
  a handle immediately before `MoveFileExW` (the one pathname syscall,
  disclosed); digest re-verified through a fresh handle after rename.
- **POSIX backend proven** (`src/server/workspace/posix-apply-backend.ts`,
  koffi → libc.so.6): `openat(dirfd, O_NOFOLLOW)` traversal + `fstat` on
  the fd for identity; `renameat2` (fallback `renameat`) for replacement;
  `unlinkat` for deletion; staged files `openat(O_CREAT|O_EXCL)`. Fixture
  includes `O_NOFOLLOW` refusal of a symlinked ancestor and target.
- **Workspace-scoped probe:** `probePlatformApplyBackend()` in
  `identity-probe.ts` verifies the platform primitive against the target
  workspace directory (obligation (3)) on both platforms.
- **Evidence:** `tests/integration/f6-adr0014-platform-backends.test.ts`
  — 8/8 PASS on Windows and 8/8 PASS on Linux (WSL Ubuntu, Node 26.15.1),
  covering create/edit/delete/move, exact post-image bytes and mode,
  digest-change refusal, no-unlink-window under injected
  `beforeMutation`/`afterMutation` failure, and `getApplyBackend()`
  remaining `null`.
- **Still open:** macOS has no test possibility in this environment
  (documented as unavailable, not proven); enablement needs independent
  review of this attempt plus an operator decision on the macOS gap.
  `getApplyBackend()` therefore remains `null` (fail-closed) until then.

### Proof progress (attempt-3 remediation of review aa537811, Windows 11 + WSL Ubuntu / Node 26.15.1)

Review `aa537811-02b0-44eb-ae79-520c4b20cb62` (REVIEW_FAILED) required
identity to be bound at the mutation syscall, not just verified before it,
and exact metadata evidence. Remediation:

- **POSIX — identity bound at the exchange, with a disclosed residual
  window.** `posix-apply-backend.ts` uses `renameat2(RENAME_EXCHANGE)`
  for edit (staged file ↔ target) and delete (target ↔ unique trash
  file), then re-verifies the swapped inode through a fresh
  `O_NOFOLLOW` fd and restores the exchange on mismatch — a target
  substituted *before* the exchange is never destroyed. `RENAME_EXCHANGE`
  itself is not identity-conditional (it swaps whatever inode currently
  occupies the name), and the post-exchange `unlinkat` of the trash
  name is by name, so a replacement between post-exchange verification
  and `unlinkat` could still cause an unintended inode to be removed.
  No POSIX primitive binds identity to unlink-by-name; this residual
  window is disclosed, the fixtures inject swaps at `beforeMutation`
  only, and POSIX obligation (1) is therefore **not yet fully proven**
  pending either a stronger primitive or an explicit scoping decision.
  Creates and moves to an absent destination use `RENAME_NOREPLACE` from
  an `O_EXCL` staged file. Mode is set with `fchmod` on the staged fd
  (umask-independent) and asserted on the post-image. Swap fixtures
  (inode replacement in `beforeMutation` for edit and delete; in-place
  tamper for move) demonstrate detection and restoration on Linux.
- **Windows — partially bound, honestly narrowed.** Deletion remains
  fully handle-bound (`NtSetInformationFile` FileDispositionInformationEx
  on a handle verified through `GetFileInformationByHandle`, held open
  across the hook with post-hook re-verification). Replacement and move
  verify identity through handles immediately before and after the
  boundary hooks, then use `MoveFileExW` by pathname: rename-over is
  blocked while any handle is open (probed), and `Nt`
  `FileRenameInformation` (class 37) could not be made to succeed through
  koffi in this environment despite a correctly encoded struct
  (kernel returns `STATUS_OBJECT_NAME_INVALID`; documented limitation).
  Identity is therefore NOT bound to the Windows replacement/move
  syscall; a residual check-to-use window remains and is disclosed here.
  Mode is represented by the readonly file attribute (set via
  `SetFileAttributesW`, cleared after verification to allow replacement).
- **Evidence:** `tests/integration/f6-adr0014-platform-backends.test.ts`
  + `f6-adr0014-identity-probe.test.ts` — 18/18 PASS on Windows and
  18/18 PASS on Linux (WSL Ubuntu, Node 26.15.1), including
  beforeMutation swap fixtures and exact-mode assertions (POSIX under
  restrictive umask 0o077; Windows readonly attribute).
- **Enablement decision: still fail-closed.** Obligation (1) is met
  only for Windows deletion; POSIX carries the residual verify-to-unlink
  window above, Windows replacement/move are pathname-bound, and macOS
  remains unproven. Attempt-4 (commit 982f5e5) closed the orphan-staging
  finding (pre-rename failures now clean up staged artifacts, fixture
  verified on both platforms, 19/19) and re-probed Windows rename-over
  via `SetFileInformationByHandle` (class 37) — still unsuccessful.
  Review `d3b80e9b-7a92-4488-b20d-0963f12bd754` (REVIEW_FAILED) keeps
  the two High findings open. `getApplyBackend()` stays `null` until
  all advertised platforms are proven and independently reviewed.

## 4. Consequences

- Positive: one source of truth for primitive selection; the proof
  obligation is explicit and CI-checkable; engine logic is testable
  independently of platform enablement; deletion/rollback semantics are
  specified before any delete-op mode can exist.
- Negative: production file application is unavailable on the current
  runtime (M0-06–08 rollback demonstration is at fixture level; M0-11
  cannot exercise real workspace mutations — labeled as an unavailable
  capability per F6-5, never silently skipped).
- Follow-ups: F6-2 engine + journal extension (migration 35); F6-4
  startup reconciliation + C10 sweep wiring + owner-liveness interaction
  (a dead owner does NOT resolve an `uncertain`/`recovery_required`
  operation — stale-marking records the dead owner without releasing
  protection); F6-6 evidence matrix labeling.

## 5. Evidence references

- Baseline capability matrix + state model: [F6-0 baseline](https://github.com/bormoley1983/ai-command-center-port/blob/8f8223add6fdaf6d392f7f8a49f9d2f88208d521/docs/dev/f6-0-baseline-fault-model.md) §3 (C1–C10 rows), §4 (blocking predicate, verified-release condition, release/reclaim rule).
- Runtime gate: `src/server/progress-log/mutation-backend.ts` (`getMutationCapability()` ⇒ `available: false`; `requireMutationBackend()` ⇒ typed `mutation-backend-unavailable`).
- Staged mechanism: `src/server/progress-log/safe-write.ts` (`safeWriteFileVerified`, `pinDirectoryIdentity`, hooks `beforeTemp`/`beforeRename`).
- Behavior fixtures (F6-0): `tests/integration/f6-primitives.test.ts`; workspace fixtures (F6-0/F6-1): `tests/fixtures/f6-workspace.ts` (`createF6GitFixture`, `createF6NonGitFixture`, `plantSymlink`, `createFaultInjector`) — F6-2 extends, does not replace.
- Related ADRs: 0011 §6/§7 (fail-closed writers), 0013 (durable intent; migration-34 CHECK vocabulary incl. `recovery_required`/`restoring`), 0015 (event vocabulary; `run.recovery_required`; typed `recoveryRequiredError`).
