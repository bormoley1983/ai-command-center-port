# Source comparison and port decisions

Reviewed against source commit [`91cad1c8f82579df35cc81f33a08ed49f6217dbd`](https://github.com/bormoley1983/ai-command-center/tree/91cad1c8f82579df35cc81f33a08ed49f6217dbd). The local source checkout at `378fd7d` has no changes under `Sources/` relative to that commit. This is a targeted source review, not a complete audit or runtime verification. The [port specification](specification.md) is authoritative for the new implementation; the [reference snapshot](reference/README.md) is historical analysis. Source links below are pinned. "MVP" means a port requirement, not implemented behavior.

The [first deliverable review](first-deliverable-pack/review.md) rechecked the pinned source against merged PR #3. Follow the [technical specification](first-deliverable-pack/technical-specification.md) for how these findings are applied in M0, including immutable proposal acceptance and guarded recovery.

## Adopt in the MVP

### 1. Plan and reserve writes, including shared verification resources

**Source:** [`WritePlan.swift`](https://github.com/bormoley1983/ai-command-center/blob/91cad1c8f82579df35cc81f33a08ed49f6217dbd/Sources/WritePlan.swift#L4) defines file operations, dependencies, check files, shared resources and checks. [`Runs.swift`](https://github.com/bormoley1983/ai-command-center/blob/91cad1c8f82579df35cc81f33a08ed49f6217dbd/Sources/Runs.swift#L913) queues conflicting writers and accounts for dependencies. Declared checks are separate from evidence that they actually ran.

**Decision:** retain Git worktrees and staged copies, and add a structured, read-only planning step before planned writes. It declares file paths, operations, dependencies and verification needs. Validate the plan, reserve overlapping canonical paths and named shared resources, and queue or replan conflicting work. Revalidate before applying. Treat undeclared writes, dynamic dependencies and verification resource contention as explicit replan/approval conditions. Worktrees reduce workspace collisions but do not remove the need to coordinate shared build artifacts, ports, services or final integration. Initial slice can use a single worker and a conservative project-wide reservation; finer-grained concurrency is required before enabling parallel writes.

**Verify:** simultaneous overlapping and disjoint plans, ancestor paths, shared resources, dependency failure/cycles, stale plans and declared versus executed checks.

### 2. Strengthen staged merge and path validation

**Source:** [`StageFiles`](https://github.com/bormoley1983/ai-command-center/blob/91cad1c8f82579df35cc81f33a08ed49f6217dbd/Sources/WritePlan.swift#L70) validates canonical paths, protected directories and file types. [`StagedEdits`](https://github.com/bormoley1983/ai-command-center/blob/91cad1c8f82579df35cc81f33a08ed49f6217dbd/Sources/StagedEdits.swift#L5) tracks base/current/proposal, precomputes updates and attempts rollback on application failure; unresolved conflicts are surfaced.

**Decision:** apply the same principles to both non-Git staging and worktree integration: validate paths and links, preserve base identity, detect concurrent changes, present conflicts, and never claim a multi-file operation is atomic if rollback can fail. Record partial application and require manual recovery if rollback is incomplete. Preserve the owner's decision that an agent may attempt conflict resolution followed by user review. This is a correctness layer, not a sandbox. Adapt rules to platform-specific filesystem semantics rather than assuming macOS case folding applies everywhere.

**Verify:** traversal, symlink and hard-link swaps, case-sensitive and case-insensitive paths, create/delete/move, binary and mode conflicts, concurrent mutation and injected partial failure.

### 3. Separate file access, approvals and containment

**Source:** [`AgentApprovals.swift`](https://github.com/bormoley1983/ai-command-center/blob/91cad1c8f82579df35cc81f33a08ed49f6217dbd/Sources/AgentApprovals.swift#L3) has file-access and approval enums; `AgentRunAccess` derives sandbox and planned-file behavior. [`Runs.swift`](https://github.com/bormoley1983/ai-command-center/blob/91cad1c8f82579df35cc81f33a08ed49f6217dbd/Sources/Runs.swift#L150) combines continuation policies conservatively. `automatic` is provider-mediated auto-review, not a universal guarantee that every action is approved or safe.

**Decision:** model file scope (read-only, workspace, planned files, unrestricted), approval behavior (request, deny, automatic where supported) and actual OS containment as distinct controls. Show the effective combination. Default to read-only for review. Across handoff, retry, child delegation or recovery, effective permissions may narrow but cannot widen beyond the user's approved authority. Explicitly approved unrestricted mode remains available per owner decision; it cannot be mistaken for isolation. Automatic approval is capability-dependent and must not bypass hard policy, Git push settings or the approved scope.

**Verify:** policy intersection across every transition, unsupported provider approval modes, denied actions, task/project overrides and UI labels.

### 4. Independent review with evidence and explicit waiting states

**Source:** [`Prompts.swift`](https://github.com/bormoley1983/ai-command-center/blob/91cad1c8f82579df35cc81f33a08ed49f6217dbd/Sources/Prompts.swift#L48) supports single, quota-based automatic, parallel, sequence, peer-review and bounded rounds. Its review prompt calls for read-only inspection, concrete findings and checks performed. The source downgrades some writing modes to single: it is not evidence that arbitrary concurrent write teams already work. [`Workspace.swift`](https://github.com/bormoley1983/ai-command-center/blob/91cad1c8f82579df35cc81f33a08ed49f6217dbd/Sources/Workspace.swift#L268) preserves waiting questions and interrupted drafts.

**Decision:** the required first review is performed by a separate agent invocation, with read-only effective access by default and a distinct review record. Include findings, evidence, checks actually performed, limitations and unresolved issues; do not fabricate verification. Surface blocked questions and approvals as durable waiting states rather than treating them as completion. Agents can request changes; only the user accepts the final result. Provide bounded review cycles. The owner's parallel isolated worktrees are a port extension, not source parity.

**Verify:** reviewer cannot mutate under read-only policy; question/approval survives restart; review findings and missing verification appear in the UI; cycles terminate at limit.

### 5. Startup gate, process ownership and recovery reconciliation

**Source:** [`RunProcess.swift`](https://github.com/bormoley1983/ai-command-center/blob/91cad1c8f82579df35cc81f33a08ed49f6217dbd/Sources/RunProcess.swift#L5) gates agent work until a process-group lease is written and checks prior groups. Source recovery restores a question or draft and records interruption; it does **not** automatically resume a run. PID/group existence alone can be ambiguous after identifier reuse and is not sufficient as a portable identity proof.

**Decision:** preserve the user's automatic safe-resume goal, but require durable intent, checkpoints, ownership metadata and a platform-specific start gate/lease before launching side-effecting child work. Verify process identity with available OS-specific evidence; if ownership, prior completion or cleanup is ambiguous, pause and ask the user instead of replaying. Reconcile pending approvals, locks and workspaces before resuming. Make actual guarantees explicit per platform; avoid a claim of exactly-once external execution.

**Verify:** crash before/after launch and checkpoint, stale/reused process IDs, live orphan, partial merge, pending approval, command and push with unknown outcome.

### 6. Control process environments and report capabilities

**Source:** [`LocalCLI.environment`](https://github.com/bormoley1983/ai-command-center/blob/91cad1c8f82579df35cc81f33a08ed49f6217dbd/Sources/Agents.swift#L14) removes selected provider variables before CLI execution; `authenticated` checks particular subscription auth methods. CLI-specific arguments and approval transports are implemented separately.

**Decision:** construct a minimal per-engine child environment; forward only required variables and explicitly configured credentials, redact outputs, and test against leakage. Do not blindly copy the source's provider-variable blocklist or subscription-only checks: the owner may use different supported authentication and Claude may be unavailable. Probe capabilities and supported versions, fail clearly when a mode or provider is unavailable, and isolate provider-specific behavior behind adapters.

**Verify:** credentials do not reach unrelated subprocesses, settings/logs/progress files; auth and unsupported approval capability errors are clear; optional providers fail independently.

## Plan for later, with extension points now

| Source feature                                                                | Evidence and disposition                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Explicit architect-to-developer handoff and structured blocking questions     | [`Prompts.swift`](https://github.com/bormoley1983/ai-command-center/blob/91cad1c8f82579df35cc81f33a08ed49f6217dbd/Sources/Prompts.swift#L14) and [`Runs.swift`](https://github.com/bormoley1983/ai-command-center/blob/91cad1c8f82579df35cc81f33a08ed49f6217dbd/Sources/Runs.swift) implement source-specific conventions. MVP needs structured handoffs and waiting questions; specialized source-compatible markers and architect/developer workflow are later. |
| Queued follow-up instructions and attachments                                 | [`Workspace.swift`](https://github.com/bormoley1983/ai-command-center/blob/91cad1c8f82579df35cc81f33a08ed49f6217dbd/Sources/Workspace.swift#L255) preserves queued messages in drafts after interruption. Queueing while runs execute and attachment support are later; preserve extensible message/event identities now.                                                                                                                                         |
| Quota-aware automatic engine selection and token statistics                   | [`UsageLimits.swift`](https://github.com/bormoley1983/ai-command-center/blob/91cad1c8f82579df35cc81f33a08ed49f6217dbd/Sources/UsageLimits.swift) and [`Workspace.swift`](https://github.com/bormoley1983/ai-command-center/blob/91cad1c8f82579df35cc81f33a08ed49f6217dbd/Sources/Workspace.swift#L76). Keep the owner's presets and opt-in cloud fallback; add quota-aware routing and detailed statistics later, while recording available usage now.            |
| Phone pairing, relay/E2E, project MCP and remote tools                        | See [reference architecture](reference/02-architecture.md). The owner deferred these; keep boundaries extensible, but do not promise existing-client interoperability in MVP. Do not expose tools just because source has them.                                                                                                                                                                                                                                   |
| Archive/search, voice, agent catalogue/import/export and localization breadth | See [project review](reference/01-project-review.md). These are later candidates; owner chose an English-first focused MVP.                                                                                                                                                                                                                                                                                                                                       |

## Deliberate differences and remaining decisions

- **Routing:** the owner's local/cloud presets, stuck detection and cloud-to-local handoff are new port behavior; source quota switching is not equivalent.
- **Multi-agent writing:** source limits several team modes when writing. Worktree-based parallel delegation is a new design and must pass contention and integration tests before enabled.
- **Recovery:** auto-resume is a new design; source interruption recovery is a safe fallback, not proof of resume safety.
- **Deployment and mobile:** Node/browser and authenticated HTTPS LAN are the chosen port design; source's Swift desktop and mobile relay are references.
- **Open implementation choices:** exact safe default mode and supported approval combinations, OS containment backends, conservative first-slice reservation, process identity evidence, progress-log synchronization and thresholds. Record these as implementation ADRs and test them. No additional owner approval is presumed for changes to the agreed product direction.
