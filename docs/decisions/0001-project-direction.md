# ADR 0001: Project direction

Status: accepted product direction, technical details pending. Date: 2026-12-05.

## Context

The independently maintained upstream application is a macOS Swift project. This separate port targets Windows, Linux and macOS and local model integration. The owner wants a usable first outcome before full feature implementation.

## Decisions

- Use a Node.js/TypeScript core and browser UI. Other languages may serve integrations when justified. Design for headless use later.
- Run locally first; support explicit, authenticated HTTPS LAN access in the MVP. Start Windows development with three-platform CI.
- Provide independently configured Codex CLI, Claude Code CLI and one separately managed LiteLLM endpoint. CLI availability is optional.
- Build a source-style board and multi-agent orchestration with approved plans, isolated agents and review. See the [specification](../specification.md) for routing, security and recovery decisions.
- Start with a fresh workspace, responsive browser UI and English interface; source workspace import, PWA/relay compatibility, external integrations and broader localization are later work.
- Develop and test against the pinned source as a reference; do not represent this project as the owner of upstream.

## Consequences and pending decisions

The [first-deliverable decision record](0002-first-deliverable.md) applies this direction to M0. Framework, storage and platform choices depend on the recorded validation gates. Subsequent milestones add the broader workflows and connectivity described above.
