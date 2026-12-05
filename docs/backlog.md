# Implementation backlog

The agreed scope is in the [specification](specification.md); the [port map](port-map.md) links responsibilities to upstream source. Items below are local planning items, not GitHub issues. Record implementation decisions and link issues as work begins.

## M0 — First usable vertical slice

- [ ] **V1 Bootstrap:** select and document Node version, package manager, web/server frameworks and storage; create a reproducible developer setup and CI on Windows, Linux and macOS.
- [ ] **V2 Core project and board:** create a local-folder project, area and card; persist lifecycle, history and settings; provide authenticated localhost access and a minimal responsive UI.
- [ ] **V3 LiteLLM integration:** configure one separately managed endpoint and model with environment/external secrets; capability and availability reporting; deterministic test double.
- [ ] **V4 Plan and run:** coordinator proposes a plan and assignments; user approves; run one local worker with bounded tools, observable events and explicit access policy.
- [ ] **V5 Review and outcome:** independent agent reviews at least once; display result and history; user accepts or rejects. Store concise progress in a locally ignored project file.
- [ ] **V6 Recovery and verification:** checkpoint and safely resume; pause ambiguous side effects. Add end-to-end vertical-slice tests and document known limits. Do not expose unrestricted or LAN execution until its security work is complete.

## M1 — Agent and project capability

- [ ] **A1 CLI adapters:** optional Codex and Claude integrations with availability, version, existing auth, event handling, cancellation and error tests.
- [ ] **A2 Project onboarding:** clone repositories using local Git credentials; handle failures and avoid leaking secrets.
- [ ] **A3 Source-style board:** complete projects, areas, stages, cards, agent status and run history; inventory source behavior.
- [ ] **A4 Team orchestration:** parallel/delegated agents with coordinator autonomy within limits; per-agent Git worktrees or staged copies, locks and shared progress.
- [ ] **A5 Review and merge:** agent conflict resolution with user review, configurable cycles, and user final acceptance.

## M2 — Safety and routing

- [ ] **S1 Access policies:** inventory upstream access and approvals; implement project defaults and task overrides with effective protections displayed.
- [ ] **S2 OS isolation:** select and test platform containment and process cleanup. No silent downgrade; explicitly enabled unrestricted mode is labeled.
- [ ] **S3 Git permissions:** configure branch, commit and push per project/task; approve each push by default, with explicit automatic option.
- [ ] **S4 Routing and assistance:** local worker, cloud reviewer and assisted presets; project/task configuration, opt-in fallback, stuck detection and bounded cloud-to-local handoff.
- [ ] **S5 Limits and recovery:** enforce runtime and agent count, pause on limits, reconcile interrupted side effects, and track usage when available.

## M3 — Connectivity, data and release

- [ ] **R1 LAN:** explicit enablement, authentication, HTTPS with user-supplied and app-generated certificates, origin/host protections and documented trust setup.
- [ ] **R2 Privacy:** project retention policy defaulting to indefinite, user deletion, secret redaction and safe logs.
- [ ] **R3 Offline:** local tasks operate without internet when local LiteLLM/model are available; no silent cloud fallback.
- [ ] **R4 Release:** platform packaging and launcher before public release; complete platform, security, interoperability and recovery test matrix and known limitations.

## Later

Workspace import; existing PWA/relay compatibility; headless deployment; external plugins/integrations; in-app credentials and OS secret-store UI; richer routing rules; configurable tracked progress log; desktop/external notifications; additional languages; optional direct llama.cpp integration. Reprioritize based on use and record scope changes.
