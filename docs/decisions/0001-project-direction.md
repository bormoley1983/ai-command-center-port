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

Choose specific frameworks, storage, supported versions, isolation backends and defaults in follow-on ADRs. Platform behavior and source compatibility require tests. The first vertical slice is intentionally smaller than the MVP. Security modes must accurately describe actual containment, and unsafe recovery must pause rather than replay ambiguous side effects.
