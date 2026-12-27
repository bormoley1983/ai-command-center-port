# Manual and YOLO | When a card starts work

**User direction for W05, W06 and W18.** Add a Manual/YOLO switch and contextual **Start** and **Proceed** controls on the card. The proposed defaults are Manual on first use, one setting per project and Queued as the deliberate launch target. Keep the existing decisions from the [owner answers](../first-deliverable-qa.md). The setting governs when an agent starts, including movement into the queue. Its effect is separate from the file access and approval settings.

[Board and keyboard behavior](screens.md#board) / [Run controls](first-task.md#launch) / [Launch contract](contracts.md#launch-transaction)

## Same task, different interaction

**Manual.** Move "Repair weekly totals" to Queued. It stays there with "Ready to start" and a **Start** button. Press Start to request planning. A plan arrives. **Proceed** opens the pending plan. Approve the exact plan. When the worker is ready, **Proceed** with the visible hint "Run approved plan" starts execution. After independent review, Proceed opens the current result. The operator can make a final decision there.

**YOLO.** Select YOLO in the project header. Move the same ready card to Queued. The drop target reads "Queue and start planning". The service automatically starts the coordinator when a slot is available. After the operator approves the plan, the worker starts without another Proceed. An unanswered question or final acceptance still gets an explicit action on the card.

## Board controls

```text
Release checklist      Run mode    [ Manual selected | YOLO ]
Manual    Place work in Queued, then choose Start.

Queued
 A-42   Repair weekly totals       Ready to start           [Start]
 A-75   Check release summary      Approved. Run worker.    [Proceed]

Release checklist      Run mode    [ Manual | YOLO selected ]
YOLO      Moving a ready task into Queued starts planning.

Queued
 A-42   Repair weekly totals       Waiting for a slot       [Remove from queue]
 A-75   Check release summary      Plan ready               [Review plan]
```

- Place a two-option radio group above the board. Label it "Agent start mode for Release checklist". Show which mode is active in the project, new task form and task detail, including on narrow screens. Provide a keyboard shortcut through the board menu. Announce a committed switch with a live status message. Keep the project name visible.
- On enabling YOLO, show "Moving a ready card into Queued will start planning. Existing cards will stay as they are." Offer **Enable YOLO** and **Keep Manual**. On failure retain the previous saved value. Turning it off takes one action.
- Show the hover or keyboard destination and consequence before applying the move. Under YOLO the menu says **Queue and start planning**. Also offer **Queue without starting**. A new ready card entering Queued through the first action can launch. A reorder within Queued, a filter change, a different area, ordinary lane movement, bulk sorting, import, refresh or automatic placement cannot.
- **Save draft** is always available. **Create and plan** already expresses launch intent. When creating in Queued under YOLO offer **Create and start** and **Save without starting**. A deliberate Start remains available on existing eligible drafts in either mode. Keep each handoff and follow-up explicit.
- Show goal, agent, model, destination, effective project restrictions and limits before a launch. A ready card with unchanged scope can start directly. Missing setup, a new disclosure or expanded authority pauses with a specific next action. Completing setup never launches an old blocked move.
- Compact card labels are **Start** and **Proceed**. Pair each with a reason and a precise accessible name, for example "Proceed to answer the question on A-75". Keep the button separate from Open task. Use the same action and state for pointer, keyboard and touch.

## Next card action

Resolve from authoritative evidence, most urgent first. The UI may show one primary action plus separate details, stop or recovery actions. Retain each affected run's identity.

| Actual condition                                            | Manual                                                 | YOLO                                   | What happens                                                                                                      |
| ----------------------------------------------------------- | ------------------------------------------------------ | -------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Uncertain owner, ambiguous external effect or recovery hold | Inspect recovery                                       | Inspect recovery                       | No automatic launch or retry until reconciled.                                                                    |
| Missing goal, assignment, supported access or provider      | Set up task                                            | Set up task                            | The move can save placement with "Needs setup". There is no executable claim.                                     |
| Ready task in Inbox or manually queued                      | Start                                                  | Start or queue and start               | Start launches the planner once. Changing mode leaves previously saved tasks idle.                                |
| Admitted intent waiting on resources                        | View queue or withdraw                                 | View queue or withdraw                 | No duplicate Start. Explain the blocker or estimated capacity when known.                                         |
| Plan, question or command pending                           | Proceed opens the correct panel                        | Review plan, Answer or Inspect command | Display the exact target. Opening a prompt cannot answer it, grant consent or execute.                            |
| Approved plan and first worker ready                        | Proceed starts approved work                           | Dispatch when eligible                 | Check the same plan and effective authority again.                                                                |
| Command granted, pending execution                          | Proceed to command                                     | Same                                   | Retain the separate explicit Execute action and revalidation.                                                     |
| Running, stopping, verifying or bounded independent review  | Inspect activity and Stop where supported              | Same                                   | No duplicate worker. Automatic verification, correction and reviewer behavior continue within the approved phase. |
| Operator pause or applicable limit                          | Proceed opens the supported resume or extension dialog | Same                                   | An explicit pause stays paused until deliberately resumed. Recheck limit, identity, version and scope.            |
| Awaiting final decision                                     | Proceed opens Result                                   | Inspect result                         | Verify the result and exact revision. Require a separate named decision for acceptance.                           |
| Failed, cancelled, rejected or complete                     | New attempt or linked follow-up                        | Same                                   | Dragging an old terminal result cannot replay work.                                                               |

**Manual stops at meaningful work boundaries.** A user must start a new task or release an approved plan into worker execution. A permitted safe continuation of an already started step, tool result, bounded correction or mandatory review does not require a click for every internal event. A fresh attempt, question, command decision, change in access or final acceptance remains identifiable. The Start/Proceed button never bypasses approved data routing, access policy, command consent, review, production write checks or Git push settings.

## Persistence and concurrency

**Proposed model.** Project settings hold `launchMode` (manual or yolo) and a positive mode revision. Existing projects migrate to Manual. A project switch loads its own choice. Only an authenticated operator changes this preference. A role, prompt, imported document or entry in History cannot enable it. If the mode is unsupported on the integrated version, retain Manual and explain why YOLO is unavailable.

**Move contract.** Keep A3 placement and execution services separate. Add a typed operator intent for eligible queue moves. Bind project, card and placement versions, expected mode revision, direction, destination, user action, effective policy revision and idempotency key. The client renders a server-supplied next action and its revision, then submits that specific intent. No client or event observer may convert a general placement event into a new launch.

```text
Explicit move into Queued
  validate project, card, mode revision and destination
  Manual or Queue without starting -> save placement only -> ready for Start
  YOLO with missing setup          -> save placement with a reason, no claim
  YOLO with existing owner          -> open pending decision or show the blocker
  YOLO eligible                     -> commit placement and one planning request
  service claim                     -> plan -> await decision
  approved work                     -> Manual waits for Proceed or YOLO dispatches
```

On a valid YOLO queue action, commit placement, context, draft run and planning intent under [one transaction](contracts.md#launch-transaction). Reuse an eligible existing draft by exact run identity and version. A service-owned consumer claims the intent and rechecks policy and mode before dispatch. Keep an idle card's Inbox or Queued preference distinct from an admitted resource claim. Label manual placement "Ready to start". Use "Waiting for slot" only for a real request. A drag to Active presents the actual queue action, then shows Active only after service evidence. A move to Done cannot settle a pending question or mark an edit applied.

**Proceed.** Return one of open-decision, release-approved-step, inspect-resume or inspect-result with its scope and version. An open action only navigates. For release-approved-step, compare the run version, current plan, approval, worker reservation and step identity, then atomically change a held ready step to requested once. Recheck at dispatch. Keep the existing run state when the service reports approved but a dispatcher is still waiting. Represent the hold on the scheduling intent. Never introduce a second lifecycle or an unbound generic resume.

**Mode changes.** Enabling YOLO arms subsequent deliberate queue entries and new launches only. Previously Manual work retains its checkpoint. Disabling invalidates unclaimed automatic starts and prospective automatic worker continuation under the old revision. Hold these with "Manual selected. Choose Start or Proceed." Serialize the mode revision and claim at the same ownership boundary. A winning prior claim stays visible and owned. Stop is a separate operation. After a later re-enable, superseded automatic requests remain held. A stale tab sees the changed setting and must repeat the action. No silent escalation.

**Leaving Queued.** Offer explicit withdrawal for an unclaimed launch and show the outcome. If the worker won the race, reopen the actual current state and offer an authorized stop. A cancelled or deferred launch does not lose the brief. After a crash, recover the durable receipt and reconcile claims before dispatch. A time-out or hidden tab cannot supply a new user start.

### Operator and driver states

Keep the durable request distinct from its displayed stage. For one task the proposed ready-step identity includes the run, approved plan revision, phase and dispatch generation. The board and Attention open the same underlying question or decision.

| Step                              | Manual placement                                                     | YOLO admission                                                                          |
| --------------------------------- | -------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Save placement                    | Store the idle card preference without a run.                        | Store placement and an eligible planning intent together.                               |
| Initial dispatch                  | Start creates or reuses a draft run.                                 | Consume the move receipt. Hide Start after admission.                                   |
| Receive plan                      | Show Proceed to review the current plan.                             | Show Review plan.                                                                       |
| Approve plan                      | Store approval and a held release. "Approved. Press Proceed to run." | Store approval and one eligible release. Show "Waiting for slot" when capacity is busy. |
| Operator releases an earlier hold | Convert a held request into one pending intent.                      | A pre-switch held task uses the same explicit Proceed.                                  |
| First worker claim                | Acquire one versioned step and the applicable reservations.          | Use the same service. An earlier unresolved operation keeps the hold in either mode.    |

If three children are ready under one approved team plan, Proceed releases the approved phase once. The scheduler admits only permitted workers. A child cannot start simply because somebody moved its predecessor. If assignment, policy, model or workspace changed, explain the difference and return to the relevant check.

First ship Manual with Start and Proceed. Test automatic admission on synthetic projects with an injectable driver before enabling the operator switch. Release YOLO only for supported launch modes after the suite below. Disabling automatic scheduling holds outstanding unclaimed automatic work, with a receipt for inspection.

## Required tests

| ID      | Action                                                                                                     | Expected observation                                                                                                                        |
| ------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| MODE-01 | Upgrade a populated board. Move a ready card to Queued under Manual and reload.                            | Manual remains selected, order persists, Start visible. Zero provider calls or claims from movement.                                        |
| MODE-02 | Double-click Start, lose its response, reload, approve the plan and wait.                                  | Exactly one plan and zero worker calls until Proceed. One worker after Proceed.                                                             |
| MODE-03 | Enable YOLO with two old queued cards. Move a new eligible card into Queued.                               | Original cards remain idle. Exactly one new plan. Approving it starts the worker once.                                                      |
| MODE-04 | Reorder, change filter, switch area, import, reload and reconnect under YOLO.                              | No unintended launch. Replay leaves the same pending count.                                                                                 |
| MODE-05 | Repeat via pointer, keyboard and touch. Race an extra Start from another tab on the same task.             | Common action handling, a single launch identity and a single active claim.                                                                 |
| MODE-06 | Wait behind another worker and race Manual or dequeue against slot acquisition.                            | Either hold the request without a worker or show the existing owned operation. No silent stop or duplicate.                                 |
| MODE-07 | Use both modes with pending approval, question, provider failure, stale revision, write hold and recovery. | Identical permission and production gates. Pending decisions remain addressable. No unexpected disclosure or write.                         |
| MODE-08 | Turn off YOLO during a live worker. Restart and open another project.                                      | Existing claim reconciled, review continues safely, subsequent discretionary start requires Proceed and the other project retains its mode. |
| MODE-09 | Change the mode from another tab while dragging.                                                           | Stale movement is refused. Re-render the new consequence before retry.                                                                      |
| MODE-10 | Save without starting directly in Queued under YOLO, then edit the brief.                                  | Start is available. Nothing launches until explicit Start or another deliberate eligible queue entry.                                       |

**Exit.** Demonstrate Manual and YOLO to the same reviewed analysis using the integrated browser, one real local route, two tabs, forced disconnect and a service restart. Record planning and worker counts for each. Include keyboard-only movement, 320 px layout, input focus, status announcement and the negative authority cases.
