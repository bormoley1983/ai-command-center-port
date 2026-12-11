# M1 detailed delivery plan

## Purpose and current baseline

This plan turns the existing [M1 development plan](development-plan.md), [technical specification](technical-specification.md), [task specifications](tasks/README.md), and backlog A1–A5 into independently reviewable increments. It adds sequencing and verification; it does not change accepted product scope or establish implementation or release completion. Where a contract is incomplete or a material design decision is needed, update the relevant specification and ADR before implementation. Proposed choices are labeled and remain subject to their evidence gates.

Reviewed baseline: `origin/develop` at `16cd236`, including F0–F4 and the F5/F6 plans. F5 and F6 remain planned, and merging F4 does not establish M0 acceptance. The existing [M1-0 records](m1-0/readiness.md) describe an earlier baseline; their evidence and provisional decisions must be revalidated against merged code, tests and final F5/F6 contracts. An available API is not proof of a safe, supported operation. In particular, audit F4's review provenance and F5's planned verified-review gate before any M1 flow can accept a proposal. Record exact commits and observed evidence rather than assuming completion from this plan.

## Scope, checkpoints and gates

- **M1a:** optional verified read-only Codex and Claude roles, HTTPS/SSH clone onboarding, and a multi-area board. Existing LiteLLM workflows remain available if either or both CLIs are missing. External provider choice is explicit and local-only routing remains enforced.
- **M1b:** up to two scoped LiteLLM workers, dependency-aware scheduling, combined verification/review and human acceptance. Read-only collaboration may be the only supported mode on an OS without proven write capabilities. The release gate still requires a real two-worker Windows write and integration path using M0 tools.
- **Outside this scope:** CLI-backed writes without separate proof, LAN access, public installers, automatic push, broader cloud assistance and later roadmap items. No milestone is complete by virtue of a disabled required Windows demonstration. Pull in only the S1/S2/S5 safeguards required by advertised modes, and track remaining M2 scope in the backlog.
- M1a and M1b release each require full M0 acceptance. Preparation and individually safe implementation can start as prerequisites land. Reconfirm M0 interfaces before each dependent PR, update M1-0 and fixtures, and avoid enabling behavior based on fake ports or unverified platform capability.

## Dependency and integration order

| Step          | Prerequisites to enable the feature                                         | Increment and handoff                                                                                 |
| ------------- | --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| M1-0          | No runtime prerequisite for inventory; final evidence requires merged seams | Refresh contracts, fixture provenance and readiness; supply named versions/tests to every consumer.   |
| M1-1a         | F1/F3 and proven F4/F6 process, policy and event contracts                  | Shared provider lifecycle and read-only enforcement; reusable contract suite for both adapters.       |
| M1-1b / M1-1c | M1-1a; installed version and OS-specific access proof                       | Separate Codex and Claude adapters. Each can be reviewed independently; neither depends on the other. |
| M1-2          | F1/F2, verified F4 process/workspace and F6 recoverable operations          | Clone validation, staged publish and project registration.                                            |
| M1-3          | F1/F2 for storage; F3–F5 for live status                                    | Additive multi-area board, migration and observable in-flight decisions.                              |
| M1-4          | F4–F6 and needed S1/S2/S5 safeguards; shared checkpoint contract            | Read-only scheduler first, then verified two-writer mode.                                             |
| M1-5          | M1-4 checkpoint/leases and verified F5/F6 review/apply                      | Compose, review and apply an immutable aggregate proposal.                                            |
| M1-6          | M0 acceptance and applicable M1 steps                                       | Separate M1a and M1b evidence and release decisions.                                                  |

M1-3 storage, CLI fixture research and clone fixtures may proceed on their own proven prerequisites. M1-4 and M1-5 first agree the shared checkpoint contract; M1-4 tests against a fake, then integrates the real M1-5 implementation before dependent workers are enabled. No dependency graph implies authorization for parallel agents: agree file ownership, serialize shared migrations and configuration, and coordinate branches according to [project guidance](../../AGENTS.md).

## M1-0 — Contracts and fixtures

**Task contract:** [M1-0](tasks/m1-0-contracts.md). Deliver an auditable inventory before wiring consumers.

1. **Baseline and seam audit:** pin merged SHAs, map each consumer to actual types, routes, records, events, security checks and verifying tests. Mark each seam verified, changed, pending or unproven; distinguish a merged implementation from acceptance. Audit migration/restore, provider routing, invocation/review provenance, reservation, managed process and apply/reconciliation. Update the existing seam and readiness maps rather than inventing a second authoritative status.
2. **Fixture and decision refresh:** pin sanitized CLI protocol samples and expected normalization, synthetic M0 upgrade databases, disposable credential-free Git remotes, scheduler graphs and merge/recovery fixtures. Record version, origin, license and modifications. Reassess provisional transport, Git trust, reservation and migration decisions against current tests and note what would reopen them.
3. **Contract handoff:** document additive migrations, event versions, idempotency, safe restart and compatibility/restore decisions with affected consumers. Capture missing F5/F6 seams and disabled behavior. Acceptance: M1-0.1–0.3, including reproducible fixtures without subscriptions or real credentials. Publish the exact evidence and gaps in the owning PRs.

## M1-1a — Shared provider contract

**Task contract:** [M1-1a](tasks/m1-1a-provider-contract.md); depends on verified M0 process and routing seams.

1. **Status and policy:** implement trusted executable resolution and capability identity (provider, binary/version, OS, profile); separate absent, incompatible, unverified auth, failed auth and ready states. Gate external selection and disclosure before launch; local-only policy fails closed. Verify LiteLLM remains functional with no adapters.
2. **Lifecycle and normalized events:** create bounded, redacted streaming and durable invocation/session/request identity. Persist intent and approvals before side effects; normalize duplicate, partial and unknown events and terminal evidence without mistaking an exit code for success. Contract tests use a fake process, with stale/duplicate requests and malformed frames.
3. **Enforcement and recovery:** enforce allowed reads, denied write/shell and configuration/tool restrictions at an effective capability boundary, not a prompt. Add cancellation, uncertain-child reconciliation and safe retry with M0 ownership; invalidate evidence when version/profile/policy changes. Unproven profiles remain disabled. Acceptance: M1-1a.1–.4 and M1-A01/A02/A09; record exact enabled modes.

## M1-1b — Codex adapter

**Task contract:** [M1-1b](tasks/m1-1b-codex.md); independent of Claude after M1-1a.

1. **Transport spike:** pin and record an installed app-server version, handshake, authentication and documented effective restrictions. Reverify current vendor protocol at implementation time. If read-only enforcement or correlation is unproven, leave the mode unavailable and document the failing gate.
2. **Adapter and fixtures:** map threads, turns, interleaved notifications, request identities and terminal state into M1-1a; retain bounded sanitized diagnostic evidence. Run the common contract suite against split/malformed frames, duplicate requests, conflicting final status and process exit.
3. **OS proof and enablement:** verify cancellation, restart and denial of shell, writes, scope expansion and unwanted configuration; conduct installed-auth Windows smoke for the supported read-only role and corresponding tests on every advertised OS. Acceptance: M1-1b.1–.3; publish the version/capability matrix and unsupported cases. Do not enable CLI writing.

## M1-1c — Claude adapter

**Task contract:** [M1-1c](tasks/m1-1c-claude.md); independent of Codex after M1-1a.

1. **Transport spike:** pin the installed CLI stream and permission surface, auth and effective restrictions. Compare a documented programmatic alternative if the CLI fails required correlation/enforcement; record the decision and current vendor evidence. No credential-store scraping.
2. **Adapter and fixtures:** map initialization, split deltas, permission/tool requests, results, usage and terminal status; separate raw diagnostics and bound/redact data. Exercise the common contract suite, duplicate approvals, unknown frames and inconsistent completion.
3. **OS proof and enablement:** test cancellation, restart, denied writes/shell and unexpected plugins/tools; run installed-auth Windows read-only smoke and equivalent advertised OS cases. Acceptance: M1-1c.1–.3. Keep this provider's status independent of Codex and preserve LiteLLM.

## M1-2 — Clone onboarding

**Task contract:** [M1-2](tasks/m1-2-clone.md); production enablement requires F6's verified recoverable process and publish contracts.

1. **Validation and trust:** specify HTTPS/SSH URL, branch, trusted Git, helper/SSH configuration and environment policy; reject credential-bearing URLs, unsafe transports/rewrites, arbitrary arguments, overlapping destinations and interactive prompts. Add authenticated, CSRF-protected, revision-aware/idempotent requests and redacted error contracts.
2. **Owned staging and publication:** persist request/reservation and process intent, clone to positively identified private same-volume staging, verify repository/branch, then publish with a proven no-replacement primitive and register via F2. Show bounded progress. A concurrent destination creation must be preserved.
3. **Recovery and UI:** cancel through verified process ownership; clean up only proven-owned staging. Reconcile crashes before/after publication and registration without duplicate clone, pause on uncertainty, and keep reservation until safe disposition. Test synthetic HTTPS and SSH remotes, credential/config leakage, failures and browser flows. Acceptance: M1-2.1–.4 and M1-A03; document supported host-auth behavior and OS evidence.

## M1-3 — Multi-area board

**Task contract:** [M1-3](tasks/m1-3-board.md). Storage can begin with F1/F2; live projections depend on F3–F5.

1. **Migration and storage:** use an additive transactional migration from a seeded representative M0 database; preserve IDs, default area, card order, histories and outcomes. Test backup/restore and restart. Define stable ordering and project ownership.
2. **Mutations and events:** add area/card ordering and filtering with scoped authorization, expected revisions, idempotency and validated same-project neighbors. Keep placement independent of run state. Test stale/concurrent moves, duplicate delivery, cross-project IDs and cursor expiry/resync.
3. **Accessible board:** render authoritative status, pending decisions and counts, with stale-response protection when switching project/card. Support keyboard movement, focus and narrow viewport. Acceptance: M1-3.1–.4 and M1-A04; prove a move during an active approval preserves run and decision identity.

## M1-4 — Team execution

**Task contract:** [M1-4](tasks/m1-4-team-execution.md). Coordinate shared checkpoint types with M1-5 and pull in required S1/S2/S5 portions before enabling writes.

1. **Plan and checkpoint contract:** version graph, assignments, paths, shared verification resources, route/policy and approval digest. Reject cycles, missing IDs, scope escalation and unsupported capability before start. Define immutable checkpoint inputs/outputs and deterministic fake; an approved dependency consumes the recorded checkpoint, not just a finished child.
2. **Durable read-only scheduler:** add team/child generations and states, durable launch claims, transactional resource/slot acquisition, deterministic ordering and idempotent event handling. Recheck policy at launch and recovery; cancellation prevents new starts. Test concurrent ticks, retries, stale decisions and unknown ownership with no duplicate launch.
3. **Verified bounded writers:** acquire the M0 project reservation, then nested canonical path/ancestor and shared-resource reservations; allow at most two disjoint writers on proven OS/tool paths, queue overlaps and exclude independent M0 writers. Use private workspaces; preserve non-escalation and hold uncertain resources. Integrate real M1-5 checkpoints before dependent launches. Acceptance: M1-4.1–.4 and M1-A05/A06, with scheduler traces, real OS and crash fixtures. No provider write mode is implied.

## M1-5 — Combined review and apply

**Task contract:** [M1-5](tasks/m1-5-team-integration.md); depends on M1-4 and F5/F6 verified seams.

1. **Deterministic composition:** consume immutable candidates and base/checkpoints; order by dependency with stable tie-breaking, persist processed identities, and return immutable checkpoint or blocked reason. Test duplicate delivery, same inputs and mid-integration restart; keep originals untouched.
2. **Conflicts and aggregate proposal:** preserve base/current/candidate versions and affected children. Require a separately versioned scoped resolution, re-evaluate descendants on changed bases, and create a new aggregate digest whenever base or bytes change. Run combined checks even if children passed; retain individual evidence.
3. **Reviewed acceptance and recovery:** invoke F5's separate read-only review on the actual aggregate, bind user acceptance to its digest, and route application through F6's journal and guarded rollback. Test rejection, stale acceptance, changed originals, partial failures and exact bytes; preserve attribution and avoid double-counting overlapping time. Acceptance: M1-5.1–.4 and M1-A07/A08. Handoff includes conflict matrix and Windows two-worker demonstration.

## M1-6 — Release evidence

**Task contract:** [M1-6](tasks/m1-6-release-evidence.md). This is a release evidence deliverable, not a substitute for missing implementation or reviews.

1. **Common baseline:** verify complete M0 acceptance and candidate revision; clean install, lint, typecheck, build, unit/integration/browser tests, recovery/restore and actual global/per-module coverage on supported OSes. Run M0 regression with both CLIs disabled (M1-A09). Publish versions, lockfile, sanitized fixture provenance and disabled/unproven capabilities.
2. **M1a decision:** map M1-A01–A04 to candidate-pinned automation and Windows installed-auth read-only smokes for each advertised CLI, HTTPS/SSH clone and board upgrade. Confirm all required M1a steps and independent reviews; explicitly identify unavailable modes and any unmet release requirement.
3. **M1b decision:** map M1-A05–A08 and demonstrate on Windows two LiteLLM workers, dependency and overlap behavior, combined checks and review, exact-byte human acceptance, plus conflict or interrupted-operation recovery. Record OS capability limits, source attribution, runbook/restore steps and final independent review. Go/no-go for each checkpoint is separate; keep outstanding evidence open.

## Shared delivery and verification rules

For every behavior change, derive meaningful tests from the task acceptance cases, demonstrate the expected red failure, then implement and keep tests green. Include normal, boundary, security, concurrency, cancellation, restart and regression paths. Measure at least 90% lines and branches globally and per first-party production module/package, including browser instrumentation; publish actual numbers and per-platform evidence. Coverage is not proof of OS-level enforcement. Adapt source scenarios with pinned revision, attribution, applicable notices and sanitized fixtures.

Each patch starts from current `origin/develop`, includes only its task changes and leaves existing workflows usable, with unproven modes disabled. Commit, push and open a PR to `develop` recording acceptance IDs, commands, test/coverage results, migration and recovery impact, capability limits and independent-review status. Arrange independent review after checks; resolve findings and have fixes verified. If no independent reviewer is available, mark the deliverable **awaiting review**. Update backlog, seam matrix and dependent plans whenever scope or prerequisite evidence changes.
