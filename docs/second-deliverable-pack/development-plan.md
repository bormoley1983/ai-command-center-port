# M1 development and validation plan

## Preparation while M0 is in progress

Draft provider contract fixtures, collect sanitized upstream scenarios, inventory board workflows, and prepare disposable Git repositories for HTTPS/SSH and conflict tests. Document how to run each provider probe and what evidence to retain. These tasks can proceed without altering the F0 branch or committing M1 behavior to M0.

Reuse the implemented F0 shell, database wrapper, migration runner and test harness. Validate each merged domain seam before building against it. A1 depends on F1/F3 and verified F4/F6 process and event ownership. A2 depends on F1/F2 and the F4/F6 recoverable operation contracts. A3 depends on F1/F2 and uses F3–F5 run projections as they settle. A4/A5 depend on the verified F4–F6 workspace, access, review and apply paths. Implement the portions of S1/S2/S5 needed for the advertised M1b modes before enabling them. M1 release depends on full M0 acceptance. If a prerequisite lands late or changes, update the fixture and dependency map before wiring dependent behavior. [M0 plan](../first-deliverable-pack/development-plan.md)

The [implementation task specifications](tasks/README.md) define detailed contracts, dependencies, acceptance cases and handoffs for each work item.

## Work sequence

| Patch | Work | Exit evidence |
| --- | --- | --- |
| M1-0 · Contracts and fixtures | Inventory merged M0 seams. Compare provider choices, host Git behavior and upstream fixtures. Define additive migrations and versioned event/approval mappings. | A record of missing M0 prerequisites, supported target modes to test, and synthetic fixtures with provenance. |
| M1-1 · A1 Codex and Claude | Land shared provider status and adapters in independently reviewable patches. Ship only verified read-only roles in M1a. Record unmet provider-specific write gates for later work. | Fixture and installed-auth smoke results, capability matrix per OS, cancellation and retry tests, and an unchanged LiteLLM path when both CLIs are missing. |
| M1-2 · A2 Clone | Implement remote and destination validation, reservation, staging, progress, registration and reconciliation. | HTTPS and SSH coverage using disposable remotes, plus denial, invalid config, concurrent destination selection, interrupted process and interrupted publication cases. |
| M1-3 · A3 Board | Add areas, card ordering, status and pending decisions. Migrate old projects and support event cursor reconnect. | Existing projects and histories survive migration and restart. Keyboard placement and the narrow viewport work. Card movement leaves run and approval state intact. |
| M1-4 · A4 Team execution | Implement plan graph, child/event identity, reservations, workspace isolation and cancellation. Start with read-only scheduling, then enable writes only for the verified Windows/OS capability set. | Deterministic scheduler and real OS fixtures show two disjoint writers, blocked overlap, exclusion of competing M0 writers, bounded concurrency, non-escalation, and recovery with no duplicate child launch. |
| M1-5 · A5 Combined review and apply | Integrate in dependency order, expose conflicts, version resolution proposals, verify the combined revision and reuse the M0 acceptance and apply flow. | End-to-end happy path and conflicting path, including stale acceptance, exact applied bytes and partial rollback recovery. |
| M1-6 · Release evidence | Run M0 regression and M1 smoke flows. Document adapters, dependencies, tested capability matrix, unsupported modes and recovery. | M1a evidence for M1-1–3. M1b adds M1-4–5, with a real Windows two-worker demo and independent review of the release candidate. |

## Acceptance cases

| ID | Scenario and expected result |
| --- | --- |
| M1-A01 | Codex absent, Claude unauthenticated or either protocol incompatible. Each status is actionable, and LiteLLM remains usable. |
| M1-A02 | Stream a partial/malformed event, deliver a duplicate approval request, then terminate a CLI mid-turn. Persist evidence once, reject stale decisions and pause on uncertain effects. Verify that a local-only policy cannot select an external CLI. |
| M1-A03 | Clone over approved HTTPS and SSH with host credentials. Reject credential-bearing remote URLs, disallowed transport and destination collisions. Show cancellation and recover an interrupted publish without damaging an existing path. |
| M1-A04 | Open an M0 database, add areas, move and reorder a card during a run. Preserve history, in-flight decisions, lifecycle and cursor sequencing after restart. |
| M1-A05 | Start two disjoint writes using the M0 tools and queue an overlapping or resource-blocked assignment. A separate M0 writer cannot enter while the team owns the project. Reject a cyclic plan, enforce the active-worker bound, and start a dependent child only against its recorded predecessor revision. |
| M1-A06 | Restart with active, queued and uncertain children. Reconcile reservations and workspaces once. Prove the affected capability pauses if ownership cannot be established. |
| M1-A07 | Assemble child proposals that pass individually but conflict or fail verification together. Display the integrated failure and require a fresh review and acceptance after resolution. Preserve the original files until acceptance. |
| M1-A08 | Apply a reviewed combined proposal with exact digest and contents. Recover from a changed original or mid-apply fault, and ensure child metrics and progress stay attributable across retries. |
| M1-A09 | Run the existing M0 single-worker LiteLLM workflow with both CLI adapters disabled. Preserve local-only routing, audit events, recovery, proposal rejection and retention. |

## Release and handoff

Use red/green tests and at least 90% lines and branches globally and per first-party module under [project guidance](../../AGENTS.md). Publish Windows/Linux/macOS automated results with deterministic provider fixtures, plus Windows real-provider smoke results for each advertised mode. Use LiteLLM with M0's verified tool path for the required M1b write demo. Label capability as unavailable wherever the platform evidence is incomplete. Verify the two-worker write and combined acceptance flow on Windows with a supported configuration. Record actual coverage, upstream/license attribution, test commands, known limitations and independent review in the release handoff.

Start implementation with M1-0 once the relevant M0 interfaces are available. The planning PR can be reviewed while M0 continues. Reconfirm baseline compatibility before implementing a patch whose dependency has changed.
