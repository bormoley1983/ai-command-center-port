# Overall development plan

**P01 through P09 implementation PRs have merged.** The [task archive](status.md#completed-implementation-tasks) lists the delivered scope. The browser journey still needs verification with local LiteLLM and both optional CLIs disabled.

[Ordered PR queue](../post-m1-design/delivery.md) / [29-workflow index](../post-m1-design/README.md#coverage-index) / [Product scope](../specification.md) / [Acceptance backlog](../backlog.md)

## Current position

| Item | Development status | Integration and release evidence |
| --- | --- | --- |
| F0-F6 and M1-0 | Merged | [Implementation checkpoint](roadmap-checkpoint.md) |
| M1-6 | Handoff merged in [#33](https://github.com/bormoley1983/ai-command-center-port/pull/33) | [Recorded evidence](m1-6-release-evidence.md) holds M1a and production M1b pending prerequisites. |
| H0 / P01 | **P01 complete** per project owner. Authenticated provider setup and readiness. | [PR #37](https://github.com/bormoley1983/ai-command-center-port/pull/37) and its [H0 inventory](https://github.com/bormoley1983/ai-command-center-port/blob/9e3ba27b5e120d4a811a6d8828365a9eb2a0d9ac/docs/dev/post-m1-h0-p01.md) track integration and remaining live checks. |
| P02 | Done in #39. Card creation, assignment, launch and board mode. | [Launch transaction](../post-m1-design/contracts.md#launch-transaction) and [mode cases](../post-m1-design/start-mode.md#required-tests) |
| P03–P09 | Implementation logs archived, including P08 D3a through D3c. | [Merged PRs and remaining checks](status.md#completed-implementation-tasks) |
| M2 S1–S5 | Merged in #48, #51 and #54. | [Acceptance backlog](../backlog.md) |
| D7a/D7b and D6a | Shortcuts and appearance merged in #50. Archive and restore merged in #55. | [Acceptance backlog](../backlog.md) |
| R3 | Offline gate and fixture merged in #53. | [Operator rehearsal pending](r3-offline-rehearsal.md) |

Update this table when an implementation changes status. Link the integration PR and evidence separately. Keep the original acceptance item open until its checks pass on the integrated candidate. For each release record the revision, supported modes, operator evidence and independent review.

## 1. Close the M1-6 gaps

Carry these checks alongside development. A gate can hold one mode while the team works on another supported journey.

| Plan item | Exit condition | Development plan reference |
| --- | --- | --- |
| H0 - Integrated candidate | Inventory reachable adapters, clone, board areas, team and combined review. Verify populated upgrades, shared migration order, restart and restore. | [H0-H4 handoff checklist](../post-m1-design/delivery.md#check-the-actual-candidate-before-assigning-work) |
| H1 - M0 first slice | Complete live review and decision, safe file comparison, browser, interruption, retention and offline Windows operator evidence. | [M0 acceptance matrix](../first-deliverable-pack/development-plan.md#acceptance-matrix) |
| H2 - M1a daily use | Prove supported installed adapters, interrupted streams, live SSH and HTTPS clone, area upgrade and local operation with both CLIs off. | [M1-A01 to A04 and A09](../second-deliverable-pack/development-plan.md#acceptance-cases) |
| H3 - M1b teams | Exercise disjoint and overlapping work, child restart, conflict correction, fresh combined review and verified bytes on a supported Windows candidate. | [M1-A05 to A08](../second-deliverable-pack/development-plan.md#acceptance-cases) |
| H4 - Release record | Reproduce install, migration, recovery and rollback. Publish platform checks, coverage, mode limitations and the independent review outcome. | [M1-6 handoff requirements](../second-deliverable-pack/tasks/m1-6-release-evidence.md) |

## 2. First nine implementation PRs

P02 through P04 form the first browser journey. P07 can proceed after stable event identities. P05 starts independently after the H0 inventory. The first production edit requires both P04 and P05.

| Plan item | User-visible completion test | Development plan reference |
| --- | --- | --- |
| P01 - Provider setup | An authenticated operator saves settings, recovers from a bad alias and retains the latest result after a stale response with both CLIs absent. | [D1a setup](../post-m1-design/first-task.md#setup) |
| P02 - Create and launch | Save or start a task with one goal, assignment and access preview. Retry a lost response without creating duplicate work. Introduce Manual/YOLO and Start. | [D1b launch](../post-m1-design/first-task.md#launch) and [mode contract](../post-m1-design/start-mode.md) |
| P03 - Agent execution | Connect Proceed, dispatch approved work, answer a question, deny a command and obtain an independent review of an analysis. | [D1c work](../post-m1-design/first-task.md#work) and [execution steps](../post-m1-design/contracts.md#proposed-operations-by-owner) |
| P04 - Review and decide | Inspect the revision and checks, request correction, reject stale work and accept a reviewed analysis once. | [D1c review](../post-m1-design/first-task.md#review) |
| P05 - Platform proof | Verify safe production mutations for each target operation, OS and filesystem, including identity change and restart. | [ADR 0014 proof obligations](../decisions/0014-f6-os-primitive-selection-and-proof.md) |
| P06 - Apply reviewed edits | Preserve unrelated edits, reject changed originals, reconcile an interrupted application and compare exact resulting bytes. Enable team writes only after H3. | [D1d verified outcome](../post-m1-design/first-task.md#verified-outcome) |
| P07 - Board and Attention | Find questions, decisions and unread results across projects. Preserve scope and focus on return. | [D2a board](../post-m1-design/screens.md#board), [D2b attention](../post-m1-design/screens.md#attention) and [read model](../post-m1-design/contracts.md#board-read-model) |
| P08 - Task conversations | Save drafts and history first. Queue, answer, cancel and reconnect without duplicate messages or cross-project disclosure. | [D3a task detail](../post-m1-design/collaboration.md#task-detail) and [D3b messages](../post-m1-design/collaboration.md#messages) |
| P09 - Coordinator | Identify active work and blockers, stop the intended worker and reconcile a restart without losing ownership. | [D2c coordinator](../post-m1-design/screens.md#coordinator), [D6c host lifecycle](../post-m1-design/continuity.md#host-lifecycle) and [S5 limits](../post-m1-design/safety-routing.md#limits-and-reconciliation) |

### Card launch behavior

- **Manual** is the proposed project default. Moving a card to Queued saves its position. **Start** requests planning. **Proceed** opens the next decision or releases the approved worker.
- **YOLO** starts planning once on a deliberate, eligible move into Queued and releases eligible work after plan approval. Changing the switch leaves previously saved drafts idle. Reordering and reconnecting cannot trigger a launch.
- P02 owns placement, the switch and Start. P03 owns Proceed and automatic continuation. P07 displays the pending reason. P09 reconciles ownership after interruption. Verify [MODE-01 through MODE-10](../post-m1-design/start-mode.md#required-tests) before enabling automatic dispatch. Both modes preserve command, disclosure, review, acceptance and production-write controls.

## 3. M2 - Safety, routing and teams

Start S1 and S2 before adding any new execution mode. Land S5 accounting before expanding teams. Use the [M2 requirements](../backlog.md#m2--safety-and-routing) and the following designs together.

| Plan item | Completion test | Development plan reference |
| --- | --- | --- |
| S1 and S2 - Policy and isolation | Show project defaults and task overrides. Match displayed access to actual enforcement and fail safely when the requested OS boundary is missing. | [Effective access](../post-m1-design/safety-routing.md#effective-access) |
| S5 - Runtime, capacity and restart | After P09, account for competing claims and uncertain workers across restart. Keep local runtime unlimited by default. | [Limits and reconciliation](../post-m1-design/safety-routing.md#limits-and-reconciliation) |
| S3 - Git permissions | After S1, S2 and proven workspace support, control branch, commit and push separately. Require push consent by default. | [Git operations](../post-m1-design/safety-routing.md#git-operations) |
| S4 - Routing and assistance | With S1, S2 and S5, detect stuck work, enforce local-only routing and support authorized assistance and return. | [Routing](../post-m1-design/safety-routing.md#routing) |
| D5a and D5c - Teams | After P04, P09, S1-S5 and verified A4/A5, show worker roles, dependencies, checks, conflicts and fresh final review. Writes require P06 and H3. | [Teams](../post-m1-design/safety-routing.md#teams) |

## 4. M3 - Data, connectivity and release

Begin privacy and offline checks with P01. Include each new data type, route or platform in the [release matrix](../post-m1-design/delivery.md#deployment-boundaries-and-mvp-trace).

| Plan item | Completion test | Development plan reference |
| --- | --- | --- |
| R2 - Privacy and retention | Preview, hold, remove, clean up and recover eligible data, including messages, drafts, attachments and indexes. | [R2 information lifecycle](../post-m1-design/continuity.md#r2-information-lifecycle) |
| R3 - Offline operation | Demonstrate a complete local Windows workflow with internet disconnected and no silent cloud fallback. | [Rehearsal fixture](../post-m1-design/delivery.md#rehearsal-fixture) |
| R1 - LAN | Enable authenticated HTTPS, configure certificate trust and revocation, then use a phone browser on the same network. | [LAN and phone](../post-m1-design/continuity.md#lan-and-phone) |
| D6b and D6c - Reporting and recovery | Reconcile time, tokens and known or unknown cost. Verify shutdown, reopening and restore. | [Statistics](../post-m1-design/continuity.md#statistics) and [host lifecycle](../post-m1-design/continuity.md#host-lifecycle) |
| R4 - Public release | Verify packages, launcher, clean installation, update, backup, restore, uninstall and known limitations on supported platforms. | [MVP release gates](../specification.md#11-mvp-verification-and-release-gates) and [engineering checklist](../post-m1-design/delivery.md#engineering-checklist-for-each-patch) |

## 5. Original-app follow-ups and decisions

Use the [workflow inventory](original-app-parity.md) to track remaining user outcomes. The [scope](../specification.md#2-product-scope) distinguishes agreed MVP work from later conveniences. Schedule these follow-ups as their dependencies allow.

| Plan item | Dependency or decision | Development plan reference |
| --- | --- | --- |
| D3c - Attachments and previews | P08, privacy controls and supported model inputs. Test failed imports, safe previews and cleanup. | [Documents](../post-m1-design/collaboration.md#documents) |
| D4a-D4d - Reusable agents | Deliver templates, instructions, saved knowledge and text handoff first. Add attachment transfer and versioned exchange after permission and privacy checks. | [Catalogue](../post-m1-design/collaboration.md#catalogue), [guidance](../post-m1-design/collaboration.md#guidance), [handoff](../post-m1-design/collaboration.md#handoff) and [interchange](../post-m1-design/collaboration.md#interchange) |
| D5b - Quota-aware model choice | After S4, distinguish a missing quota, an exhausted provider and an ineligible backup. | [Route selection](../post-m1-design/safety-routing.md#choosing-the-actual-route) |
| D6a - Archive and restore | After P07-P09 and R2/R3, search and restore historical work with its references. Keep permanent deletion a separate choice. | [Archive](../post-m1-design/continuity.md#archive) |
| D7a-D7b - Productivity and preferences | Start with saved replies and appearance. Schedule speech, localization and device-dependent features separately. | [Input](../post-m1-design/continuity.md#input) and [preferences](../post-m1-design/continuity.md#preferences) |
| D8a / W09 - Support records | Decide whether ticket threads need display, import or live synchronization. | [Support records](../post-m1-design/continuity.md#support-records) |
| D8b / W23 - Project tools | Decide browser, SSH and file transfer individually after S1/S2 and R2. | [Project tools](../post-m1-design/continuity.md#project-tools) |
| D8c / W27 - Phone pairing | R1 requires browser access on LAN. Decide separate pairing and original-client compatibility. | [LAN and phone](../post-m1-design/continuity.md#lan-and-phone) |
| D8d / W28 - Android and relay | Decide whether to support remote control beyond LAN and which clients to verify. | [Relay](../post-m1-design/continuity.md#relay) |
| D8e / W29 - Legacy workspace | Decide which original data formats merit a dry run, isolated import and restore drill. | [Legacy import](../post-m1-design/continuity.md#legacy-import) |

## Definition of finished scope

Release the agreed MVP after its integrated journeys pass, every enabled mode has evidence on the advertised platforms, and independent review has verified fixes. Record a decision for each deferred or replaced workflow, including the user impact, owner and date. Close the original-app comparison when all 29 workflows have acceptance evidence or an explicit disposition.

Use the [backlog](../backlog.md) for detailed acceptance checkboxes, existing source-reuse tasks, optional container work, and later ideas. Keep the workflow index and delivery PRs linked to the tested revision when closing a row.
