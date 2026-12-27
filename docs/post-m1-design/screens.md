# D2 | Board and task interaction

Extend the existing [screen contracts S01-S08](../ui-design/screens.md), [design system](../ui-design/system.md) and [delivery checks](../ui-design/delivery.md). A person switching between two projects should discover which task needs a decision and answer it without losing their place. Preserve the [split interaction](https://github.com/bormoley1983/ai-command-center/blob/378fd7dad4a053d84dc1ab444d39d24011a690a6/Tests/SplitInteraction.swift) outcome where space permits.

## Navigation

| Screen                   | Main interaction                                                                                        | Back, empty and failure states                                                                                                                   |
| ------------------------ | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| S09 Providers            | Settings opens an editable endpoint and role matrix. A card links to the unavailable row.               | Return to the originating draft. Failed probes retain input. A signed-out view clears all configuration details.                                 |
| S10 Workspace            | Projects, current area or agent, lanes and selected task. Search and attention counts remain available. | A project without cards shows Create task. A missing project offers the next authorized project and clears stale content.                        |
| S11 Attention            | All projects by default with Decisions, Questions, Unread and Recovery filters.                         | Open a specific pending action. Return with the prior scope. Offer Next waiting after an explicit action. Empty state shows when last checked.   |
| S12 Task                 | Brief, Conversation, Result, History. Persistent next action, pending and queued information.           | Preserve per-card draft and selected revision. A missing card offers authorized archive lookup. A stale action never gets applied automatically. |
| S13 Review               | Revision selector, findings, checks, file or text inspection and final action.                          | Focus the changed revision warning on conflict. Keep decision draft and require fresh confirmation.                                              |
| S14 Coordinator          | Active work, reservations, processes and limits across projects.                                        | Open blocker or target, stop or recheck. Unknown ownership links to recovery with explicit next step.                                            |
| S15 Catalogue            | Templates, project assignments, guidance, effective settings, transfer and removal.                     | Unsaved edits offer save, discard or stay. No recipients links to Add agent.                                                                     |
| S16 Archive              | Scope, search, preview, related tasks and restore.                                                      | Return to the prior result page after preview. Explain a protected record with a route to the hold.                                              |
| S17 Preferences and host | Appearance, shortcuts, input, release history, service and network.                                     | Unsupported actions give platform-specific reasons. Keep browser session actions separate from host controls.                                    |

### Desktop layout example

```text
Board     Attention (3)     Coordinator (2)     Metrics       Settings
-----------------------------------------------------------------------
Projects      Release checklist      Search...        New task
  Client  1   All areas   Waiting 1   Review 2        Task 42 / Review
  Docs    2   ------------------------------------    Brief  Chat  Result  History
              Inbox    Queued    Active    Review    Findings and checks
Areas         A-14               A-22      A-42      Proposed change 3
  API  2                         Running   Unread    View files / Reject
  UI   1                                             Inspect decision
```

Proposed desktop layout from 1200 CSS px: project rail 216 px, board at least 480 px and detail at least 416 px when all three fit after gaps. A focusable separator adjusts board size with arrows and offers Reset. Below available width collapse the rail first, then switch to list and detail routes. Keep card text readable when all five lanes cannot fit. Offer lane selection, wrapped groups and a list view. One phone screen shows one view. Keep the question, draft and primary action reachable with the virtual keyboard open. Never require horizontal scrolling to authorize a command.

Use a stable location such as `/projects/7/cards/42?run=11&view=result`. Follow the existing authenticated shell and static asset fallback. A hash or query equivalent is acceptable if direct path loads lack server support. Use opaque or numeric identities. Keep goal text, folder roots, search contents, grants and credentials out of the URL. Restore per-tab filters and focus separately from the server draft. Browser Back restores the exact matching list, scroll anchor and focus or its nearest remaining neighbor. Use measured text truncation on tiles and an accessible full heading in detail.

## Board

**D2a and D2b / W05-W07.** Each tile shows reference, title, area or agent, current stage, blocking reason or current activity, elapsed time and pending count. Expand to see model and useful usage. Show the effective policy in detail. Use a visible text marker alongside color. Fold empty stages and optionally hide Done, with a visible affordance and counts. Keep filter chips for project, area, agent, starred, result status and search. Apply filters together. Search normalized title, details and reference. Conversation search is introduced separately under D6a. A search result includes its project and area.

**Ordering and movement.** Order by the saved A3 position for ordinary lanes, with stable card ID as tie-break. Show agent groups in project order. Keyboard and pointer moves use the same project, area, neighbor, revision and authorization checks. Edit, rename, change owner, star and move from an action menu. Offer create within a folded lane via an accessible menu. A move in a filtered list names the destination and position relative to a visible neighbor. When the neighbor disappeared, refresh and reselect. Under YOLO, deliberate queue entry can request a launch. Ordinary sorting preserves execution state.

**Run mode.** Show [Manual and YOLO](start-mode.md) at the top of the project board. Manual shows Start on a ready card and Proceed for its next action. A deliberate queue entry under YOLO requests planning once. Keyboard, pointer and touch movement share the same eligibility rules. The card always shows the pending reason.

### Stage projection

Source [stages](https://github.com/bormoley1983/ai-command-center/blob/378fd7dad4a053d84dc1ab444d39d24011a690a6/Sources/Workspace.swift#L9-L24) and [runtime presentation](https://github.com/bormoley1983/ai-command-center/blob/378fd7dad4a053d84dc1ab444d39d24011a690a6/Sources/DeskTasks.swift) inform these proposed labels. Preserve [card transitions](https://github.com/bormoley1983/ai-command-center-port/blob/841f01ae7def0731f6a6ce1a466f231a513e250f/src/server/board/cards.ts) and [run states](https://github.com/bormoley1983/ai-command-center-port/blob/841f01ae7def0731f6a6ce1a466f231a513e250f/src/server/runs/lifecycle.ts). Apply the following rules in order. Each card appears once in a primary lane, with secondary action badges for all other pending work. Inconsistent evidence always raises an issue.

| Evidence                                                                  | Display                                                                                                                                               | Permitted user operation                                                                               |
| ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Uncertain owner or side effect on any attempt                             | Keep last known lane with Recovery required. Use Active with a hold when there is no reliable previous lane.                                          | Inspect and reconcile. Hold conflicting launches and movement that would hide uncertainty.             |
| Pending plan, command, question, cycle decision or acceptance             | Use current run phase. Show Waiting for answer or Decision needed as a first-class attention filter across lanes. Final acceptance appears in Review. | Open the exact outstanding request. A queued message cannot satisfy a question.                        |
| Live planning, execution, autonomous review, combined checks or applying  | Active with the actual phase, reviewer or writer role and progress                                                                                    | Inspect or request cancellation where supported. Starting a manual attempt cannot imply a live worker. |
| Ready manual card in Queued, durable resource queue or pending dependency | Queued with Ready to start, Manual hold, or the actual resource blocker                                                                               | Start manually or inspect the current queue request. Dequeue only before a launch claim.               |
| Paused, interrupted, failed, rejected or cancelled                        | Show reason, preserved task position and next action. Identify the last run explicitly.                                                               | Resolve the pause or create a fresh attempt where legal. An unresolved effect takes precedence.        |
| Current result needs human inspection                                     | Review with Read or Unread, result revision, findings and review decision                                                                             | Inspect the result, decide where eligible or start a follow-up.                                        |
| Closed card and no unsettled work                                         | Done with actual outcome, including analysis, manual or rejected                                                                                      | Inspect, archive when eligible or create a linked follow-up. Keep terminal lifecycle rules.            |
| Other saved work                                                          | Inbox or existing in-progress manual work labeled Manual                                                                                              | Assign, edit or plan.                                                                                  |

The original permits some manual stage changes. In the port, map a move to an existing legal operation or explain the disabled target. Use the project mode and an explicit intent for eligible queue entry. A user can organize an area while a question is open without replacing its ID or deciding it. Keep project identity immutable for an active task. For two nonterminal runs show the selected action plus "1 other run" with a switcher. Choose the most urgent current item for initial focus, then oldest request and stable identity. Last-updated time alone cannot choose an approval target. Keep terminal and manual histories separately queryable.

**D2a test.** Seed two identical titles across projects, a completed card, a starred archived item and a paused worker. Fold a lane, search, open a result, move across areas from another tab and reconnect. Preserve identity and focus. Repeat by keyboard, with an inactive project, no results and a deleted neighbor. Status, counts and visible reasons must agree.

## Attention

**D2b / W07.** Show the account-wide pending count after authentication, plus separate unread and active counts. A card awaiting both a decision and a question contributes two distinct requests. The lane counts that card once. A collapsed lane retains its action badge. Server ordering puts unclear effects and safety alerts first, then scoped approvals, questions, user review and informational results. Within a priority, sort by oldest pending time then stable request ID. Include deep links to the exact revision.

- An item has one request identity and revision, originating project, card and run, first-seen time, allowlisted summary and server-permitted actions. Acknowledging a visible result records a viewed receipt for that result only. Marking unread changes a reminder. Neither mutates the question, findings, permissions or review record.
- Clear a pending item only when the server commits the corresponding resolution. If already answered, show the current outcome and remove only that request. Keep denied and superseded actions in history. After reconnect announce the net count change once. Show "Last checked" and disable stale decisions while disconnected.
- A card waiting for an answer remains reachable even if another project or agent filter is selected. Selecting the deep link temporarily opens the correct scope. Returning restores the originating scope and draft. A removed item explains why the action is gone.

**D2b test.** From project A answer project B's question through Attention. Tab two resolves a different decision. Mark revision 7 viewed after revision 8 arrives. The latest badge survives. Restore after cursor loss and verify counts against live request records. Test a cycle-limit message alongside an unrelated command.

## Coordinator

**D2c / W16, W21.** Open Coordinator from a global navigation action or a blocked card. Tabs are Active, Waiting and Recovery. One task row expands to child, workspace, resource, selected role, model, last observed event, elapsed and active time, known usage, queue position when meaningful, owner certainty and the blocking card. Show reason and last update alongside every unavailable action. Read time from service observations and display a stale indicator if the stream stops. Continue only presentation time between samples. Keep provider output and raw command details behind the correct decision screen.

| Situation                           | Available interaction                                        | Safety check                                                                                                  |
| ----------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| Queued before launch                | Remove selected work or preview clear queue in one project   | Show eligible IDs, count and skipped items. A concurrently launched item remains active. Report each outcome. |
| Live child                          | Open, inspect, stop with confirmation                        | Revalidate run, child, claim generation and process identity. Hold reservations until termination proof.      |
| Waiting on a path or check          | Follow blocking card or inspect dependency                   | Reveal the reason within authorized scope. Avoid a fabricated ETA.                                            |
| Previous session or stale ownership | Recheck or open [recovery](../runbooks/operator-recovery.md) | Preserve unknown-owner holds. A stale time or PID alone cannot clear a reservation.                           |
| Browser offline                     | Show last update with disconnected state                     | Disable consequential actions until refreshed. Keep draft text and board position.                            |

**D2c test.** Stop one child while another waits on its path. Restart between request and confirmation. Show one recorded stop, no premature release and a visible blocked reason. Reconnect with a replacement owner and verify an old cancel cannot target it. Compare live counters with D6b after reconciliation.

## Shared screen verification

Retain S01-S08 behavior and existing test hooks. Browser tests start at login and use ordinary buttons. Assert label, role, visible loading and failure text, focus return and no duplicate submission. Test 1440, 768, 390 and 320 CSS px, zoom, long translated names, reduced motion and a screen reader on the supported platform. Keep approval, denial and execute actions distinguishable by text. A busy row exposes status; announcing every incremental token would overwhelm readers. Use polite phase changes and an explicit jump to newest reply. Restore scroll only when the user was already reading the end.
