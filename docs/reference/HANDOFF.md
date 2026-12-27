# HANDOFF — Independent Review Entry Point

> **Purpose of this file.** Self-contained handoff for reviewing the design/architecture
> work described below in a separate thread. It identifies the project, inventories every
> deliverable, gives exact reproduction commands for verification, records what has
> already been reviewed and fixed, and lists what remains open. A reviewer with no access
> to the originating conversation can work from this file alone.
>
> **Final results** (owner-provided attachments / verdicts from the review thread) belong
> in §7 — slots are reserved there.

---

## 1. Project identification

| Field                         | Value                                                                                                                                                                                                                                                             |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Repository                    | `D:\DEV\ai-command-center` (remote: origin/main)                                                                                                                                                                                                                  |
| Branch / commit reviewed      | `main` @ `91cad1c` — "Add an interface screenshot to the README files"                                                                                                                                                                                            |
| Working-tree state at handoff | clean except untracked `docs/` (all deliverables are new files; no existing file modified)                                                                                                                                                                        |
| Product                       | **AI Command Center** (internal codename _Buro_), v0.7.29 / build 52, released 2026-12-02                                                                                                                                                                         |
| What it is                    | Local-first macOS project board that orchestrates **Codex CLI** and **Claude Code CLI** agents inside project folders; phone access via LAN PWA or self-hosted E2E-encrypted relay; Android companion shell                                                       |
| License / author              | Apache-2.0, © 2026 Dmitry Novikov                                                                                                                                                                                                                                 |
| Stack                         | Swift 5 / SwiftUI + AppKit single binary (`swiftc` build, target `arm64-apple-macos15.0`, no SPM/Xcode project) · Node.js ≥ 22 relay (`node:sqlite`, `ws`, Docker/Caddy) · Java Android shell (WebView + OkHttp + zxing) · vanilla-JS PWA · SQLite 3 (WAL + FTS5) |
| Scale                         | ≈ 18,450 code lines / 195 files (Swift 16,494 in 100 files; JS 1,166; Java 176; Bash 179; rest config/docs)                                                                                                                                                       |
| Why this work exists          | Two goals: **(1)** port the project to Windows and Linux, **(2)** add local AI functionality (locally-hosted models)                                                                                                                                              |

Key source anchors (real paths, verified against the commit above):

- Entry/UI: `Sources/BuroApp.swift`, `Sources/Desk.swift`, `Sources/CardDetail.swift`
- Domain/store: `Sources/Workspace.swift` (Board `:297`, Project `:58`, Area `:33`, Card `:148`, Activity `:115`, Stage `:9`), `Sources/WorkspaceDatabase.swift` (`:163`)
- Orchestration: `Sources/Runs.swift` (`Agents` `:345`, `CardRun` `:5`, finish path persists `.awaitingAnswer` at `:1491`), `Sources/Agents.swift` (`LocalCLI` `:5`, `Job` `:210`, `AgentOutput` `:106`)
- Engines: `Sources/CodexAppServer.swift`, `Sources/AgentApprovals.swift`, `Sources/Prompts.swift` (`TeamMode` `:48`)
- Safety: `Sources/WritePlan.swift`, `Sources/StagedEdits.swift`, `Sources/WriteScope.swift`, `Sources/RunProcess.swift`
- Network: `Sources/MobileBridge.swift`, `Sources/MobileAPI.swift`, `Sources/RemoteMobile.swift`, `Sources/RelayCrypto.swift`, `Sources/ProjectToolSession.swift`
- Relay: `Relay/server.mjs`, `Relay/store.mjs`, `Relay/admin.mjs`
- Phone: `Android/src/main/java/local/dmitry/buro/MainActivity.java`, `Resources/Mobile/*`
- Build/CI: `build.sh`, `install.sh`, `tools/verify.sh`, `.github/workflows/changelog.yml`, `.githooks/`

## 2. Deliverables inventory (all under `docs/`, 33 files)

### Main documents (5 files; plus this handoff)

| File                              | Content                                                                                                                                                                                                                                                                                                                                     |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `docs/README.md`                  | Index of everything; reading order; diagram index; render instructions                                                                                                                                                                                                                                                                      |
| `docs/01-project-review.md`       | Project review: product description, repo map, pygount metrics, runtime shape, data/storage inventory, build/test/release pipeline, health assessment (strengths/risks)                                                                                                                                                                     |
| `docs/02-architecture.md`         | Detailed design & architecture breakdown: style/principles, layer map, domain model, orchestration engine, agent integration (arg matrix, transports), safety model, persistence, mobile LAN, relay remote, MCP tools, crash recovery, cross-cutting concerns, 9 compressed ADRs                                                            |
| `docs/03-data-flows.md`           | 9 data flows end-to-end (F1 execution, F2 team modes, F3 approvals, F4 write isolation, F5 handoff, F6 mobile LAN, F7 relay remote, F8 persistence/recovery, F9 project tools) + 5 cross-flow invariants                                                                                                                                    |
| `docs/04-porting-and-local-ai.md` | Port analysis: per-module platform dependency inventory, 3 options + decision matrix, **§3.4 "without touching the core?"**, target architecture (L1/L2/L3), EngineAdapter contract, local AI design (runtimes, routing, tool bridge, offline), data migration, per-platform replacements, packaging, risks, 6-phase plan, 7 open questions |

### Diagrams (27 files under `docs/diagrams/`)

| File                                 | Format           | Content                                                        |
| ------------------------------------ | ---------------- | -------------------------------------------------------------- |
| `c4-l1-context.puml`                 | PlantUML         | C4 L1 system context (current)                                 |
| `c4-l2-containers.puml`              | PlantUML         | C4 L2 containers (current)                                     |
| `c4-l3-desktop-components.puml`      | PlantUML         | C4 L3 desktop app components                                   |
| `c4-l3-relay-mobile-components.puml` | PlantUML         | C4 L3 relay + Android + PWA components                         |
| `c4-l4-core-code.puml`               | PlantUML         | C4 L4 core domain & orchestration classes                      |
| `c4-l4-mobile-code.puml`             | PlantUML         | C4 L4 mobile/network/relay classes                             |
| `flow-task-execution.puml`           | PlantUML seq     | F1 single-engine run, happy + failure paths                    |
| `flow-team-modes.puml`               | PlantUML seq     | F2 automatic/parallel/sequence/peerReview/rounds               |
| `flow-approvals.puml`                | PlantUML seq     | F3 Codex app-server + Claude stdio approvals                   |
| `flow-write-isolation.puml`          | PlantUML seq     | F4 plan→reserve→stage→3-way merge→verify                       |
| `flow-handoff.puml`                  | PlantUML seq     | F5 architect→developer handoff                                 |
| `flow-mobile-lan.puml`               | PlantUML seq     | F6 LAN pairing + board session                                 |
| `flow-relay-remote.puml`             | PlantUML seq     | F7 registration/pairing/E2E frame path/revocation              |
| `flow-persistence-recovery.puml`     | PlantUML seq     | F8 transactions, leases, orphan recovery                       |
| `flow-project-tools.puml`            | PlantUML seq     | F9 embedded MCP server + approval gate                         |
| `domain-model.puml`                  | PlantUML class   | Domain model (logical breakdown)                               |
| `card-state-machine.puml`            | PlantUML state   | Card stage + run lifecycle + persistence invariants            |
| `target-context.puml`                | PlantUML         | TARGET C4 L1 (ported system)                                   |
| `target-containers.puml`             | PlantUML         | TARGET C4 L2                                                   |
| `target-components.puml`             | PlantUML         | TARGET C4 L3 (buro-core daemon)                                |
| `target-local-ai.puml`               | PlantUML comp    | Local AI stack: adapters, runtimes, routing                    |
| `c4-current.drawio`                  | draw.io, 4 pages | L1 · L2 · L3 Desktop · L3 Relay+Phone                          |
| `c4-l4-code.drawio`                  | draw.io, 2 pages | L4 Core · L4 Mobile                                            |
| `flows-overview.drawio`              | draw.io, 1 page  | Map of flows F1–F9                                             |
| `logical-models.drawio`              | draw.io, 4 pages | Domain model · Card lifecycle · Persistence · Relay protocol   |
| `target-architecture.drawio`         | draw.io, 4 pages | Target L1 · Target L2 · Target L3 · Local AI                   |
| `README.md`                          | —                | Render instructions + "which diagram for which question" table |

Coverage check vs. the ask: C4 levels 1–4 ✓ (both formats) · data flows ✓ (9 sequence
diagrams + overview map) · main logical breakdowns ✓ (domain model, state machine,
persistence schema, relay protocol) · port + local-AI target architecture ✓ (4 diagrams).

## 3. How to verify (exact reproduction)

Environment where the work was produced and verified: Windows 11, git-bash, Java 27
(Oracle), Python 3.13, PlantUML **1.2026.10**.

**PlantUML:** with Java, Graphviz and PlantUML 1.2026.10, from the repository root:

```bash
java -jar /path/to/plantuml.jar -tsvg docs/diagrams/*.puml
```

C4 diagrams use the bundled `<C4/...>` standard library, so no clone or include
path is needed. The command writes SVG exports beside the sources; use `-o` to
choose another directory. The earlier external-clone recipe has been superseded.
**draw.io:** open each `*.drawio` at https://app.diagrams.net or via the VS Code Draw.io
Integration extension; or validate XML: `python -c "from xml.etree import ElementTree as ET; ET.parse(r'docs/diagrams/<file>.drawio')"`.
Page counts: c4-current 4, c4-l4-code 2, flows-overview 1, logical-models 4,
target-architecture 4 (= 15 pages).

**Markdown links:** all relative links in the 5 docs resolve (checked programmatically).

**Metrics:** `pygount --format=summary --folders-to-skip ".git,node_modules,Build,.gradle" .`
(On Windows, pygount needs `export GIT_PYTHON_GIT_EXECUTABLE="$(which git)"` or it aborts
with "Bad git executable".)

**Code-claim spot checks:** the docs cite `file:line` anchors (see §1 table and inline
citations in 02/03); a reviewer can grep any of them, e.g.
`grep -n "target.stage = run.awaitingAnswer" Sources/Runs.swift` → line 1491.

## 4. Review history (already performed — do not redo, verify instead)

An **independent senior-reviewer subagent** reviewed the full deliverable on 2026-12-05
(delegation batch `deleg_7ef017d9`; live transcript:
`C:\Users\localadmin\AppData\Local\hermes\cache\delegation\live\deleg_7ef017d9\task-0.log`).
It re-verified from scratch: re-downloaded PlantUML + stdlib, re-rendered every diagram,
parsed every drawio, resolved every link, and cross-checked claims against source.

**Verdict: "Solid, substantially verified work — approve with small fixes."** All headline
claims reproduced independently (21/21 renders, 5/5 drawio valid, 72 links intact, LOC
metrics match, architecture references exact).

**Defects found → all fixed the same day:**

| #   | Defect                                                                                                                                                                  | Fix                                                                                                                                                | Status |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| 1   | Stale `includepath` render comment in `c4-l1-context.puml:3` (recipe silently produced error images)                                                                    | Comment replaced with verified stdlib-cwd recipe                                                                                                   | fixed  |
| 2   | `diagrams/README.md` said "All 17 diagrams" (folder has 21)                                                                                                             | corrected to 21                                                                                                                                    | fixed  |
| 3   | `docs/diagrams/out/` left behind (11 render artifacts)                                                                                                                  | directory deleted                                                                                                                                  | fixed  |
| 4   | "Relay (Node, 547 LOC)" conflated prod+test                                                                                                                             | 01-project-review.md now says 407 production + 140 test                                                                                            | fixed  |
| 5   | **Factual error**: "awaitingAnswer is computed, not stored" — wrong; `Runs.swift:1491` persists it on question-finish and `recoverAfterRestart` persists it on recovery | corrected in `card-state-machine.puml`, `02-architecture.md` §3, `logical-models.drawio`, `c4-l4-code.drawio`; both edited .puml re-rendered clean | fixed  |
| 6   | (found during fixes) drawio note labels carried raw newlines inside XML attributes — parsers normalize them to spaces                                                   | converted to `<br/>` entities across all 5 .drawio files; XML re-validated                                                                         | fixed  |

Post-fix verification: edited PlantUML files re-rendered (c4-l1-context 60 KB,
card-state-machine 41 KB, zero errors); all 5 drawio files parse; docs tree back to 32
files; scratch toolchain directories removed.

**Explicitly NOT verified by anyone so far** (review focus candidates):

- Line-by-line semantic audit of the 4 markdown docs (1,300+ lines) — only spot checks.
- Semantic accuracy of every L3/L4 diagram member list against current source.
- drawio **visual** layout (XML validity + page structure only; no rendering engine check).
- The app itself (build/tests need macOS; work was done on a Windows host).
- PlantUML output aesthetics (renders clean; nobody eyeballed every SVG).

## 5. Open decisions (owner's call — blocker for implementation, not for review)

From `04-porting-and-local-ai.md` §11 (plus the follow-up Q&A added as §3.4):

1. Core stack: Rust + Tauri (documented recommendation) vs Node/Electron variant vs Flutter/Avalonia.
2. Keep the macOS Swift app as a maintained legacy variant, or replace it with the ported client.
3. First local runtime: Ollama only vs Ollama + llama.cpp + LM Studio.
4. Windows containment: staged-edits + approvals acceptable, or WSL2 mandatory for write tasks.
5. Localization: keep Russian persisted keys (recommended) vs key migration.
6. Distribution: winget/store presence, code-signing budget.
7. Headless/server mode: in scope for 1.0 or later.

§3.4 conclusion (owner question: "can local LLM + Node UI be added without touching the
core?"): **Windows/Linux — no, refactoring is unavoidable but it is a port, not a
redesign** (no core/UI boundary exists; Apple-only imports inside core files; Swift-on-other-OS
does not rescue it). **Local LLM on macOS — a zero-touch shim hack exists** (fake
`codex`/`claude` CLI over Ollama) but is not recommended. **Contract compatibility is a target to validate**
(SQLite schema v1, MobileAPI JSON, relay protocol/crypto, domain model, state machines,
WritePlan schema, .aiagent). **Minimum unavoidable core change**: EngineAdapter seam
(days of work) + platform shims. Node-based UI: fits well (PWA already proves UI = API
client); real decision is core language.

## 6. Suggested reading order for the reviewing thread

1. This file (`docs/HANDOFF.md`) — scope, inventory, verification recipes, review history.
2. `docs/README.md` — document index.
3. `docs/01-project-review.md` — is the project assessment fair?
4. `docs/02-architecture.md` — does the architecture breakdown match the code? (spot-check §3–§12 against Sources/)
5. `docs/04-porting-and-local-ai.md` — the decision document: dependency inventory, options, §3.4, target architecture, local AI design, migration plan.
6. `docs/03-data-flows.md` + the `flow-*.puml` sequences — flow accuracy vs Runs.swift/Agents.swift/MobileBridge.swift/RemoteMobile.swift.
7. Render or open the diagrams (`docs/diagrams/README.md` recipes) — visual sanity pass, especially the 5 drawio files (never visually inspected).

## 7. Final results (to be attached by the owner / review thread)

> Slots reserved. Paste or reference final outcomes here; the handoff is complete when
> every slot is filled or explicitly marked N/A.

- [ ] Independent review verdict (this thread): ______________________
- [ ] Rendered diagram exports / screenshots attached: ______________________
- [ ] Owner decisions on §5 open questions: ______________________
- [ ] Follow-up defects found in review and their resolution: ______________________
- [ ] Commit SHA of the docs/ snapshot as accepted (after commit): ______________________

---

_Handoff generated 2026-12-05 from repository state `main@91cad1c` + untracked `docs/`
(32 files). All verification claims in §3–§4 were reproduced with the tool versions named
above; a reviewer re-running them should get identical results._
