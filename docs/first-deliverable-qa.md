# First deliverable — implementation Q&A

Status: historical worksheet for owner answers 1–31. The answer table preserves the original discussion and status notes. Use the [first-deliverable scope](first-deliverable-spec.md), [technical specification](first-deliverable-pack/technical-specification.md) and [development plan](first-deliverable-pack/development-plan.md) for the current implementation baseline and test requirements.

## Agreed outcome

On Windows, start a local browser-based app; create a project from a local folder and a card; configure a separately managed LiteLLM endpoint/model; approve a coordinator plan; run one bounded local worker; obtain an independent agent review; inspect changes and history; accept or reject. Three-platform CI starts immediately. The first slice is smaller than the full MVP.

## Q1 — Useful first task and write scope

Which outcome must the first worker produce: (A) analysis only, (B) create or modify project files, or (C) both? If files are in scope, should edits be applied only after user acceptance? Default proposal: both, with a user-reviewed proposed patch and explicit acceptance before applying. This implies approval, conflict handling and safe staging; Git worktrees do not themselves prevent arbitrary writes.

## Q2 — Worker tools and execution boundary

Which local model tools are needed initially? Candidate: read files, list/search files, propose edits and show diffs. Should shell commands be unavailable until per-platform containment is implemented? Decide separately whether the user may explicitly enable unrestricted execution later. Define project-path limits, symlink/hard-link behavior and what happens when restrictions cannot be enforced.

## Q3 — Coordinator, worker and reviewer models

Can the coordinator, worker and reviewer be separate calls to the same LiteLLM model, or must the review use a different configured model/provider? The reviewer must be an independent invocation and read-only by default. Identify what happens if review is unavailable; no cloud fallback unless separately enabled.

## Q4 — LiteLLM connection and privacy

Specify base URL, model name(s), authentication method/secret reference, timeout and any intended remote-host use. Do not record actual keys in this document. Is an OpenAI-compatible chat-completions endpoint with streaming and tool calling the intended first integration? How should unsupported tool calling be reported? Which project files or prior messages may be sent to the endpoint?

## Q5 — Plan and approval

What must the user see before approving: task goal, proposed steps, model assignments, file paths, tools, verification and execution limits? If the plan changes during execution, which changes can the coordinator make without another approval? A proposed patch must not expand access or cloud use beyond the approved policy.

## Q6 — Verification and acceptance

Must the reviewer inspect an actual diff? What evidence is required if commands are disabled? Can the user accept a result with unresolved findings or failed checks, and if so must they provide an explicit override? Define accept, reject, retry and discard behavior; record who approved and when.

## Q7 — Restart and checkpoints

Which first-slice stages can automatically resume safely? Proposed baseline: restore draft, plan and persisted outputs; pause if tool execution, apply, or any external side effect may have happened and its outcome is unknown. Resume only when operation completion and authority are established. Decide how to handle an interrupted LiteLLM request.

## Q8 — Minimal board and project folders

What fields and stages are essential on day one? Proposed baseline: project name/folder, one default area, card title/details, status, timestamps, plan, progress, review and history. Should a non-Git folder be supported in the first slice? Validate folder ownership, permissions and missing/moved folders.

## Q9 — Local authentication

What is acceptable for the localhost-only first slice: a one-time token or another local session mechanism? LAN/HTTPS is later in this slice but remains MVP scope. Define browser login/session expiry and prevent cross-origin abuse and accidental LAN binding.

## Q10 — Technical stack choices

Choose supported Node version, package manager, HTTP framework, frontend framework, database and test/coverage runner. Compare the project's reuse plan, deployment simplicity, offline needs and three-platform CI. Record accepted decisions in ADRs. Verify current versions and platform support during implementation planning; this worksheet does not pin versions.

## Q11 — First-slice test and release gate

Confirm the minimum automated tests: project/card persistence; auth and origin protections; endpoint/model capability errors; plan approval and limits; scoped read/edit and traversal rejection; worker/reviewer separation; diff and user decision; recovery; three-OS CI; and at least 90% production line/branch coverage globally and per module under AGENTS.md. Include deterministic LiteLLM test doubles and optionally a separately documented real-provider smoke test. Define known limitations and expected artifacts.

## Q12 — Next patches after the first slice

Proposed sequence: (1) Codex/Claude adapters and authentication, (2) Git project onboarding/worktree integration, (3) parallel coordinator and resource reservations, (4) local-to-cloud assistance and limits, (5) LAN HTTPS and packaging. Reorder after answers and dependencies; each patch needs its own specification, tests and independent review.

## Answer record

| Session question | Decision                                                                                                                                                               | Rationale / owner | Spec, ADR and tests updated                                           |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- | --------------------------------------------------------------------- |
| Q1               | Both analysis and file changes; review proposed patch before applying                                                                                                  | Owner             | Detailed spec and tests pending                                       |
| Q2               | Include shell commands, subject to access mode and explicit user approval                                                                                              | Owner             | Containment, approval flow and tests pending                          |
| Q3               | Separate coordinator, worker and reviewer invocations may use the same LiteLLM model; different models optional                                                        | Owner             | Detailed spec and tests pending                                       |
| Q4               | Endpoint and model in UI; API key via environment variable                                                                                                             | Owner             | Detailed connection and tests pending                                 |
| Q5               | Default to approval for additional files, tools or permissions; optionally allow plan adjustments within approved project policy and runtime limits                    | Owner             | Define exact configurable boundary and tests                          |
| Q6               | If sandbox unavailable, allow command only after explicit unrestricted-mode opt-in and command approval                                                                | Owner             | Platform warnings and tests pending                                   |
| Q7               | Reviewer findings return work to worker for fixes and another review, up to a configured limit                                                                         | Owner             | Define termination and tests                                          |
| Q8               | User may accept unresolved findings or failed checks after explicit warning and confirmation                                                                           | Owner             | Define audit record and tests                                         |
| Q9               | Support both Git and non-Git project folders; use staged copies for non-Git folders                                                                                    | Owner             | Isolation and merge tests pending                                     |
| Q10              | Extend review/fix cycle when limit is reached and record flow issues for review                                                                                        | Owner             | Extension bounds and escalation behavior need clarification           |
| Q11              | Plan displays goal, steps, agent/model assignments, files, commands and planned verification                                                                           | Owner             | Detailed spec and tests pending                                       |
| Q12              | Retry interrupted LiteLLM requests only when it can be established that no tool or external side effect occurred; otherwise pause                                      | Owner             | Checkpoint and recovery tests pending                                 |
| Q13              | Configurable maximum additional review/fix cycles, then pause for user decision                                                                                        | Owner             | Define defaults and tests                                             |
| Q14              | Task history plus separate flow-issues report; maintain metrics including cost, time and loops                                                                         | Owner             | Define unavailable/estimated cost and retention behavior              |
| Q15              | After a retry period, offer another configured reviewer subject to routing and cloud permissions                                                                       | Owner             | Define retry defaults and whether fallback is automatic               |
| Q16              | Automatically select another configured reviewer after retry period if already permitted by routing/cloud policy                                                       | Owner             | Define retry settings and tests                                       |
| Q17              | Show cost as unknown when not supplied by provider; record available token usage                                                                                       | Owner             | Define units/provenance and tests                                     |
| Q18              | Include per-task views, project summary and cross-project dashboard in first deliverable                                                                               | Owner             | Define metrics and dashboard acceptance tests                         |
| Q19              | Minimum dashboard: status/outcome, elapsed and active time, agent/model, tokens and reported/unknown cost, review cycles, handoffs, retries and unresolved flow issues | Owner             | Define metrics events and acceptance tests                            |
| Q20              | Local username and password                                                                                                                                            | Owner             | Define first-run setup, session, recovery and security tests          |
| Q21              | Evaluate and document Node/TypeScript, server, UI, database and test choices in the architecture breakdown                                                             | Owner             | Research and ADRs pending                                             |
| Q22              | Create the initial local account through a one-time host command                                                                                                       | Owner             | Define secure setup flow and tests                                    |
| Q23              | Reset forgotten password through a host command without deleting project data                                                                                          | Owner             | Define secure reset/session revocation tests                          |
| Q24              | One default LiteLLM model; optional role-specific model selections                                                                                                     | Owner             | Specification and tests pending                                       |
| Q25              | On rejection preserve task, review and patch history; leave project files unchanged and offer a new attempt                                                            | Owner             | Define retry and storage tests                                        |
| Q26              | Start with existing Git or non-Git folders; cloning from UI in next patch                                                                                              | Owner             | Update first slice and backlog                                        |
| Q27              | Run pre-acceptance commands in an isolated project copy or worktree; apply patch to original only after acceptance                                                     | Owner             | Define containment limitations and tests                              |
| Q28              | On conflict pause, show the conflict, and let an agent propose a resolution for user review                                                                            | Owner             | Define conflict recovery and tests                                    |
| Q29              | Conservative configurable defaults; no limits for local runs                                                                                                           | Owner             | Clarify local review-loop, retries and resource safeguards versus Q13 |
| Q30              | Send full review findings and relevant diff to worker within provider and data-sharing permissions                                                                     | Owner             | Define redaction and tests                                            |
| Q31              | No default runtime or usage limits for local models; retain configurable review-cycle maximum                                                                          | Owner             | Detailed spec and tests pending                                       |
| Remaining topics | Implementation defaults to be documented and validated                                                                                                                 | —                 | —                                                                     |
