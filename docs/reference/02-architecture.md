# 02 — Architecture Breakdown (current system)

> Diagrams referenced here live in [diagrams/](diagrams/README.md).
> C4 levels: [L1 context](diagrams/c4-l1-context.puml) · [L2 containers](diagrams/c4-l2-containers.puml) ·
> [L3 desktop](diagrams/c4-l3-desktop-components.puml) · [L3 relay+phone](diagrams/c4-l3-relay-mobile-components.puml) ·
> [L4 core code](diagrams/c4-l4-core-code.puml) · [L4 mobile code](diagrams/c4-l4-mobile-code.puml).

## 1. Architectural style

The system is a **local-first, single-process desktop application** with two thin network
fronts (LAN HTTP server, outbound relay WebSocket) and two optional external processes
(the agent CLIs). There is no backend service of its own: the Mac _is_ the server.

Principles observable in the code:

1. **The owner's machine owns the data.** Board state, history, documents and tokens live in
   `~/Library/Application Support/AI Command Center/`; nothing is required to run the product.
2. **Agents are dumb, the app is the brain.** Codex/Claude CLIs are spawned as
   one-shot processes with constructed prompts and strict argument sets; all state,
   scheduling, retry, approval and review logic lives in the app.
3. **Everything is recoverable.** Runs write on-disk process leases before starting; a crash
   or quit leaves detectable orphans that the Coordinator converts into "interrupted" history
   entries and restored drafts.
4. **Least privilege by construction.** Env scrubbing, sandbox flags, approval policies,
   file-level write plans, staged edits, path-conflict locking, constant-time token compare,
   E2E-encrypted relay frames.
5. **UI is a projection.** All views read `Workspace` (store) and `Agents` (orchestrator)
   via `@Published`/`@ObservedObject`; no view owns state except ephemeral UI state.

## 2. Layer map (C4 L2/L3 summary)

```
┌────────────────────────── macOS desktop app (binary "Buro", SwiftUI+AppKit) ─────────────────────────┐
│                                                                                                       │
│  Presentation      Desk · CardDetail · CoordinatorView · Statistics · ArchivePanel · panels · Style   │
│                    ThemeManager/LanguageManager · ReleaseHistory · Portrait/Markdown widgets           │
│  ─────────────────────────────────────────────────────────────────────────────────────────────────    │
│  Orchestration     Agents (registry, queues, writer locks, approvals)                                 │
│                    CardRun (per-card run state machine, team modes, phases, replanning)               │
│                    Coordinator (orphan monitor) · RunClock/RunTimer · UsageLimits (quota-aware pick)  │
│  ─────────────────────────────────────────────────────────────────────────────────────────────────    │
│  Agent adapters    Job (process lifecycle) · AgentOutput (JSONL parser) · LocalCLI (discovery/args)   │
│                    CodexAppServer (JSON-RPC over stdio) · ClaudeApprovalChannel · WritePlan/Schema    │
│  ─────────────────────────────────────────────────────────────────────────────────────────────────    │
│  Safety            WriteIsolation (sandbox-exec) · StagedEdits (copies + 3-way merge) · WriteScope    │
│                    RunProcess (leases/gates) · ScratchDirectory · AtomicFile                          │
│  ─────────────────────────────────────────────────────────────────────────────────────────────────    │
│  Domain/Store      Workspace (ObservableObject) · Board/Project/Area/Card/Activity · WorkspaceDatabase│
│                    (SQLite) · UserProfile · Documents/TaskDocuments · TaskArchive (FTS5)              │
│  ─────────────────────────────────────────────────────────────────────────────────────────────────    │
│  Network fronts     MobileServer/MobileBridge (NWListener :8765) · MobileAPI (JSON)                   │
│                    RemoteMobile (WSS client → relay) · RelayCrypto (ECDH+AES-GCM) · Keychain          │
│                    ProjectToolSession (embedded MCP server, 127.0.0.1) · ProjectBrowser (WKWebView)   │
│                    ProjectRemoteTools (SSH/FTP) · Voice/Speech (dictation)                            │
└───────────────────────────────────────────────────────────────────────────────────────────────────────┘
        │ spawns (Process)                    ▲ HTTP (LAN)                 ▲ WSS (outbound)
        ▼                                     │                            │
  codex / claude CLI  ◄── JSONL / JSON-RPC ──┘                    Relay (Node.js, self-hosted)
  project folder (reads/writes under guard)                        Android shell (WebView+OkHttp)
                                                                  Phone PWA (vanilla JS)
```

## 3. Domain model (logical breakdown)

Diagram: [domain-model.puml](diagrams/domain-model.puml) · state machine:
[card-state-machine.puml](diagrams/card-state-machine.puml).

| Type         | File                          | Role                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------ | ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Board`      | `Sources/Workspace.swift:297` | root aggregate: `projects`, `cards`, `agentCatalogue`; Codable v1/v2 migration; `refreshAgents()` reconciles per-project area copies against the global agent catalogue by identity (area name + agent name)                                                                                                                                                                                               |
| `Project`    | `:58`                         | name, **folder** (absolute path on disk), area order, backdrop, archive policy, connections (browser/SSH/FTP), default full-access flag                                                                                                                                                                                                                                                                    |
| `Area`       | `:33`                         | an _agent_: area name + agent name (identity), `RoleKind` (support/development/marketing/custom), rules text, default engine, model/effort defaults, prompt templates per `PromptPart`, team mode, rounds, approval policies per engine, `canEditProjectFiles`                                                                                                                                             |
| `Card`       | `:148`                        | a _task_: project/area refs, title/detail/reference/source, `Stage`, engine + per-engine model/effort/speed, team mode/rounds, file-access overrides, draft text, `@TaskActivity activity` (lazy DB-backed), documents, `queuedMessages` (messages that arrive while a run is active), `remoteMessages` (idempotency for relay sends), `pendingHandoff`, `unreadResultID`, `running`, `interruptedCommand` |
| `Activity`   | `:115`                        | one history/conversation entry: label (Поручение/Запуск/Codex/Claude/Прервано/...), text, role (Вопрос/Итог/...), run id, requested/reported model, effort/speed, token usage + per-model measurements, worked seconds                                                                                                                                                                                     |
| `Stage`      | `:9`                          | `inbox → queued → active → awaitingAnswer → review → done`; `awaitingAnswer` is persisted by the orchestrator when a run finishes with a question (`Runs.swift` finish path) or crash recovery restores one (`recoverAfterRestart`); `Agents.stage(for:)` additionally overlays pending approvals and queue state on the stored stage; `columns` vs `manual` assignability                                 |
| `Engine`     | `:4`                          | `codex` \| `claude` — the only two agent engines today (extension point for local AI: see 04)                                                                                                                                                                                                                                                                                                              |
| `TeamMode`   | `Sources/Prompts.swift:48`    | `single, automatic, parallel, sequence, rounds, peerReview`; `plan(first:limit:)` builds the `[[Engine]]` step plan; `resolved(writing:)` downgrades write-unsupported modes to `single`                                                                                                                                                                                                                   |
| `TokenUsage` | `Workspace.swift:76`          | input/cachedInput/output/total with engine-specific init semantics (Codex cache included in input; Claude cache separate)                                                                                                                                                                                                                                                                                  |

Identity rules that matter:

- An `Area` stored inside a `Project` is a _copy_; the authoritative record is `agentCatalogue`
  keyed by `catalogueID`, reconciled by `AgentIdentity(area, name)`.
- A `Card` is unique by `(project, source, reference)` when imported from feeds/tickets
  (`Workspace.merge`), and by `id` otherwise.
- Activity entries are keyed by UUID; remote messages reuse that UUID as an idempotency key
  (`remoteMessages[id] = queued`).

## 4. Orchestration engine (`Runs.swift`, `Agents.swift`)

Diagram: [c4-l4-core-code.puml](diagrams/c4-l4-core-code.puml) · sequences:
[flow-task-execution.puml](diagrams/flow-task-execution.puml),
[flow-team-modes.puml](diagrams/flow-team-modes.puml).

### 4.1 `Agents` — the registry/scheduler

`Agents` (`Runs.swift:345`, `ObservableObject`, `@MainActor`) holds:

- `runs: [cardID: CardRun]` — live runs.
- `queued: [projectID: [QueuedAnalysis]]` — per-project FIFO analysis queue (used for
  ticket/feed triage: one batch run per project at a time, `batchRunning`).
- `writers: [cardID: RunResources]` — **write locks**: the set of paths a running writer
  holds; `activeConflict` detects overlapping `WriteScope` roots between concurrent runs and
  blocks the later starter (or queues it in `waitingWriters`).
- `approvals: [cardID: [AgentApproval]]` — pending permission requests surfaced in UI/phone.
- `progress`/`started`/`quotaUntil` — published status strings, run timers (paused while
  queued/awaiting answer), per-engine quota cooldowns.
- Injected `execute: Runner` closure and `isolation` — the seam used by tests to replace real
  CLI execution; production wires `Job.run` and `WriteIsolation`.

Public surface: `launch`, `launchNewCard`, `launchHandoff`, `enqueue`, `enqueueMessage`
(queue a follow-up while running), `stop`/`stopAll`, `answerApproval`, `stage(for:)`
(computed stage incl. queued/awaiting), `coordinatorRuns`/`coordinatorRecheck`/`coordinatorCancel`.

### 4.2 `CardRun` — the per-card run state machine

`CardRun` (`Runs.swift:5`) is one execution of one card. Key fields and behavior:

- **Plan**: `plan: [[Engine]]` built by `TeamMode.plan` (e.g. rounds → `[[codex],[claude]] × N`);
  `step` advances through it; `round` = `step/2+1`.
- **Phases**: `implementation → verification` for write runs; `planning`/`planned` flags gate
  the pre-step in which the agent produces a `WritePlan` (read-only, structured JSON output).
- **Access**: `access(for:)` merges card/area policies with the continuation access from the
  previous step (approvals never escalate: `never` wins, then `onRequest`, else `automatic`).
- **Prompts**: `prompt(for:scratch:)` assembles the final CLI prompt from
  read/write bases (project instructions + agent rules + prompt templates), stage bounds
  (allowed write paths), plan paths, draft-edit instructions, verification checklist,
  consensus/handoff/transfer markers (`[HANDOFF:DEVELOPMENT]`, `[BLOCKED]`,
  `BlockingQuestion.instructions`).
- **Results**: `accept(_:from:)` parses round verdicts (`RoundDecision`: agreement/difference/
  conclusion) and decides whether to continue rounds or emit the final answer.
- **Accounting**: carried tokens across steps without history entries (`recordTokens`,
  `withTokens`), worked-time segments (`takeSeconds`), per-engine worker activity feed
  (`reportActivity`, last 3 entries).
- **Cancellation**: `stopped` flag + `Job.cancel()` (SIGINT → SIGKILL after 2 s on the
  process _group_).

### 4.3 Run lifecycle (summary)

`launch` validates card/area/engine permissions → builds `CardRun` → persists
`running=true`, `stage=active`, `interruptedCommand=command`, appends the "Поручение"
Activity (or reuses the remote UUID) → `begin(run)`:

- `automatic` mode → `selectWorker` reads `UsageLimitSnapshot` (Codex/Claude quota windows)
  and picks the engine with remaining quota; if both exhausted → failed run with history entry.
- write runs → join `waitingWriters` queue; `start` may first run `preparePlan`
  (read-only plan step) when the access level is `planned`.
- `startStep` spawns `Job.run` per plan step, streaming progress into `progress[cardID]`,
  updating worker activity, and on completion feeding `accept` → next step or `finish`.

`finish` writes the result Activity (role Итог/Вопрос), sets `unreadResultID` for questions,
moves the card to `review`/`awaitingAnswer`, releases write locks, plays the completion sound,
and records token/time totals.

### 4.4 Queues and messaging while running

- `enqueue(ids:)` — triage queue (per project, one batch at a time; version-checked against
  `feedContext` so stale tickets are skipped).
- `enqueueMessage` — owner sends a new instruction while a run is active: stored as
  `queuedMessages` on the card, merged into the draft of the _next_ run
  (`restoreQueuedMessages`). Phone sends with a `remoteID` record idempotency.

## 5. Agent integration (`Agents.swift`, `CodexAppServer.swift`)

Diagrams: [c4-l4-core-code.puml](diagrams/c4-l4-core-code.puml),
[flow-approvals.puml](diagrams/flow-approvals.puml).

### 5.1 `LocalCLI` — discovery, auth, arguments

- `path(engine)` — probes `~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin`, `PATH`,
  plus macOS app-bundle locations for Codex. **macOS-specific; the port must replace this.**
- `environment()` — deletes `ANTHROPIC_*`, `OPENAI_*`, `CLAUDE_CODE_USE_*`,
  `CLAUDE_CODE_OAUTH_TOKEN`, `CLAUDECODE`; prepends known bin dirs to `PATH`.
- `authenticated(engine:)` — `codex login status` / `claude auth status --json`; requires
  ChatGPT login / `claude.ai` subscription auth respectively; otherwise a localized error
  telling the owner to log in from Terminal.
- `args(engine:...)` — the full argument matrix (see table below). Codex runs
  `-a never exec --ignore-user-config --ephemeral --skip-git-repo-check --sandbox <mode> --json -`
  (prompt on stdin); Claude runs `-p --verbose --output-format stream-json
--include-partial-messages --no-session-persistence --strict-mcp-config --mcp-config <json>
--setting-sources ""` plus permission mode/tools.

| Access level         | Codex flags                                                                                   | Claude flags                                                                                     |
| -------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| read-only            | `--sandbox read-only`                                                                         | `--permission-mode dontAsk`/`acceptEdits`, tools `Read,Glob,Grep(,…)`                            |
| workspace-write      | `--sandbox workspace-write`                                                                   | `acceptEdits` + `Edit,Write` (+Bash for operations)                                              |
| planned-files        | sandbox replaced by `WriteIsolation.codexArguments` (sandbox-exec profile over staged copies) | `/bin/sh` wrapper via `WriteIsolation.claudeArguments`, `TMPDIR` redirected                      |
| full access          | `--sandbox danger-full-access`                                                                | `--permission-mode bypassPermissions --tools <all>`                                              |
| approvals on-request | app-server transport (`CodexAppServer`)                                                       | `--input-format stream-json --permission-prompt-tool stdio --permission-mode auto/default`       |
| approvals automatic  | app-server `auto_review` reviewer                                                             | `--permission-mode auto` (verifies `system/init` reports `permissionMode=auto`, else hard error) |

Model/effort/speed: Codex via `-c model_reasoning_effort=…`, `-c service_tier=…`,
`--model`; Claude via `--effort`, `--settings '{"fastMode":true}'`. Images via `--image`
(Codex) / prompt paths (Claude). Response schema via `--output-schema <file>` (Codex) /
`--json-schema` (Claude). Project MCP server injected via
`-c mcp_servers.buro_project.url=…` (Codex) / `--mcp-config` JSON (Claude).

### 5.2 `Job` — process lifecycle

`Job` (`Sources/Agents.swift:210`) wraps one CLI invocation:

- creates `$TMPDIR/Buro-<uuid>/` (0700) with `input` (prompt), `errors` (stderr file);
- optional `RunProcess` lease: rewrites the executable to `/bin/sh -c '<gate loop>; exec "$@"'`
  so the child waits until the parent records its **process group id** on disk (`authorize`),
  guaranteeing crash-detectability;
- starts optional `ProjectToolSession` (embedded MCP) and passes its URL into the CLI args;
- Codex + approvals ≠ never → delegates to `runCodexAppServer` (JSON-RPC over stdio);
- Claude + interactive approvals → `ClaudeApprovalChannel` writes prompt + answers to the
  child's stdin (stream-json control protocol);
- reads stdout line-by-line, feeds `AgentOutput.consume(_:engine:)`, reports progress
  (debounced 2 s per identical update), enforces the Claude `auto` mode invariant;
- cancellation: `SIGINT` to the group, `SIGKILL` after 2 s; `finishProcess` waits for the
  group to die and removes the lease;
- returns the parsed answer or throws (`BuroError`, `AgentQuotaExceeded`, `CancellationError`).

### 5.3 `AgentOutput` — dual-engine JSONL parser

One parser handles both event streams (`Sources/Agents.swift:106`):

- **Claude**: `system/init` (permission mode, fast mode), `rate_limit_event` (quota),
  `result` (answer/usage/`modelUsage` per model, `is_error`, `structured_output`),
  `stream_event` (message_start, content blocks, thinking/text deltas), `assistant`
  (tool_use → command progress, model), `user` (tool_result → command finish).
- **Codex**: `thread.started`, `item.started/updated/completed` (reasoning summaries,
  command_execution with exit codes, agent_message), `turn.completed` (usage),
  `turn.failed` / `error` (failures, quota detection).

Quota detection (`AgentQuotaExceeded.detect`) recognizes provider messages and sets
`quotaUntil[engine]`, which the scheduler honors before starting new runs.

### 5.4 `CodexAppServer` — interactive Codex transport

`Sources/CodexAppServer.swift` speaks Codex's **app-server JSON-RPC over stdio**
(`JSONLineWriter`, newline-delimited JSON, `F_SETNOSIGPIPE`): initialize → thread/turn
start → streamed items → `approval/requested` handling mapped into `AgentApproval`
(including `CodexApprovalResources.permissionWrites`/`patchWrites` → `RunResources` path
sets used for write-lock accounting) → final answer/usage. This transport exists because
plain `codex exec -a never` cannot surface approvals; it is the Codex analogue of Claude's
stdio permission-prompt tool.

## 6. Safety model (approvals, sandbox, write isolation)

Diagram: [flow-approvals.puml](diagrams/flow-approvals.puml),
[flow-write-isolation.puml](diagrams/flow-write-isolation.puml).

Three orthogonal axes (`AgentApprovals.swift`):

1. **File access** (`AgentFileAccess`): `readOnly` → `workspace` → `planned` (file-level
   parallel writes) → `full` (danger-full-access / bypassPermissions).
2. **Approval policy** (`AgentApprovalPolicy`): `onRequest` (default) → `automatic`
   ("confirm for me"; Codex `auto_review`, Claude `auto` permission mode) → `never`.
3. **Team mode** (`TeamMode`): whether writing is allowed at all (`resolved(writing:)`).

`AgentRunAccess` combines sandbox + approvals + `plansFiles` per run and per step;
continuation steps never escalate beyond the owner-approved access of step 1.

**Write isolation pipeline** (for `planned` access, the default for interactive writes):

1. _Plan step_: read-only run with `WritePlan.schema` structured output →
   `WritePlan{kind, changes[edit/create/delete/move], dependencies, checks, reason}`.
   `kind` ∈ files/folder/operation/read/question decides the path forward
   (`WritePlan.files(in:)` validates paths inside the project root).
2. _Reservation_: `CardRun.configureReservation` computes `StageFiles` (the allowed set)
   and takes the **write lock** (`writers[cardID]`, conflict-checked via `WriteScope`).
3. _Staged run_: agent works on **copies** in `$TMPDIR/Buro-edits-<uuid>` (`StagedEdits`
   records base versions); Claude is wrapped so writes are redirected; Codex gets a
   `sandbox-exec` profile (`WriteIsolation.codexFilesystem`) allowing only staged paths.
4. _Merge_: `StagedEdits` performs a **3-way merge** (base/current/proposal) back into the
   canonical folder; conflicts surface as `StagedEdits.Conflict` and block the merge
   (`mergeAttempts`); the owner approves the result via the UI.
5. _Verification step_: second run executes the planned check commands inside the sandbox
   with `TMPDIR` redirection, one attempt per command, reporting done/blocked/failed.

**Approvals at runtime**: CLI asks → `AgentApproval` (token, engine, title, reason,
details, writeResources, reply closure) → published into `Agents.approvals` → UI panel
(`AgentApprovalPanel`) or phone → `answerApproval`: on _allow_, the requested paths are
added to the writer lock (refused if another run holds a conflict or a previous run's
process is still alive); on _deny_, the CLI is told so and continues within its rights.
Project-tool state changes go through the same gate (`ProjectToolSession.requireApproval`,
90 s timeout → deny).

**Process-level guarantees**: `RunProcess` leases (gate before exec), process-group
signals, `AtomicFile` writes for token/lease files, 0700/0600/0400 permissions,
constant-time `MobilePairing.matches`.

## 7. Persistence

Diagram: [flow-persistence-recovery.puml](diagrams/flow-persistence-recovery.puml) ·
schema page in `logical-models.drawio`.

`WorkspaceDatabase` (`Sources/WorkspaceDatabase.swift:163`) — raw SQLite3 C API, WAL,
FK on, `busy_timeout 3000`, `user_version` schema migration:

```sql
configuration(id PK CHECK(id=1), payload BLOB)            -- Board minus cards (projects+catalogue, JSON)
tasks(id TEXT PK, position INT, project, source, reference, title,
      archived_at REAL, running INT, has_activity INT,
      completed_run TEXT, payload BLOB)                   -- card JSON w/o activity + indexed columns
  INDEX working_tasks(position) WHERE archived_at IS NULL
  INDEX archive_by_project / archive_by_date / archive_by_source / completed_runs
task_activity(id PK REFERENCES tasks(id) ON DELETE CASCADE, payload BLOB)  -- [Activity] JSON
archive_search FTS5(id UNINDEXED, content)                -- searchable archive text
```

- Cards are stored as **JSON blobs** plus extracted index columns; the activity array is
  split out and **lazy-loaded** through `ActivityReference`/`@TaskActivity` + an NSCache
  (64 entries / 12 MB) so the board loads fast.
- `Workspace.change` is the single mutation path: apply-to-copy → diff → transaction
  (config blob and/or task rows) → publish. Drafts are debounced (400 ms) and flushed on
  quit. Position moves avoid full rewrites (`movePosition`, `compactPositions`).
- Archiving moves rows (keeps `archived_at`), indexes text into FTS5, supports restore,
  auto-archive after N days (`archiveOverdue`, batches of 32).
- Legacy migration: `workspace.json` (Codable Board v1/v2) is imported on first run.

## 8. Mobile access — LAN (`MobileBridge`, `MobileAPI`)

Diagram: [flow-mobile-lan.puml](diagrams/flow-mobile-lan.puml) ·
[c4-l3-desktop-components.puml](diagrams/c4-l3-desktop-components.puml).

- `MobileServer` — hand-rolled HTTP/1.1 over **Network.framework** (`NWListener`,
  TCP, any interface; port default **8765**, configurable; 2 MiB body limit; 20 s response
  timeout; one exchange per connection; answers built on the **main queue** so board state
  is read without locks).
- `MobilePairing` — 32-hex token in `mobile-token` (0600); delivered once via
  `http://<mac>:8765/?token=…` (QR shown in `MobileAccessPanel`); Bearer header or `?token=`
  afterwards; constant-time compare; token can be renewed (invalidates old links).
- `MobileAPI` — the phone's view of the board: `GET /api/board` (projects, stages, card
  summaries with live timers, pending counts), `GET /api/cards/<id>` (detail + messages +
  approvals), `POST …/message` (send or queue; `requestID` idempotency for remote),
  `POST …/approval` (allow/deny), `POST …/stop`, `POST …/viewed`. Static assets
  (`Resources/Mobile/*`: index.html, app.js, app.css, PWA manifest, portraits) are served
  with `max-age=600`; JSON is `no-store`. The phone hides project folders (`folder` only
  in non-remote mode) — **access checks and run launching stay on the Mac**.
- The same PWA runs inside the Android shell (assets bundled at Gradle build time via
  `copyPhoneAssets`), served from `https://appassets.androidplatform.net` with a strict CSP;
  the native side adds QR scanning, OkHttp and the WebSocket used by the relay mode.

## 9. Remote access — relay (`RemoteMobile`, `RelayCrypto`, `Relay/`)

Diagrams: [flow-relay-remote.puml](diagrams/flow-relay-remote.puml),
[c4-l3-relay-mobile-components.puml](diagrams/c4-l3-relay-mobile-components.puml).

**Design: the relay is a dumb router.** It never sees board data, never terminates the
agent protocol, and stores only SHA-256 hashes of credentials.

- _Registration_: operator runs the relay (Docker/Caddy), issues a **bootstrap code**
  (`admin.mjs`, 10 min TTL) → Mac (`RemoteMobile.register`) POSTs it to
  `/v1/hosts/register` → receives `{id, token}` (43-char base64url bearer) + generates a
  **P-256 key pair** stored in Keychain (`buro-relay-host-v1`).
- _Pairing_: Mac issues a **pair code** (`/v1/host/pair-code`, 5 min TTL) → encoded into a
  `buropair://connect?relay=…&code=…&host=…&key=…` link (QR) → phone registers as a device
  (`/v1/devices/register`, ≤ 16 per host, 15 min unapproved TTL) → **Mac must approve** the
  device (`/v1/host/devices/<id>/approve`), which pins the device's public key.
- _Connection_: both sides hold outbound WSS to `/v1/connect` (Bearer token; 20 s ping
  heartbeat; exponential backoff 1→30 s; relay enforces binary frames, 2 MiB payload).
- _Framing & crypto_ (`RelayCrypto.swift` / `relay-crypto.js`): every binary frame is
  `16-byte device UUID || AES-GCM(nonce+ct+tag)`. Keys derive from ECDH(P-256) shared
  secret via HKDF-SHA256, salt `buro-relay-v1`, info `"<host>:<device>:<direction>"`,
  producing **separate request/response keys** (direction separation). The relay only
  routes frames by the UUID prefix and cannot decrypt them.
- _Protocol over the tunnel_ (`RemoteMobile.receive`): `hello` → `ready(session)`; then
  `request{index, method, path:/api/…, body}` → Mac calls
  `MobileAPI.respondAuthenticated(remote:true)` → `response{body, status}`. Monotonic
  `index` per session prevents replay; replies > 1.5 MB are rejected with a hint;
  POST 200 responses are collapsed to `{"accepted":true}` when too large.
- _Revocation_: deleting a device on the Mac (or relay) drops its key pin and terminates
  the socket; `host`/`device` online events keep the UI honest.

Relay server internals (`Relay/server.mjs`, `store.mjs`): Node ≥ 22 built-in
`node:sqlite` (STRICT tables `hosts`, `codes`, `devices`), `ws` WebSocketServer,
`umask 0o077`, read-only Docker image, cap-drop, healthcheck, Caddy/traefik TLS examples,
`relay.test.mjs` + `Tests/remote-mobile.mjs` unit tests. Deployment has **no preconfigured
endpoint** — the owner supplies their own HTTPS relay URL.

## 10. Project tools — embedded MCP server (`ProjectToolSession`)

Diagram: [flow-project-tools.puml](diagrams/flow-project-tools.puml).

Per run, if the project has configured connections (browser origin / SSH host / FTP root),
the app starts a **local MCP server** (reuses `MobileServer` on `127.0.0.1:<ephemeral>`,
path token `/mcp/<64-hex>`, Origin header rejected, Host header pinned) and injects it
into the CLI (`-c mcp_servers.buro_project.url=…` / `--mcp-config`). Tools:

| Tool                               | Effect                                      | Approval                    |
| ---------------------------------- | ------------------------------------------- | --------------------------- |
| `browser_open`, `browser_snapshot` | read-only WKWebView (`ProjectBrowser`)      | none                        |
| `browser_click`, `browser_fill`    | state-changing web actions                  | **yes** (on-request policy) |
| `ssh_run`                          | remote command via `ProjectRemoteTools.ssh` | **yes**                     |
| `ftp_list`, `ftp_read`             | read ≤ 256 KiB via FTP/FTPS                 | none                        |
| `ftp_upload`                       | write ≤ 256 KiB                             | **yes**                     |

Under `never` policy only read-only tools are exposed; under `automatic`, state-changing
tools are excluded from `--allowedTools` but still gated by `requireApproval` at call time
(90 s timeout → deny). One tool call at a time per session; job cancellation tears it down.

## 11. Crash recovery & Coordinator (`Coordinator.swift`, `RunProcess.swift`)

Diagram: [flow-persistence-recovery.puml](diagrams/flow-persistence-recovery.puml).

- While running: each agent process group id is recorded in `run-processes/<instance>-<uuid>`
  _before_ the gate file releases the child (`RunProcess.wrap/authorize`).
- On launch/periodically: `Coordinator.refresh` scans leases of **previous app instances**,
  checks `kill(-pid, 0)` liveness; `Agents.coordinatorRecheck(recover:true)` →
  `Workspace.recoverInterruptedRuns` → `Card.recoverAfterRestart`:
  - interrupted run with a recoverable question → restore draft, stage `awaitingAnswer`;
  - interrupted run otherwise → append "Прервано" history entry, restore queued/draft
    command, stage `review`;
  - stale `active` without run → back to `queued`.
- The Coordinator view (`CoordinatorView`) lists every live/queued/orphaned run with wait
  reasons, blockers (write-lock owner), and stop/dequeue actions.
- `install.sh` reuses the same SQLite read to refuse updates while runs are active.

## 12. Cross-cutting concerns

- **Concurrency model**: everything owner-facing is `@MainActor`; CLI processes run off-main
  (`Process` + pipes); `Job` guards its mutable state with `NSLock`; DB access is main-queue
  only (mobile handler hops to main). No async/await in the CLI path — synchronous read
  loops with progress callbacks.
- **Localization**: `L()` keyed by Russian source strings; `LanguageManager` (12 languages,
  `AppLanguage` with locale fixes, e.g. Latin digits for ar/ur); persisted enum raw values
  stay Russian by design.
- **Theming**: `ThemeManager` (light/dark/system), `Style.swift` color tokens (pine/ink/paper…),
  per-project backdrops (`ProjectBackdrop`).
- **Voice**: `Voice`/`ContinuousDictation`/`LegacyDictation` over Speech framework +
  `DictationDictionary` (phrase corrections); results land in editable text before launch.
- **Statistics**: `Statistics.swift` + Swift Charts — token and time breakdowns by engine/
  model/project over measured activity (`MeasuredActivity`, `TokenBreakdown`).
- **Agent exchange**: `.aiagent` files (`AgentTransfer`, format `buro-agent` v1, ≤ 1 MiB)
  export/import one agent; automatic approval is downgraded on import unless the receiver
  explicitly accepts it (security-by-default in sharing).
- **Tickets/feeds**: `TicketContent`/`TicketViews` + `feedContext/feedGroup/feedOpen` model
  support-ticket flows (source `ticket:…`), triaged through the per-project analysis queue.

## 13. Key architectural decisions (ADRs, compressed)

| #   | Decision                                                                 | Alternatives rejected                        | Why                                                                                                                               |
| --- | ------------------------------------------------------------------------ | -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Single Swift binary built by `swiftc`, no SPM/Xcode project              | SPM executable, Xcode project                | zero-dependency reproducible build, trivial local signing; cost: macOS-only, no module boundaries enforced by the package manager |
| 2   | SQLite with JSON blob payloads + indexed columns                         | fully normalized schema                      | schema stability across versions; activity lazy-loading; FTS5 archive; single-file backup                                         |
| 3   | Orchestration in-process (no daemon)                                     | launchd service + client                     | simplicity for a personal tool; cost: board unavailable when app quits (mitigated by phone-over-relay only while app runs)        |
| 4   | Agents = CLI subprocesses with JSONL, not API SDKs                       | direct OpenAI/Anthropic APIs                 | owner keeps subscription billing & CLI features (sandbox, auth); cost: two transports to maintain                                 |
| 5   | Approvals via CLI-native mechanisms (app-server / stdio prompt tool)     | wrapping with OS sandbox only                | keeps provider semantics; cost: deep coupling to both CLIs' protocols                                                             |
| 6   | Relay = opaque router + E2E crypto, self-hosted, no default endpoint     | vendor cloud relay, STUN/TURN P2P            | privacy, zero vendor lock, trivial audit surface; cost: owner must host                                                           |
| 7   | Phone UI = PWA served by the Mac, Android shell adds native capabilities | native iOS/Android apps                      | one UI codebase, instant updates from the Mac; cost: WebView limits (fine for board+chat)                                         |
| 8   | Write isolation via plan → stage → 3-way merge + `sandbox-exec`          | trust CLI sandbox alone, or full-access mode | parallel multi-agent writes without clobbering; cost: macOS-only sandbox layer (staged-edit fallback exists)                      |
| 9   | Russian source language for UI keys and persisted stage raw values       | English keys                                 | original market; cost: migration burden on any rewrite (decide early — see 04 §5)                                                 |
