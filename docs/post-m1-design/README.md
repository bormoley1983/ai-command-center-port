# After M1-6 | Delivery and workflow design

**Proposed design for review.** Start by making a single task usable from sign-in through a reviewed result. The first demonstration uses a local model and a plain folder on Windows. The second repeats it in a Git repository with unrelated changes. A user must be able to distinguish a saved card, a completed manual attempt, an agent result and a verified change on disk.

[Product specification](../specification.md) / [Owner answers](../first-deliverable-qa.md) / [First scope](../first-deliverable-spec.md) / [M1 contracts](../second-deliverable-pack/technical-specification.md) / [Backlog](../backlog.md)

[Overall development plan and current progress](../dev/overall-development-plan.md)

## Start here

1. [Release handoff and engineering queue](delivery.md) identifies the work that can begin at each M1-6 outcome, initial PRs, dependencies, test cases and evidence.
2. [Screen and board behavior](screens.md) maps the original stages to browser actions, navigation, attention, drafts and accessible layouts.
3. [First complete task](first-task.md) covers configuration, launch, decisions, review, conflict and the production write gate.
4. [Data, events and recovery](contracts.md) defines proposed interfaces, storage, upgrades, ordering, permissions, idempotency and restart rules.
5. [M2 safety and routing](safety-routing.md) specifies S1-S5, source access differences, team control and recovery.
6. [Conversation, files and agents](collaboration.md) covers ongoing tasks, assignments, attachment handling and linked handoffs.
7. [History, distribution and optional integrations](continuity.md) connects archive, reporting, host behavior and the five scope decisions to M3.
8. [Proposed ADR](../decisions/0021-post-m1-workflow-projections.md) explains why board presentation and execution authority stay separate.

The proposed task IDs are scheduling references. Existing M0, M1, M2 and M3 gates stay in the [backlog](../backlog.md). Extra flows are candidates for follow-up. A requested design for a deferred feature authorizes planning only. Resolve material changes in an accepted decision before code, especially new permissions, persistence boundaries or external services.

## Baseline and source behavior

- [Develop at 876b2d6](https://github.com/bormoley1983/ai-command-center-port/tree/876b2d608b0dd7ecb9e3e698917b5dda55ac520b) includes [M1-6 from #33](https://github.com/bormoley1983/ai-command-center-port/pull/33), the [checkpoint from #34](../dev/roadmap-checkpoint.md) and the [workflow review from #35](../dev/original-app-parity.md). The integrated server, client, tests and release report match the [examined candidate](https://github.com/bormoley1983/ai-command-center-port/tree/841f01ae7def0731f6a6ce1a466f231a513e250f). The [handoff](delivery.md) records the open release gates.
- The [W01-W29 inventory](../dev/original-app-parity.md) and [D1-D8 plan](../dev/parity-delivery-plan.md) are on develop. [Fork](https://github.com/bormoley1983/ai-command-center/tree/378fd7dad4a053d84dc1ab444d39d24011a690a6) application code matches the [historic snapshot](../source-reference.md). The [comparison](../source-comparison.md), [port map](../port-map.md) and [reuse plan](../source-reuse.md) govern behavioral adaptation. No source assets, credentials or native code are required.
- The comparison found ten partial workflows, three with backend work, eleven gaps and five decisions. Those counts describe the reviewed client. A package closes only after the integrated revision passes the named user tests and independent review.

## Intentional changes from the original

| Original use                                   | Agreed port direction                                                                                                 | Outstanding user outcome                                                                                                                      |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Open the Swift desktop app and choose a folder | Host-created account, authenticated single-user browser, loopback by default, Windows first                           | Explain first setup, bound registration, plain folders, clone readiness, shortcuts and recovery.                                              |
| Work with Codex or Claude Code                 | Independently optional CLI adapters plus separately managed LiteLLM. Existing auth and verified roles only.           | Let users configure a supported route, see a failed probe and work with both CLIs absent.                                                     |
| Select an agent, stage and start in one action | One card with versioned run attempts, a coordinator plan and explicit approval                                        | Keep creation quick. Expose one primary agent action, assignment, questions and history.                                                      |
| Move tasks between columns                     | [Manual and YOLO](start-mode.md) control agent starts.                                                                | Manual offers Start and Proceed on the card. In YOLO a deliberate queue move starts planning and eligible work continues after plan approval. |
| Select broad access or automatic approvals     | Report actual containment separately. Enforce command consent, bounded authority and final human choice.              | Explain each withheld action and offer a safe next action.                                                                                    |
| Inspect the result and put a task in Done      | Review an immutable proposal. Require independent review and user acceptance, then verify original files after apply. | Inspect evidence, reject or request a revision, resolve conflict and distinguish a decision from a successful write.                          |
| Pick engines and multi-round modes             | Preserve presets and approved teams, bounded delegated work, opt-in disclosure and local-only routing                 | Show who works, why they wait, what data moves and which verifications still need attention.                                                  |
| Archive tasks and search conversations         | Indefinite default history and explicit retention controls                                                            | Design reversible archive before any destructive retention action.                                                                            |
| Open on a phone or use project tools           | HTTPS LAN belongs to R1. Device protocol compatibility, Internet relay and tools have separate decisions.             | Test the phone outcome independently from a browser resizing check.                                                                           |

### Examples of the port's earlier flow decisions

The [owner answer record](../first-deliverable-qa.md) and [accepted first scope](../first-deliverable-spec.md) resolve several apparent gaps. Use the stricter service rule whenever a shortcut suggests broader behavior. The following examples are release regression cases.

| Earlier answers            | Keep this outcome                                                                                                                                        | Why it changes a proposed screen                                                                                                                                            |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Q1, Q2, Q6 and Q27         | Analysis and reviewed edits, isolation or explicitly chosen supported unrestricted execution, separate command consent and verified workspace protection | Offer a supported analysis action while application is unavailable. No command runs in the original folder before acceptance.                                               |
| Q3, Q7, Q8, Q10 and Q13    | Separate review invocation, configurable correction cycles, extension and explicit consent for allowed exceptions                                        | Role picker can reuse a local model for a fresh read-only review. A correction uses fresh evidence. Retain failed checks and an unresolved marker on any allowed exception. |
| Q4 and Q24                 | One LiteLLM default plus role aliases and a host-provided key                                                                                            | Settings displays credential presence. CLI login remains host-managed.                                                                                                      |
| Q5, Q11, Q25 and Q28       | Reapprove expansions, show the plan and retain declined attempts and conflict evidence                                                                   | A rejected attempt offers a new attempt. A conflict resolution goes back through verification, review and operator acceptance.                                              |
| Q12, Q15, Q16 and Q30      | Safe retry only, permitted reviewer fallback and scoped worker evidence                                                                                  | Display an eligible automatic reviewer substitution in History. An unrelated consent cannot authorize broader assistance.                                                   |
| Q14, Q17, Q18, Q19 and Q31 | Task, project and global visibility, separate flow issues and unknown prices, unlimited local runtime by default                                         | Keep the current dashboard and its unknown-value semantics. Run thresholds and correction-cycle limits are configured separately.                                           |
| Q20, Q22 and Q23           | Local sign-in and host-managed setup and password recovery                                                                                               | Direct the user to host recovery without removing their board or exposing reset authority over LAN.                                                                         |

The exact agent editor, new lanes, cross-project inbox, follow-up delivery, archive and optional client decisions below are design proposals. Their task tests capture the missing behavior. The original's automatic routing and desktop file access never establish scope for this port.

## Manual and automatic starts

The [Manual and YOLO switch](start-mode.md) is part of P02 and P03. In Manual a ready card has **Start**, then **Proceed** when the next step needs the user. YOLO starts eligible work on deliberate queue entry and advances an approved plan automatically. Existing queued drafts stay put when the switch changes. Verify the ten mode cases before enabling automatic launches.

## What to implement first

| When                | Demonstration                                                                                                                         | What unlocks next                                                                                              |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| On receiving M1-6   | Reopen a populated candidate, list integrated screens and disabled capabilities, and reproduce a clean restore.                       | [H0](delivery.md) pins the actual tree. Assign P01 provider readiness and P05 platform proof.                  |
| First browser slice | On the local board save a task or create a plan, acknowledge pending questions, get independent review and accept a read-only result. | [P01-P04](first-task.md) and the attention projection establish the single-operator loop.                      |
| First write         | Inspect the exact change and verify the guarded application while protecting unrelated work. Show the reason on an unsupported host.  | P05-P06 require platform evidence. The team variant carries the additional M1b gates.                          |
| Following M2 work   | Apply project access rules, show resource limits and authorize a bounded handoff.                                                     | [S1-S5](safety-routing.md) govern all new tools and modes. Privacy and offline tests begin in the first slice. |

**Dependency example.** D1 can launch with a project-scoped built-in worker before the agent catalogue exists. When D4 lands, a task can point at a versioned project assignment. The same launch contract resolves either choice. D4 cannot change an earlier run's provider, permissions or guidance.

## Coverage index

Every row has a design location, one primary delivery package and an observable test. Priorities describe the proposed order within this plan. **Entry** closes a daily-use blocker, **MVP** extends an agreed milestone, **Follow-up** adds original conveniences, and **Decision** needs a separate scope disposition. A row can include extensions beyond its first exit test.

| Gap | User goal                           | Design                                                          | First evidence                                          |
| --- | ----------------------------------- | --------------------------------------------------------------- | ------------------------------------------------------- |
| W01 | Register and return to a folder     | [D1a](first-task.md#setup)                                      | Entry / folder and clone recovery                       |
| W02 | Reuse and transfer agents           | [D4a](collaboration.md#catalogue)                               | Follow-up / removal with active work                    |
| W03 | Preview effective agent defaults    | [D4b](collaboration.md#guidance)                                | Follow-up / edit and reset                              |
| W04 | Exchange agent files                | [D4d](collaboration.md#interchange)                             | Follow-up / preview substitutions                       |
| W05 | Triage several boards               | [D2a](screens.md#board)                                         | Entry / two identically titled cards                    |
| W06 | Create, assign and launch           | [D1b](first-task.md#launch) and [Manual or YOLO](start-mode.md) | Entry / retry after timeout and MODE-01 through MODE-10 |
| W07 | Find questions and unread results   | [D2b](screens.md#attention)                                     | Entry / two result revisions                            |
| W08 | Search, archive and restore         | [D6a](continuity.md#archive)                                    | Follow-up / restore after reassignment                  |
| W09 | Read ticket threads                 | [D8a](continuity.md#support-records)                            | Decision / internal note separation                     |
| W10 | Read task context and activity      | [D3a](collaboration.md#task-detail)                             | Entry / restore two drafts                              |
| W11 | Continue, queue and cancel          | [D3b](collaboration.md#messages)                                | Entry / reconnect during send                           |
| W12 | Share files and see output images   | [D3c](collaboration.md#documents)                               | Follow-up / quarantined attachment                      |
| W13 | Use saved replies and voice         | [D7a](continuity.md#input)                                      | Follow-up / permissions denied                          |
| W14 | Delegate to another agent           | [D4c](collaboration.md#handoff)                                 | Follow-up / duplicate transfer                          |
| W15 | Save knowledge from a reply         | [D4b](collaboration.md#guidance)                                | Follow-up / preview, save, undo                         |
| W16 | See live worker activity            | [D2c](screens.md#coordinator)                                   | MVP / stale clock and tool phase                        |
| W17 | Choose a working provider           | [D1a](first-task.md#setup)                                      | Entry / both CLIs disabled                              |
| W18 | Understand effective access         | [D1b](safety-routing.md#effective-access)                       | MVP / unsupported capability                            |
| W19 | Choose teams and inspect workers    | [D5a](safety-routing.md#teams)                                  | MVP / bounded two-worker run                            |
| W20 | Continue when quota runs out        | [D5b](safety-routing.md#routing)                                | Follow-up / permission refused                          |
| W21 | Find and stop blocked jobs          | [D2c](screens.md#coordinator)                                   | MVP / restart with uncertain owner                      |
| W22 | Inspect and accept exact work       | [D1c and D1d](first-task.md#review)                             | Entry / reject, conflict and recovery                   |
| W23 | Configure external project tools    | [D8b](continuity.md#project-tools)                              | Decision / target revoked                               |
| W24 | Understand usage and time           | [D6b](continuity.md#statistics)                                 | MVP / reconcile known and unknown                       |
| W25 | Customize appearance and language   | [D7b](continuity.md#preferences)                                | Follow-up / fallback and contrast                       |
| W26 | Reopen active work safely           | [D6c](continuity.md#host-lifecycle)                             | MVP / close versus stop                                 |
| W27 | Use a phone on the local network    | [D8c](continuity.md#lan-and-phone)                              | R1 required / pairing decision                          |
| W28 | Reconnect using Android and a relay | [D8d](continuity.md#relay)                                      | Decision / revoke while disconnected                    |
| W29 | Bring over a desktop workspace      | [D8e](continuity.md#legacy-import)                              | Decision / dry run and restore                          |
