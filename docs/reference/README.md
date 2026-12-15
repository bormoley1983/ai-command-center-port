# AI Command Center — Design & Architecture Documentation

This folder contains the full design and architecture breakdown of the project,
prepared as the basis for two goals:

1. **Port the project to Windows and Linux** (the desktop app is currently macOS-only).
2. **Add local AI functionality** (run tasks with local models instead of only Codex CLI / Claude Code).

All diagrams exist in two formats:

- `diagrams/*.puml` — PlantUML sources (C4-PlantUML for C4 levels, plain PlantUML for sequences, classes, state machines).
- `diagrams/*.drawio` — draw.io / diagrams.net sources (multi-page files, one page per view).

## Reading order

| #   | Document                                                 | What it covers                                                                                                                                                                       |
| --- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 0   | [HANDOFF.md](HANDOFF.md)                                 | **Start here for review in a separate thread**: deliverables inventory, verification recipes, review history, open decisions, final-results slots                                    |
| 1   | [01-project-review.md](01-project-review.md)             | Review of the current project: what it is, repo map, code metrics, build/test/CI, version history                                                                                    |
| 2   | [02-architecture.md](02-architecture.md)                 | Detailed design and architecture breakdown: layers, modules, key decisions, security model, C4 diagram guide                                                                         |
| 3   | [03-data-flows.md](03-data-flows.md)                     | Every data flow end to end: task execution, team modes, approvals, write isolation, handoff, mobile LAN, relay remote access, persistence, crash recovery, project tools             |
| 4   | [04-porting-and-local-ai.md](04-porting-and-local-ai.md) | Porting analysis: platform dependency inventory, three porting options with a recommendation, target architecture (C4 for the ported system), local AI engine design, migration plan |

## Diagram index

### C4 — all four levels (current system)

| Level                          | PlantUML                                                                                   | draw.io                                   |
| ------------------------------ | ------------------------------------------------------------------------------------------ | ----------------------------------------- |
| L1 System Context              | [diagrams/c4-l1-context.puml](diagrams/c4-l1-context.puml)                                 | `c4-current.drawio` page _L1 Context_     |
| L2 Containers                  | [diagrams/c4-l2-containers.puml](diagrams/c4-l2-containers.puml)                           | `c4-current.drawio` page _L2 Containers_  |
| L3 Components — desktop app    | [diagrams/c4-l3-desktop-components.puml](diagrams/c4-l3-desktop-components.puml)           | `c4-current.drawio` page _L3 Desktop_     |
| L3 Components — relay & phone  | [diagrams/c4-l3-relay-mobile-components.puml](diagrams/c4-l3-relay-mobile-components.puml) | `c4-current.drawio` page _L3 Relay+Phone_ |
| L4 Code — core & orchestration | [diagrams/c4-l4-core-code.puml](diagrams/c4-l4-core-code.puml)                             | `c4-l4-code.drawio` page _L4 Core_        |
| L4 Code — mobile & network     | [diagrams/c4-l4-mobile-code.puml](diagrams/c4-l4-mobile-code.puml)                         | `c4-l4-code.drawio` page _L4 Mobile_      |

### Data flows (PlantUML sequence diagrams)

| Flow                                            | Source                                                                             |
| ----------------------------------------------- | ---------------------------------------------------------------------------------- |
| Task execution (single engine, happy path)      | [diagrams/flow-task-execution.puml](diagrams/flow-task-execution.puml)             |
| Team modes & automatic engine choice            | [diagrams/flow-team-modes.puml](diagrams/flow-team-modes.puml)                     |
| Approvals (Codex app-server + Claude stdio)     | [diagrams/flow-approvals.puml](diagrams/flow-approvals.puml)                       |
| Write isolation: plan → stage → merge           | [diagrams/flow-write-isolation.puml](diagrams/flow-write-isolation.puml)           |
| Architect → developer handoff                   | [diagrams/flow-handoff.puml](diagrams/flow-handoff.puml)                           |
| Mobile access over LAN                          | [diagrams/flow-mobile-lan.puml](diagrams/flow-mobile-lan.puml)                     |
| Remote access through the relay (E2E encrypted) | [diagrams/flow-relay-remote.puml](diagrams/flow-relay-remote.puml)                 |
| Persistence & crash recovery                    | [diagrams/flow-persistence-recovery.puml](diagrams/flow-persistence-recovery.puml) |
| Project tools (embedded MCP server)             | [diagrams/flow-project-tools.puml](diagrams/flow-project-tools.puml)               |
| Flow overview map (all flows at once)           | `flows-overview.drawio`                                                            |

### Main logical breakdowns

| Model                                           | PlantUML                                                                  | draw.io                                       |
| ----------------------------------------------- | ------------------------------------------------------------------------- | --------------------------------------------- |
| Domain model (Board/Project/Area/Card/Activity) | [diagrams/domain-model.puml](diagrams/domain-model.puml)                  | `logical-models.drawio` page _Domain model_   |
| Card & run lifecycle state machine              | [diagrams/card-state-machine.puml](diagrams/card-state-machine.puml)      | `logical-models.drawio` page _Card lifecycle_ |
| Persistence schema (SQLite)                     | described in [02-architecture.md](02-architecture.md#persistence)         | `logical-models.drawio` page _Persistence_    |
| Relay protocol & crypto                         | described in [02-architecture.md](02-architecture.md#remote-access-relay) | `logical-models.drawio` page _Relay protocol_ |

### Target architecture (port to Windows/Linux + local AI)

| Level                              | PlantUML                                                           | draw.io                                       |
| ---------------------------------- | ------------------------------------------------------------------ | --------------------------------------------- |
| Target L1 System Context           | [diagrams/target-context.puml](diagrams/target-context.puml)       | `target-architecture.drawio` page _Target L1_ |
| Target L2 Containers               | [diagrams/target-containers.puml](diagrams/target-containers.puml) | `target-architecture.drawio` page _Target L2_ |
| Target L3 Components (desktop app) | [diagrams/target-components.puml](diagrams/target-components.puml) | `target-architecture.drawio` page _Target L3_ |
| Local AI stack                     | [diagrams/target-local-ai.puml](diagrams/target-local-ai.puml)     | `target-architecture.drawio` page _Local AI_  |

## How to render

See [diagrams/README.md](diagrams/README.md) for the full recipe. In short:

**PlantUML.** Use a PlantUML installation with its bundled C4 standard library:

```bash
plantuml -tsvg docs/diagrams/*.puml
```

No separate C4 clone or include path is required. See the diagram guide for details.
**draw.io.** Open any `*.drawio` file at <https://app.diagrams.net> (File → Open)
or in the VS Code _Draw.io Integration_ extension. Every file contains one or more pages.

## Source-of-truth note

The diagrams describe the code as of commit `91cad1c` (version 0.7.29, build 52, 2026-12-02).
File and type names referenced in the documents are real paths in this repository.
