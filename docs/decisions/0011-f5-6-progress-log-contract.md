# ADR 0011: F5-6 project progress log contract

Status: ACCEPTED for the contract (slice 1); implementation lands in
slices 2–3, acceptance + platform evidence in slice 4. This slice defines
the contract only — no production code.

Scope: F5-6 (project progress log), per the F5 development plan and the
F5-6 queue: "Publish a concise app-managed project-root log as a
projection of authoritative database state. Serialize replacement per
project; validate path identity and prevent link-based writes. Use
Git-local exclude without modifying tracked ignore files; keep
service-generated log/bookkeeping distinct from patch effects and disclose
them. Exclude secrets, full transcripts and model-controlled text that
could be mistaken for permission."

## 1. Purpose

Define the log's location/format/fields, the sanitization rules, the
replacement/serialization semantics, the path-identity and containment
requirements, the Git-exclusion behavior, the platform gating, and the
authority relationship (database = authoritative). Slices 2–3 implement
and test against this contract; slice 4 records acceptance + platform
evidence. Material changes to the contract extend this ADR first.

## 2. Prerequisites verified (slice-1 inspection)

- **Workspace registration / project persistence** — `projects` table
  (migrations-board.ts, v3): `id`, `alias` UNIQUE, `root_path` UNIQUE,
  `git_detected`, `registered_at`, `revision`; registration flow
  (`src/server/workspace/registration.ts`). Retention state (settings v28,
  cleanup intents v29, content claims v30) is authoritative state the
  projection may reference.
- **Path identity** — `src/server/workspace/identity.ts`
  (`canonicalizePath`, `pathsEqual`, `pathsOverlap`) +
  `src/server/workspace/path-guard.ts` (`createPathGuard` — realpath root,
  platform case-sensitivity, exclusion rules; `resolveToolPath`;
  component-wise `isUnderRoot` containment; refusal reasons: empty,
  absolute, device-path, alternate-stream, traversal, …).
- **F4 path/link safeguards — implementation AND tests verified** —
  `tests/integration/workspace-path-guard.test.ts` exercises
  platform-adaptive link fixtures ("POSIX symlinks where privileges
  allow; Windows junctions (which need no privilege) otherwise — both are
  exercised"), shape refusals (absolute paths/drive changes/UNC/device
  namespace/parent traversal, both separator styles), and reparse nodes
  that do NOT flag as symlinks (the realpath override exposes the
  difference). The suite runs in CI on the windows/ubuntu/macos matrix
  (`.github/workflows/ci.yml`).
- **Exclusions** — `src/server/workspace/exclusions.ts`
  (`DEFAULT_EXCLUSIONS`: `.git`, `node_modules`, `.venv`, `__pycache__`,
  `dist`; `ProjectExclusions` static/dynamic). Git-local exclude
  (`.git/info/exclude`): NO existing code — slice 2 implements it under
  the contract in §6.
- **F5-5 emitted event contracts** — `retention.deletion_started`
  (committed scoped deletion, same transaction) and
  `retention.deletion_completed` (cleanup reconciler) are registered in
  `src/server/board/events.ts` (ADR 0010 §8.6 vocabulary). They are
  eligible projection entry kinds (metadata — ids/counts — never deleted
  content).
- **Platform support** — Windows: the F4 path-guard RESOLVER evidence is
  VERIFIED locally (the whole F4/F5 gate history ran on this Windows host;
  the path-guard suite passes here) — recorded as PREREQUISITE evidence
  for building on the guard. Linux/macOS: the mechanism exists (ci.yml
  matrix runs the full suite incl. the adaptive path-guard tests) but no
  recorded green run for the current head existed at record time (check-
  runs pending / API unreachable). Per §7, enablement is gated on
  platform-specific F5-6 MUTATION evidence — the projection is DISABLED
  on EVERY platform until that evidence is recorded (slice 4).

## 3. Log location, format, and fields

- **Location**: `<project root>/.ai-progress.log` — a dotfile at the
  registered project root (clearly service-generated, low-visibility).
- **Format**: UTF-8 JSON lines (one JSON object per line).
- **Header** (first line): `{ kind: "header", disclosed: true,
generator: "ai-command-center service (bookkeeping — not a patch
effect)", projection_version, generated_at, authority: "the database is
authoritative; this log is a projection", format_version }`.
- **Entry fields (ALLOWLIST — only these are ever written)**:
  - `seq` — monotonic projection sequence (int).
  - `ts` — UTC ISO-8601 (event time).
  - `kind` — `run_transition` | `task_event` | `retention_event` |
    `projection_replacement` (extensible only via this ADR).
  - `summary` — one concise human-readable line (sanitized — §4).
  - `run_id` — nullable int (authoritative run reference).
  - `projection_revision` — int (`projects.revision` at generation).
- **Concise**: no payload bodies, no file contents, no transcripts —
  identifiers, states, and counts only.

## 4. Sanitization rules (exclude secrets, full transcripts, model text)

- **Allowlist projection (sanitization by construction)**: only the §3
  fields are written; everything else in authoritative state (payloads,
  bodies, model text, credentials) is never projected. There is NO
  free-form pass-through field, so a secret/transcript/model-text leak is
  structurally impossible.
- **Secrets**: no token/key/credential/password value may appear in any
  field — summaries are generated from defined state (ids, states,
  counts), never from user/model/credential data.
- **Full transcripts**: event payloads are NEVER projected verbatim —
  only the defined summary fields; payload content never reaches the log.
- **Model-controlled text**: model-generated content (proposal text, model
  output, agent prose) is excluded ENTIRELY — entries record
  identifiers/states only, never model prose that could be mistaken for
  permission or authority. If a future kind ever needs model text, this
  ADR must be extended first with an explicit marking scheme.
- **No absolute host paths**: entries reference project/run/task by ID,
  never by host filesystem path.
- Sanitization is enforced at projection generation; slice-2 tests prove
  each rule with adversarial fixtures (a secret/transcript/model-text
  fixture never reaches the log).

## 5. Replacement, serialization, and atomicity

- **Replacement (not append)**: the projection is regenerated as a whole
  file — consistent with database state after any deletion (the F5-5
  interaction: deleted history drops out of the next projection).
- **Serialized per project**: one writer per project at a time
  (project-scoped writer lock; the database writer lock serializes the
  state read).
- **Atomic replacement**: sibling temp file + rename (the codebase's
  atomic-write convention) — readers never observe a partial log.
- **Failure**: a failed write/replacement is SURFACED (never silent) and
  recoverable (retry/replacement — slice 3); database history remains
  authoritative; the log is never authority.

## 6. Path identity, containment, and Git exclusion

- **Path identity (pinned to the registered root)**: the write target is
  validated against the registered project root's canonical path
  (`identity.ts` `canonicalizePath` + realpath). The validated identity
  is PINNED: the canonical identity established at resolve time must
  still match at operation time; a mismatch fails closed.
- **Link containment AND the validation/use gap (TOCTOU)**: the F4
  path-guard establishes identity facts at RESOLVE time and explicitly
  requires the caller to protect subsequent access
  (`src/server/workspace/path-guard.ts` — "the caller must not merely
  REOPEN the pathname afterwards — a concurrent replacement could swap
  the target between verification and access"; F4 review #4, P1). The
  writer therefore MUST preserve the verified directory identity through
  temp creation AND replacement using handle-backed operations (open
  once, verify the opened handle's device + inode identity, operate
  THROUGH the handle) or a demonstrated equivalent — pathname-only
  re-resolution between validation and the filesystem operation is NOT
  sufficient. Where the platform cannot provide that protection, the
  writer FAILS CLOSED (the projection is disabled there and the
  limitation recorded — development plan: "If required safe mutation is
  unproven on a platform, disable the projection there and record the
  limitation").
- **Deterministic race tests**: slice-2 tests MUST replace the registered
  root or the mutation parent (symlink/junction swap) between validation
  and EACH filesystem operation (temp creation, replacement), and assert
  that NO write lands outside the verified directory.
  - **Implemented equivalent (slice 2)**: Node's fs is pathname-based for
    create/rename (no openat), so the demonstrated equivalent is:
    - the root identity (dev+ino) is PINNED at resolve time and RE-VERIFIED
      via lstat at EVERY stage (before temp, after the test hook, after
      temp, before rename, after rename, and again after the rename hook) —
      a symlink/junction swap or a replaced directory changes the lstat
      identity and FAILS CLOSED;
    - the temp is created EXCLUSIVELY (`wx` = O_CREAT|O_EXCL) with a UNIQUE
      name, so a pre-existing (possibly linked) temp entry can never be
      written THROUGH — the exclusive open fails closed instead, and the
      pre-existing entry is never modified or deleted;
    - the content is written THROUGH the opened file descriptor (not a
      pathname re-resolution);
    - cleanup is OWNERSHIP-SAFE: the temp is unlinked only when its current
      dev+ino still matches the identity captured at creation (a swapped-in
      entry is never deleted);
    - the replacement is an ATOMIC sibling-temp + rename.
    - **RESIDUAL LIMIT (the actual guarantee)**: the rename itself is
      pathname-based, so a directory swap in the window between the final
      pre-rename verification and the rename syscall is NOT undoable by
      post-operation detection. This mechanism therefore does NOT claim a
      zero-window TOCTOU guarantee; runtime ENABLEMENT stays gated on
      platform-specific F5-6 mutation evidence (§7 — "unsupported writes
      disabled" until that evidence is recorded). Publication ALSO validates
      the registered canonical root (refusing an already-redirected root) and
      reuses the F4 target guard (refusing a redirected final log entry).
      (`src/server/progress-log/safe-write.ts` + `projection.ts`; the
      deterministic swap-race + pre-existing-temp tests are in
      tests/unit/progress-log.test.ts + tests/unit/progress-log-coverage.test.ts
      - tests/integration/progress-log.test.ts.)
  - **Round-2 amendment (verified backend + capability gate)**: the
    round-2 review determined the staged mechanism above is NOT a verified
    equivalent — the parent directory can still change after the final
    check and before the pathname-based open/rename, and post-operation
    detection cannot undo a redirected mutation. A VERIFIED mutation backend
    requires identity-preserving directory-relative operations
    (openat-style: open once, verify the handle's device+inode, operate
    THROUGH the handle for creation, replacement AND cleanup). Node's
    `node:fs` is pathname-based (no openat/renameat/unlinkat), so a verified
    backend is UNAVAILABLE on this runtime — on every platform. Per this
    ADR's fail-closed clause and the F4 guard contract ("where it is
    unavailable the operation fails closed"), `src/server/progress-log/
mutation-backend.ts` now gates the writers: `requireMutationBackend()`
    fails BEFORE ANY filesystem traversal/mutation with a typed
    `mutation-backend-unavailable` error. The projection and the Git-exclude
    operation are therefore DISABLED on the current runtime (limitation
    recorded here and in the task record); the staged mechanism in
    safe-write.ts is retained as the backend a verified platform would
    drive, and the capability is the single source of truth for enablement
    (slice-4 platform evidence may unblock a platform only when a verified
    backend exists there). Publication additionally carries the identity
    VERIFIED AT VALIDATION TIME into the backend and re-verifies it after
    guard setup (a replacement between validation and pinning is rejected).
- **Git exclusion — a narrowly scoped service operation**: the reused
  guard REFUSES `.git` under `DEFAULT_EXCLUSIONS`
  (`path-guard.ts` protected-component refusal), so writing the local
  exclude is NOT a general path-guard operation — it is a narrowly scoped
  SERVICE OPERATION targeting the exact local exclude file.
  - **Supported layout**: a normal Git checkout whose `.git` is a
    directory inside the registered canonical root.
  - **Linked worktrees / separate Git directories** (a `.git` FILE
    pointing elsewhere, or redirected metadata): FAIL CLOSED (refused) in
    the initial implementation — recorded as a limitation; supporting
    them requires an ADR extension.
  - **Redirected or unverifiable metadata**: fail closed.
  - The operation verifies the exact exclude file (a regular file inside
    the canonical `.git` directory of the registered root, not redirected)
    before writing; tracked ignore files (`.gitignore`) are NEVER
    modified.
  - **Tests**: a normal Git checkout (the exclude entry is written; the
    tracked `.gitignore` stays intact), a linked worktree (explicit
    refusal), redirected metadata / exclude (refusal), and preservation
    of tracked ignore files.
- **Non-Git workspaces**: no exclusion applies (no VCS) — recorded as a
  limitation (the log is simply untracked); no fabricated exclusion.
- **Bookkeeping distinction**: the log (and its exclude entry) is
  service-generated bookkeeping, distinct from patch effects (F6 apply
  work) — disclosed in the header and in this ADR.

## 7. Platform gating (block unproven safe mutation)

Enablement is gated on PROOF OF SAFE MUTATION per platform (development
plan: "If required safe mutation is unproven on a platform, disable the
projection there and record the limitation"):

- **Windows F4 resolver evidence — a VERIFIED PREREQUISITE, recorded**:
  the F4 path-guard resolver tests pass on this Windows host (the whole
  F4/F5 gate history ran here). This verifies the FOUNDATION the
  projection builds on — it does NOT by itself enable the projection.
- **Projection enablement is gated on platform-specific F5-6 MUTATION
  evidence**: the historical F4 resolver tests do not exercise the F5-6
  filesystem mutation sequence (the log write/replacement + the Git
  exclude write, including the race cases of §6). A platform is enabled
  ONLY with recorded F5-6 mutation evidence for it.
- **Slice-4 procedure**: Hermes runs the F5-6 integration tests in the
  exact candidate's Windows, Ubuntu and macOS CI jobs — or locally on
  each platform — and records the SHA, command, platform, outcomes, and
  any skipped fixtures BEFORE enabling that platform.
- **At this record**: NO platform has F5-6 mutation evidence yet (slices
  2–3 produce the tests; slice 4 runs them per platform) — the projection
  is DISABLED on every platform until its evidence is recorded. Windows
  has the verified F4 resolver prerequisite; Linux/macOS additionally
  lack a recorded green matrix run at record time (the ci.yml mechanism
  exists; check-runs were pending / the API unreachable at record time).

The gating rule is part of the contract, not a TODO. Slice 4 records the
platform evidence (SHA, command, platform, outcomes, skipped fixtures) in
the task record.

## 8. Material choices

1. **JSON lines + a disclosing header** — machine-readable, concise, and
   self-disclosing as service-generated bookkeeping (the spec requires
   disclosure).
2. **Allowlist field projection** — sanitization by construction: no
   pass-through field exists, so secrets/transcripts/model text cannot
   leak.
3. **Whole-file replacement, serialized per project + atomic** (temp +
   rename) — consistent with the codebase atomic-write convention;
   replacement keeps the projection consistent after deletions (F5-5).
4. **Reuse the F4 path-guard** for resolve-time path identity/containment
   — the proven mechanism (implementation + platform-adaptive tests) —
   AND require handle-backed protection of the subsequent access (the
   guard establishes identity at resolve time; the writer must preserve
   the verified identity through temp creation and replacement, or fail
   closed); deterministic root/parent-swap race tests.
5. **Git-local exclude only** (`.git/info/exclude`) — tracked ignore files
   are never modified; non-Git: record the limitation, fabricate nothing.
6. **Platform gating** — enablement gated on platform-specific F5-6
   MUTATION evidence (slice 4 records SHA/command/platform/outcomes/skips
   per platform); the Windows F4 resolver evidence is a verified
   prerequisite, not enablement evidence; disabled where unproven.
7. **The log is never authority** — database history is authoritative;
   failures are surfaced and recoverable (slice 3).
8. **F5-5 retention events are eligible entry kinds** (`retention_event`)
   — metadata (ids/counts) only, never deleted content.

## 9. Acceptance mapping (slice 1)

- "Inspect workspace registration, path identity, exclusions, project
  persistence, emitted event contracts from F5-5, and current platform
  support" → §2 (all inspected; F4 safeguards verified in implementation
  AND tests).
- "Define the concise project-root log fields and sanitization rules" →
  §3 (location/format/fields) + §4 (sanitization).
- "Record material decisions" → §8 (this ADR).
- "Create docs/dev/f5-6-progress-log.md with acceptance mapping" → the
  task record.
- "Block any platform whose containment behavior is unproven" → §7:
  enablement gated on platform-specific F5-6 MUTATION evidence; the
  Windows F4 resolver evidence is recorded as prerequisite evidence; all
  platforms are DISABLED pending that evidence (slice 4 records it).
