# Delivery plan for missing user workflows

[Comparison and source references](original-app-parity.md) / [Checkpoint](roadmap-checkpoint.md) / [Backlog](../backlog.md)

**First milestone to demonstrate:** Start with an empty Windows installation, choose an available local provider, register a folder, create a task, answer a question, inspect the exact reviewed change, decide and return to the board with the verified outcome visible. Run this entirely from the browser. The demonstration fails if a routine product action requires a second terminal, a hand-edited database or an API client. Document the host bootstrap and external credential setup as prerequisites.

This is a proposed sequence. W identifiers refer to the comparison. A, S and R identifiers retain their [backlog](../backlog.md) meaning. Existing M0 and M1 criteria remain binding. D1 through D3 propose improvements to those journeys. Additional original-app conveniences and integrations are candidates for scheduling. Product approval and an ADR are needed for material scope or trust-boundary changes before implementation.

## Delivery sequence

| Order | Package and dependencies | User-visible exit |
| --- | --- | --- |
| 1 | **D1 First usable task** / W01, W06, W17, W18, W22 / V2-V6, A1, A2, S1-S2 | A new user gets from registration to a reviewed result. Exercise plan and decision screens with writes visibly unavailable until the backend is proven. Production acceptance requires ADR 0014 proof. |
| 2 | **D2 Board and attention** / W05, W07, W16, W21 / A3, S5, UI1 | Find a waiting task or unread result across projects, act and return to the same working set. Start with read-only counts against D1 state while apply proof proceeds. |
| 3 | **D3 Conversation and evidence** / W10-12 / V5, R2, D1 | Keep working on one task through questions, follow-ups, attachments, disconnect and restart. Deliver text and history before attachments. |
| 4 | **D4 Agents and handoff** / W02-04, W14-15 / D2, D3, S1-S2 | Create an agent, inspect inherited settings, transfer work and preserve both histories. Portable profiles follow after review of import policy. |
| 5 | **D5 Team controls** / W19-20 / A4-A5, D1, D2, D4, S4-S5 | Configure an approved team, see who is waiting, recover a limited provider and review the combined result. |
| 6 | **D6 History and host operations** / W08, W24, W26 / R2-R4, D3 | Find older work, restore it, attribute usage, understand active work during shutdown and recover safely. Start recovery tests during D1. |
| 7 | **D7 Personal productivity** / W13, W25 / D3 and UI1 | Text shortcuts, profile and accessible preferences first. Voice, personalization and additional languages can be scheduled independently. |
| 8 | **D8 LAN and optional compatibility** / W09, W23, W27-29 / R1-R4 and explicit scope decisions | Plan R1 LAN separately from device pairing. Keep offline verification under R3. Each optional integration gets its own decision, disabled state and test suite. |

**Suggested first three PRs.** Start with D1a setup, D1b task launch and D1c review in that order. Track D1d separately for production acceptance. Integrate the outstanding A1-A3 changes in coordination with [#33](https://github.com/bormoley1983/ai-command-center-port/pull/33). Verify one migration list, project authorization, API compatibility and browser behavior on a single candidate. Assign the production write proof to F6/S2 in a separate platform change. Run the read-only workflow while that work proceeds. Follow the [M1 handoff](../second-deliverable-pack/tasks/m1-6-release-evidence.md) for independent release decisions.

## Screen flows

These proposed destinations describe what a user should reach. Keep Board and Metrics available throughout. Introduce Attention with D2, Archive with D6 and setup with D1. At launch the built-in worker can take a task before a custom agent exists.

**Desktop example.** The user filters the board to Development, then opens the unread result for "Repair weekly totals". The review panel shows the exact files, a skipped check and the proposed revision. A second project signals a question. Following that link saves the current draft and opens the relevant question. Back restores the first card and highlights any change since it was opened. The old acceptance action expires if the revision changed.

**Phone example.** On a 390 px screen select Waiting, open the question and submit once. If the connection drops, show delivery status before retrying. Back returns to the filtered list with its next item focused. Inspect the result and use a separate decision screen to prevent accidental confirmation while scrolling. These layout checks can run on loopback before LAN is enabled.

| Entry | Main actions | Return and interruption |
| --- | --- | --- |
| Signed-in shell | Board, Attention, Coordinator, Archive, Metrics, Settings. Show the selected project and pending count. | Preserve selection while authenticated. After session expiry require sign-in again and refresh all decisions. |
| Project | Register a folder or clone, choose an agent, view project settings and open a lane. | If no agents exist, offer a safe starter role. Explain unsupported actions beside the control. |
| Board | Filter results, open a card or create one, then save or start planning. | Preserve the return destination. If another session archives the card, offer archive access when authorized. |
| Task | Conversation, Brief, Result, History. Keep engine, scope, activity and the next required action visible. | Keep the composer and unsent draft scoped to the card. Show queued messages separately from approvals. |
| Decision | Open the exact request or revision, inspect, act once and see the new state. | On stale data show what changed. Refresh before allowing another decision. Return to the next waiting card on request. |
| Outcome | Inspect verification and affected files, request changes, reject, accept, or open recovery. | Restore the board context and announce what actually happened. Make follow-up, archive and delete separate actions. |

## Acceptance journeys

Use the IDs as test case names. Each numbered item below is independently verifiable. Create the failing regression or browser case first. Use synthetic folders, sanitized recordings and deterministic providers in CI. Retain a separate revision-pinned operator recording for supported live integrations.

### D1 First usable task

1. **D1a Setup.** After sign-in, register a project, configure the provider and test the connection. Confirm when planning is available. Show Git and plain-folder status, exclusions and missing folder recovery. Present model, destination, authentication presence, capability limits and next action for each adapter. Run with internet disabled, a local LiteLLM endpoint and model, and both CLIs absent. An unsupported model, expired login or missing binary leaves the other choices usable. No credential values in browser history, diagnostics or fixtures. Add the reviewed clone UI when A2 lands, with cancel and collision recovery.
2. **D1b Launch.** From a lane, enter a title and brief. Offer two actions, **Save draft** and **Create and plan**. Starting seeds an editable goal from the brief, saves the task once and opens its run. Show engine, model, role, effort, speed, permissions and review defaults where supported. Preview inherited project and agent choices, read-only, workspace, planned-file and explicitly enabled unrestricted access. Distinguish user confirmation, supported automatic review and denial. Show unsupported combinations as unavailable. Changing a default affects future work only. Keep manual attempts in a labeled history section. Finishing one manually cannot approve a plan, acknowledge a result or mark an agent change applied. Retry after a lost response must open the same task and run.
3. **D1c Work and review.** Approve a bounded plan and watch the worker start. Answer a question. Inspect a requested command, its arguments, working directory and effects. Deny or approve, then execute separately if authorized. Inspect review findings, skipped and completed checks, changed paths and proposed bytes. Request a correction, reject or accept the current revision explicitly. Show consent to unresolved issues separately. Test two tabs, stale approval, cancelled work, unavailable reviewer and a changed proposal. Denial or a stale decision causes no execution.
4. **D1d Outcome.** Link the decision to the exact reviewed revision. With apply unavailable show the reason and preserve the proposal. With a proven backend, display application progress, verify final bytes on Git and plain folders, then offer completion. Inject an intervening edit and a mid-write failure. Surface conflicts, original changes, rollback and uncertain paths with a next action. Preserve evidence across restart. Re-run [M0-06 through M0-11](../first-deliverable-pack/development-plan.md#acceptance-matrix). A demonstration using an injected backend cannot close this gate.

### D2 Board and attention

1. **D2a Triage.** Open two projects containing identically titled cards, three agents and several simultaneous states. Include a task in another project that is waiting for an answer. Show active count, unanswered questions, approvals, unread results and reviews with direct links. Search by title, reference and text, star and unstar, filter by agent or attention, toggle Done and fold empty lanes. Include an empty lane with a create action and show counts when collapsed. Select a task, edit its title or owner, then return to the same query, scroll position and keyboard focus. Counts must agree after a restart or cursor reset. A viewed result clears only its own unread marker.
2. **D2b State rules.** Test the projection below with real persisted run and board data. Include two runs on one card, one paused and one active. Surface both and identify the next actionable decision. Dismissing a panel must never count as a decision. Show a pending indicator even when the affected lane is folded.
3. **D2c Coordinator.** Open the global queue, inspect elapsed work, last event, worker, waiting reason, held files and blocking task. Jump to either card and return. Dequeue one item or stop a selected live run after verifying its current identity. Recheck after restart. An uncertain process keeps its reservation. Show the operator recovery path and prevent duplicate starts. Preview any batch action and its exclusions. Exercise normal shutdown, reconnect and restart while a role is blocked.

#### Board and card behavior

The [original stage model](https://github.com/bormoley1983/ai-command-center/blob/378fd7dad4a053d84dc1ab444d39d24011a690a6/Sources/Workspace.swift#L9-L24) has five main columns and a separate waiting-for-answer condition. The [port stores open, in_progress and done](https://github.com/bormoley1983/ai-command-center-port/blob/9a76f9397bc8218b6e3cd6cffc9a8c28b760973d/src/server/board/cards.ts#L34-L44) on the card, with separate run, review and recovery records. Proposed presentation for A3 uses these records and retains their distinction. Agree any changed stored transitions or migration separately before coding.

| Original state or signal | Port presentation and action | Guard |
| --- | --- | --- |
| Inbox (inbox) | Open card with no active run. Edit the brief, assign and start planning. | Draft creation launches nothing. |
| Queued (queued) | Show a scheduled claim or dependency wait with the blocker and cancel action. | Never imply an agent is executing before launch evidence. |
| Active (active) | Show planning, worker, checks or review activity, timing and stop control. | Changing a lane cannot claim a worker, grant access or clear a hold. |
| Waiting for answer (awaitingAnswer) | Show a global priority item and a card badge for an open question. Distinguish plan, command and final consent. | Bind response to project, card, run and current decision. Expired decisions refresh. |
| In review (review) | Open the latest result, diff and findings. Track unread separately from user acceptance. | A newer result invalidates old decisions. Opening a result never authorizes writing. |
| Done (done) | Show the actual outcome, including analysis-only completion, rejected work or verified application. | Guard active work. Keep terminal history immutable. Propose a linked follow-up for reopening while the card is terminal. |
| Interrupted, failed, cancelled or ambiguous | Surface an explicit reason and jump to recovery or a fresh run as appropriate. | A visual move cannot clear uncertainty or retry a side effect. |

On desktop keep the selected task and board context available together, with a keyboard-accessible size control if split. On narrow screens show one primary view at a time with Back to results, preserved draft, filters and focus. Provide menu and keyboard equivalents for moving cards and agents. Keep creation, archive and destructive retention controls visually distinct. Extend [S02-S06](../ui-design/screens.md) using the existing [system](../ui-design/system.md).

### D3 Conversation and evidence

1. **D3a Task detail.** Switch between conversation, brief, result and history. Show actor, model, time, tool summary, sent request where permitted, checks and related tasks. Copy Markdown, safely open approved references and return to the latest reply. Persist separate drafts per task. Switching projects, reconnecting or reloading cannot send or expose another project's draft. Sign-out clears protected browser state.
2. **D3b Follow-up.** Send two messages during a run. Show their order and allow removal before pickup. Answer a blocking question independently. Stop or interrupt and recover pending text without duplicate delivery. Show a follow-up as a new turn with its own authority and link to the prior result. Test disconnect after send and reconnect with two tabs.
3. **D3c Files.** Select, drop or paste documents and images, preview and remove individual files, submit files with or without text and inspect returned images. Show destination, supported types and limits before launch. Test cancelled import, missing file, oversize input, duplicate names, revoked access, local-only routing and cleanup. Confine previews and avoid active content. Persist only authorized attachments and remove associated copies under R2.

### D4 Agents and handoff

1. **D4a Catalogue.** Create a role from a starter template or a blank one, add it to two projects, order it and show workload. Explain which edits affect a shared template versus its project assignment. Removing an agent with live tasks must explain the block or require a valid transfer. Preserve historical author identity. Change the project archive interval and default access separately. A new default never grants broader access to an existing run.
2. **D4b Guidance.** Edit instructions and preview the exact effective request against a sample card with placeholders and defaults. Show unsaved edits and reset. Promote a selected reply into a proposed guidance change, edit and confirm, then undo. A model suggestion or imported rule never grants authority. Add assisted editing only after disclosure and routing controls are available.
3. **D4c Handoff.** Select a recipient in the project, edit the brief, inspect selected documents, choose save or start and navigate between linked cards. The recipient inherits its own effective policy within approved bounds. A handoff can request clarification or be declined. Either outcome must leave the source task intact. Test stale target, blocked destination, duplicate submission, no eligible recipient, return handoff and archived peer. Persist a failure reason with the originating card.
4. **D4d Interchange.** Validate a sanitized agent export on another installation. Preview format/version, models, prompt changes, access substitutions and unsupported fields. Test malformed, oversized and legacy formats. Keep credentials, project connections and unrelated history out. Document any format limitation before claiming file compatibility.

### D5 Team controls

1. **D5a Team selection.** Preview solo, quota-based choice, parallel analysis, ordered handoff, bounded alternating rounds and independent review. For each show worker, reviewer, requested access, effective access and stop condition. Reject unsupported combinations before dispatch. Use mock engines to test partial availability and one failed child. A repeated discussion is distinct from a correction cycle.
2. **D5b Limits.** Show available provider limits, timestamp, reset and unknown values. Exhaust a fixture quota mid-task. With assistance disabled pause and explain. With explicit permission show proposed destination, shared context, budget and return conditions. Test unavailable backup, extension, restart and refusal to transfer local-only work. Keep cost estimates separate from enforced time and concurrency limits.
3. **D5c Integration.** Follow two disjoint tasks, a blocked overlap, a restart and a conflict. Show each contribution, dependency and failed check. Resolve within scope, require fresh verification and review, reject stale acceptance, then use D1d. Verify aggregate and child accounting. Preserve [M1-A05-A09](../second-deliverable-pack/development-plan.md#acceptance-cases) on the integrated browser candidate.

### D6 History and host operations

1. **D6a Archive.** Archive eligible completed work manually and by age. Skip active, pending and recovery-held tasks. Search by text found only in an old message, filter by project, inspect documents, restore to a replacement agent and follow both handoff links. Verify restart, paging and concurrent restore. Confirm irreversible deletion separately with a fresh preview and apply R2 to search indexes.
2. **D6b Statistics.** Reconcile two projects, two providers, cached input, unattributed tokens and unknown prices across task, model, hour and day. Switch from time to tokens and open a ranked task. Preserve filters when returning. Test day boundaries, cancellation, overlapping children and retention without double-counting.
3. **D6c Host lifecycle.** Create a project and card by keyboard. Close and reopen a browser tab during work, sign out and reconnect. Show whether service work continues. Test deliberate shutdown with live jobs, interrupted ownership, upgrade, restore and retention on each supported OS. Reconcile with [operator recovery](../runbooks/operator-recovery.md) and R4 before distribution.

### D7 Personal productivity

1. **D7a Input.** Create, reorder where supported, edit and delete quick replies. Insert at the caret with keyboard controls. Where voice is supported, test permission denied, vocabulary corrections, interrupted recording, review before sending and speech stop when leaving the task. Disclose any external processing.
2. **D7b Settings.** Change name, portrait, project appearance, language and theme. Verify fallback strings, contrast, scaling, long labels and right-to-left navigation if offered. Expose installed version, release notes and platform-specific shortcuts. Keep English-first delivery and native-only substitutions explicit.

### D8 LAN and optional compatibility

R1 remains planned. Record each other choice as approved, deferred or replaced, with an owner and a date. Wi-Fi use in the original and authenticated LAN in the port can meet the same user need with different pairing flows.

| Decision | Entry requirement | Minimum evidence if selected |
| --- | --- | --- |
| W09 Support | Confirm a real operator source and required read/write scope first. | Import a synthetic thread twice, preserve order and private-note visibility, filter by reply status and distinguish internal notes from customer messages. Keep sending disabled until separately authorized. |
| W23 Tools | After S1/S2 and R2 decide browser, SSH and file transfer separately. | Show the configured target and effective permission, test unavailable credentials, reject out-of-scope operations, require separate consent for changes, audit and revoke. Use local test doubles. |
| W27 Phone | R1 HTTPS LAN, authentication, device trust and session expiry. | Pair, switch projects, open a task, post once after reconnect, answer, deny or approve a current request, stop a specific run, mark one result viewed and revoke. Verify desktop convergence. |
| W28 Relay | Separate decision on Android, relay operation, interoperability, privacy and device lifecycle. | Verify pairing and identity confirmation, disconnect, stale approvals, revoked devices and peer version mismatch using supported libraries and fixtures. Record which original clients were tested. |
| W29 Import | Decide supported database versions and whether one-time import is needed. | Dry run against a copied fixture, report unsupported records and missing files, cancel and resume safely, verify counts, history and isolation. Never launch imported jobs or activate old credentials. |

## Evidence required to close a row

- Attach a candidate SHA, supported environment and enabled modes, source reference, fixture provenance, actual test commands and results, remaining limitations and independent review. Include global and per-module line and branch coverage of at least 90% for production changes. Keep disabled paths visible in the matrix.
- Record actual browser journeys using ordinary controls from sign-in. Include keyboard-only, focus return, screen-reader names and status announcements, busy/error/empty states, 1440, 768, 390 and 320 CSS px, zoom and stale updates. Compare the same fixture before and after. Include manual native or device results where applicable.
- Reuse the [existing browser test suite](https://github.com/bormoley1983/ai-command-center-port/tree/9a76f9397bc8218b6e3cd6cffc9a8c28b760973d/tests/e2e), [source scenario inventory](../source-analysis/upstream-test-triage.md) and the original [interaction](https://github.com/bormoley1983/ai-command-center/blob/378fd7dad4a053d84dc1ab444d39d24011a690a6/Tests/SplitInteraction.swift), [mode](https://github.com/bormoley1983/ai-command-center/blob/378fd7dad4a053d84dc1ab444d39d24011a690a6/Tests/Modes.swift), [routing](https://github.com/bormoley1983/ai-command-center/blob/378fd7dad4a053d84dc1ab444d39d24011a690a6/Tests/Routing.swift), [mobile](https://github.com/bormoley1983/ai-command-center/blob/378fd7dad4a053d84dc1ab444d39d24011a690a6/Tests/Mobile.swift) and [tool](https://github.com/bormoley1983/ai-command-center/blob/378fd7dad4a053d84dc1ab444d39d24011a690a6/Tests/ProjectTools.swift) cases as behavioral references. Attribute adaptations and use synthetic data.
- Update the W row with the release evidence or a dated scope decision. Record intentional differences, owner, replacement behavior and residual user impact. A deferred row stays visible. This plan contributes no runtime acceptance evidence.
