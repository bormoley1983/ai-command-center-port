# Diagrams — how to render

Two formats are provided for every view:

## PlantUML (`*.puml`)

**C4 diagrams** use the C4-PlantUML standard library bundled with PlantUML.
Their `<C4/...>` includes work from any directory without a separate clone or
include path. Use PlantUML 1.2026.10 or a compatible version with the C4 standard
library, Java, and Graphviz.

From the repository root, render all 21 diagrams:

```bash
plantuml -tsvg docs/diagrams/*.puml
```

Alternatively, use `java -jar /path/to/plantuml.jar -tsvg docs/diagrams/*.puml`.
In VS Code, select a local PlantUML renderer that includes the standard library;
no C4 include path is required.

## draw.io (`*.drawio`)

Open at <https://app.diagrams.net> (File → Open From → Device), in the VS Code
_Draw.io Integration_ extension, or the desktop app. Every file is multi-page:

| File                         | Pages                                                        |
| ---------------------------- | ------------------------------------------------------------ |
| `c4-current.drawio`          | L1 Context · L2 Containers · L3 Desktop · L3 Relay+Phone     |
| `c4-l4-code.drawio`          | L4 Core · L4 Mobile                                          |
| `flows-overview.drawio`      | Flows overview (map of F1–F9)                                |
| `logical-models.drawio`      | Domain model · Card lifecycle · Persistence · Relay protocol |
| `target-architecture.drawio` | Target L1 · Target L2 · Target L3 · Local AI                 |

Colours follow the C4 convention: dark blue = person, blue = container/system,
light blue = component, grey = external, cylinder = datastore, dashed box = boundary,
yellow = note. Red dashed edges mark encrypted or cross-machine paths.

## Which diagram for which question

| Question                                           | Look at                                                                   |
| -------------------------------------------------- | ------------------------------------------------------------------------- |
| What is the system and who uses it?                | `c4-l1-context` / Target L1                                               |
| What runs where?                                   | `c4-l2-containers` / Target L2                                            |
| What are the modules inside the app / daemon?      | `c4-l3-desktop-components` / Target L3                                    |
| Which classes/types and how do they relate?        | `c4-l4-core-code`, `c4-l4-mobile-code`, `domain-model`                    |
| How does a task actually execute?                  | `flow-task-execution`, `flow-team-modes`                                  |
| How do approvals / write isolation / handoff work? | `flow-approvals`, `flow-write-isolation`, `flow-handoff`                  |
| How do phones connect (LAN / relay)?               | `flow-mobile-lan`, `flow-relay-remote`, `logical-models` → Relay protocol |
| What happens on crash?                             | `flow-persistence-recovery`, `logical-models` → Persistence               |
| What states can a card be in?                      | `card-state-machine` / `logical-models` → Card lifecycle                  |
| What are we building for Windows/Linux + local AI? | `target-*.puml`, `target-architecture.drawio`, docs/04                    |
