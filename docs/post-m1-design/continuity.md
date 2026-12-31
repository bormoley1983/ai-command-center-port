# D6-D8 | History, release and optional compatibility

[Scope and decision register](README.md) / [Execution contracts](contracts.md) / [Release verification](delivery.md)

## Archive

**D6a / W08.** Open Archive from the project or global navigation. The original [archive panel](https://github.com/bormoley1983/ai-command-center/blob/378fd7dad4a053d84dc1ab444d39d24011a690a6/Sources/TaskArchive.swift) and [database](https://github.com/bormoley1983/ai-command-center/blob/378fd7dad4a053d84dc1ab444d39d24011a690a6/Sources/WorkspaceDatabase.swift) support discovery and restore. Keep [retention and deletion](../decisions/0010-f5-5-retention-contract.md) a separate operation. A new project has automatic archive off and retains history indefinitely.

- **Archive.** Permit eligible inactive work manually. Proposed automatic archive requires Done plus a positive configured number of days since the last substantive edit. Preview affected tasks before saving the rule. Never treat opening a result, a metric refresh or a maintenance tick as an edit. Skip active, queued, waiting, unread, recovery-held, transfer-pending and unresolved work. Show the count and explanation. Recheck on commit and during every batch. Changing the schedule leaves stored history intact.
- **Search.** Scope to the current project or all authorized projects. Search title, brief, reference and conversation text. Use Unicode-aware matching with bounded literal terms. Offer result paging, timestamp, last responsible agent and a marked snippet with a jump to its turn. Prefer a rebuildable local search index if supported and measured. Fall back to bounded queries with an explicit limitation when unavailable. Recheck scope and visibility on every result. Exclude protected fields, credentials, hidden operational material and private notes.
- **Restore.** Show original project, proposed area and agent, missing items and related cards. If the recipient retired, choose an eligible replacement. Restore once using archive revision and live project identity. Keep the original ID, stage history and usage. Suppress automatic re-archive until a fresh qualifying interval elapses. A terminal item offers a linked follow-up. Restoring a task never restarts an agent.
- **Deletion.** R2 extends the authoritative project preview to archived content, conversation turns, drafts, attachment derivatives, handoff excerpts, derived indexes, settings references, active imports, queued work and temporary claims. Show excluded items, counts and why. Preserve the existing preview binding, holds and cleanup journal. Recheck deletion while a task is restored in another tab. Keep immutable references necessary for recovery until safe resolution. Define separately how an opted-in backup ages out.

Propose project archive settings with an expected revision, archive and restore actions under the existing card resource, and a guarded paged archive search with an optional project scope. Order by archived time then card ID and bind cursors to filters. Process scheduled batches of at most 50 proposed items in one project. Keep previews queryable with attached documents. Never create a second copy of the task just to hide it.

**D6a acceptance.** Archive a completed item at the exact threshold while a second tab opens a new hold. Restore to another agent and search for text only inside an old reply. Restart and verify one visible copy. Preview retention, change the scope and refuse stale deletion. Repeat with a document referenced by a surviving task. Confirm history removal, cleanup and index convergence separately.

## Statistics

**D6b / W24 and W16.** Extend [S07](../ui-design/screens.md) and the [current projection](https://github.com/bormoley1983/ai-command-center-port/blob/841f01ae7def0731f6a6ce1a466f231a513e250f/src/server/metrics/projection.ts). Preserve the operator's selected project, model, outcome and dates. Add Agent, Service, Hour/day, Work time and Tokens. Link a task directly to History with its filters restored on return. Show top tasks by duration or reported tokens, drill into a day and show per-model cache statistics only when recorded.

| Measure | Rule | Example assertion |
| --- | --- | --- |
| Work time | Follow [ADR 0009](../decisions/0009-f5-4-metrics-interval-model.md) for canonical intervals. Label run elapsed, active time and aggregate worker time separately. | Two workers overlap by 20 seconds. Validate elapsed and summed agent times independently. |
| Token usage | Preserve coordinator, child, reviewer, correction and unattributed facts. Prefer persisted final counters over cumulative stream samples from the same invocation. Distinguish cached input already included in input from additional cache writes. | Reported 100 input with 30 included cache hits and 20 output yields 120 total. Missing input from a second worker leaves an incomplete total. |
| Cost | Group known per invocation and currency. Keep unknown values and partial coverage visible. Do not infer spending permission. | One EUR charge and one unknown stay separate. Show how many reports are missing. |
| Retry and flow issues | Attribute a new provider attempt separately, deduplicate repeated delivery by invocation and event identity, and preserve flow issues under the relevant task. | Replaying events produces the same project and global totals. |
| Time buckets | Store instants in UTC. Show the selected time zone and half-open range. Separate repeated daylight-saving hours by offset. | A task spanning midnight contributes to each period under the existing duration rules. A single observed usage receipt belongs to one period. |

The worker-inclusive projection is a dependency. Reconcile account, project and task totals for two providers, hidden results, recovered and incomplete invocations and deleted histories. Show an explicit no-data state before the first report and a clear way to reset a filter. Compare the displayed totals to the underlying receipts and [source statistics](https://github.com/bormoley1983/ai-command-center/blob/378fd7dad4a053d84dc1ab444d39d24011a690a6/Sources/Statistics.swift).

### R2 information lifecycle

Use the existing full-conversation history default. Document the scope of each project setting, including which transcripts the provider actually supplies. Show "Provider did not return this part" where necessary. Prevent a cross-project metric, old search result or preview from reopening an object the operator deleted.

| Surface | Proposed handling | Failure to simulate |
| --- | --- | --- |
| Prompts, answers, queued text and user content | Scope every raw record to authorized owner, project and task. Keep drafts distinct from completed messages. Include them in the appropriate preview. | Session reset during a scheduled send. Unsaved edits after removal cannot revive an old object. |
| CLI activity, generated documents and previews | Use engine-specific parsing and existing redaction before display, storage, logs and evidence export. Bound raw content and keep protected originals separate from readable projections. | Split sensitive fixture text over frames. Verify logs, snapshots, usage and flow issues contain no raw credential. |
| Delegation and shared documents | Record origin and reference ownership. Show exactly what survives for another task when deleting the first. | A link in another project cannot provide fresh authority after deletion. Restore never recreates purged bytes. |
| Temporary material, backups and upgrades | Extend the supported backup manifest and restore verification to object ownership and schema generations. Keep temporary abandoned uploads separate from protected outcome history. | Missing bytes block restore before replacement. A restored database cannot resurrect a previously issued external operation. |
| Preferences, devices and remote integrations | Keep host setup, sessions and project transcripts in separate deletion scopes. Include identifiers, device labels and telemetry in the data inventory. | Revoke a mobile session during use and delete the selected task. No transcript, model prompt or attachment persists in a stale response cache. |

Publish a privacy inventory and a deletion rehearsal for each added data class before enabling storage. Keep files out of task history until their classification and cleanup ownership are bound. Authorization spans list, preview, download, export and background processing. Apply the same controls to active, archived, restored and reassigned work.

## Host lifecycle

**D6c / W26.** Provide Create task and Add project shortcuts with accessible menu equivalents. Avoid browser-reserved combinations and text editing conflicts. Show active work before intentional service stop. Distinguish Sign out, Close tab, Stop task and Shut down host. Host-only operations remain with an authenticated local operator. The default browser exit detaches a viewer. Preserve current work and show active counts after login. A tab unload handler is unsuitable as the sole shutdown gate.

- Closing with unsaved input offers the native unsaved-change warning where supported. Persist a server draft before navigation when possible. Duplicate session and service restart require fresh authorization for protected data.
- Launcher stop offers Keep running or Stop and exit with affected tasks, releases and external operations. Persist a drain request, stop new claims and reconcile active work. Make a time-limited inability to prove shutdown visible with recovery instructions. Reopen at the last safe screen with any uncertain work at the top of Attention.
- R3 offline mode must cover the board, local planning, question, command decisions where supported, local reviewer, retained result, restart and final outcome. Test with a real disconnected host and locally served assets and model. Show remote clone and cloud assistance as unavailable. Block internet font, preview and transcription fetches. A disabled network never triggers an external retry.
- R4 packages a service launcher and assets for each supported OS. Detect occupied ports and wrong runtime, offer a browser URL, show build and data location, preserve credentials and history on update and report failed upgrade steps. Verify installer, version, upgrade, backup, uninstall choice and documented restore on a clean machine. The [existing recovery runbook](../runbooks/operator-recovery.md) and backup tests supply inputs to this drill.

**D6c implementation (feat/d6c).** Shortcuts Alt+Shift+N/P with menu equivalents; SessionActionsPanel distinguishes Sign out / Close tab / Stop task / Shut down host; host drain is loopback-only, persisted (migration 103), blocks new claims and expires to `uncertain` with recovery instructions; viewer detach is distinct from shutdown; last-safe-screen is restored on sign-in. **D6c acceptance.** Close one tab from two sessions, sign out during a command question, then stop and restart during a subsequent run. Verify drafts, current identity, effective grants, existing leases and recovery instructions. Test both a clean stop and an uncertain invocation. Confirm no duplicate launch, tool or file mutation.

## Input

**D7a / W13.** Start with the [saved replies](https://github.com/bormoley1983/ai-command-center/blob/378fd7dad4a053d84dc1ab444d39d24011a690a6/Sources/QuickReplies.swift). Add, edit and delete a label and text in Preferences. Display the actual inserted message before sending. Support an optional short button label, duplicate-name correction, cursor insertion and undo. Keep replies private to the account. Preview where the message will go. A saved response cannot itself authorize a command or remote destination.

Optional voice support requires a supported device and an explicit microphone action. Show the current language, processing destination and a recording indicator, with Stop and Discard. Keep raw audio ephemeral by default. Insert an editable transcription into the originating draft and await Send. An interrupted or denied session preserves prior text. Manage preferred spellings with editable variants and duplicate validation. Provide read-aloud for selected results, stop on task switch and avoid automatic playback. Test device removal, permission loss, denied external processing, correction undo and keyboard-only text use.

## Preferences

**D7b / W25.** Preferences contains personal display name and portrait, language, accessible color choices, project appearance, release information and shortcuts. Show a preview and Restore default. Apply theme tokens from the existing visual system. Keep initials, names and status text independent of imagery. Use bounded image processing and contrast validation. Respect reduced motion, forced colors, device scaling and keyboard access. Save profile preferences per account and project appearance per project. Updating a portrait never alters old role evidence.

Keep the first release English with message IDs, plural forms, date formatting, language metadata and a fallback to English. Translate persisted labels at display time while preserving stored identities and owner text. Later language packs need translated errors, native reviewer checks, pseudolocalization, right-to-left fixtures and speech support verified independently. Use packaged version metadata and release notes offline. Test two windows with stale changes, missing strings, 200% and 400% zoom, missing artwork and unsupported dictation.

## Compatibility decisions

The options below describe conditional work. For each record the use case, owner, decision, permitted data, supported versions, distribution cost, test fixture and alternative when deferred. The initial proposal disables unapproved integrations. Validate external material as untrusted. Decide each feature independently before allocating a migration or public API.

### Support records

**D8a / W09.** [Ticket rendering](https://github.com/bormoley1983/ai-command-center/blob/378fd7dad4a053d84dc1ab444d39d24011a690a6/Sources/TicketViews.swift) shows structured threads. A complete native synchronization entry point remains unconfirmed. Start with read-only fixtures. If authorized, add a source selector, preview status and reply ownership, separate internal notes from public responses and keep customer dispatch out of the first slice. Use a unique source, scope, thread and post identity. Preserve original ordering, timestamp and author. Resynchronizing a changed entry versions it and invalidates stale replies. Duplicate imports do nothing. A missing page leaves an incomplete indicator. Test two imports, changed reply order, revoked access, a private note, archived source and a disconnected connector. Without the connector users can author a sanitized brief manually.

### Project tools

**D8b / W23.** Consider the [project tool contract](https://github.com/bormoley1983/ai-command-center/blob/378fd7dad4a053d84dc1ab444d39d24011a690a6/Sources/ProjectToolSession.swift) separately for browser inspection and interaction, SSH command and FTP/FTPS list, read and upload. Open a project-specific settings page with capability status, destination, approved scope and host-managed credential presence. Tool input can name an approved target alias. A change of target requires new approval. Keep project sessions ephemeral and record each external effect separately.

Start with a read-only fixture-backed tool on one project. Require approved destination and data classes, effective containment, target verification, bounded output and separate confirmation for state changes. Refuse unsupported unprotected transport, unexpected redirects and effects beyond the approved project. Record redacted outcome, timing and ownership, plus operator reconciliation after an uncertain response. Test disabled settings, revoked access during an operation and conflicting copies. Defer writes until a separate external-effect decision and review. Local repository registration and approved Git clone remain available independently.

### LAN and phone

**D8c / W27, R1.** Deliver the required authenticated LAN browser experience first. A signed-in host operator opts in to HTTPS, selects an interface, hostname and certificate source, confirms reachable addresses and trust instructions, then activates a validated listener. Default remains loopback. Support supplied and app-generated certificates with validity, trust setup, renewal, replacement and revoke guidance. Stage a new configuration before retiring a healthy listener. Keep loopback recovery if binding fails. Disable LAN and revoke remote sessions on demand. Record a LAN-specific host and origin allowlist and require session protection for every request. Test using the same account with an independently authenticated phone session.

Phone journey: open trusted URL, authenticate, scope board, read latest response, send once during reconnect, deny or authorize an exact pending operation, stop the current run and mark one result read. Mirror the desktop result. Pending decisions bind to run and revision. A stale phone action must lose to a newer desktop response. Test revoked access across open tabs, network loss, changed certificate, invalid host, expiry and mobile keyboard focus. Keep host administration local.

Pairing is a separate choice. If selected, use a short-lived, single-use association exchanged inside the authenticated HTTPS boundary, with owner confirmation and revocation. A QR code may carry a public location and non-authorizing challenge reference. Never put durable authority in URLs or screenshots. Legacy phone API parity needs separate fixtures for [original mobile routes](https://github.com/bormoley1983/ai-command-center/blob/378fd7dad4a053d84dc1ab444d39d24011a690a6/Sources/MobileAPI.swift).

### Relay

**D8d / W28.** Default to the LAN alternative. If remote control is approved, specify supported Android client and relay versions, operator hosting, device verification and the permitted action subset. Protect device secrets using platform services and established reviewed libraries. Authorize operations on the host against current session, device, project and run state. On reconnect read current state before reconciling outstanding messages. Defer decisions made against expired requests. Provide revoke, disable-all and host-unavailable states. Require a separate protocol and privacy decision with a real two-device interoperability record, revocation test and documented unsupported combinations. Do not claim the existing Android build works until tested.

### Legacy import

**D8e / W29.** Default to fresh port workspaces. If selected, build an offline, copy-only staging importer with a bounded format inventory. Preview counts of projects, agents, tasks, conversation turns, archive rows and attachments, missing documents, unresolved names and unsupported versions. Map source IDs to fresh scoped IDs. Keep source paths inert until the owner registers a local folder. Quarantine mixed or malformed input. Exclude credentials, access grants, provider sessions, tool connections and running claims.

Import only into a separate candidate database plus owned document store. Validate references, compare an identity and content manifest and offer a read-only walkthrough. A recorded import identity prevents duplicate runs after restart. Promote only under an explicit maintenance procedure with compatible backups and no active writers. Prove cancel, restart, same-name projects, missing recipient, stale draft, interrupted file copy, rollback and repeat import. Link unresolved work to a new draft. A migration can never resume the desktop's old processes.
