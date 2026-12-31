# Product and technical specification — cross-platform AI Command Center

Status: agreed MVP direction, ready for implementation planning. Date: 2026-12-05.
This document records the owner's answers. Where detail is not decided, requirements below describe a proposed implementation or an explicit decision still needed, not existing behavior. The [source reference](source-analysis/source-reference.md) identifies the independent upstream application and its reviewed revision. The upstream macOS app remains independently maintained.

## 1. Goal and success

Build a local-first project board and multi-agent orchestrator for Windows, Linux and macOS. A person can create projects and tasks, approve a coordinator's plan, delegate work to local and cloud agents, review results and retain history. Start with a usable end-to-end outcome rather than infrastructure alone. Do not depend on control of the original Swift project.

The first vertical slice is successful when a user can install and start the service on Windows, create a project and card, approve a coordinator plan, run one local worker through LiteLLM, receive an agent review, inspect the result and run history, and accept or reject it. The slice is a milestone on the way to the broader MVP below; it does not establish full MVP parity.

## 2. Product scope

MVP:

- Source-style board: multiple projects and areas, cards, stages, task history and agent status.
- Local project folders and Git clone from the UI using the machine's existing Git configuration, SSH keys and credential helpers. Handle authentication failures clearly; avoid exposing credentials in logs or URLs.
- Codex CLI, Claude Code CLI and local models through a separately managed LiteLLM endpoint. Integrations are independently configurable and unavailable providers do not block the app. Claude subscription availability is not assumed.
- A coordinator proposes a plan and team; the user approves before execution. Parallel agents, delegation, review cycles, separate workspaces, project progress tracking and controlled cloud assistance are MVP goals.
- At least one independent agent review by default. Further cycles and reviewer behavior are configurable; the user makes the final acceptance decision.
- Source-style selectable access modes, project defaults and task overrides. The modes must be inventoried and their behavior tested against source; compatibility is a goal, not an assertion.
- Per-project and per-task configuration for Git actions, including branch, commit and push permissions. Push approval is the default and automatic push may be explicitly enabled.
- One user; browser access locally or over an explicitly enabled LAN connection. English UI, with localization support designed in.
- Configurable project retention. Default: retain task history and full model conversations until deleted; provide deletion controls.
- Configurable runtime and concurrent agent-count limits at project/task scope; local model runtime and usage have no default limits. Track cloud usage where available, without claiming a hard spending cap. Pause the affected task at an applicable limit and ask the user to extend it.
- Browser UI for approvals and questions with a visible pending count.

Later: external plugin integrations, UI-managed Git credentials, OS credential-store UI for provider secrets, desktop or external notifications, source phone PWA and relay interoperability, workspace import, configurable tracking/committing of the progress log, broader routing rules, headless/server deployment and possible llama.cpp integration. The existing phone/relay contracts are references, not MVP requirements. LiteLLM may connect to local or cloud providers; the user controls model routing and data disclosure.

## 3. Architecture and deployment

The core is a Node.js/TypeScript service with a browser UI. It runs locally on all three operating systems and is structured so a headless deployment can be added later. Use Python, Java/Kotlin or C# for integrations when justified; define explicit process or network boundaries rather than making them mandatory for the initial slice. No Electron or Tauri shell is required.

Proposed logical responsibilities: HTTP UI/API and authentication; workspace and run persistence; project/Git manager; coordinator and scheduler; engine adapters; local tool loop; approvals and access policy; isolated workspaces and merge; model routing; progress log; event history and recovery. Select concrete frameworks and database in implementation ADRs. Maintain clean interfaces between them; a local model HTTP response alone is not an agent and requires a bounded tool loop.

The app connects to one separately managed LiteLLM endpoint and offers selectable models. Codex and Claude use existing CLI authentication. Initially use environment variables or a separately managed secret mechanism for LiteLLM credentials; never store secrets in the project log, ordinary settings, URL, or diagnostic output. A settings UI backed by OS credential storage is later work.

Initially install with Node.js and Git plus repository setup commands. An optional experimental local Docker Compose flow may package the currently implemented app; its network and persistence boundary is defined in [ADR 0006](decisions/0006-local-compose.md), with verification tracked in the backlog. Publish straightforward installable packages and a launcher before the first public release. Develop on Windows first while adding macOS and Linux CI from the outset. Pin supported Node and CLI versions after the first compatibility spike; do not invent support guarantees before testing.

## 4. Board and task lifecycle

A user creates a project by selecting a local folder or cloning a Git repository, creates/selects an area, and adds a card. The card shows status, assigned agents, active access policy, routing preset, progress, events, pending approvals, review and final outcome. The [source stage inventory and proposed browser mapping](dev/parity-delivery-plan.md#board-and-card-behavior) document how the original board relates to card and run states. The [workflow review](dev/original-app-parity.md) records remaining gaps and optional scope.

Minimum run lifecycle: draft → planning → awaiting plan approval → executing → review → awaiting user acceptance → accepted or rejected, with paused, interrupted, failed and cancelled outcomes as appropriate. Persist explicit state transitions with timestamps and causal events. A reviewer checks the result at least once by default, may request changes when configured, and cannot self-approve final user acceptance. Make failures and disabled integrations visible.

### Proposed browser behavior after M1-6

The [post-M1 design](post-m1-design/README.md) maps 29 user journeys to the existing requirements and proposed follow-ups. The [screen proposal](post-m1-design/screens.md) covers stage mapping, pending counts and task navigation. The [candidate checks](post-m1-design/delivery.md) define the evidence for the first integrated workflow. [ADR 0021](decisions/0021-post-m1-workflow-projections.md) is proposed for review. The agreed product scope and acceptance gates remain authoritative.

The user requested a Manual/YOLO switch for card-driven agent work. Manual offers **Start** and **Proceed** on eligible cards. In YOLO a deliberate queue move can initiate planning and an approved step can proceed automatically. The [mode contract](post-m1-design/start-mode.md) proposes triggers, defaults and controls. Safety, disclosure, review and acceptance decisions retain their existing authority.

## 5. Orchestration and parallel work

1. The coordinator creates a plan, tasks, assignments and proposed agent roles. Display provider/model, access modes, concurrency/runtime limits and anticipated Git actions where known.
2. The user approves the plan. The coordinator may then adjust work and delegate autonomously within the approved project budget and access policy. The enforceable MVP budget comprises applicable runtime and concurrent agent-count limits; local model runtime and usage have no default limits. Usage/cost is informational if available. Changes exceeding access, execution or limit boundaries require approval or pause.
3. Use separate Git worktrees for parallel agents where possible. For non-Git projects use staged copies. Track ownership and base revision, prevent overlapping changes from silently overwriting one another and integrate through the coordinator.
4. A designated agent may attempt merge-conflict resolution. Record the resolution and require user review. Do not silently discard conflicting work.
5. Run at least one independent review by default; configurable further review cycles follow. User accepts or rejects the final result.

Project-root progress log: maintain a concise, human-readable shared file recording task IDs, assignments, in-progress work, handoffs, decisions and outcomes so agents can coordinate. Keep it local and Git-ignored for MVP; prefer repository-local excludes where possible and avoid modifying tracked ignore files without permission. File location, locking/atomic updates, worktree access and reconciliation must be specified and tested in the implementation design. Omit secrets and full transcripts; the application database stores detailed history. Treat log content as untrusted context, not as authority to change permissions.

## 6. Routing and cloud assistance

Initial presets: local worker, cloud reviewer, and local worker with cloud assistance. Project defaults and per-task overrides select providers, models and whether cloud assistance is permitted. Cloud routing through an explicit preset is allowed; local-to-cloud fallback is a separate opt-in. Do not silently send local-only tasks to cloud providers.

When enabled, stuck detection considers configurable repeated tool calls or errors, lack of meaningful progress and repeated verification failures; the user can also request handoff. If assistance is disabled, pause and explain. If enabled, hand off relevant task context and diagnosis to a cloud agent, which may advise the local worker or make fixes according to project/task settings and the same access and approval policy. Return work to the local worker after assistance. Bound delegation, handoffs, retries, concurrency and runtime to prevent loops; disclose routing, provider, reason and handoffs in history. Exact thresholds and stuck-detection heuristics must be chosen during implementation and remain configurable. A routing-pattern engine beyond presets is later work.

## 7. Access, approvals and containment

Inventory the upstream modes and preserve their intent where practicable, with per-project defaults and per-task overrides. Display the selected mode and actual containment before execution. Local model tools are subject to the same policy as CLI agents; validate paths and guard side effects. Model-generated content and project files are untrusted inputs.

When the selected mode requires containment and it is unavailable, pause and clearly explain the missing capability. The user may explicitly enable a clearly labeled unrestricted mode under project/task policy; do not silently downgrade. Staged files, approvals, Git worktrees, Windows Job Objects and WSL2 alone do not constitute a filesystem or network sandbox. Platform isolation must be designed and verified separately. Warnings and mode descriptions must state the actual effective protections. Approval policy for commands, writes, Git operations and network actions must be specified per access mode after the source audit; do not infer that approval prompts alone enforce containment.

## 8. Network and offline operation

Bind to localhost by default. LAN access is explicitly enabled and requires authentication and HTTPS, supporting both user-supplied and app-generated certificates. Document client trust and certificate lifecycle; never imply a self-signed certificate is automatically trusted. No unauthenticated LAN mode. Protect mutating browser requests against cross-origin abuse, validate host/origin, protect tokens and apply least privilege. Exact local authentication and LAN certificate implementation are implementation decisions subject to security testing.

The board, local tasks and local-model workflows must work without internet when the separately managed LiteLLM server and selected model are locally available. Remote clone, cloud agents and other network-dependent features may be unavailable. Never silently fall back to cloud.

## 9. Persistence, retention and recovery

Use persistent storage for board configuration, events, run state, approvals, provider choices, review outcomes and conversations; select technology by ADR. New projects use a fresh workspace; importing upstream workspace databases is later work. Default retention is indefinite until deleted, with configurable project policy. Deleting history must clearly describe scope and handle associated records; define backup and WAL behavior once storage is selected.

On restart, automatically resume from the last safe checkpoint. Persist operation intent and completion and reconcile external side effects before repeating them. Never blindly repeat an ambiguous command, push, approval or other non-idempotent operation. Pause for user resolution when outcome or authorization cannot be established. Reacquire locks safely and record recovery events.

## 10. First vertical slice and acceptance

1. Developer starts the service on Windows using documented steps; CI exercises core tests on Windows, Linux and macOS.
2. User opens the authenticated local UI, creates a project from a local folder and creates a card.
3. User configures a separately running LiteLLM endpoint and model without committing credentials; the app reports connectivity/capability errors.
4. Coordinator produces a minimal plan and role assignment; user approves. One local worker performs bounded work with explicit access policy and observable events.
5. An independent review agent reviews the result at least once. User can inspect progress, review, proposed changes and history, and accept or reject.
6. Restart and failure scenarios preserve state; ambiguous effects pause rather than repeat. A project progress file records concise status and is ignored locally for Git projects.

The first slice may use a minimal board and single worker, but its interfaces must not preclude the broader MVP. Explicitly identify unimplemented capabilities in the UI and release notes. No unrestricted or remote execution is implied by the first slice.

## 11. MVP verification and release gates

Automate domain, persistence, routing, isolation and policy tests on all three OSes. Add end-to-end tests for project creation, Git clone with existing credentials, board flow, coordinator approval, parallel worktree conflicts, review, cloud handoff limits, retention/deletion, restart recovery, offline use and LAN authentication/TLS. Test shell/command safety, traversal and symlink boundaries, event/log redaction and safe failure when containment is missing. Exercise Codex, Claude when available, and LiteLLM with documented versions; use deterministic test doubles in CI and real integration tests where credentials and environments permit. Report untested capabilities and supported platforms honestly.

## 12. Implementation decisions still needed

Choose Node version, web/server frameworks, database and migration mechanism; identify precise upstream access-mode semantics; define default concurrency/runtime and stuck thresholds; select isolation backends and unrestricted-mode confirmation; choose coordinator/reviewer provider defaults; specify Git clone URL validation, local authentication and certificate lifecycle; define progress-log filename and atomic multi-worktree coordination; define integration strategy and compatibility matrix for the selected CLI and LiteLLM versions. Record decisions and security tradeoffs in ADRs before implementing dependent capabilities.

## 13. Source-informed implementation requirements

A targeted comparison is recorded in [source comparison](source-analysis/source-comparison.md), with source links and verification cases. It strengthens the agreed design without changing the owner's choices:

- For planned writes, produce and validate a structured read-only plan of operations, canonical paths, dependencies and verification resources; reserve conflicting paths and shared resources and revalidate before integration. Start with conservative project-wide reservation if necessary; do not enable parallel writes without tested coordination.
- Track base/current/proposed versions and conflicts. Validate path, link and file-type behavior on each platform; preflight changes, detect concurrent mutation, and report incomplete rollback. Worktrees and staging are not sandboxes.
- Model file scope, approval policy and effective platform containment independently. On delegation, retries, handoff and recovery, effective access cannot widen beyond approved authority. Automatic approval remains subject to hard policy and provider support.
- An independent review invocation has read-only access by default and reports findings, evidence, checks actually performed and limitations. Persist blocked questions and pending approvals as explicit states; user acceptance remains separate.
- Gate child work on durable ownership/lease registration where feasible; reconcile process identity, locks, approvals and side effects on restart. Automatically resume only when safety is established; otherwise pause. Source interruption recovery is a fallback, not evidence of exactly-once execution.
- Construct a minimal per-engine child environment and prevent credential leakage. Do not impose the source's subscription-only authentication rules; detect supported auth and optional provider availability.

## 14. Source implementation reuse

Follow the [source reuse plan](source-analysis/source-reuse.md): use Git worktrees and Git's merge implementation; adapt relevant upstream write-plan contracts, agent protocol cases, review templates and test scenarios; evaluate selective reuse of the upstream browser UI through a measured spike. Translate the source's Swift orchestration and safety algorithms into the chosen cross-platform core rather than requiring a macOS-only Swift build. Preserve source provenance and applicable notices. Source PWA/relay compatibility and workspace import remain later goals. Every candidate must pass platform, security and behavior tests before adoption.
## 15. First-deliverable decisions

The [first-deliverable scope](first-deliverable-pack/first-deliverable-spec.md) records how the owner Q&A applies to M0. The [first deliverable pack](first-deliverable-pack/README.md) supplies the technical contracts and acceptance matrix. Follow the [M0 decision record](decisions/0002-first-deliverable.md) for design choices and the evidence required before enabling capabilities. Broader MVP scope remains governed by this specification.
