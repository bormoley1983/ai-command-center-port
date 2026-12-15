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
- **Platform support** — Windows: containment PROVEN locally (the whole
  F4/F5 gate history ran on this Windows host; the path-guard suite passes
  here). Linux/macOS: the mechanism exists (ci.yml matrix runs the full
  suite incl. the adaptive path-guard tests) but NO recorded green evidence
  for the current head existed at record time (check-runs pending / API
  unreachable) — per the dispatch rule, platforms with unproven containment
  are BLOCKED (§7).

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

- **Path identity**: the write target is validated against the registered
  project root's canonical path (`identity.ts` `canonicalizePath` +
  realpath) — the log is written only inside the canonical project root.
- **Link containment**: symlink/junction redirection is prevented by the
  F4 path-guard safeguards (REUSE `createPathGuard`/`resolveToolPath` +
  realpath checks — the proven mechanism; no new containment code). A
  redirected/escaping target is REFUSED (surfaced, never a silent
  fallback).
- **Git workspaces**: the log filename is added to `.git/info/exclude`
  (Git-local exclude) — tracked ignore files (`.gitignore`) are NEVER
  modified. An exclusion-setup failure is surfaced (slice 3); the log
  remains service-generated bookkeeping either way.
- **Non-Git workspaces**: no exclusion applies (no VCS) — recorded as a
  limitation (the log is simply untracked); no fabricated exclusion.
- **Bookkeeping distinction**: the log (and its exclude entry) is
  service-generated bookkeeping, distinct from patch effects (F6 apply
  work) — disclosed in the header and in this ADR.

## 7. Platform gating (block unproven containment)

The projection is enabled ONLY on platforms where path/link containment
behavior is proven:

- **Windows — ENABLED**: containment proven locally (the path-guard suite
  passes on this host; the whole F4/F5 gate history).
- **Linux — BLOCKED at record time**: the mechanism exists (ci.yml
  `ubuntu-latest` runs the adaptive path-guard tests) but no recorded
  green evidence for the current head existed; unblocked only by recorded
  CI evidence (slice 4).
- **macOS — BLOCKED at record time**: same status (ci.yml `macos-latest`;
  no recorded evidence).

A platform is unblocked ONLY by recorded test evidence (a green CI run on
that platform's matrix, or a local run on that platform). The blocking
rule is part of the contract, not a TODO. Slice 4 records the platform
evidence in the task record.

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
4. **Reuse the F4 path-guard** for path identity/containment — the proven
   mechanism (implementation + platform-adaptive tests); no new
   containment code.
5. **Git-local exclude only** (`.git/info/exclude`) — tracked ignore files
   are never modified; non-Git: record the limitation, fabricate nothing.
6. **Platform gating** — enabled where containment is proven (Windows
   now; Linux/macOS blocked pending recorded CI evidence).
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
- "Block any platform whose containment behavior is unproven" → §7
  (Windows enabled; Linux/macOS blocked pending recorded evidence).
