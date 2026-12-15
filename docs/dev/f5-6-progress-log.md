# F5-6 project progress log — task record

Milestone: F5-6 (project progress log). Branch:
`feat/f5-0-baseline-contracts` (PR #19, worktree
`D:\DEV\ai-command-center-port\workflows\f5`). Reviewer: Codex (`hc t20`,
F5 mailbox). Contract: ADR 0011
(`docs/decisions/0011-f5-6-progress-log-contract.md`). Sources: the F5-6
queue, the F5 development plan (F5-6 section), `docs/specification.md`,
and the F5-5 acceptance record (`docs/dev/f5-5-acceptance.md`).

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
2. **Implement safe serialized projection** — PENDING.
3. **Integrate projection lifecycle and failure recovery** — PENDING.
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

## Acceptance mapping (F5-6 queue slices → deliverables)

| Queue slice | Requirement                                                                                                                                                                                  | Deliverable                    | Status              |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ | ------------------- |
| 1           | Verify prerequisites; define log fields + sanitization; record material decisions; acceptance mapping; block unproven platforms                                                              | ADR 0011 + this record         | DONE (under review) |
| 2           | Safe serialized projection (Git/non-Git, concurrency, path/link swaps, protected paths, failed writes, exclusion setup; red-first)                                                           | slice-2 implementation + tests | PENDING             |
| 3           | Lifecycle integration + failure recovery (serialization across updates, restart, path changes, exclusion failures; redaction; tracked files intact)                                          | slice-3 implementation + tests | PENDING             |
| 4           | Acceptance + platform evidence + independent review (all criteria mapped; unit/integration/e2e/coverage/typecheck/lint/format/build; Windows/Linux/macOS where supported; exact-HEAD review) | slice-4 evidence + review      | PENDING             |

## Platform evidence status (updated by slice 4)

Enablement is gated on platform-specific F5-6 MUTATION evidence (ADR 0011
§7) — the historical F4 resolver tests do not exercise the F5-6 mutation
sequence (log write/replacement + Git exclude, incl. race cases).

- **Windows**: F4 resolver prerequisite VERIFIED locally (path-guard suite
  passes on this host; F4/F5 gate history). F5-6 mutation evidence: PENDING
  (slice 4) — projection DISABLED until recorded.
- **Linux**: F4 resolver prerequisite NOT locally verified (ci.yml
  `ubuntu-latest` matrix exists; adaptive path-guard tests run there; no
  recorded green run for the current head at record time). F5-6 mutation
  evidence: PENDING (slice 4) — projection DISABLED.
- **macOS**: same status as Linux (ci.yml `macos-latest`) — DISABLED
  pending slice-4 evidence.

## Resume point

Slice 1 (prerequisites + log contract) is committed and under exact-HEAD
review (ADR 0011 + this record). Next: slice 2 (implement the safe
serialized projection) once slice 1 is approved — TDD red-first per the
queue, against the ADR 0011 contract. No production code exists yet for
the log; the contract is the slice-2/3 specification.
