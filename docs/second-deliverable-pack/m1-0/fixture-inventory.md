# M1-0 Fixture Inventory

The synthetic fixture inventory required by M1-0 work item 3: what fixtures
the M1 tasks need, their provenance, and how each stays reproducible
without model subscriptions, real project data or host credentials
(M1-0.2). Fixture code lands in the owning implementation PR
([task README](../tasks/README.md) handoff rule); this inventory is the
specification those PRs build against.

## Shared rules

- **Reproducible:** no model subscriptions, no real project data, no host
  credentials. Disposable Git remotes only — never a developer's remotes,
  credential helpers or SSH keys.
- **Deterministic:** content via the F0 harness `syntheticContent(seed)`
  pattern (verified at `27c88be`); stable seeds; no wall-clock or
  network-dependent fixtures in CI.
- **Provenance:** cases adapted from upstream cite the revision
  (`91cad1c8f82579df35cc81f33a08ed49f6217dbd`, Apache-2.0) and the
  modifications (sanitization, normalization). Behavioral adaptation only —
  no upstream code copied ([source-reuse policy](../../source-analysis/source-reuse.md)).
- **Sanitized environment:** Git fixtures run under `sanitizedGitEnv()`
  (verified containment: conflicting inherited `GIT_*` variables cannot
  escape the sandbox — `tests/integration/fixture-harness.test.ts`).

## 1. CLI event fixtures (M1-1a/b/c)

Static, sanitized event samples — no CLI installation, authentication or
subscription required. Installed-auth smokes are manual evidence
(M1-1b.3 / M1-1c.3), never CI.

**Delivered in this slice:** `tests/fixtures/m1-0/cli-envelopes.json` —
synthetic, hand-authored envelope samples for both providers (handshake,
approval/permission, duplicate, unknown-field, terminal, delta), with
no real CLI output and no credentials. The normalization contract suite
itself lands with M1-1a; this file pins the sample classes.

### Codex app-server samples

- Provenance: documented app-server transport
  (developers.openai.com/codex/app-server) at a pinned version; behavioral
  reference only: `CodexAppServer.swift` @ `91cad1c8`.
- Sample classes: handshake/version result; thread/turn lifecycle; streamed
  messages; approval requests carrying native correlation; terminal
  notification; process exit; disagreement between the two (interrupted/
  failed pending reconciliation); malformed/truncated frames; duplicate
  request IDs; interleaved responses and notifications; unknown fields.
- Expected normalized events: one host record per native identity scoped to
  invocation + session; host event sequence stored separately (M1-1a
  contract).
- Unknown-field behavior: ignore-and-count (host schema is authoritative);
  the count is diagnostic output, kept separate from domain events.

### Claude Code stream samples

- Provenance: documented CLI stream + permission controls
  (code.claude.com/docs/en/headless) at a pinned installed version;
  behavioral reference only: `Agents.swift#L50` @ `91cad1c8`.
- Sample classes: initialization; message deltas including split messages
  (buffering test); tool requests + observed results; usage records;
  terminal status; duplicate permission requests; disagreeing terminal
  signals; machine output vs diagnostics separation; unknown fields.
- Session identity preserved for reconciliation; equivalent deliveries
  deduplicated.

### Shared

- Both providers: the same normalized-record contract suite (M1-1a
  handoff: "one reusable contract suite and a fake process/provider
  surface for both adapters"); LiteLLM path unchanged when both CLIs are
  missing (M1-A01/A09).

## 2. Git transport/destination fixtures (M1-2)

- **Disposable remotes:** bare repositories created inside the F0 sandbox
  (`createSandbox`) and cloned over `file://` — the default, credential-
  free transport. Optional rehearsals (manual evidence, environment-
  dependent): a local HTTP git daemon for auth-flow shape, and local sshd
  with an ephemeral generated test key for SSH shape. Never the host's
  remotes, credential helpers or SSH agent (`sanitizedGitEnv` excludes
  `SSH_AUTH_SOCK`, `GIT_ASKPASS`, tokens and proxies — verified).
- **Destination classes:** vacant; reserved (active reservation); colliding
  (overlapping roots); duplicate alias; non-writable parent.
- **Interruption classes:** during clone; around publish/registration;
  after publication before registration (registration-only resume when
  ownership + published identity match; otherwise documented pause).
- **Rejection-before-launch classes:** credential-bearing remote URLs;
  unapproved transports/rewrites; arbitrary Git arguments; reserved or
  overlapping destinations.
- Buildable now: the sandbox + Git fixture base exists and is verified
  (`createGitProject`, `sanitizedGitEnv`, `gitStatus`, `gitAvailable`).
  Remote-setup scripts land with M1-2 (gated by readiness.md D2;
  the fixture base itself is not).

## 3. M0 project upgrade fixtures (M1-3)

- **Current (verified at `27c88be`):** the F0 app-metadata database —
  baseline migration (`schema_migrations` + `app_meta`), immutable
  forward-only versions, checksums, transactional rollback,
  `ChecksumMismatchError` on conflicting rechecks, verified backup/restore
  (stage + read-only validation pre-touch, rollback), measured recovery
  drill, cross-OS interchange (CI `backup-*` jobs).
- **For M1-3 (F1/F2 merged; buildable now):** two distinct paths.
  (A) Empty chain check: migrate a fresh database v1 → v37 (the
  append-only chain) and confirm checksums/no-op re-runs.
  (B) Populated upgrade: migrate to v6 first — projects (v3), cards
  (v4) and runs (v6) must already exist before any seeding — seed
  representative domain data (projects, cards, run history, terminal
  outcomes plus a separate paused, resumable-state sample) with
  deterministic seeds, then upgrade transactionally v6 → v37 and
  assert card order, run history and terminal results survive, plus
  backup/restore of the upgraded database (M1-3 contract; M1-A04).
- The mechanics harness (apply → backup → restore → checksum + content
  equality) is reusable now; the domain seed builder lands with M1-3.
  **Delivered in this slice:** `tests/fixtures/m1-0/seeded-upgrade-manifest.json`
  — pins the upgrade contract: baseline migration 1 → latest migration 37
  (append-only chain present at `27c88be`), seed 42, and the preservation
  assertions (card order, run history, terminal outcomes, backup/restore
  of the upgraded database, checksum recheck).

## 4. Dependency graph fixtures (M1-4)

- Small JSON plan graphs consumed by the deterministic scheduler fake
  (M1-4: "test M1-4 against a deterministic fake while M1-5 implements
  real composition"):
  - valid: chain; diamond (two dependencies → one child); disjoint pairs;
    multi-dependency binding to a recorded checkpoint revision;
    **Delivered in this slice:** `tests/fixtures/m1-0/dependency-graphs.json`
    (7 cases: chain, diamond, disjoint-pairs, cycle, duplicate-task-id,
    missing-dependency, out-of-scope-authority — each with expected
    start order / rejection codes).
  - invalid: cycles; duplicate task IDs; missing task IDs; invalid scope;
    unsupported modes; authority outside the granted scope/route.
- Each graph names the expected scheduler outcome (start order, wait
  reason, rejection reason) as fixture data.

## 5. Merge-outcome fixtures (M1-5)

- Per-file `base` / `current` / `candidate` triples: clean merge;
  conflicting both-sides change; candidate-only; externally modified
  original (stale-base flow); digest fixtures matching the M0 proposal
  contract's digest computation.
  **Delivered in this slice:** `tests/fixtures/m1-0/merge-outcomes.json`
  (4 cases with canonical SHA-256 recomputation asserted by
  `tests/integration/m1-0-fixture-inventory.test.ts`).
- Immutability samples: stored inputs (proposals, checkpoints, preimages)
  observed unchanged after downstream steps; processed-candidate records
  so restart/duplicate delivery yields the same checkpoint.

## Buildable now vs gated

| Fixture set                   | Buildable now                                                                      | Gated by                                                                               |
| ----------------------------- | ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| CLI event samples (1)         | yes — static JSON, no prerequisites for authoring; contract suite lands with M1-1a | M1-1a for the normalization contract; installed-auth smokes are manual                 |
| Git base + remote classes (2) | base yes (F0 harness verified); remote-setup scripts land with M1-2                | M1-2 workflow gated by F1/F2/F4/F6; SSH/HTTP rehearsals environment-dependent (manual) |
| M0 upgrade mechanics (3)      | mechanics yes (verified); domain seed builder with F1/F2                           | F1/F2 domain schema                                                                    |
| Dependency graphs (4)         | yes — pure fixture data                                                            | consumed by M1-4 scheduler fake (gated)                                                |
| Merge outcomes (5)            | yes — pure fixture data + digests                                                  | consumed by M1-5 (gated)                                                               |

Per the task handoffs, M1-1 and M1-2 fixture preparation may proceed
before the process gates are ready; fixture code lands on the F0
implementation-branch harness (or after PR #7 merges) and is cited from
the owning implementation PR.

> **Refreshed 2026-12-21 against merged develop `27c88be`** (PR #31): F0–F6 are merged; fixture files §1/§3/§4/§5 delivered in `tests/fixtures/m1-0/` and validated by `tests/integration/m1-0-fixture-inventory.test.ts` (5 tests). Git remote-setup scripts (§2) land with M1-2. See [readiness.md](readiness.md) for the current readiness authority.
