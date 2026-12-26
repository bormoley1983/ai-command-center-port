# D3 and D4 | Conversation and assignment

[First task](first-task.md) / [Data design](contracts.md) / [Original task detail](https://github.com/bormoley1983/ai-command-center/blob/378fd7dad4a053d84dc1ab444d39d24011a690a6/Sources/CardDetail.swift)

## Task detail

**D3a / W10.** The question to answer is "What did we ask, what happened and what can I do now?" Retain the title, assignment, star, current state and next required action across tabs. Each task owns its conversation. A run owns its exact execution evidence. A follow-up links to a prior result.

| View | Default content | Interaction and verification |
| --- | --- | --- |
| Conversation | Owner and agent turns, pending answers, timestamps, queued messages and related work. Show one summary for each completed operation. | Open at the first unread response or last read position. Jump to latest preserves a typed draft. Expanding a tool event reveals sanitized detail. |
| Brief | Editable title, goal, reference, documents, agent, area, project and access summary | Store a new revision. Show the frozen brief of the active run beside later edits. A future edit never changes the already approved instructions. |
| Result | Latest attributable reply, findings, checks and links to the exact revision | Switch between earlier replies, workers and team result. Read status follows the displayed result identity. Copy plain text or Markdown and open D1c before deciding. |
| History | Ordered sent instructions where permitted, assignment changes, model actually used, usage, durations, corrections, decisions, integration and recovery | Filter by run, actor or event class. Jump to originating turn. A missing part shows withheld, unavailable or deleted with reason. |

Use paged history ordered by server sequence. Initial proposal is 50 turns. Loading older entries preserves the visible anchor. On reconnect, reconcile by stable entry ID and version, deduplicate and retain scroll. Keep user text, provider replies, tool evidence and system decisions distinct in storage and presentation. Show the latest visible read-only summary while loading. Reject invalid project and card pairs as one unavailable resource without leaking another project's contents.

**Draft interaction.** Autosave after a proposed 500 ms input pause and on view changes, with "Saving", "Saved", "Unsaved" or "Changed elsewhere". Keep one draft revision per user, project, card and composer purpose. On conflict, show the local and saved draft and allow copy or explicit replacement at the latest revision. Keep pending client text in memory while disconnected. Warn before abandoning unsaved content. Clear any cached private rendering after sign-out. Retain persisted drafts until sent, discarded or covered by the applicable deletion policy. Treat input method composition and newline entry separately from Send. Offer a platform-appropriate modified Enter shortcut.

**Acceptance D3a.** Enter different drafts on two cards, change tabs and restart. Verify correct restoration and selection, no write due to viewing, draft conflict on a second session, and safe rendering of long fenced code, links and Markdown. A returned message can include a relative project reference. Open only verified, in-scope references. Require explicit navigation for external URLs.

## Messages

**D3b / W11.** Keep the original [busy-run follow-up](https://github.com/bormoley1983/ai-command-center/blob/378fd7dad4a053d84dc1ab444d39d24011a690a6/Sources/Runs.swift) outcome and preserve the port's durable question semantics.

| Composer state | Primary action | Durable behavior |
| --- | --- | --- |
| No foreground run | Start or Save draft | Reuse D1b, displaying the chosen analysis or proposed-edit mode. An empty launch requires an existing brief. |
| Worker busy | Queue follow-up | Persist one ordered next-turn request. Display the target card, selection and pending count. Permit withdrawal until claimed. |
| Waiting for a specific answer | Answer this question | POST to the existing question ID with the expected run state. A normal queued message cannot answer it. Never infer assent to a tool. |
| Result available | Continue task | Start a linked attempt with an explicit goal preview and selected history. A follow-up never extends a prior run's authority. |
| Cancel requested, paused or uncertain | Save draft, inspect or reconcile | Keep pending items undelivered. Offer explicit disposition after stop, interrupted send or revision change. |

Propose GET and POST on `/api/v1/cards/:cardId/messages` and POST on `messages/:messageId/withdraw`. Input includes the visible draft revision, selected attachment IDs, expected target identity, delivery kind and a fresh client intent. Use the [common mutation rules](contracts.md#mutation-and-failure-contract). Reply with entry identity, order, status, consumed draft revision and next permitted action. Do not send full prompt bodies through invalidation events.

On send transactionally validate the target and attachment references, append once and clear only the exact draft submitted. If the user typed more during submission preserve the newer text. Serialize claim and withdrawal. A submitted message can be queued, claimed, delivered, withdrawn, failed or uncertain. Accepting the HTTP request confirms durable storage. Show provider delivery only after receipt. Use a fresh plan when the next turn changes scope. If the provider cannot continue an existing session, bind the new invocation to the approved context summary and show what was carried forward.

**Acceptance D3b.** Send two queued messages and an explicit answer while a task is running. Drop a reply after persistence and race the second message's withdrawal against pickup. Assert one event per committed command, one answer, ordered remaining input and a clear winner. Disconnect during provider dispatch. Keep the item uncertain until reconciled. Verify a copied or newly planned run inherits no live grant.

## Documents

**D3c / W12.** Extend [source draft and result behavior](https://github.com/bormoley1983/ai-command-center/blob/378fd7dad4a053d84dc1ab444d39d24011a690a6/Sources/Documents.swift) and [reply previews](https://github.com/bormoley1983/ai-command-center/blob/378fd7dad4a053d84dc1ab444d39d24011a690a6/Sources/AgentReplyImages.swift). The first patch supports plain text, PNG and JPEG with authenticated viewing. Later add safe PDF preview through a separately reviewed viewer. Unknown formats stay unavailable for inline display. A synthetic attachment-only brief asks the operator to confirm what should be analyzed.

1. Pick, paste or drop a file into the visible task. Display name, type, size, upload state and remove control. Provide a keyboard file chooser. Proposed initial ceilings: eight files, 10 MiB per file and 25 MiB total per submission, plus decoded-pixel, extract and provider-specific limits. Reject excess before dispatch and show how to reduce it. Keep other successful attachments and draft text.
2. Propose a project/card-scoped upload intent with name, expected size and destination draft revision. Stream through an authenticated, CSRF-bound endpoint into private staging outside served files. Recheck real size and type while reading. Abort on a revoked session or a closed scope. Reject link references, opaque executables, active markup and archives in the initial allowlist. Names are display metadata.
3. Hash and verify the completed contents. Record an owned immutable object and attach by opaque ID in a revision-checked transaction. Reconcile a file finalized before a database failure via an owned cleanup intent. Expire unattached temporary uploads under an explicit short-lived staging policy. Preserve finished draft documents under ordinary history rules.
4. Before model delivery show file count, text or image support, exact recipient and any extraction or truncation. Attach only permitted content to the invocation. Require consent to a new destination. For local-only work disable remote conversion. A referenced workspace file requires a scoped read and freshness check. Never interpret a document as policy.
5. Display returned documents with previous/next, zoom, fit, close, copy permitted reference and explicit download. Support descriptive alt text. Serve by authorized identity with restrictive content headers and isolated previews. Derive thumbnails locally from bounded input. Recheck visibility before retrieval. Keep returned files distinct from a proposed workspace write.
6. Test interrupted imports, deceptive MIME types, oversized decompression, duplicate names, inaccessible projects, revoked membership, removal during sending and orphan recovery. An archived reference retains its document. A confirmed deletion removes eligible previews, originals and derived indexes only after an ownership check.

## Catalogue

**D4a / W02.** Add Agents to the selected project and a reusable catalogue to settings. The board shows active and waiting counts, portrait or initials, role, area and the named assignee. A catalogue identity may occupy several projects. A project membership references one chosen profile version. A proposed one-to-many relationship supports multiple assignments in a board area. Preserve the M1 area ID, sorting, filters and card history during migration.

- Choose Development, Support, Marketing or Custom as a starting template. Enter a display name, optional portrait, accessible color and agent description. Default to an explicitly bounded read-only role. A profile describes preferred behavior. Only approved project and task policy can authorize writes.
- Add an existing profile to the project, select area and show the inherited defaults. Reorder within the project using buttons or keyboard operations. Distinguish Edit shared template from Adjust this project. Preview affected assignments and pinned older versions. Apply updated guidance to future launches after confirmation.
- Removal shows draft, queued, active, waiting, archived and review counts. Block removal during active claims or a pending decision. Transfer eligible items to a selected valid replacement in the same project, checking all versions in one transaction. On a stale recipient change nothing. Preserve historical attribution, role and decisions. A retired identity cannot receive new work.
- Set project archive age separately from deletion age. Restrict a project access default change to new tasks unless a deliberate policy review narrows live permissions under S1.

**Acceptance D4a.** Add the same template to two projects. Override one, reorder and remove it during a pending command. Reassignment is blocked. Resolve the request, transfer, then verify both original activity ownership and the unaffected project's defaults.

## Guidance

**D4b / W03, W15.** Reuse the purpose of [prompt sections](https://github.com/bormoley1983/ai-command-center/blob/378fd7dad4a053d84dc1ab444d39d24011a690a6/Sources/Prompts.swift) and [prompt preview](https://github.com/bormoley1983/ai-command-center/blob/378fd7dad4a053d84dc1ab444d39d24011a690a6/Sources/PromptEditor.swift). Edit role instructions, task format, joint work, handoff, review, rounds and analysis independently. Show inherited and overridden sections, provider/model, reviewer, effort, speed, write eligibility, route, confirmations and effective limitations. Give a preview using synthetic data by default. Previewing a private task needs explicit selection. Preview is offline and side-effect free.

Proposed composition order: immutable service constraints, role and route contract, versioned guidance, goal, approved context and untrusted references. Resolve an allowlist of placeholders once. Show missing variables with their section and block invalid saves. Never evaluate an imported expression. Preview the resulting request with omitted content and substitutions labeled. Restoring a template shows an editable diff and requires save. An assisted edit may propose wording when permitted; manual editing remains available without a CLI.

From Result choose **Save as guidance**. Select the target project role, excerpt the answer, remove private details and preview the added rule plus its origin. Save a new version with a reference. Undo creates a new revision, preserving prior launch evidence. A history deletion preview must identify surviving promoted material and handle it under the chosen privacy contract. Test a split edit, retirement during save, private excerpt and a guidance rule requesting broader access. No guidance is executable authority.

## Handoff

**D4c / W14.** Offer Hand off from a task with a stable brief, no unsafe owner and at least one eligible recipient. See [original transfer behavior](https://github.com/bormoley1983/ai-command-center/blob/378fd7dad4a053d84dc1ab444d39d24011a690a6/Sources/CardHandoff.swift). Show recipient, goal, reason, current outcome, chosen evidence, documents, constraints, links and an optional return request. Start from a compact editable brief. Permit save for later, ask for clarification, decline or create and plan. A recipient can return a linked result to the sender. The task switcher shows the whole relationship, including archived peers.

Propose POST `/api/v1/cards/:id/handoffs` with source revision, recipient membership version, selected message and document identities, editable brief, destination reuse choice and start flag. Reuse an existing related task only after preview of the matching same-project thread and owner's choice. Snapshot the destination and source before commit. Store transfer and reciprocal events in one short transaction. Create a planning request only when explicitly selected. Reuse the [launch service](contracts.md#launch-transaction) and the same parent intent. On dispatch failure the saved handoff remains inspectable with a retryable planning action.

The recipient must independently qualify for the data and role. Exclude hidden notes, old approvals, environment and tool credentials. Only a selected artifact set crosses the boundary. A transfer cannot reopen a terminal destination silently or create a delegation loop. A pending clarification records an open question. A declined transfer leaves the original work actionable with its reason.

**Acceptance D4c.** Transfer analysis with one of two attached files, return a question and later a result. Race the same send twice, retire the destination and archive its linked task. Assert a single transfer receipt, no hidden artifact inclusion and a safe return path when the recipient disappears.

## Interchange

**D4d / W04.** Inventory the versioned [agent format](https://github.com/bormoley1983/ai-command-center/blob/378fd7dad4a053d84dc1ab444d39d24011a690a6/Sources/AgentTransfer.swift), [preview](https://github.com/bormoley1983/ai-command-center/blob/378fd7dad4a053d84dc1ab444d39d24011a690a6/Sources/AgentImportPanel.swift) and [sample file](https://github.com/bormoley1983/ai-command-center/blob/378fd7dad4a053d84dc1ab444d39d24011a690a6/Tests/Example.aiagent) before promising compatibility. The file preview lists the source schema, supported role, prompt text, requested engines and unavailable overrides verbatim. Require explicit substitutions for unsupported settings. Default imported authority to the receiving project's safe settings.

Parse a bounded, typed data object offline. Proposed first format accepts only a checked version, normalized display properties, permitted guidance keys and portable model hints. Reject incompatible schema versions, malformed or duplicate fields, unknown permission values, nested payloads beyond limits and embedded authority. Present all replacements before creation. Recheck project role and policy version on confirmation. Create an inactive catalogue entry, optionally assign to the chosen project and open settings. Export a fresh sanitized representation with an omission report. Keep connection data, authorization, machine paths and history out. Distinguish source-file compatibility from a port-only export.

**Acceptance D4d.** Use new synthetic fixtures with source provenance. Test unsupported version, missing alias, unsupported effort, elevated permissions, oversized image, role retirement between preview and save, cancellation and a sanitized round trip. Importing cannot start a model, install software or make an external request.
