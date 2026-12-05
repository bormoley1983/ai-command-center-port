# M1 technical specification

## Dependencies on M0

Extend the M0 run/event store, approval versions, effective access policy, provider routing, workspace snapshots, process ownership, immutable proposals and application journal. M0 identifiers and historical records must remain readable. Add migrations for team attempts and project areas using disposable M0 fixtures and rollback or restore tests. Use additive API changes where existing clients can remain compatible. If an M0 contract changes, update the M1 contract and fixture together after M0 review. [M0 technical specification](../first-deliverable-pack/technical-specification.md)

## Optional CLI providers — A1

- Detect enabled executables from trusted host configuration, record the resolved version, and expose install, compatibility and authentication states without reading or copying credential files. Reuse the CLI's supported installed authentication. Launch through M0's process ownership mechanism with provider-specific environment allowlists. No automatic installation, login or routing from a local-only task to an external provider.
- Keep the host as the authority for permission, approval and accepted proposal state. Define typed operations for capability probe, start, event stream, cancel, and supported approve/deny or safe resume. Normalize invocation ID, provider/session identity, sequence or deduplication key, output, usage, approval request, completion and failure into M0 records. Persist approval correlation before replying. Exit codes, final status and observed tool results determine completion. Treat unknown or ambiguous execution as interrupted and reconcile.
- First validate read-only roles. Permit writing only where the supported CLI version and OS can prove filesystem bounds, relevant approval handling, and cancellation/reconciliation. Disable elevated or unsupported modes. Each explicit external role selection shows destination and data disclosure. Unavailable optional providers stay visible and leave LiteLLM usable.
- Trial Codex app-server for request correlation, streaming and approvals. Compare the supported Claude CLI stream and permission controls against the installed versions. Use a documented programmatic integration only if it meets the required access behavior and authentication expectations. If a CLI can stream but cannot safely pause for approvals, expose only the verified restricted mode and show why writing is unavailable. Pin the support matrix during the spike. [Codex app-server](https://developers.openai.com/codex/app-server) · [Claude Code programmatic usage](https://code.claude.com/docs/en/headless) · [Pinned source adapter references](../source-reuse.md)

## Clone onboarding and board — A2, A3

Provide a local authenticated clone form with a remote, destination and optional branch. Support explicit HTTPS and SSH URL forms under a documented transport policy. Reuse host Git credential helpers and SSH configuration without collecting secrets in the app. Reject credential-bearing URLs, unsafe transports, and destinations that overlap registered or private paths. Use a trusted executable and structured arguments. Start without recursive submodules and disable unneeded hooks, credential prompts through the service, and unexpected helpers or filters. Test host Git configuration precedence and distinguish unsupported interactive authentication from incorrect credentials. [Git clone reference](https://git-scm.com/docs/git-clone)

Reserve the target before starting and track the attempt and its owned staging directory. Start in private staging on the target volume, verify the result, then publish it to the reserved destination and register the project. Failures and cancellations may clean up only positively identified app-owned staging. If folder publication succeeds but registration is uncertain, show reconciliation and recover without cloning again. Leave existing folders usable and keep their history. Progress and errors appear in the UI with redacted output.

Support multiple areas per project, card movement, ordering and filters, a pending-decision count and per-card run history. Keep board stages as user organization and run transitions as durable execution state. Moving a card never cancels, restarts or reauthorizes work. Reuse M0 event cursors and metric records. Ensure loading old data creates a default area and preserves archived or terminal outcomes. Evaluate upstream board behavior as reference for the new browser UI. [Port map](../port-map.md)

## Team plan and scheduling — A4

An approved team plan versions the task dependency graph, assigned role/provider/model, capability and disclosure constraints, write paths and operations, and shared verification resources. Validate absent dependencies, cycles and conflicting scopes before starting work. Start with a proposed limit of two active worker slots per project, adjustable downward by project/task policy. Coordinator and reviewer have no write or shell capability. A child receives only the intersection of its approved assignment, project/task policy, provider capabilities and platform evidence. Changing assignments within those bounds is auditable. New scope, provider destinations or authority require a new decision.

Persist team attempt, child attempt, dependency status, workspace identity, reservation and effective-policy revision. Each writer starts in a private worktree or copy of a documented base. Use canonical file identities and ancestor-aware path reservations, with named reservations for shared build resources. Disjoint eligible children may run together. Overlapping work queues or returns for replan. A deferred child starts only after requirements and availability are rechecked. Avoid lock acquisition cycles with stable ordering or transactional reservation. Merge into an integration workspace in dependency order, with deterministic tie-breaking for unrelated children. For a dependent child, record the integrated predecessor revision it consumes. Cancellation stops new starts and reconciles active children. Unknown ownership or effects hold affected reservations and pause integration without replay.

## Combined proposal and verification — A5

Record each child proposal with base, proposal digest and observed checks. Compare child changes against the integration workspace. Present conflicts with base, current and candidate versions and identify affected children. An assigned worker may propose a resolution within approved scope. Any conflict fix or changed base creates a new combined revision. Run relevant verification on the integrated revision even when individual children passed. Reuse M0's independent reviewer and final user acceptance tied to the combined digest. Apply to the original only through M0's guarded apply journal. Keep partial effects visible and recoverable. No automatic project commits or pushes.

Expose queued, running, awaiting approval, conflict, cancelled and reconciled states per child and at team level. Keep a human-readable progress log as an M0 projection and retain detailed history in the database. Count each invocation and check once. Calculate team active time without double-counting overlapping work, while keeping per-child active durations.

## Proposed decisions to validate

| Decision | Evidence required |
| --- | --- |
| Codex and Claude transport and supported versions | Fixtures from supported versions, installed-auth smoke tests, approval and cancellation behavior, capability matrix per OS |
| Git transport and auth boundary | HTTPS and SSH clone cases, redaction, noninteractive failure, destination races, config/helper restrictions, interrupted publish recovery |
| Reservation and integration policy | Tests for path aliases, dependency cycles, duplicate scheduling, shared resources, deterministic ordering, cancelled children and restart mid-integration |
| Board migration and compatibility | M0 dataset migration, restart, retention and regression E2E through existing local-only workflow |
