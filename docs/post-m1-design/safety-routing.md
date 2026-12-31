# M2 | Effective access, routing and team controls

[Product sections 5-8](../specification.md) / [Source comparison](../source-analysis/source-comparison.md) / [M1 role contract](../second-deliverable-pack/technical-specification.md) / [Task launch](first-task.md#launch)

This proposal supplies the missing user decisions for S1-S5. It preserves the existing isolation and [team ordering](../second-deliverable-pack/m1-0/decision-records.md) obligations. A mode can remain unavailable on an OS. Show the failed prerequisite and any supported alternative before execution.

## Effective access

**S1, S2 / W18.** Reuse the behavior inventory from [original approvals](https://github.com/bormoley1983/ai-command-center/blob/378fd7dad4a053d84dc1ab444d39d24011a690a6/Sources/AgentApprovals.swift), [original presets](https://github.com/bormoley1983/ai-command-center/blob/378fd7dad4a053d84dc1ab444d39d24011a690a6/Sources/Prompts.swift), [CLI role declarations](https://github.com/bormoley1983/ai-command-center-port/blob/841f01ae7def0731f6a6ce1a466f231a513e250f/src/server/provider/cli/roles.ts) and [review integrity](../decisions/0007-verified-reviewer-invocation.md). The source's file selection, consent mode and provider flags describe separate decisions. Display three lines: "Requested", "Effective" and "Verified on this machine".

| User selects | Proposed behavior in the port | Acceptance fixture |
| --- | --- | --- |
| Read only | Read approved paths and permitted evidence. No write tools or workspace mutation. A CLI must prove this role. | Reviewer receives permitted evidence only. Rejected write leaves workspace unchanged. |
| Workspace | Edit a private copy or worktree within permitted project scope. Production delivery follows D1d. | An unapproved expansion requests a new decision. Original files stay intact during execution. |
| Planned files | Only approved operations on canonical project-relative identities. Bind predecessor, write set, shared checks and declared resource waits. | Unplanned move destination, changed identity and missing reservation pause before mutation. |
| Full access | Display the actual absence of containment with a separate explicit opt-in for the supported task and role. Verify platform controls, show residual effects and require command approval. Keep disabled where the required evidence is missing. | Removing containment in a supported mode never silently selects full access. The fallback requires a separate explicit user choice. |
| Request confirmation | Present individual requests with scope, reason, provider and consequences. | A grant for a different path, target or command is unusable. |
| Never ask | Deny operations needing a new grant. Surface a blocked reason. | No unattended permissive grant. |
| Automatic review | For a separately supported policy allow only enumerated actions already inside the plan and verified capability matrix. Require recorded review provenance. Keep unavailable otherwise. | A prompt, role edit or provider setting cannot authorize a denied operation. Explicit command approval, deployment rules and final human decisions persist. |

Policy evaluation is a server function of operator ceiling, project defaults, explicit task choice, assigned role, active plan grants, real platform capability, provider evidence and any delegated ceiling. Defaults seed the request. A task-specific expansion above a default requires a clear review within the operator's allowed range. Evaluate per operation, target and destination. Expose the most restrictive applicable outcome, with a human-readable reason. A narrower mode that can still solve the task is an explicit replanning choice. A reviewer remains a separate read-only invocation even with the same model.

**Worked case.** A project allows planned edits in the worktree. The selected CLI offers verified read-only assistance. The editor says "Edits unavailable with this role" and offers analysis or a verified worker. A new credential, provider update, project path change, grant revocation or capability change triggers re-evaluation. A different model never inherits a prior command execution receipt. If a policy tightens during work, stop admitting affected calls and account for in-flight effects before a new decision.

**Containment proof.** Maintain a capability record keyed by OS and build, runtime, adapter version, workspace identity, volume, process boundary and requested operations. Record process ownership, descendant termination, filesystem isolation, network restrictions, link handling and write proof separately, each with supported, unavailable or unknown and a dated evidence reference. Recheck on launch and after changes. A staging copy, job group, or process lease proves only its own property.

| Proposed platform investigation | Required evidence before a supported mode |
| --- | --- |
| Windows first | Evaluate a restricted process identity with separately enforced file and network boundaries. Use OS process grouping for cleanup only. Verify inherited handles, shell visibility, path identity and descendant lifetime on real Windows. |
| Linux | Evaluate OS file/process/network isolation with minimal project mounts and bounded process ownership. Detect disabled OS features before dispatch. Exercise live ownership cleanup and per-mount write behavior. |
| macOS | Evaluate a supported signed helper or constrained host service with explicit filesystem and network grants. Publish actual supported combinations. Verify child cleanup and separate filesystem write capability on the target OS. |

Select the actual backend by platform ADR after a prototype and independent review. Test Git and plain directories, unsupported providers, missing runtime primitives, cancellation, interrupted launch and capability loss. Test only controlled, benign probes in synthetic workspaces. Require separate review for any production change to the effective containment model.

### Effective-mode fixtures

| Request | Explain to operator | Enforced outcome |
| --- | --- | --- |
| Read-only role without proof | "Read boundary unavailable for this version." | Block dispatch and list independently supported roles. |
| Workspace edits with planned-files ceiling | Show the smaller approved set | Unknown write sets require a new plan before any write. |
| Additional tool or command | Show the exact operation, directory, arguments and scope change | Ask when allowed. A denial resumes without that command or pauses for a revised plan. |
| Unrestricted default inherited from an agent | Show actual exposure, missing isolation and the supported alternatives | Require separate explicit opt-in for this task and fresh command consent. A template cannot supply consent. |
| Automatic CLI review requested on an unsupported engine | Show "Manual confirmation required" with reason | Request a supported choice before starting. Never weaken the project constraint to satisfy a preset. |
| New rule during execution | Show effective differences for running and future work | Tightening blocks the next affected operation immediately. Expansion requires fresh authority. Reconcile any in-flight operation first. |

Every confirmation records who decided, the approved plan, immutable target, access, route, evidence revision and intended effect. Keep "once" and any future "for this run" authority separate. The first release uses the current exact-operation binding. A wider grant requires a reviewed allowlist, revocation and restart tests. A denied command appears under skipped checks in Result. Explicit consent to unresolved review findings does not authorize a missing tool or an unproven production backend.

## Git operations

**S3.** Project settings supply inherited permissions for branch, commit and push. Task overrides can narrow them. New policy proposals default to no automated branch or commit and approval for each push. Use host credential helpers. A clone grant covers onboarding only. The plan identifies proposed Git operations before dispatch.

1. Show repository identity, source and target branch, expected tip, reviewed tree and intent. For a commit show exact staged paths and author source. Preserve existing index and unrelated staged work. If an isolated commit cannot be proved safely, stop and display the reason.
2. Bind the push action to one approved remote identity, source commit, destination ref and expected remote state. Refresh approval on any change. Revalidate configured identity, freshness and permissions before dispatch. Show a separate explicit automatic-push choice for an approved fixed project scope, off by default and revocable. Never inherit that option through agent import or chat.
3. Store an operation intent and outcome. If the connection fails after a push, read the remote state using an approved channel and reconcile against the recorded object. Mark proven completion once. If the outcome cannot be established, show recovery and block further publication. Keep protected branches and non-fast-forward updates unavailable without a separate future decision.
4. The original project may lack Git. Hide unavailable Git actions with an explanation, while keeping staged-copy analysis and guarded file acceptance available on supported modes.

**S3 tests.** Use a disposable local remote, two authors, a changed upstream tip and unrelated index entries. Verify denial on policy mismatch, specific consent, explicit automated grant and revocation, changed destination, retry after lost response and no credentials in visible errors.

## Routing

**S4 / W20.** Show the active model next to each role and the route reason in History. Keep the managed LiteLLM endpoint explicit. Tier the choice by locality and data eligibility first, then availability. Role defaults can use the same model in separate invocations. Follow the existing role data classes for coordinator task context, worker task context and permitted reads, and reviewer diff and run history. A broader disclosure requires a separate decision.

| Preset | Allowed normal route | When stuck or unavailable |
| --- | --- | --- |
| Local worker | Confirmed local planning, work and independent review in offline mode | Pause when no eligible local route remains. Provide configuration and retry. |
| Cloud reviewer | Approved local work, explicit external reviewer for the disclosed proposal | If unreachable, use configured permissible reviewer alternatives under the outage contract. Keep worker disclosure unchanged. |
| Local with assistance | Local execution and a visible assistance policy with advice or fixes | Pause for opt-in when the specific trigger or destination is outside consent. Record what could leave and how to continue locally. |

**D5b.** Quota-based selection is a later convenience, independent of authorized reviewer fallback. Model unavailable, endpoint outage, provider quota, missing usage and configured limit are distinct reasons. Show reported remaining share and reset timestamp where available. Unknown stays unknown. A proposed freshness window of five minutes applies to optional quota display, never to consent. On stale or missing values show the eligible user-selected preference and why. A fresh quota observation cannot enable a disallowed role or cloud path.

Proposed initial stuck thresholds for operator tuning: three equivalent failed calls inside five observed operations, two failed checks against the same material revision, or ten active minutes without a persisted change in step, evidence or result. Require tools that actually emit those signals. Exclude user waits, paused time, provider backoff and legitimate long-running operations with evidence. Start with one assistance round and one return per approved plan segment when enabled. These proposal values are separate from the existing review-cycle contract. They never impose a default elapsed-time or token limit on a local model.

```text
Trigger detected -> capture reason and last safe checkpoint
  -> no eligible assistance -> pause, show Retry locally or Edit policy
  -> eligible -> preview recipient and data, enforce current consent
  -> send once -> record advice or staged change -> verify and return
  -> local worker evaluates -> independent review on latest revision
```

Build a minimal outbound manifest of approved task, diagnosis, selected evidence and destination. Recheck policy and data class on every outgoing invocation, including fixes, retries and handback. A missing route or forbidden evidence pauses with a visible explanation. Send relevant reviewer findings and scoped diff through the permitted worker path. Keep attachments and full conversation out unless authorized. If a local-only policy changes while waiting for dispatch, invalidate the pending disclosure. A deliberate new grant requires a new preview. Never send to an external CLI solely because it runs on this host.

**S4 tests.** Force a repeated check, local model stall, unavailable reviewer and missing quota independently. Run disabled assistance with a recording fake network and verify zero external handoffs. Exercise allowed advice, forbidden repair, successful return, repeat exhaustion, manual request, unknown route and authorization revoked during a wait. Check the configured reviewer retry schedule and automatic preauthorized alternative under [ADR 0008](../decisions/0008-review-cycle-and-outage-configuration.md).

### Choosing the actual route

Start with the existing [selection presets](https://github.com/bormoley1983/ai-command-center-port/blob/841f01ae7def0731f6a6ce1a466f231a513e250f/src/server/provider/cli/selection.ts). Freeze each role, alias, approved fallback, destination, local-only status, assistance permission and permitted data classes at approval. A confirmed local endpoint still requires an operator-confirmed local model classification. An external CLI can transmit data off-host. Show this disclosure even when the executable is on the service host.

Use the existing configurable reviewer retry schedule. Verify the default retries at 5, 15 and 30 seconds and reevaluate alternative eligibility at the configured fallback time using a fake clock. A permitted automatic reviewer substitution stays within the originally approved destinations. A reviewer outage cannot trigger cloud repair. Re-run the same suite with a revoked destination, a narrowed disclosure and older settings. A late result from a replaced reviewer cannot supply the current verdict.

For optional quota selection, remove unsupported, unavailable and policy-ineligible routes first. Compare fresh, comparable limit observations only. On a tie or absent observations show the selected preference and why. If no eligible alternate remains, show the current hold and known reset time. Recheck availability after reset. A changed destination, wider access or materially revised scope returns to the approval path.

**Example.** The local worker has tried the same check twice. Local-only is active. The operator selects Get assistance. Show the route restriction, retain the failed check and offer Pause or Continue locally. Choosing to change disclosure opens a separate preview showing exactly the selected log excerpt, files and recipient. Record the new permission before any outbound action. A denied disclosure leaves all prior evidence usable locally.

## Teams

**D5a and D5c / W19, W22.** Offer templates that compile into an inspectable approved plan. Show resolved graph in readable worker order, child scopes, expected inputs, shared checks, time and count caps. Offer the nearest supported choice when the selected mode is unavailable. Keep the original role limitations visible in compatibility notes.

| Choice | Graph and output | Operational restriction |
| --- | --- | --- |
| Solo | One worker followed by independent review | Coordinator approval, bounded actions and user acceptance still apply. |
| Automatic by quota | Choose one eligible worker before launch with a displayed backup | Optional W20 only. A mid-run switch requires checkpoint validation and disclosure checks. |
| Parallel analysis | Two independent reads of the same approved input followed by synthesis | No shared writable files. A missing child yields a partial result with a visible decision. |
| Sequential analysis | First response becomes an explicitly scoped input to the next | Review inherited material and destination. Prevent a child from seeing extra workspace data. |
| Alternating rounds | A bounded sequence of two roles and a final synthesis with the requested round count shown | Preserve original rounds as a discussion preset. Each role sees the allowed predecessor context. No implicit writing. |
| Worker and reviewer | Scoped worker, separate review and permitted correction cycles | The worker cannot impersonate the reviewer. Failed checks stay visible. |
| Port delegated team | M1-4 scheduler graph, disjoint workspaces, validated dependency checkpoints and M1-5 combined review | This is an intentional port extension. Require enabled mode, H3 for production, independent workspaces and per-file reservations. |

Use the [team scheduler](https://github.com/bormoley1983/ai-command-center-port/blob/841f01ae7def0731f6a6ce1a466f231a513e250f/src/server/team/scheduler.ts) when present. Reuse one coordinator with a durable plan and child claims. Reject duplicate nodes, missing parents, cycles and unauthorized resources before startup. Show dependency waits and resource waits separately. A predecessor finishing does not satisfy a dependent until its output is in the child's recorded base. Reserve overlapping writes and shared check resources deterministically. An M0 writer waits behind the team project reservation.

The team page shows each proposed contribution and observed checks, per-child time, active owner and combined verification. Block descendants when ancestor output changes. A fresh combined result needs new verification, read-only review and exact user acceptance. Attach a stale-revision marker to every replaced finding. Exercise a two-worker Git and non-Git fixture with dependency, cancellation, replan, restart and partial application. Confirm the stable combined proposal after a replay, [A05-A08](../second-deliverable-pack/development-plan.md#acceptance-cases) and [D1d](first-task.md#verified-outcome).

## Limits and reconciliation

**S5 / W16, W20, W21.** Proposed default for local tasks is unset runtime and agent count. Preserve the approved plan's explicit bounded topology, mode-specific safety constraints and reviewer cycle limits. A missing limit inherits. Display "No configured limit" separately from an unknown observation. Zero is invalid as a durable runtime or positive slot setting. Explicit pauses are distinct commands.

- Resolve the tightest applicable project, task, plan and parent ceilings. Enforce task and project together. A task cannot raise a project ceiling. Show the actual remaining runtime and the source of the limiting value. A user extends the applicable limit through a versioned decision before new work starts. A cloud-enabled preset requires a bounded assistance policy.
- Count one live or possibly live agent invocation for each held slot, including active reviewer, coordinator and delegated provider work. Waiting-for-user work without a live agent consumes no agent slot. Keep its file reservation if required. Local workers can wait for a slot without losing prior review evidence. Claims count before external dispatch. Release only on confirmed termination or a proven unstarted operation.
- Proposed runtime clock is the union of active intervals for each budget scope. Charge an overlap once for elapsed active runtime. Sum agent time separately for Metrics. Freeze inactive waits. Use monotonic intervals within a service instance, durable checkpoints on phase changes and a proposed five-second checkpoint while active. An unexplained gap across a crash holds the applicable budget in reconciliation until ownership and elapsed time can be established.
- Check capacity on dispatch and at checkpoints. When a limit is reached stop admitting new work under that limit and request a safe pause. If stopping is asynchronous, display excess time and remaining ownership. Keep usage and cost informational. A model without reported price displays "Unknown". Preserve the user's selected review-cycle maximum independently from budget extensions.
- Use a stable feasible queue within scope with visible blocked reasons. Claim slots, path reservations and verification claims in the existing documented order and a short service transaction. Do not busy-wait or acquire locks in the browser. Revalidate scope, effective permissions, remaining runtime and checkpoints before child release. Record a compact activity summary in the [progress log](https://github.com/bormoley1983/ai-command-center-port/tree/841f01ae7def0731f6a6ce1a466f231a513e250f/src/server/progress-log), with no secrets or transcript bodies.

**Test vector.** Set project concurrency 2 and task concurrency 1. Child A and unrelated B run. Child A2 waits for A. C in the same project also waits for a project slot. After B ends, C may run while A2 remains blocked. Restart with A's ownership unknown. Retain A's slot and reservation. A second scheduler must observe the same hold. For runtime use workers active over seconds 0-40 and 20-60. Project elapsed work is 60 seconds and aggregate agent time is 80 seconds. Test the boundary at 59, 60 and 61 seconds, extension denial, wall-clock jumps, pause and reconnect. Preserve [existing metric definitions](../decisions/0009-f5-4-metrics-interval-model.md).
