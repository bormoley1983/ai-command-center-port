# 01 — Project Review

> Scope: review of the repository as it stands on `main` @ `91cad1c`
> (AI Command Center 0.7.29, build 52, released 2026-12-02).
> This document feeds [02-architecture.md](02-architecture.md) and the porting analysis in
> [04-porting-and-local-ai.md](04-porting-and-local-ai.md).

## 1. What the product is

**AI Command Center** (internal codename _Buro_, bundle id `app.aicommandcenter.desktop`)
is a **local-first project board for orchestrating AI coding agents**. The owner picks a
project folder on disk, adds tasks (cards), assigns each card to an _agent_ (a named role
such as support / development / marketing), and the app runs the task through a real agent
CLI — **OpenAI Codex CLI** or **Anthropic Claude Code** — inside the project folder. The
owner reviews results, answers agent questions, approves or denies permission requests, and
can drive the whole board from a phone.

Core value proposition:

- The board, the task history and the data stay on the owner's machine (SQLite + files).
- Agents are ordinary CLI tools the owner already paid for (ChatGPT / Claude subscriptions);
  the app adds orchestration, guardrails (sandbox, approvals, write isolation) and review UX.
- Multi-agent team modes: one engine, both engines in parallel/sequence, peer review,
  multi-round consensus, or automatic engine choice based on quota/usage limits.
- Phone access over the home LAN, and — optionally — through a self-hosted end-to-end
  encrypted relay when the phone is off-LAN. Android ships as a thin native shell around a
  bundled PWA.

## 2. Repository map

```
ai-command-center/
├── Sources/                  88 Swift files — the macOS desktop app (single target, no SPM/Xcode project)
│   ├── BuroApp.swift         @main entry, AppDelegate, scenes, menu commands
│   ├── Desk.swift            main board window (sidebar, agent strip, stage lanes)
│   ├── CardDetail.swift      card conversation view
│   ├── Workspace.swift       Board/Project/Area/Card domain model + Workspace store (882 lines)
│   ├── WorkspaceDatabase.swift  SQLite persistence (445 lines)
│   ├── Runs.swift            Agents orchestrator + CardRun state machine (1544 lines — the biggest file)
│   ├── Agents.swift          LocalCLI discovery/auth/args + Job process runner + AgentOutput JSONL parser
│   ├── CodexAppServer.swift  Codex "app-server" JSON-RPC transport for interactive runs with approvals
│   ├── AgentApprovals.swift  approval policies (on-request/auto/never) and file-access levels
│   ├── WritePlan.swift       agent-produced JSON plan of file changes (structured output)
│   ├── StagedEdits.swift     staged-edit copies + 3-way merge back into the project folder
│   ├── WriteScope.swift      path conflict detection between concurrent writers
│   ├── RunProcess.swift      on-disk process-group leases; crash/orphan recovery
│   ├── MobileBridge.swift    NWListener HTTP server, bearer-token pairing, MobileAPI routing
│   ├── MobileAPI.swift       JSON API: board, card detail, send/approve/stop/viewed
│   ├── RemoteMobile.swift    relay host identity (Keychain), ECDH E2E frames, device approval
│   ├── RelayCrypto.swift     P-256 ECDH + HKDF + AES-GCM frame crypto
│   ├── ProjectToolSession.swift  embedded MCP server (browser/SSH/FTP tools for agents)
│   ├── Coordinator.swift     orphan-process monitor + interrupted-run recovery
│   ├── Voice.swift / ContinuousDictation.swift / DictationDictionary.swift  macOS dictation
│   ├── Localization*.swift   12 interface languages (ru is the source language; L() translates)
│   └── ...                   statistics, archive, prompts, tickets/feeds, portraits, theming
├── Android/                  thin native shell: MainActivity.java (WebView + OkHttp + zxing)
├── Relay/                    self-hostable relay server (Node.js ≥ 22, node:sqlite, ws)
│   ├── server.mjs            HTTP + WebSocket protocol v1 (registration, routing, heartbeat)
│   ├── store.mjs             SQLite store: hosts/codes/devices, token hashes only
│   ├── admin.mjs             bootstrap code issuer (console)
│   ├── Dockerfile / compose.yaml / Caddyfile / traefik.cc-api.yaml   deployment
├── Resources/
│   ├── Mobile/               the PWA served to phones (app.js 513 lines, relay.js, relay-crypto.js, index.html)
│   ├── Portraits/            agent portrait JPGs + Prompts.md
│   ├── Info.plist, Icon.swift, sign-local.sh, ClaudeLogin.command, AppReleases.json
├── Tests/                    Swift test binaries (smoke, routing, mobile, modes, phone, preview,
│   │                         approvals, project tools, split interaction) + remote-mobile.mjs (node:test)
│   └── Example.aiagent       sample agent exchange file
├── tools/verify.sh           full offline verification pipeline (see §6)
├── build.sh                  swiftc build of the .app bundle (arm64, macOS 15 target)
├── install.sh                atomic updater into ~/Applications with running-run checks
├── .githooks/                commit-msg hook that drafts CHANGELOG entries
├── .github/workflows/        changelog.yml — every pushed commit must touch CHANGELOG.md
└── README.md + 12 translations, INSTALL.md + 11 translations, CHANGELOG.md, LICENSE (Apache-2.0)
```

## 3. Code metrics (pygount, excluding .git/node_modules/build artifacts)

| Language                    |         Files |           Code lines | Notes                                                                                                            |
| --------------------------- | ------------: | -------------------: | ---------------------------------------------------------------------------------------------------------------- |
| Swift                       |           100 |               16,494 | desktop app + test binaries; ~1.1% comments (Russian-language comments)                                          |
| JavaScript                  |             8 |                1,166 | Relay server (407 production: server/store/admin + 140 test lines) + phone PWA (app.js/relay.js/relay-crypto.js) |
| Java                        |             1 |                  176 | Android shell                                                                                                    |
| Bash                        |             4 |                  179 | build.sh, install.sh, tools/verify.sh, sign-local.sh                                                             |
| Groovy/YAML/XML/JSON/Docker |            14 |                 ~185 | Gradle, compose, Caddy, CI, Info.plist                                                                           |
| CSS / HTML                  |             2 |                  251 | PWA styles                                                                                                       |
| Markdown                    |            27 | 0 code / 429 comment | docs are all prose                                                                                               |
| **Total code**              | **195 files** |         **≈ 18,450** |                                                                                                                  |

Concentration: `Runs.swift` (1,544), `Localization.swift` (1,147), `Workspace.swift` (882),
`Desk.swift` (828), `Style.swift` (562), `Statistics.swift` (514), `Agents.swift` (462),
`WorkspaceDatabase.swift` (445), `CodexAppServer.swift` (443), `CardDetail.swift` (424).
The 12 `Localization*.swift` files (~1,016 lines each) are near-duplicates by design —
one table per language, keyed by the Russian source string.

## 4. Runtime shape (what actually runs)

| Process                       | Tech                                            | Role                                                                      |
| ----------------------------- | ----------------------------------------------- | ------------------------------------------------------------------------- |
| Desktop app                   | Swift 5, SwiftUI + AppKit, single binary `Buro` | board, orchestration, CLI spawning, HTTP servers, persistence             |
| `codex` CLI                   | external (OpenAI)                               | agent engine; `codex exec --json` or app-server JSON-RPC over stdio       |
| `claude` CLI                  | external (Anthropic)                            | agent engine; `claude -p --output-format stream-json`                     |
| Phone browser / Android shell | PWA (vanilla JS) + WebView                      | board UI, sends commands to the Mac (LAN) or via relay                    |
| Relay (optional)              | Node.js ≥ 22 + SQLite                           | dumb encrypted frame router + device registry; self-hosted (Docker/Caddy) |
| Embedded MCP server           | inside the desktop app, 127.0.0.1 HTTP          | browser/SSH/FTP tools exposed to agents                                   |

Notable design choices visible in the code:

- **No package manager, no Xcode project.** `build.sh` compiles `Sources/*.swift` with
  `swiftc -target arm64-apple-macos15.0` straight into a `.app` bundle. Fast and dependency-free,
  but locks the build to macOS + arm64 (this is the single biggest porting constraint besides SwiftUI).
- **Russian is the source language** of the UI and of persisted stage labels
  (`Stage.inbox.rawValue == "К разбору"`); `L()` maps to 12 languages. Persisted enums keep
  Russian raw values on purpose (comment in `Workspace.swift:18`).
- **Crash-safety is first-class**: every agent process is wrapped in a `/bin/sh` gate whose
  process-group id is recorded on disk _before_ the agent may start (`RunProcess`), so a killed
  app leaves detectable orphans; on next launch the Coordinator recovers cards
  (`recoverAfterRestart`, `recoverInterruptedRuns`).
- **Security is layered**: CLI discovery scrubs `OPENAI_*`/`ANTHROPIC_*` env vars; agents run
  under `--sandbox` / permission modes; state-changing actions need approvals; writes can be
  planned as a file-level JSON plan, staged into copies and 3-way merged (`StagedEdits`);
  concurrent writers are serialized by path overlap (`WriteScope`); mobile tokens are compared
  in constant time; the relay stores only SHA-256 token hashes and frames are E2E encrypted
  with per-direction AES-GCM keys derived from P-256 ECDH.

## 5. Data & storage (on the owner's machine)

Location: `~/Library/Application Support/AI Command Center/` (mode 0700).

| Item                               | Format                                | Purpose                                                                                                                                                                                                   |
| ---------------------------------- | ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workspace.sqlite3`                | SQLite (WAL, FK on, `user_version=1`) | `configuration` (projects + agent catalogue as JSON blob), `tasks` (cards; payload = JSON blob + indexed columns), `task_activity` (conversation blobs, lazy-loaded via NSCache), `archive_search` (FTS5) |
| `workspace.json`                   | JSON (legacy)                         | migrated into SQLite on first run; kept for reference                                                                                                                                                     |
| `run-processes/`                   | one file per live agent process group | orphan detection across restarts                                                                                                                                                                          |
| `Documents/<card-uuid>/<file>`     | copies of attachments                 | read-only (0400), fed to agents as paths/images                                                                                                                                                           |
| `mobile-token`                     | 32 hex chars, 0600                    | LAN pairing token                                                                                                                                                                                         |
| Keychain item `buro-relay-host-v1` | JSON                                  | relay host registration + P-256 private key + pinned device keys                                                                                                                                          |
| `UserDefaults`                     | plist                                 | UI prefs, mobile bridge enabled/port, last project/card                                                                                                                                                   |

Scratch/temp: `$TMPDIR/Buro-<uuid>` per run (input, errors, schema, staged edits, gate file).

## 6. Build, test, release

- `./build.sh` — compiles the app, generates the icon (Swift script → PNG → icns), copies
  resources, ad-hoc signs via `Resources/sign-local.sh`.
- `./install.sh` — verifies the signature, refuses to update while runs are active (reads
  `workspace.sqlite3` / legacy JSON with python3), atomic staging copy into `~/Applications`,
  legacy "Командный центр.app" detection.
- `tools/verify.sh` — the CI-equivalent offline pipeline: build → codesign verify → compile 3
  Swift test binaries (`smoke`, `routing`, `mobile`) → run them with `-appLanguage ru` →
  `npm ci` + `npm test` in Relay → `node --test Tests/remote-mobile.mjs` →
  `gradle --offline assembleRelease` for Android.
- CI (GitHub Actions): a single workflow that fails any push whose commits do not touch
  `CHANGELOG.md`; the local `.githooks/commit-msg` hook drafts the entry.
- Releases: `Resources/AppReleases.json` + `ReleaseHistory.swift` power the in-app release
  history window. Version 0.7.29/build 52 (desktop), Android 0.7.2/build 25.

## 7. Health assessment (strengths / risks)

**Strengths**

- Clean separation between domain model (`Workspace.swift`), orchestration (`Runs.swift`),
  CLI transport (`Agents.swift`, `CodexAppServer.swift`) and UI (`Desk.swift`, `CardDetail.swift`).
- The orchestration core (`Agents`, `CardRun`, `Job`, `AgentOutput`, `Workspace`,
  `WorkspaceDatabase`) is **almost pure Foundation** — portable to Swift-on-Linux or
  liftable to another language with little redesign.
- Honest failure handling: quota detection, interrupted-run recovery, blocked requests keep
  their reason in history, conflict detection between concurrent writers.
- Small dependency surface: SQLite3 + Network.framework + CryptoKit + AVFoundation/Speech.
  Everything else is hand-rolled (HTTP server, JSON-RPC, MCP, E2E crypto).

**Risks / constraints for the porting goal**

- SwiftUI + AppKit UI (~40% of Swift LOC) does not exist off Apple platforms.
- `build.sh` targets `arm64-apple-macos15.0`; x86_64 macOS was never a target either.
- macOS-specific APIs in use: `sandbox-exec` profiles (write isolation), Keychain,
  NWListener/NWConnection, `getifaddrs`, `kill(-pgid)`, process groups via `/bin/sh`,
  WKWebView (ProjectBrowser), Speech framework (dictation), NSCache, UserDefaults,
  AppKit panels/Alerts, Swift Charts, `fcntl(F_SETNOSIGPIPE)`.
- Hardcoded macOS CLI discovery paths (`/Applications/ChatGPT.app/.../codex`,
  `/opt/homebrew/bin`) in `LocalCLI.path` (`Agents.swift:9-11`).
- Localization keys are Russian UI strings; a rewrite must decide whether to keep them
  (they are persisted in `Stage.rawValue`) or migrate to stable keys — a data-migration
  concern for existing workspaces.
- Single-developer bus factor; tests are executable binaries rather than XCTest, run only
  through `tools/verify.sh` on a Mac.

These are analyzed per-module, with concrete replacements, in
[04-porting-and-local-ai.md](04-porting-and-local-ai.md).
