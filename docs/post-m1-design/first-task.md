# D1 | First usable task

[Sequence](delivery.md) / [Runtime and data contracts](contracts.md) / [Access and routing](safety-routing.md)

The product test is an operator at a fresh Windows machine. They can finish a read-only analysis even if both optional CLIs are missing. A patch task needs a distinct last step that proves the change reached the original folder.

## Setup

**D1a / W01, W17.** Extend [S01-S03](../ui-design/screens.md). After host bootstrap, sign in and show two readiness rows in Board: "Choose a project" and "Connect a model". Both can be completed first. Allow saving cards at either provider state once a project exists. Preserve the existing signed-out, failed session, reset and reauthentication paths. Never expose signed-in project data to the bootstrap page.

| Surface | User action and server result | Empty, stale or unavailable |
| --- | --- | --- |
| Add project | Use existing folder or Clone. Validate the service host path, then show alias, repository type, recorded root, protected exclusions and capability report. Confirm registration. | Explain that a browser path on a phone is unrelated to the service host. Disallow arbitrary server directory enumeration. Missing, overlapping or already registered roots offer correction or open existing. |
| Clone | When A2 is integrated, enter SSH or HTTPS remote, destination, optional branch and alias. Show credential-helper use, publication status, cancel and the resulting registered project. | Reuse [A2 rules](../second-deliverable-pack/tasks/m1-2-clone.md). Clean only owned temporary work. If interrupted, reopen that operation before permitting another publish. A disabled clone shows registration instead. |
| Settings / Providers | Editable LiteLLM endpoint, default alias, optional role overrides, permitted reviewer alternatives, declared route class and operator confirmation for local routes. Show host key presence and a link to host setup. | Empty config is a first-use state. An unsaved edit invalidates old probe results. Never echo a key or invite it in endpoint text. |
| Test connection | Distinguish endpoint reachability, authentication, alias and role capabilities. Show observed time, tested alias and whether data leaves the machine. Keep a previously working setting available after a failed edit. | Unreachable, unauthenticated, alias unavailable, unsupported tools, structured output unavailable and unknown locality each explain the next action. A transport response cannot establish model locality. |
| Optional adapters | Show one row each for host enablement, expected and detected version, authentication, supported roles, actual containment and last check. Offer refresh after host login. | Distinguish disabled, absent, incompatible, signed out, unprobed and restricted. No automatic installation or secret entry. A provider can be healthy and ineligible for writes. |

Use the [provider routes](https://github.com/bormoley1983/ai-command-center-port/blob/9a76f9397bc8218b6e3cd6cffc9a8c28b760973d/src/server/routes/provider.ts). GET settings and availability on entry. Edit a local copy. Submit a CSRF-protected probe with the route's permitted body, no task content and no persistent change. PUT settings with the current expected revision and one durable mutation key. Reload availability after save. When the endpoint changes, invalidate model proof and old route confirmations. A response to an earlier probe cannot enable the new endpoint. On conflict compare the edited and saved aliases and require a conscious resubmission. Probe network I/O stays outside the settings transaction.

**Ready to plan** requires an authenticated session, an accessible project, a valid goal and eligible planning route. Distinguish model setup from launch readiness. A provider outage during editing preserves the draft. At plan time recheck workspace identity, policy, route evidence and supported roles. An unavailable reviewer can block completion. Show this before launch along with permitted alternatives.

**D1a acceptance.** With both CLIs disabled, register a plain folder and a Git folder. Point at a fixture that fails authentication, then a valid instance. Receive the old failure after the new success. Verify the newer status survives. A second tab changes the settings during edit. The first retains its input and cannot overwrite silently. Recheck with live operator-managed LiteLLM and internet off.

### What the first browser PR owns

**Entry fixture.** One account, two registered projects, both CLIs absent, a separately managed local server with a default alias and revision 4, and one incomplete registration. A second tab changes the operator's alias while the first tab is testing. Require ownership of the pending response as well as the selected model and settings revision before updating the visible state.

| Event | Visible text | What can be done now |
| --- | --- | --- |
| No saved model | "Choose a model to start planning." | Open settings. Keep Save draft available for a valid project. |
| New connection test | "Checking model capabilities..." | Cancel observation, edit or return to the board. Saving changes invalidates earlier proof. |
| Host credential absent when required | "Set the provider key on this host, then test again." | Show the environment variable name from the host instructions and Retry. |
| Saved alias and successful current probe | "Ready for analysis" and the tested role list | Return to the original card. Never assign an unsupported writer. |
| Ready provider, missing write proof | "You can analyze this folder. Applying edits is unavailable here." | Offer analysis or save the proposed change as a draft. Keep the user's original intent visible. |
| Future CLI version, absent CLI or signed-out host | Show the adapter name, failed check and supported alternative | Open adapter details. Preserve LiteLLM settings and any eligible roles. |

Implementation surfaces: add a provider client beside the current board and run clients, a settings view reachable from signed-in navigation, a summary in project registration and an editable routing summary in the task. P01 needs no schema change when it uses existing settings. Compare the actual settings form schema before rendering unknown aliases or role types. Do not substitute a different model on load. The user can return to the saved configuration or resolve invalid fields.

Start with component states using a fake probe and a real authenticated tests/e2e setup. Implement the first browser spec in the style of provider-lifecycle and runs. Assert that the browser requests no model tool and no outbound cloud assistance during configuration. A host-managed probe can transmit only the supported synthetic capability request. Capture one OS-level authentication failure per advertised adapter.

**Handoff to P02.** Return a readiness result keyed to project, provider revision, operator confirmation and observed capability. Launch reads the current resolution and must tolerate a never-probed optional CLI. Keep the supported read-only role distinct from production file mutation.

## Launch

**D1b / W06, W18.** Extend [Board](https://github.com/bormoley1983/ai-command-center-port/blob/9a76f9397bc8218b6e3cd6cffc9a8c28b760973d/src/client/Board.tsx) and [Runs](https://github.com/bormoley1983/ai-command-center-port/blob/9a76f9397bc8218b6e3cd6cffc9a8c28b760973d/src/client/RunsPanel.tsx). Project and area appear above title and brief. If D4 is absent use the visible built-in role, scoped to that project. Allow an unassigned saved card. Select a valid role before planning. Offer one main action for the current step.

| Choice | Persisted result | What the user sees |
| --- | --- | --- |
| Save draft | Card and assignment, zero run effects | Open it on the board. Edit or continue later. |
| Create and plan | Card, draft run, frozen request and durable planning request via [launch contract](contracts.md#launch-transaction) | Open Planning once. A disconnect returns to the same run. |
| Start on an existing card | Editable goal seeded from title and details. Associate a fresh run with the selected card revision. | Show a confirmation when an unresolved run would be duplicated. Default to opening the existing run. |
| Move into Queued | Manual saves placement with Start visible. YOLO requests planning on an intentional, eligible move. | Show the destination and effect before dropping. Suppress duplicate starts on receipt. |
| Proceed | Resolve the current target and version under [run mode](start-mode.md). | Release an approved worker or open the pending decision. Viewing the panel cannot resolve it. |
| Record manual attempt | Existing manual record with explicit operator attribution | Show under History with its own result. The manual path cannot change the proposal, review, file outcome or decision badges. |
| Revise and try again | New run referencing the terminal predecessor and selected context | Previous evidence remains readable. Reset approvals, stale path grants and active claims. A closed card uses a linked follow-up until its lifecycle allows reopening. |

Show an expandable **Run settings** summary before launch and on the proposed plan. Each value shows inherited source, requested setting, effective setting and the reason for any restriction. Include analysis versus staged edits, worker and reviewer, model, supported effort and speed, role data disclosure, access, containment, command consent, Git, limits, retry and review-cycle settings. Keep local-only prominent. Unsupported picks explain the missing capability. A change beyond scope creates a new decision. [S1-S5](safety-routing.md) provide the evaluation rules.

**D1b acceptance.** Edit a shared default while a draft is open. Show the delta before planning. Drop the response to Create and plan, then retry and reload. Find exactly one saved card, run, planning request and visible history entry for that intent. Complete a manual attempt while a decision is outstanding and verify the pending state persists.

## Work

**D1c / W22.** Map the [existing lifecycle](https://github.com/bormoley1983/ai-command-center-port/blob/9a76f9397bc8218b6e3cd6cffc9a8c28b760973d/src/server/runs/lifecycle.ts) to the task's persistent action area. The authenticated server computes eligible actions. On a stale version it returns a reason and new read link. The browser preserves a draft answer, clears stale checkmarks and returns focus to the changed heading.

| State | Information, action and next observable result |
| --- | --- |
| draft, planning | Show saved goal, revision, suggested assignments and route. Start or replan invokes the planner once. A failed probe before mutation retains the goal. A terminal planner failure offers a new run. |
| awaiting_plan_approval | Inspect plan revision, role/model, dependencies, file operations, scope, assumptions, command arguments, verification resources, limits, data transfer and rollback. Approve the selected revision, request replanning with feedback or terminate. A changed role or scope invalidates the old decision. |
| executing | Show current child and phase, activity time, outstanding work and cancel. A supported dispatcher consumes approved intent. Never infer work from a manual attempt or from a timer. Show "Waiting for worker" if dispatch is unavailable. |
| awaiting_answer | Open the exact question, show affected role and plan, save a draft and answer once. Another tab resolving it leaves the local text available for a follow-up. |
| awaiting_command_approval | Show actual executable, ordered arguments, directory, intended effects, access, isolation, reason and plan relationship using the existing command display. Deny or approve once. An existing grant exposes a separate Execute control with a live recheck. |
| reviewing | Show reviewer invocation, findings, available checks and waits. Start a service-owned review if the supported path requires a trigger. Show requested fixes and remaining cycles. Reviewer outage presents permitted recovery options after the configured retry window. |
| awaiting_acceptance | Show the decision screen below. The user decides on the displayed revision. |
| applying | Show operation progress and ownership. If uncertain, point to recovery and suppress any duplicate write. |
| paused, conflicted, recovery_required | Show the precise blocker, what remains reserved and the next supported action. Resume only with a valid checkpoint and reconciled ownership. |
| accepted, rejected, cancelled, failed | Keep the result, reason, decision, timing and immutable history. Show whether there were writes and their verified outcome. Offer a new attempt where legal. |

### Closing the worker gap

Inventory the actual loop behind [run routes](https://github.com/bormoley1983/ai-command-center-port/blob/9a76f9397bc8218b6e3cd6cffc9a8c28b760973d/src/server/routes/runs.ts). Planning and approval alone cannot demonstrate a running service. Trace one synthetic run through launch, provider event, question, bounded tool, proposal, verified reviewer and result. Mark which transition is already driven, which requires an authenticated user action and which lacks a service driver. Use service-owned dispatch for missing model invocations. Never collect raw provider envelopes or reviewer verdicts from a browser form.

A newly needed driver claims one pending step in a short transaction with expected state, approved plan, role, environment and operation identity. Reuse the existing invocation ledger, process ownership and F6 start gate. Release the database before model, file or command work. Publish each result only against its live claim. Unknown dispatch after a crash goes to reconciliation. Replay-safe reads can restart from a persisted checkpoint. Cancellation blocks new claims immediately and shows the worker as stopping until ownership is reconciled.

## Review

Keep one revision picker with a short identity for navigation, full digest available for copying and a clear "Superseded" label. The summary shows reviewer status, observed versus missing verification, unresolved issues and scope. File list shows added, removed, moved, modified and unavailable entries. Selecting one opens base, proposed and relevant live differences with line endings, mode and byte changes. Normalize presentation only. A truncated, unverifiable or unreadable required change blocks the full decision. Escape all model text and paths.

| Situation | Decision and durable result |
| --- | --- |
| Reviewer requests changes | Show findings, affected files, check failures and handoff disposition. Pass permitted evidence to the worker and obtain a new digest and independent review. Preserve skipped data and explain why. |
| Review cycle exhausted or reviewer unavailable | Reuse [review configuration](../decisions/0008-review-cycle-and-outage-configuration.md). Show retry time, count, cost if known, authorized alternatives and prior failures. Extend within the configured policy or reject. Offer unresolved consent only if the existing decision service explicitly allows it. Bind the warning to the current findings and digest. |
| Return for changes | Use an allowed revision transition. Where unavailable, reject and create a linked new draft with the feedback. Avoid inventing a transition from a terminal run. |
| Reject | Bind rejection to current evidence, keep proposal and activity, verify originals stay unchanged. Keep unrelated operations blocked until ownership is released. |
| Analysis result | Inspect text, checks, limitations and independent review. Accept the no-file result with the analysis contract. No application operation exists. |
| File proposal | Show affected files and current platform capability before final consent. If blocked show "Review available. Applying changes is unavailable on this workspace." Offer inspect, reject or leave pending. Require a valid production backend before recording apply intent. |
| Combined team proposal | Show child provenance and combined checks. Bind consent to the aggregate, current child inputs and final review. Revoke on recomposition. Cross-check the single-run and team ownership records. |

**D1c acceptance.** Approve plan revision one, deny a command, show the corrected plan and answer one blocking question. A reviewer reports a finding. Inspect the correction diff and rerun the independent review. Try a stale confirmation from tab two, then reject or accept from tab one. Cover the cycle limit, unavailable reviewer and separate user confirmation. Save the exact checks, route and decision receipts. A model can never click final acceptance.

## Verified outcome

**D1d / W22.** Production writes require the independent proof and per-operation platform evidence defined in [ADR 0014](../decisions/0014-f6-os-primitive-selection-and-proof.md). The [candidate selector](https://github.com/bormoley1983/ai-command-center-port/blob/9a76f9397bc8218b6e3cd6cffc9a8c28b760973d/src/server/workspace/apply.ts#L143) returns null. Use the capability block in both the UI and server. A stale positive probe cannot authorize application.

1. Validate reviewer invocation, digest, user identity, plan, applicable grants, workspace identity, resource ownership, expected originals, proposal bytes, operation types and actual backend support before consent can create intent. Repeat the applicable checks at the guarded mutation boundary. If membership, checks or bytes change, invalidate the decision.
2. Record authorized intent, including recovery references. Keep one writer. Show per-path pending, verified, restored, unchanged, conflicting or uncertain evidence from the operation journal. Verify the exact postimage and required absences before successful completion. An acknowledged HTTP response only establishes the recorded action it describes.
3. If the baseline changed, display base, current and proposed versions. Allow an agent to suggest an in-scope resolution. A broader scope requires a new plan and consent. Create a fresh immutable proposal, invalidate dependent evidence, rerun the checks and independent review and request fresh acceptance.
4. If the operation stops midway, reconcile before retry. Roll back only paths still proven to contain owned postimages. Keep ambiguous paths held. Link to [operator recovery](../runbooks/operator-recovery.md). The user can inspect what changed and what needs intervention from the same card.
5. Present "Analysis accepted", "Changes verified", "Rejected", "No write support" or "Recovery needed" according to evidence. Show original Git state and remaining modifications separately from proposal verification and any later commit. A review action cannot authorize a push.

**D1d acceptance.** Verify a two-file change, an intervening modification, a path identity replacement, interrupted rollback and restart for both repository types. Assert exact bytes, protected paths, index, branch and unrelated user work. Verify no production mutation in every disabled case, including a direct service request. No test backend can satisfy this production case.
