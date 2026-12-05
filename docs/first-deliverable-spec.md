# First deliverable — specification and implementation breakdown

Status: implementation draft incorporating the owner's Q&A decisions. Review before coding; implementation defaults below are proposals, not owner-set numbers. Related: [Q&A answers](first-deliverable-qa.md), [product specification](specification.md), [source reuse](source-reuse.md), [backlog](backlog.md). Scope is a first usable vertical slice, not full MVP parity.

## Outcome and scope

On Windows, start a local Node/TypeScript service, sign in via browser using a locally created account, open an existing Git or non-Git project folder, create a card, configure one separately managed LiteLLM endpoint and default model, approve a coordinator's detailed plan, run one local worker for analysis and proposed edits, inspect an independent review and verification, and accept or reject a patch. Run automated CI on Windows, Linux and macOS from the start. Support per-task metrics and a cross-project metrics/flow-issues dashboard. Git clone UI and the full parallel-agent system follow in later patches.

## Thin architecture proposal

- One Node/TypeScript service, browser UI and a durable local SQLite database; bounded logical modules for authentication, projects/cards, runs/events, LiteLLM adapter, tools/execution, review, patch integration, metrics and reports. The browser never executes model-selected commands.
- Proposed baseline: Node.js 26 LTS, npm workspaces, Fastify, React + Vite, SQLite with an adapter selected by a Windows/macOS/Linux compatibility spike, Vitest coverage and browser end-to-end tests. Select exact supported patch versions and record dependency licenses, lockfile and ADR at bootstrap. Alternatives remain viable if platform or coverage tests fail. [Node release schedule](https://github.com/nodejs/Release), [Fastify TypeScript](https://fastify.dev/docs/latest/Reference/TypeScript/), [React TypeScript](https://react.dev/learn/typescript), [Vitest coverage](https://main.vitest.dev/config/coverage).
- Use explicit API contracts, structured error responses and durable events; choose polling or server-sent events during implementation. No public LAN binding in the first slice. The model provider is not a trust boundary.
- Establish per-module and global line and branch coverage gates per [AGENTS.md](../AGENTS.md), instrument all first-party production code including unimported files; cover end-to-end flows separately. No coverage number is claimed until tests and CI run.

## Setup and authentication

Start via documented developer commands. A one-time host command creates the single local username/password, with password entered without shell-history exposure; another host command resets it without deleting projects and revokes existing browser sessions. Passwords are securely hashed using a maintained implementation and never logged or stored in plaintext. Limit failed login attempts, authenticate local API requests, apply session expiry and CSRF/origin/host protection, secure cookies appropriately to localhost transport, and test logout/reset. Bind to loopback only and do not trust loopback alone as authentication. LAN HTTPS is a later patch.

## Project, card and workspace

Create a project by selecting an existing accessible folder, including non-Git folders. Provide a default area, card title/details, timestamps, status, plan, agent events, proposed patch and review history. Git projects use a dedicated worktree when feasible; non-Git projects use a dedicated copy. Record original/base identity, exclude unsupported or sensitive content appropriately, and show setup errors. Workspace preparation and process isolation are separate: a worktree or copy does not sandbox subprocesses.

## LiteLLM and roles

UI configures an endpoint and default model. An API key, if needed, comes from an environment variable; never place secrets in URLs, settings, logs, prompts or the progress file. One default model can serve coordinator, worker and reviewer via separate invocations; role-specific models are optional. Detect unavailable endpoints/models and unsupported tool calling and explain the failure. Treat usage and cost reports as optional; absent price is unknown, never zero or guessed. Explicitly display endpoint/provider and data disclosure; cloud routing and fallback follow project/task permissions and no local-only request silently falls back to cloud.

## Plan, approval and execution

A coordinator proposes the goal, steps, role/model assignments, files, commands and planned verification. User approval is required before work begins. By default, additional files, tools or permissions require renewed approval; an optional project/task policy may allow plan adjustments only inside already approved scope and runtime constraints. Never expand permissions or cloud use implicitly. Persist plan revisions and decisions.

The worker can read, list, search and propose file edits; shell commands run in the proposed workspace and require explicit user approval. For a mode requiring a sandbox, pause if the needed containment is unavailable. An owner may explicitly enable a clearly labeled unrestricted mode and individually approve commands; the UI must warn that unrestricted commands can modify the original project or other files despite the worktree/copy. Unrestricted mode is an exception to the normal expectation that rejecting a patch leaves the original unchanged: document any command-side effects and never promise rollback. Restrict file tools to validated project/workspace paths; test traversal, symlinks, hard links, file races and protected paths. No raw tool execution is authorized merely by model output.

Use a structured source-derived plan for writes; for the first single-worker slice a project-wide write reservation is acceptable. Keep shared verification resources and dependency declarations in the contract for future parallel work. Store concise progress in a local project-root log ignored for Git projects; do not include secrets or full transcripts.

## Review, correction and acceptance

A separate read-only reviewer invocation may use the same model; optional role models are supported. Review the actual diff and provide findings, evidence, checks actually performed and limitations. Send full findings and relevant diff to the worker within allowed data-sharing policy. Findings trigger fixes and another review. After the initial review-cycle limit, extend the loop and record flow issues; stop at a configurable maximum number of additional cycles and pause for the user. Specify exact defaults at implementation; local runs have no default runtime or usage limit but the cycle maximum remains. Retries and cancellation remain observable and controllable.

If the reviewer is unavailable, retry for a configurable period, then automatically try another configured reviewer only when permitted by routing and cloud policy; otherwise pause. Persist handoffs and reasons. Before applying, user sees the diff, reviewer findings, actual checks, failures and limitations. The user may accept unresolved findings or failed checks only after an explicit warning and confirmation; record the decision. Rejection preserves the task, reviews and patch history and offers another attempt without applying the patch.

On acceptance, verify the original has not changed relative to base, validate paths again, and apply changes through a conflict-aware process. When the original differs, pause and show conflicts; an agent may propose resolution for user review. Do not silently partially apply a patch. If I/O failure causes partial changes and rollback is incomplete, disclose the exact state and require recovery; do not claim transactional filesystem guarantees. Recheck conflict resolution before applying.

## Metrics, reports and recovery

Persist task outcome/status, elapsed and active time, role/model, available token usage, provider-reported cost or unknown, review/fix cycles, handoffs, retries and unresolved flow issues. Provide per-task views, a project summary and cross-project dashboard in this slice. A separate flow-issues report records repeated/extended cycles and outcomes without secrets; metrics must distinguish provider-reported, unavailable and aggregated values and never present unknown cost as zero. Treat local runtime/usage as unlimited by default; reviewer retry period and cycle maximum remain configurable. Retain histories until user deletion, subject to project retention settings.

Persist durable state and operation intent. Automatically resume only safe checkpoints: retry an interrupted LiteLLM request only if no tool/external side effect is known to have occurred. If the outcome of an approved command, patch application, external action or approval is uncertain, pause for reconciliation rather than retry. Guard orphan processes and reacquire ownership before resuming. No exactly-once claim.

## Patch breakdown and test-first acceptance

1. **F0 Architecture/bootstrap:** agree and document framework/database choices; Node workspaces, reproducible commands, coverage enforcement and OS CI. Specify and run tests first for any production behavior. Independent review before completion.
2. **F1 Local account and session:** create/reset CLI, authentication and browser session, persistence; tests for setup, invalid credentials, lockouts, origin checks, session revocation and data preservation.
3. **F2 Projects and cards:** add existing Git/non-Git folder, default area and durable card lifecycle; test invalid paths, restart and rollback.
4. **F3 LiteLLM and plan:** endpoint/model settings, credential isolation, deterministic fake server, role calls, schema/capability/error and explicit plan approval tests.
5. **F4 Proposed workspace and tools:** worktree/copy, bounded file tools and explicit command approvals, source-derived planning and diff; test confinement claims, unsafe path races and unavailable containment/unrestricted warnings.
6. **F5 Review/metrics:** separate review, fix cycles and fallback, history, reports and per-task/project/cross-project metrics; test configured limits, unknown prices and allowed-provider rules.
7. **F6 Acceptance/recovery:** patch reject/accept, conflicting originals, incomplete rollback, crash/side-effect reconciliation; end-to-end tests and supported-platform evidence.

Each patch includes a task specification, failing tests before implementation, implementation, measured coverage, documentation and independent review. The workflow is a proposed decomposition; dependencies may require smaller vertical increments, but do not omit cross-platform CI and safety gates. Later patches cover CLI integrations, Git clone UI, parallel teams and reservations, cloud-assistance routing, LAN HTTPS and public packaging.

## Unresolved engineering choices

Pick exact defaults for cycle maximum, reviewer retry period and session policy; password-hash implementation; SQLite driver and native-build strategy; safe-copy exclusions and cleanup; provider capability detection; UI library reuse; data/event schemas; effective sandbox backends and unrestricted warning; precise active-time accounting and cost currencies. Document decisions as ADRs and test platform support. No full implementation or security guarantee exists yet.
