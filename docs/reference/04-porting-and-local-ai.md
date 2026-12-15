# 04 — Porting to Windows/Linux & Local AI Design

> Goal: run AI Command Center on **Windows and Linux** (in addition to macOS) and add
> **local AI functionality** (tasks executed by locally-hosted models).
> Target-architecture diagrams: [target-context.puml](diagrams/target-context.puml) ·
> [target-containers.puml](diagrams/target-containers.puml) ·
> [target-components.puml](diagrams/target-components.puml) ·
> [target-local-ai.puml](diagrams/target-local-ai.puml) (draw.io: `target-architecture.drawio`).

## 1. Why the port is harder than it looks — and why it is still very doable

The product logic is ~60% platform-independent: domain model, SQLite store, orchestration
state machines, JSONL parsing, HTTP/WS protocols, crypto. The platform-bound parts are:

1. **The UI** — SwiftUI + AppKit (~7k of 16.5k Swift LOC). No cross-platform equivalent;
   must be rebuilt on a web or native-cross-platform toolkit.
2. **macOS-only system APIs** — sandbox-exec, Keychain, NWListener, WKWebView, Speech,
   Swift Charts, AppKit panels, NSCache, UserDefaults, security-scoped bookmarks.
3. **The build** — `build.sh` compiles for `arm64-apple-macos15.0` with `swiftc`.
4. **Hardcoded paths/assumptions** — CLI discovery paths, `/bin/sh` wrappers, POSIX
   process groups, Russian persisted raw values.

Everything else (SQLite, JSON, HTTP, WebSocket, ECDH/AES-GCM, process spawning, file
staging/merging) has direct equivalents on all three platforms.

## 2. Platform dependency inventory

Per-module audit of what must change (file → dependency → replacement):

| Module                                                                          | macOS dependency                                      | Portability                                                                   | Replacement strategy                                                                                                                                               |
| ------------------------------------------------------------------------------- | ----------------------------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Workspace.swift`, `WorkspaceDatabase.swift`, `ActivityReference`, domain types | Foundation, SQLite3 C API, NSCache                    | **High** — logic is portable; SQLite identical everywhere                     | Keep model 1:1; NSCache → simple LRU; Foundation types → target language equivalents                                                                               |
| `Runs.swift` (Agents/CardRun), `Coordinator.swift`                              | Foundation, Darwin (`kill`, pgid)                     | **High** — pure orchestration; pgid works on Linux; Windows needs Job Objects | Port state machines as-is; isolate signal handling behind a `ProcessControl` interface                                                                             |
| `Agents.swift` (Job/LocalCLI/AgentOutput)                                       | Foundation, Darwin, `/bin/sh`, `Process`              | **High** for parsing; **Medium** for spawning                                 | JSONL parser ports directly; gate-wrapper shell script → per-platform launcher (sh / powershell / native); CLI discovery → configurable + per-platform probe lists |
| `CodexAppServer.swift`, Claude stdio channel                                    | Foundation, `fcntl(F_SETNOSIGPIPE)`, pipes            | **High**                                                                      | JSON-RPC over stdio is OS-neutral; fcntl flag is `cfg(unix)` only                                                                                                  |
| `WritePlan.swift`, `WriteScope.swift`, `StagedEdits.swift`, `AtomicFile.swift`  | Foundation, `realpath`, file I/O                      | **High** — staging+merge is already OS-agnostic                               | Port directly; this is the fallback safety layer on Windows                                                                                                        |
| `WriteIsolation` (sandbox-exec profiles)                                        | **macOS-only** `sandbox-exec`                         | **None**                                                                      | Linux: bubblewrap (bwrap) or Docker per run; Windows: WSL2 (reuse Linux path) or staged-edits-only mode + Job Object containment                                   |
| `RunProcess.swift`                                                              | POSIX process groups (`getpgid`, `kill(-pgid)`)       | **High** on Linux; **Medium** on Windows                                      | Linux: identical. Windows: Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, `TerminateProcess`, gate via named pipe/event                                     |
| `MobileServer/MobileBridge`                                                     | Network.framework NWListener/NWConnection             | **None** (API-bound)                                                          | Target-language HTTP server (axum/actix/hyper, or Express/Fastify, or net/http); same JSON contract                                                                |
| `MobileAPI.swift`                                                               | AppKit (NSColor for hex conversion)                   | **High**                                                                      | Logic portable; color conversion → pure function                                                                                                                   |
| `RemoteMobile.swift`, `RelayCrypto.swift`                                       | CryptoKit (P-256, HKDF, AES-GCM), Security (Keychain) | **High** for crypto; Keychain is OS-specific                                  | RustCrypto/ring or OpenSSL/libsodium; Keychain → `keyring` crate (Windows Credential Manager, macOS Keychain, Linux Secret Service) or encrypted file fallback     |
| `ProjectToolSession.swift` (MCP server)                                         | reuses MobileServer                                   | **High**                                                                      | Same design on the new HTTP stack; MCP is just JSON-RPC                                                                                                            |
| `ProjectBrowser` (WKWebView)                                                    | **WebKit/AppKit**                                     | **None**                                                                      | WebView2 (Windows), WebKitGTK (Linux), WKWebView (macOS) via Tauri/Electron webview or CEF; or headless browser (playwright) for snapshot/click tools              |
| `ProjectRemoteTools` (SSH/FTP)                                                  | Process + Foundation                                  | **High**                                                                      | SSH via `ssh` binary or libssh2; FTP via crate/lib                                                                                                                 |
| `Voice/ContinuousDictation/LegacyDictation`                                     | **Speech + AVFoundation**                             | **None**                                                                      | whisper.cpp (local — aligns with the local-AI goal) or platform STT; dictation dictionary logic ports                                                              |
| `Statistics.swift`                                                              | Swift Charts                                          | **None**                                                                      | Web charts (Chart.js/ECharts) in the desktop UI; data layer (MeasuredActivity) ports                                                                               |
| `Style.swift`, `ThemeManager`, portraits, Markdown widgets                      | SwiftUI/AppKit                                        | **None**                                                                      | Redesign as CSS design tokens (colors already named: pine/ink/paper/…); Markdown → existing JS renderers                                                           |
| All `*View.swift` (Desk, CardDetail, panels)                                    | SwiftUI                                               | **None**                                                                      | Rebuild as web UI; the **phone PWA already defines the JSON contract** — extend it                                                                                 |
| `Localization*.swift`                                                           | SwiftUI Text                                          | **High** for tables                                                           | Keep the 12 tables; move to JSON message bundles; **decision needed** on Russian-keyed strings (see §6)                                                            |
| `UserDefaults/@AppStorage`                                                      | Foundation                                            | **High**                                                                      | Settings JSON in the app dir (also makes settings portable/backupable)                                                                                             |
| `install.sh`, `build.sh`, `sign-local.sh`                                       | macOS tooling                                         | **None**                                                                      | Per-platform packaging: see §8                                                                                                                                     |
| `Relay/` (Node)                                                                 | Node ≥ 22, node:sqlite, ws                            | **Already cross-platform**                                                    | **No change** — runs on Windows/Linux/macOS as-is                                                                                                                  |
| `Android/`                                                                      | Android                                               | **Already cross-platform**                                                    | **No change**                                                                                                                                                      |
| `Resources/Mobile/` (PWA)                                                       | browser                                               | **Already cross-platform**                                                    | **No change**; becomes the seed of the desktop UI too                                                                                                              |

The design target is to keep Relay, Android and the PWA unchanged; verify compatibility end to end. The work is (a) the desktop UI,
(b) the daemon core port, (c) sandbox/STT/WebView replacements, (d) packaging.

## 3. Porting options

### Option A — Keep the Swift app, add per-platform ports (rejected)

Fork the codebase per OS or wait for Swift GUI on Windows/Linux. Swift on Windows/Linux
exists (server-side) but there is no production SwiftUI/AppKit; maintaining three UI code
bases for a solo project is the worst option. **Rejected.**

### Option B — Native cross-platform rewrite (Avalonia/.NET, Flutter, Qt)

One native codebase, three platforms. Best "native feel" (real menus, accessibility,
performance). Costs: full UI rewrite in a new paradigm, no reuse of the JS/PWA/Node assets,
process-control and sandbox work still per-platform, smaller hiring/assistant familiarity
for the existing code. **Viable if a native UX is a hard requirement.**

### Option C — Local daemon + web UI (recommended)

Split the product into:

1. **`buro-core` daemon** — a single cross-platform binary (Rust recommended; Go or
   Node acceptable) containing: store (SQLite), orchestration (ports of `Agents`/`CardRun`),
   engine adapters, safety layer, HTTP/WS API **with the same JSON contract as `MobileAPI`**,
   pairing, relay client, embedded MCP server. Can run headless (systemd/launchd/Task
   Scheduler service) — the board becomes optional.
2. **Desktop UI** — a web app (TypeScript) served by the daemon and hosted in a thin
   shell (Tauri v2 recommended; Electron/wails alternatives) _or opened in a browser_.
   It is simply another client of the daemon API — exactly like the phone PWA, but with
   the full Desk feature set.
3. **Phone & relay unchanged** — the PWA and Android shell keep working against the same
   API/relay; LAN mode now points at the daemon's port on any OS.

Why recommended:

- **Maximum reuse**: the phone PWA, its JSON contract, the Node Relay, the test style
  (executable test binaries → daemon integration tests), and the E2E crypto design all
  carry over untouched.
- **One UI codebase** for desktop + phone + (future) tablet/web.
- **Headless daemon** enables new deployments: run the board on a home server/NAS with
  local AI, attach from any device — directly supports the local-AI goal (§5).
- **Testability**: the orchestrator becomes a library with an API; the existing
  smoke/routing/modes tests map to daemon tests without UI.
- **Smallest binary & footprint** with Tauri+Rust (~10–20 MB vs Electron ~100+ MB);
  Rust's process/safety ergonomics fit a security-focused orchestrator.

Trade-offs accepted: webview rendering differences (WKWebView vs WebView2 vs WebKitGTK),
loss of some native polish (menus, shortcuts need re-implementation), TS+Rust two-language
codebase (mitigated: daemon is pure logic, UI is pure presentation).

### Decision matrix

| Criterion                    |     A: forks     | B: native rewrite |   C: daemon+web UI    |
| ---------------------------- | :--------------: | :---------------: | :-------------------: |
| Reuse of Relay/PWA/Android   |        ✗         |         ✗         |          ✓✓           |
| UI work                      |        3×        | 1× (new paradigm) | 1× (web, extends PWA) |
| Core logic port              | 0 (shared Swift) |       full        |      full (once)      |
| Headless/server deployment   |        ✗         |         ✗         |           ✓           |
| Native feel                  |        ✓✓        |        ✓✓         |           ✓           |
| Solo-dev maintainability     |        ✗         |         ~         |           ✓           |
| Footprint                    |        ~         |         ~         |      ✓✓ (Tauri)       |
| Local AI integration surface |      per-OS      |      per-OS       |      one daemon       |

**Recommendation: Option C with a Rust core + Tauri v2 shell.** If the team prefers one
language and already maintains Node (the Relay), a **Node/TypeScript core with an
Electron shell (Wails is a Go-based alternative)** is an acceptable variant of C — the architecture is identical,
only the daemon implementation language differs. The rest of this document is
implementation-language-neutral.

### 3.4 Can this be done _without touching the project core_?

A question worth answering explicitly, because it changes expectations for both goals
(local LLM, Node-based Linux/Windows UI). Short answer: **for Linux/Windows, no — some
refactoring is unavoidable, but it is a port, not a redesign. For local LLM on macOS, a
zero-core-touch hack exists but is not recommended.**

**Why the existing core cannot be reused as-is on Windows/Linux:**

1. **There is no core/UI boundary today.** It is one Swift binary, one module: `Desk.swift`
   and `Runs.swift` compile together; the only API-like surface (`MobileAPI`) is an
   in-process Swift class served over `NWListener` — Apple-only. The authenticated mobile HTTP API is available to an
   external Node UI, but it does not necessarily cover all desktop features.
2. **Apple-only imports live inside "core" files**, not just UI: `Darwin` (Runs, Agents,
   CodexAppServer, RunProcess), `Network.framework` (MobileBridge), `CryptoKit` +
   `Security`/Keychain (RelayCrypto, RemoteMobile), `Speech`/`AVFoundation` (Voice),
   `AppKit` (MobileAPI color conversion, panels), Swift Charts (Statistics).
3. **The build** targets `arm64-apple-macos15.0` via a raw `swiftc` invocation.
4. **Swift-on-Windows/Linux does not rescue this**: the toolchains exist, but none of the
   frameworks above exist there and Foundation has gaps. You would still replace the HTTP
   server, crypto, keystore, process control and dictation — i.e. rewrite the core's
   platform layer — while gaining no GUI and adding three-platform build pain. Worst of
   both worlds; not recommended.

**The zero-touch local-LLM hack (macOS only, not recommended):** ship an external shim
binary that speaks the Codex app-server/exec JSONL protocol (or Claude stream-json +
stdio permission prompts) on top of Ollama, discovered via `PATH` as `codex`/`claude`.
`LocalCLI.path` probes PATH, `authenticated()` output can be faked, unknown flags can be
ignored — so in principle the unmodified app would run "local engine" tasks. In practice
you would permanently maintain two fake CLI protocols (approval flows, `system/init` /
`modelUsage` / `rate_limit_event` / `turn.completed` event surfaces, quotas, output
schemas, images, service tiers), and any CLI update can break the shim. Acceptable as a
hackathon-grade proof; not a product direction.

**What survives 100% regardless (the contract layer — this is the real "don't touch" list):**

- `workspace.sqlite3` schema v1 (portable byte-for-byte)
- the `MobileAPI` JSON contract → phone PWA and Android shell unchanged
- relay protocol + E2E crypto design → `Relay/` Node server unchanged
- domain model, stage/team-mode state machines, write-isolation pipeline, `WritePlan`
  schema, prompt-assembly rules, `.aiagent` exchange format

The port **preserves the design**; only the implementation language and platform layer
change. That is exactly what docs 02–03 document as contracts.

**The minimum core changes that are unavoidable (and small):**

1. **EngineAdapter seam** — generalize the two-case `Engine` enum into N adapters. Today
   engine-specific branches are hardcoded in `LocalCLI.args`, `AgentOutput.consume`,
   `TokenUsage.init?(codex:/claude:)`, `Card` fields (`codexModel`/`claudeModel`),
   `UsageLimits` — so even a macOS-only local-LLM feature touches the core. Estimate:
   days of work, no redesign (see §4.3 for the trait).
2. **Platform shims** — HTTP server (NWListener → axum/Express), crypto (CryptoKit →
   ring/libsodium/WebCrypto), keystore (Keychain → keyring), process control (pgid →
   Windows Job Objects), sandbox (sandbox-exec → bwrap/Docker/WSL2-or-staged-only),
   dictation (Speech → whisper.cpp).

**On the Node-based UI suggestion:** it fits well — the phone PWA already proves the UI
can be a pure API client. Two sub-options, same architecture: **Node core + Node UI**
(Electron, or Node server + browser; one language across daemon + UI + relay, since the
Relay is already Node with tests — heaviest footprint, simplest for a solo dev) or
**Rust core + web UI** (Tauri; smaller/faster binary, two languages). The core-language
choice is the real decision (§3 matrix); the UI being Node/web is low-risk either way.

## 4. Target architecture

Diagrams: [target-context.puml](diagrams/target-context.puml) (L1),
[target-containers.puml](diagrams/target-containers.puml) (L2),
[target-components.puml](diagrams/target-components.puml) (L3).

### 4.1 Containers (L2)

| Container                   | Tech                                          | Replaces / keeps                                                                   |
| --------------------------- | --------------------------------------------- | ---------------------------------------------------------------------------------- |
| Desktop shell               | Tauri v2 (WebView2/WKWebView/WebKitGTK)       | SwiftUI app window; thin: window, menus, tray, updater                             |
| **Core daemon `buro-core`** | Rust (axum/tokio, rusqlite, ring/RustCrypto)  | Workspace + Agents + Runs + safety + MobileAPI + RemoteMobile + ProjectToolSession |
| Desktop UI (bundled)        | TypeScript web app                            | Desk/CardDetail/panels/Statistics (extends the phone PWA)                          |
| Workspace store             | SQLite (same schema)                          | unchanged — `workspace.sqlite3` is portable as-is                                  |
| Agent CLIs                  | codex / claude (external)                     | unchanged; discovery becomes configurable                                          |
| **Local AI runtime**        | Ollama / llama.cpp server (OpenAI-compatible) | new — see §5                                                                       |
| Relay                       | Node.js (unchanged)                           | unchanged                                                                          |
| Phone PWA + Android shell   | unchanged                                     | unchanged                                                                          |
| Project folder              | filesystem                                    | unchanged                                                                          |

### 4.2 Daemon components (L3)

```
buro-core
├── api            HTTP+WS server (LAN + browser UI + phone contract; same routes as MobileAPI)
├── board          Workspace/Board/Project/Area/Card store (ports of Workspace.swift)
├── db             SQLite: configuration/tasks/task_activity/archive_search(FTS5) — schema v1 kept
├── scheduler      Agents: runs registry, per-project queues, writer locks, approvals, timers
├── run            CardRun state machine: team modes, phases, replanning, accounting
├── engines/
│   ├── adapter    trait EngineAdapter {discover, auth, build_args, spawn, stream→events, quota}
│   ├── codex      CLI exec + app-server JSON-RPC (port of CodexAppServer)
│   ├── claude     CLI stream-json + stdio approval channel (port)
│   └── local      OpenAI-compatible client (Ollama/llama.cpp/LM Studio) + tool bridge  ← NEW
├── safety         approvals policy, WritePlan validation, StagedEdits 3-way merge,
│                  WriteScope locks, RunProcess leases (pgid on unix / Job Object on Windows)
├── sandbox/       unix: sandbox-exec (macOS) | bwrap|docker (Linux); windows: WSL2|staged-only
├── tools/         embedded MCP server (browser/SSH/FTP), ProjectBrowser via shell webview/CDP
├── remote/        relay client: WSS, ECDH+HKDF+AES-GCM frames, device pins, keyring storage
├── pairing/       mobile-token, constant-time compare, QR payload
├── settings/      JSON settings (replaces UserDefaults), CLI path overrides, engine registry
├── stats/         MeasuredActivity/TokenBreakdown aggregation (API for UI charts)
└── recovery/      Coordinator: lease scan, orphan recovery, interrupted-run repair
```

**API parity rule**: the daemon's LAN API must serve the _existing_ phone PWA unchanged
(`/api/board`, `/api/cards/…`, same JSON fields incl. `started/paused/run/worked`), so the
phone keeps working during the migration. New desktop-only endpoints go under `/api/desktop/*`.

### 4.3 Engine adapter contract (the key abstraction for local AI)

Today `Engine` is a two-case enum and `Job.run`/`AgentOutput.consume` are engine-specific
branches. The port generalizes this:

```text
trait EngineAdapter:
    id() -> EngineId                      // "codex" | "claude" | "local:<profile>"
    discover() -> Result<Binary|Endpoint> // configurable paths + per-platform probes + HTTP probe
    check_auth() -> Result<AuthStatus>    // codex login status | claude auth status | API key/model list
    list_models() -> [ModelInfo]
    quote_usage() -> Option<UsageWindow>  // quota windows; local engines → None (no quota)
    build_request(job) -> EngineRequest   // args (CLI) or chat-completions payload (HTTP)
    spawn() -> ProcessHandle              // CLI process or HTTP stream
    parse_event(line|chunk) -> EngineEvent // normalized: Progress|Model|Tokens|Command|Question|Result|Quota|Error
    approvals() -> ApprovalTransport      // none | app-server | stdio-prompt | app-level (local)
```

`AgentOutput`'s existing dual parser becomes two `parse_event` implementations plus the
local one; everything downstream (CardRun, accounting, UI, phone) consumes only normalized
`EngineEvent`s. **This is the seam that makes local AI a first-class engine instead of a hack.**

## 5. Local AI functionality — design

Diagram: [target-local-ai.puml](diagrams/target-local-ai.puml).

### 5.1 What "local AI" means here (three layers)

1. **Local agent engines** — run _tasks_ with local models instead of Codex/Claude:
   Ollama (recommended default: `ollama serve` on `127.0.0.1:11434`, OpenAI-compatible
   `/v1/chat/completions` + tool calling, cross-platform, model management via
   `ollama pull/run`), llama.cpp `server` (GGUF, same OpenAI-compatible API),
   LM Studio (desktop app, OpenAI-compatible), vLLM (Linux, high-end GPUs).
   All are reached through the **same adapter** as the CLIs; the only difference is
   HTTP instead of a subprocess.
2. **Local voice** — dictation via **whisper.cpp** (small/medium models, cross-platform,
   offline) replacing the Speech framework; the existing `DictationDictionary` correction
   logic ports unchanged.
3. **Local retrieval (optional, later)** — embeddings over archive/activity for semantic
   search next to the existing FTS5; entirely optional, no core dependency.

### 5.2 Local engine profile (settings)

```jsonc
// settings.json (replaces UserDefaults; portable, backupable)
{
  "engines": {
    "local:ollama": {
      "kind": "openai-compatible",
      "endpoint": "http://127.0.0.1:11434/v1",
      "apiKeyRef": "keyring:local-ollama", // LM Studio/vLLM may require one
      "models": ["qwen2.5-coder:14b", "llama3.1:8b"],
      "defaultModel": "qwen2.5-coder:14b",
      "contextWindow": 32768,
      "tools": true, // tool-calling support detected or declared
      "quota": null, // local engines never report quota
    },
    "codex": { "path": "auto", "models": "auto" },
    "claude": { "path": "auto", "models": "auto" },
  },
  "routing": {
    "default": "cloud", // or "local-first" | "hybrid"
    "byArea": { "Разработка": "cloud", "Техподдержка": "local" },
  },
}
```

- **Hybrid routing policy**: per project/area/card the owner chooses `local`, `cloud`,
  or `automatic`. `automatic` today means "engine with remaining quota" — extended:
  local engines may be offline, busy, or out of resources even without provider quotas, so automatic can prefer local for
  read-only/analysis tasks and cloud for write-heavy coding tasks.
- **Model defaults per area** reuse the existing `AgentModelDefaults` mechanism
  (`Area.modelDefaults`, `Card.codexModel/claudeModel` → generalized to per-engine).

### 5.3 Capabilities mapping (what local engines can and cannot do today)

| Capability                    |     codex CLI     |   claude CLI    |                                         Local (Ollama/llama.cpp)                                          |
| ----------------------------- | :---------------: | :-------------: | :-------------------------------------------------------------------------------------------------------: |
| Chat/answer tasks             |         ✓         |        ✓        |                                                     ✓                                                     |
| Repo reading/analysis         |    ✓ (sandbox)    |        ✓        |                  ✓ via tools (read/glob/grep equivalents) or RAG over the project folder                  |
| File edits                    | ✓ (sandbox/exec)  |        ✓        |                 ✓ via tool bridge — **the app's own safety layer becomes the only gate**                  |
| Bash/commands                 |         ✓         |        ✓        |                          partial — model-dependent; gate behind approvals always                          |
| Streaming progress            |      ✓ JSONL      |  ✓ stream-json  |                                  ✓ SSE deltas → normalized `EngineEvent`                                  |
| Token usage                   |         ✓         |        ✓        |                                     ✓ (`usage` in response; no cost)                                      |
| Quota/limits                  |         ✓         |        ✓        |                           none → `automatic` treats local as unlimited fallback                           |
| Approvals protocol            |    app-server     |   stdio tool    | **app-level only** (no provider protocol) — every state-changing tool call goes through `requireApproval` |
| Structured output (WritePlan) | `--output-schema` | `--json-schema` |             JSON mode / grammar-constrained decoding (llama.cpp GBNF, Ollama `format: json`)              |
| Agentic reliability           |       high        |      high       |                                      model-dependent — see risks §9                                       |

### 5.4 Tool bridge for local engines

Local models get the app's tools through an **OpenAI-style function-calling loop** implemented
in the daemon (not via the CLIs' MCP injection):

- `tools/list` from the existing `ProjectToolSession` schema (browser/SSH/FTP) + a built-in
  `read_file/glob/grep/edit_file/apply_patch` set scoped to `StageFiles`/`WriteScope`;
- the loop: chat → tool_calls → execute (with approval gate for state-changing tools) →
  tool results → … → final answer; bounded iterations with progress events;
- file edits still go through **StagedEdits + 3-way merge** and **WriteScope locks** —
  the safety model is engine-independent by design, which is exactly why it ports well;
- sandboxing for local engines: Linux → bwrap/Docker wrapper around the _daemon-spawned
  helpers_; Windows → staged-edits-only mode (no native sandbox) + approvals; macOS →
  unchanged.

### 5.5 Offline mode

With a local engine + local whisper.cpp + the relay optional, the entire product runs
air-gapped: board, tasks, voice, archive search. `check_auth` for local engines probes the
endpoint; quota windows hide themselves; `UsageLimits` UI shows "local — no limits".
This is a differentiator worth marketing and a good test oracle for the port.

## 6. Data & settings migration

- **`workspace.sqlite3`**: schema v1 is plain SQLite — portable byte-for-byte across
  platforms (Use the SQLite online backup API for a consistent snapshot, or stop all writers and successfully checkpoint before copying the main DB. A live WAL may contain committed data; do not discard it). No schema change required for
  the port; keep `user_version=1` and add migrations only if needed.
- **Legacy `workspace.json`**: migration code ports as-is.
- **Russian-keyed strings**: `Stage.rawValue`, Activity labels ("Поручение", "Запуск",
  "Итог"…) and `L()` keys are Russian and **persisted in the DB and in `.aiagent` files**.
  Decision (recommendation): **keep persisted raw values unchanged** (they are data), and
  treat them as opaque translation keys; new UI strings get stable English keys from day
  one via a `key → 12 languages` bundle. The `L()` function becomes a lookup over JSON
  message bundles instead of compiled-in tables.
- **UserDefaults/@AppStorage** → `settings.json` in the workspace dir (portable with a
  backup); provide a one-shot importer from the macOS plist.
- **Keychain** (relay host identity) → `keyring` (Credential Manager / Secret Service /
  Keychain). Migration: none needed (re-pair or export-import the host identity file
  explicitly; document the security trade-off of file-based keys).
- **Documents/**, **Portraits**, **mobile-token**: plain files — portable.
- **`.aiagent` exchange files**: format `buro-agent` v1 unchanged; add optional
  `localEngines` field in a v2 with backward-compatible reading.

## 7. Per-platform replacements (detail)

### 7.1 Process control (`RunProcess`)

- **Linux**: setsid/setpgid + `kill(-pgid, SIGINT/SIGKILL)` — the current design ports
  almost 1:1 (the `/bin/sh` gate loop works as-is).
- **Windows**: Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`) assigned to the child at
  creation; cancellation = `TerminateProcess` on job members; graceful stop =
  `GenerateConsoleCtrlEvent(CTRL_BREAK_EVENT, pid)` when the child owns a console. The
  on-disk lease file and gate pattern remain (gate waits on a named event or polls the
  file); `previous(in:)` lease scan uses `OpenProcess` and process identity checks; job membership does not survive daemon restart.
- Abstract behind `trait ProcessControl { spawn, signal_graceful, signal_kill, group_alive,
record_lease, scan_orphans }` with unix/windows implementations.

### 7.2 Sandboxing (`WriteIsolation`)

- **macOS**: keep `sandbox-exec` profiles (already written).
- **Linux**: bubblewrap (`bwrap --bind` project read-only, staged dir read-write,
  `$TMPDIR` isolated) or Docker per run (heavier, strongest); both allow the same
  "only staged paths writable" contract the staged-edit flow already produces.
- **Windows**: two tiers — (1) WSL2 execution when the project lives in WSL (reuses the
  Linux story); (2) native mode = staged-edits-only + Job Object + approvals, with the UI
  clearly labeling the weaker containment. The staged-edit fallback already exists in the
  current code for "isolation unavailable" — promote it to a first-class mode.

Staging and Job Objects do not restrict filesystem or network access. Disable arbitrary commands and unrestricted subprocesses without a real sandbox; constrain file tools to approved paths and approve side effects. WSL2 alone is not a sandbox: configure and test isolation inside it.

### 7.3 WebView & dictation

- ProjectBrowser: Tauri/Electron webview APIs or CDP-driven headless Chromium for
  snapshot/click/fill (more testable, uniform across OSes).
- Dictation: whisper.cpp via a small sidecar or FFI; streaming partial transcripts feed the
  existing `DictationInsertion` edit-tracking logic.

### 7.4 CLI discovery (`LocalCLI.path`)

- Configurable explicit paths first (settings), then probes:
  - Windows: `%USERPROFILE%\.local\bin`, `%APPDATA%\npm`, `%ProgramFiles%\`, `where codex`,
    scoop/choco shims;
  - Linux: `~/.local/bin`, `/usr/local/bin`, `/usr/bin`, npm-global/nvm dirs, `which`;
  - macOS: current behavior.
- `environment()` env-scrubbing logic ports unchanged (it is the anti-leak guard).

## 8. Build, packaging, distribution

| Platform | Artifact                                     | Tooling                                                                           | Update channel                    |
| -------- | -------------------------------------------- | --------------------------------------------------------------------------------- | --------------------------------- |
| macOS    | `.app` (dmg + notarized)                     | keep swiftc path for the legacy app; new: Tauri bundler / cargo + bundle scripts  | Tauri updater or Sparkle          |
| Windows  | MSI + portable `.exe`                        | WiX v6 (MSI), winget submission; code-signing cert (EV or Azure Trusted Signing)  | Tauri/Electron updater + winget   |
| Linux    | AppImage + `.deb` + `.rpm` (+ Flatpak later) | cargo-dist / tauri bundler; optional systemd **user** service for headless daemon | AppImage update / distro packages |

CI: GitHub Actions matrix `windows-latest / ubuntu-latest / macos-latest` running the
ported equivalent of `tools/verify.sh` (daemon integration tests + UI e2e + relay tests +
Android assemble). Keep the CHANGELOG hook and release-notes CI — they are platform-neutral.

Headless/server mode: daemon installs as a user service; the desktop shell becomes optional;
phone/relay access works as today. This unlocks the "home server + local AI" deployment.

## 9. Risks & mitigations

| Risk                                                  | Impact                         | Mitigation                                                                                                                                       |
| ----------------------------------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Local models weak at agentic coding                   | poor task results → trust loss | hybrid routing default (local for analysis/read-only, cloud for writes); capability badges per engine/model; model recommendations per task type |
| Webview rendering differences (WebKitGTK vs WebView2) | UI bugs on Linux               | early e2e matrix in CI; Tauri v2 matured on all three; CSS subset discipline                                                                     |
| Windows containment weaker than sandbox-exec          | security regression on Windows | staged-edits-only + mandatory approvals + clear UI labeling; WSL2 path for strong containment; never default `full` access                       |
| Russian-keyed migration confusion                     | broken workspaces after port   | keep raw values as data (§6); migration tool + tests against real 0.7.x DBs                                                                      |
| Two-language codebase (Rust+TS) slows solo dev        | velocity                       | strict layering: daemon = logic (tested), UI = presentation; or choose the Node-core variant of Option C                                         |
| Ollama/llama.cpp API drift                            | broken local engine            | pin OpenAI-compatible surface (`/v1/chat/completions`, tools, JSON mode); adapter isolates drift; conformance test per runtime                   |
| Scope creep (headless server, embeddings, Flatpak…)   | never shipping                 | phase plan §10 with cut lines; phases 1–3 deliver the port + local AI MVP                                                                        |

## 10. Migration plan (phased, solo-dev sized)

| Phase                               | Deliverable        | Key work                                                                                                                                                                                                                                                  | Est.   |
| ----------------------------------- | ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| **0 — Decisions & spikes**          | ADR + 2 spikes     | (1) process control: pgid gate on Linux + Job Object on Windows; (2) Ollama tool-calling loop with approval gate + WritePlan JSON mode. Lock stack (Rust/Tauri vs Node/Electron), localization-key policy, first sandbox target                           | 1–2 wk |
| **1 — Core daemon**                 | `buro-core` alpha  | port domain+store (schema v1 kept), orchestration (Agents/CardRun/queues/writer locks), codex+claude adapters, safety (staged edits, WriteScope, leases), LAN API **parity with MobileAPI**, pairing; port smoke/routing/modes tests as integration tests | 4–6 wk |
| **2 — Desktop UI + shell**          | cross-platform app | Tauri shell; web UI: board, card detail, approvals, stats, settings, archive (reuse PWA components + design tokens from Style.swift); replace Desk/CardDetail features; macOS parity check                                                                | 4–6 wk |
| **3 — Local AI**                    | local engines MVP  | `local` adapter (OpenAI-compatible), engine registry UI, hybrid routing, whisper.cpp dictation, offline-mode test                                                                                                                                         | 2–3 wk |
| **4 — Platform safety + packaging** | shippable builds   | Linux bwrap/Docker sandbox; Windows WSL2/staged-only modes; MSI/AppImage/dmg + signing; updater; CI matrix                                                                                                                                                | 3–4 wk |
| **5 — Parity & polish**             | 1.0                | remaining panels (coordinator, statistics charts, tickets/feeds, agent import/export, release history), docs in 12 languages, `verify.sh` equivalents per OS                                                                                              | 2–3 wk |

Cut lines if time-boxed: Phase 5 tickets/feeds & release-history UI; Phase 4 Flatpak;
Phase 3 whisper (keep macOS dictation only until Phase 5).

**Unchanged throughout**: Relay (Node), Android shell, phone PWA contract, `.aiagent`
format, workspace schema v1, E2E crypto design.

## 11. Open questions for the owner

1. Stack confirmation: Rust+Tauri (recommended) vs Node+Electron/wails vs Flutter/Avalonia?
2. Keep the macOS Swift app as a maintained legacy variant, or replace it entirely with the
   ported client (one codebase everywhere)?
3. First local runtime to support: Ollama only, or Ollama + llama.cpp + LM Studio?
4. Windows containment acceptable as staged-edits + approvals (no native sandbox), or is
   WSL2 mandatory for write tasks?
5. Localization: keep Russian persisted keys (recommended) or invest in a key migration?
6. Distribution: winget/store presence wanted? Code-signing certificate budget?
7. Headless/server mode: in scope for 1.0 or a later release?
