# M1-0 Decision Records

The decisions required by M1-0 work item 4: provider transport selection,
clone trust policy, team lease/resource ordering and migration
compatibility. Each record names the test that would change it and stays
provisional until the owning M0 seam lands — update
[readiness.md](readiness.md) when it does.

## D1 — Provider transport selection

**Decision.** Codex via the documented app-server transport at a pinned
version; Claude Code via its documented CLI stream + permission controls at
a pinned installed version. LiteLLM remains the workflow path when both
CLIs are missing (M1-A01/A09). Provider availability states stay distinct:
missing installation, incompatible version, unverified authentication,
authentication failure, ready read-only.

**Alternatives considered.** Direct provider APIs (out of M1 scope — the
contract is installed-CLI authentication; no API keys in settings, events,
output or child environments); scraping or copying credential stores
(prohibited — M1-1c work item 1); an alternative documented programmatic
transport for Claude, to be compared only if the CLI cannot demonstrate
access or request correlation (M1-1c work item 1).

**Behavioral references (attribution only; no code copied).**
`CodexAppServer.swift` @ `91cad1c8`; `Agents.swift#L50` @ `91cad1c8`
(Apache-2.0).

**Test that would change it.** M1-1b.1 (handshake failure or unsupported
effective policy must keep the adapter unavailable with an actionable
reason) or the M1-1c work-item-1 comparison showing the CLI stream cannot
demonstrate access/request correlation — either reopens the transport
choice for that provider.

**Status.** Provisional — the F3 provider seam is merged at `27c88be`;
remaining gate is the M1-1a contract. Synthetic envelope samples are
delivered in `tests/fixtures/m1-0/cli-envelopes.json`.

## D2 — Clone trust policy

**Decision.** Clone only through host-approved Git and trusted host
authentication configuration. Reject credential-bearing remote URLs,
unapproved transports/rewrites and arbitrary Git arguments before launch.
Suppress interactive service prompts; suppress unneeded hooks/filters and
recursive submodules. Keep host credential-helper and SSH behavior within
the documented trust policy; when credentials must first be configured
outside the app, return an actionable message instead of prompting.

**Test that would change it.** M1-2.1 (disposable HTTPS and SSH remotes
clone successfully with host credentials) failing under the documented
trust policy — e.g. a supported flow proving to require interactive
authentication or helper behavior beyond the policy boundary — reopens the
policy (for example an approved helper integration) before the mode is
enabled.

**Status.** Provisional — F1/F2/F4/F6 are merged at `27c88be`; the
remaining gate is this policy decision itself (readiness.md: M1-2
implementation after D2). Fixture base (disposable `file://` remotes,
`sanitizedGitEnv`) is verified; remote-setup scripts land with M1-2.

## D3 — Team lease/resource ordering

**Decision.** One transactional take-or-wait operation with deterministic
ordering claims a scheduler slot and its resources. The team acquires the
M0 project-wide reservation before creating writers; nested reservations
cover canonical file/ancestor sets and shared verification resources. An
independent M0 writer cannot enter while the team owns the project.
Ordering is deterministic (canonical path identity, recorded predecessor
revisions) so concurrent ticks, cancellation and restart cannot duplicate
a child start.

**Test that would change it.** M1-4.3 (concurrent ticks, cancellation and
restart fixtures) demonstrating starvation, deadlock or duplicate claims
under the chosen ordering — or M1-4.2 showing an M0 writer bypassing the
reservation — reopens the ordering/lock design.

**Status.** Provisional — the F4–F6 paths are merged and verified at
`27c88be`; remaining gates are the required S1/S2/S5 portions and the
M1-5 integration checkpoint contract (no M1-1a gate — see
readiness.md). `tests/fixtures/m1-0/dependency-graphs.json` delivers
the ordering fixtures.

## D4 — Migration compatibility

**Decision.** Append-only, forward-only, immutable migration versions per
ADR 0003's F0 support contract (verified mechanics: checksums,
transactional rollback, in-transaction recheck, verified backup/restore,
cross-OS interchange). M1 schema extensions are additive; default
relationships are backfilled only when missing (M1-3). Every schema change
ships with a transactional upgrade + backup/restore test against a seeded
M0 database with representative data before dependent features ship.

**Test that would change it.** M1-3.1 / M1-A04 (seeded M0 project upgrades
with card order, run history and terminal results intact) failing — data
loss, corruption or lost run history under an additive migration — reopens
the compatibility model (downgrade support or dual-write), which would
amend ADR 0003.

**Status.** Provisional — mechanics and domain schema are merged and
verified at `27c88be` (migration chain v1–v37). Remaining gate is the
M1-3 seeded-upgrade implementation; the contract manifest is delivered
in `tests/fixtures/m1-0/seeded-upgrade-manifest.json`.

> **Refreshed 2026-12-21 against merged develop `27c88be`** (PR #31): F0–F6 are merged, so the F1/F2/F3/F4/F6 gates recorded in earlier drafts are satisfied; D1–D4 remain provisional pending their owning M1 tasks (M1-1a, M1-2, M1-4, M1-3 respectively). See [readiness.md](readiness.md) for the current readiness authority.
