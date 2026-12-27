# Proposed contracts for the post-M1 browser

[Proposed ADR 0021](../decisions/0021-post-m1-workflow-projections.md) / [Launch and outcome](first-task.md) / [Board rules](screens.md#board)

## Service boundaries

Use the existing authenticated Fastify application, TypeScript domain services, SQLite connection and React shell. Extend services behind existing routes before adding endpoints. The reference tree is [the M1-6 candidate](https://github.com/bormoley1983/ai-command-center-port/tree/841f01ae7def0731f6a6ce1a466f231a513e250f). Everything explicitly described as proposed below is a design target. Confirm actual payload schemas and register ownership against the merged revision.

| Existing interface under /api/v1                                                      | Consumer and invariant                                                                                                                                                                                                                                                                                                                                                           |
| ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| provider/settings GET and PUT, provider/availability GET, provider/probe POST         | P01 consumes existing model settings, revision guard, authentication presence and capability data. Probe is stateless with CSRF and follows its existing special key rule.                                                                                                                                                                                                       |
| projects, cards, attempts, events                                                     | P02 and P07 use [board service](https://github.com/bormoley1983/ai-command-center-port/blob/841f01ae7def0731f6a6ce1a466f231a513e250f/src/server/routes/board.ts) IDs, revisions, attempt history and cursor. Manual entries retain their own identity.                                                                                                                           |
| runs, runs/:id, runs/:id/events, runs/:id/proposals and proposal detail               | P03 and P04 use immutable revisions and persisted state. The run ID and card ID occupy different namespaces.                                                                                                                                                                                                                                                                     |
| runs/:id/plan, decisions, questions and their answers, commands and command execution | Bind existing approval forms to current service evidence. Keep existing request fields and status semantics per [route](https://github.com/bormoley1983/ai-command-center-port/blob/841f01ae7def0731f6a6ce1a466f231a513e250f/src/server/routes/runs.ts). Plan decisions use the run version and target plan revision. Answer and planning routes use the expected state version. |
| Worker proposal, correction, review dispatch, cycle decisions and cancellation        | Invoke the supported service action. Keep reviewer evidence bound to the actual invocation. Pause when a role is unavailable.                                                                                                                                                                                                                                                    |
| runs/:id/acceptance, runs/:id/apply-intent and candidate integration routes           | Analysis uses a proposal digest. Patch intent also requires the expected run version. Combined approval and application use their own aggregate record. Require the production guard before durable intent for a disabled mode.                                                                                                                                                  |
| Recovery, metrics, retention preview and deletion                                     | Keep the service as authority for project boundaries, usage deduplication, protected rows, content claims and cleanup.                                                                                                                                                                                                                                                           |

### Example launch and decision

Illustrative existing command shapes for reconciliation. Keep the client's existing CSRF mechanism, session, route-specific field sizes and error schema. The names below are the wire fields for the reference revision. Plan approval with a command also needs all exact grant fields required by the selected policy.

```text
POST /api/v1/runs
{ "projectId": 7, "cardId": 42, "goal": "Explain the weekly total" }

POST /api/v1/runs/11/plan
{ "expectedStateVersion": 1, "localOnly": true }

POST /api/v1/runs/11/decisions
{ "kind": "plan", "decision": "approve", "expectedRunVersion": 3, "targetPlanRevision": 1 }
```

Apply the current command-grant schema to every command decision. Use a different idempotency key for each intent. An ambiguous response reuses that action's key and original body. Any changed input requires a new key and a fresh view. Treat the numbers as examples supplied by the latest response. Check required digest bindings and plan grant lists before turning the illustration into a fixture. Do not invent an approval payload to fill a missing service operation.

## Launch transaction

**Proposed POST /api/v1/projects/:projectId/task-launches.** A single user action needs a stable receipt across disconnects. Existing separate card and run APIs remain for their callers. A single new service operation shares validation and persistence helpers and avoids exposing an intermediate manual attempt. Begin with a design spike to verify that composing the existing transaction-aware helpers leaves one writer. If that fails, split the internal helpers, maintaining existing entry-point behavior.

```json
{
  "card": { "title": "Weekly totals", "details": "Explain the extra row." },
  "goal": "Find the first duplicate without edits",
  "assignment": "project-default",
  "intent": "analysis",
  "route": "local-only",
  "settingsRevision": 4,
  "policyRevision": 2
}
```

For an existing card substitute `cardId` and `expectedRevision` for `card`. Require exactly one variant. Follow the integrated A3 area identity contract. Reject a missing destination and a cross-project assignment. Use only enumerated modes. The server resolves the requested assignment and checks the summary the user saw. The first form can use the default project role before D4.

1. Authenticate, validate origin, CSRF, body and mutation key. Resolve the server's project association. Check the actor's current access before reading any replay response. Do expensive probes and filesystem checks outside the write transaction. Recheck evidence identity, current revision and readiness at commit and dispatch.
2. Start a short write transaction. Compare normalized intent with the existing mutation key and resource. A matching completed request returns the stored receipt. Reject key reuse with a different goal, project, card or effective policy. Bind the original actor, input revisions and context without persisting secrets.
3. Verify card and project versions, any active agent run, pending operations and reservations. Propose a single foreground run per card in the launch UI. Keep parallel work inside its approved team. Preserve existing historical concurrency and display all unsettled runs. If a different foreground launch won, return its identity for authorized inspection and a conflict.
4. Insert the card if needed, new run in draft, frozen context, event and planning intent together. Return IDs, revision, run version, intent identity, event cursor and whether this was a replay. Acknowledge only after commit. A new intent may be pending while its run is still draft. Show "Planning requested" until the service records the actual start.
5. An owned dispatcher claims the pending planning step and reuses the existing planner. Reconcile durable invocation state on restart. A rejected probe before dispatch can be corrected and retried with fresh policy. A possibly sent request follows existing recovery rules. Never drive a second launch from an effect that rerenders a React component.

For an uncertain client response, retain only the pending action ID, scope and minimal replay reference in the authenticated tab. On reload ask the service for the prior operation by key through a guarded, body-based lookup. No keys in URLs. If a receipt is unavailable and ownership is uncertain, show recovery. If the server can prove absence of any claim, allow an explicit retry.

### Two tabs and one decision

Tab A loads plan 1 at state version 3. Tab B requests changes and receives plan 2 at state version 6. Tab A posts the plan-1 decision above. Refuse the old request even if the revised plan has identical wording. Preserve both versions. A replay of an already committed launch returns its receipt and the current status, with separate labels for the two observations.

The [team integration handler](https://github.com/bormoley1983/ai-command-center-port/blob/841f01ae7def0731f6a6ce1a466f231a513e250f/src/server/routes/integration.ts) receives aggregate identity in the path plus the run, expected revision, digest and an idempotency key in its accept input. Keep these distinct from ordinary run command bodies. Test both adapters against the integrated schema including approved digest, fresh review and authenticated actor binding.

### Proposed operations by owner

Use the existing /api/v1 prefix. Reuse any equivalent registered route found during H0. The list describes the required interactions. The server computes the available action set, checks it again at mutation and dispatch and explains any refusal.

| Operation                                                                     | Request and receipt                                                                                                                                                                       | Red test                                                                           |
| ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| GET runs/:id/work and runs/:id/outcome                                        | Read the active phase, waiting action, revision, checks, reviewer evidence, proposal refs, platform capability and permitted decisions. Bind paged differences to the immutable proposal. | Revision changes between pages. Disallow a decision against mixed bytes.           |
| POST runs/:id/steps only for missing actions                                  | Named supported next step, current version, plan reference and request key. Return service-owned invocation ID.                                                                           | Reject browser-supplied provider verdicts, grants or arbitrary worker output.      |
| POST runs/:id/resolutions where needed                                        | Conflict identity, revision, proposal identity and requested resolution brief. Return linked resolution or replanning request.                                                            | Revalidate a changed baseline and require approval for broader scope.              |
| PUT cards/:id/presentation and POST results/:id/view                          | Card revision and preferences or result identity and revision. Return current scope.                                                                                                      | An old read cannot clear a newer result.                                           |
| GET coordinator and POST queue/:id/cancel                                     | Scoped work list. A stop command includes claim generation and current resource version.                                                                                                  | Old owner's cancel cannot stop a replacement.                                      |
| PUT cards/:id/drafts/:purpose and POST cards/:id/messages                     | Draft revision, selected object IDs and target action. Return draft revision or turn receipt.                                                                                             | Two sessions editing a draft keep both versions available for conflict resolution. |
| POST projects/:id/agents, PUT assignments/:id and POST assignments/:id/retire | Immutable role version, ordered project assignment and explicit destination on retirement.                                                                                                | One busy task blocks a transfer of all affected tasks.                             |
| PUT projects/:id/policy and POST runs/:id/policy-preview                      | Expected policy revision, proposed overrides and roles. Return committed version or a non-authorizing comparison.                                                                         | Revocation between preview and dispatch prevents the old action.                   |
| POST cards/:id/archive and cards/:id/restore plus archive search              | Current card and archive versions, active destination and cursor.                                                                                                                         | Race restore against a deletion preview and invalidate the stale scope.            |

### Dispatch and errors

Use short transactions for the intent, durable claim and completion. Reuse the active operation ledger by resource. No external effects inside a transaction. Record which exact inputs were dispatched before reporting activity. A stale completion cannot advance a superseded owner. A confirmed pre-launch refusal is retryable after correction. An uncertain launch stays held until reconciled.

Proposed new routes return a stable public reason code and correlation ID. Map invalid input to 400, expired sign-in to 401, denied access or invalid CSRF to 403, inaccessible object to 404, stale versions or changed key input to 409, excessive attachment size to 413 and a temporarily unavailable service before launch to 503. Return a durable operation identity for a queued effect. Keep existing route-specific errors on existing operations. A recovered event can refresh the view once. It cannot authorize a second request.

### Operator launch mode

For the [mode switch](start-mode.md) propose GET and PUT `/api/v1/projects/:projectId/launch-mode` with mode, expected revision and a keyed mutation receipt. Board reads include the saved mode, version, held automatic intents and live claims. The server serializes preference changes and claim decisions. Check both at the ownership boundary.

A single eligible queued move in YOLO uses the launch service with an explicit user intent, assignment and A3 placement preconditions. Keep ordinary movement and imports separate. Persist placement, pending planning request and binding together. Proceed verifies the specific step, run version and actionable state. The service commits the claim or returns the exact decision to open. Rebuild placement and action prompts from persisted records. Include synthetic test events for placement saved, planning requested, worker held and worker claimed.

### Example launch receipts

Consider a card-only move in Manual. The response names the project, card and current placement revision. Start is available and no run was created. An explicit Start returns project 7, card 42, draft run 11, run state version 1, the requested planning action and one durable receipt. Under YOLO the deliberate queue entry can return that same launch receipt. Refuse a missing or stale mode revision on an automatic entry. After a lost response show the immutable receipt alongside current state. A retry with a different key cannot take over a previous claim.

## Board read model

Propose an authenticated GET `/api/v1/desk` scoped by project, optional area, assignee, state filters, page token and limit. Propose GET `/api/v1/attention` with an optional project and reason filter. Use a bounded initial page of 50 rows, maximum 100. Apply search terms containing conversation content through a guarded read request body, excluded from access logs and URLs. Return authorized projections only.

```json
{
  "asOfSeq": 481,
  "projectId": 7,
  "counts": { "cards": 12, "pending": 3, "unread": 2 },
  "items": [
    {
      "cardId": 42,
      "revision": 8,
      "lane": "active",
      "runId": 11,
      "stateVersion": 9,
      "reason": "answer",
      "actionRef": "question-17",
      "resultRef": null,
      "allowedActions": ["open", "answer"],
      "blockedReason": null
    }
  ],
  "next": null
}
```

Read the watermark, selected cards, outstanding requests, result IDs, recovery holds and counts from one snapshot. Group requests by their actual business identity. Count distinct cards for lanes, distinct unresolved decisions for pending, and unseen result revisions for unread. A card can have several decisions. Return counts before paging. The user's home project filter cannot hide an account-wide request count. Never include unrestricted transcripts in the board query.

Use a total order by priority, enqueue event and resource identity for attention. Use A3 ordering and stable card identity for lanes. Bind pagination to the account, scope, filter digest, order and change revision. Refresh the list on a changed snapshot and keep the selected card by ID. Prefer a scoped mutation watermark over invalidating on unrelated model tokens. If only global events exist, invalidate conservatively. A missing event sequence, expired cursor or application restore rebuilds the projection from canonical tables.

Use the existing event cursor for board invalidation and the scoped run cursor for selected detail. Store cursor scope explicitly. Never compare two unrelated counters as if they were a shared clock. Ignore obsolete responses after project switch. A slow or interrupted poll shows last confirmed data and suspends decisions until refresh. Apply a viewed marker with the exact result identity and session user. An old acknowledgement cannot clear a later result. Refresh both attention and the board after a successful action.

## Persistence and change effects

Conceptual record names below are proposals. Reuse an equivalent durable record where present. Choose actual migration versions only after H0. Use immutable checksummed changes in the existing [migration system](https://github.com/bormoley1983/ai-command-center-port/blob/841f01ae7def0731f6a6ce1a466f231a513e250f/src/server/db/migrations.ts).

| Proposed records                    | Keys and constraints                                                                                                                                                                    | Change event and retention                                                                                                       |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Launch request and context snapshot | Project, card, run, assignment version, policy revision, role routes, disclosure manifest, source artifact references and parent run. Unique frozen context per launch.                 | Launch recorded, policy superseded. Link context to run history and its hold set.                                                |
| Card presentation and viewed result | User plus card for favorite, last selection and display preferences. Unique user, card and result revision for viewed receipt.                                                          | Result viewed. Rebuild counts. Removing a history revision removes its view reference.                                           |
| Agent version and membership        | Stable agent ID, immutable version, scoped membership, ordering and retirement revision. Existing areas survive until explicitly mapped.                                                | Assignment or guidance change. Historical references resolve a sanitized display snapshot.                                       |
| Message and draft                   | Unique card plus server sequence and unique sender intent. Parent turn, target question or next-run boundary. Draft unique by user, card and composer purpose with optimistic revision. | Draft saved, queued, consumed, delivered or withdrawn. Full text follows R2 controls. Store only references in the activity log. |
| Attachment and link                 | Project, object ID, validated size/type, content identity, state and explicit references to draft, message or result.                                                                   | Imported, linked, removed, cleanup pending. Cleanup rechecks every live reference.                                               |
| Handoff                             | Source task, destination, request ID and explicit selected material. Unique scoped request. Foreign keys or validated references protect both tasks.                                    | Both task histories get the same transfer identity. Redact or tombstone a removed peer without resurrecting deleted content.     |
| Project controls and runtime claims | Versioned policy, effective grant snapshot, active child, reservation, work deadline, bounded retries and external-effect receipt.                                                      | Authorization and launch decisions carry reason, actor and evidence. Unknown effects remain protected.                           |
| Archive metadata and usage views    | Archive timestamp, prior assignment and status. Search rows scoped to project and object. Usage keyed to invocation and reporting source.                                               | Archive, restore and index invalidation. Metrics use authoritative events and optional usage facts.                              |

### Mutation and failure contract

Retain same-origin authentication, allowlisted host, session expiry and CSRF rules. Every new durable command accepts a caller-owned idempotency key and relevant expected revision. Validate all resource relationships from the store, including assignments, run, project, turn, grant and file object. A new service decision verifies current policy in the same transaction as intent. Never hold a SQLite transaction while reading a provider, acquiring external processes or waiting on the network.

| Result                                        | UI response and retry rule                                                                                                |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Validation or unsupported operation           | Explain the field or capability. Preserve entered values. A corrected action has a new key.                               |
| Session expired, request denied or scope lost | Drop privileged responses and cached previews. Reauthenticate if needed. No automatic execution after login.              |
| Revision, digest or ownership conflict        | Refresh canonical detail, show what changed and ask again. Document which action won. Never replay a stale authorization. |
| Lost reply after commit                       | Retrieve the existing receipt by the same intent. Resume observation.                                                     |
| Indeterminate side effect                     | Persist the hold and show evidence needed for reconciliation. Do not start another effect on timeout.                     |
| Service restart or restored snapshot          | Reset session-sensitive views, re-evaluate capability and evidence, reopen owned work safely and reconcile before acting. |

Preserve [ADR 0019](../decisions/0019-f6-4-approval-expiry-scope.md) revocation and supersession semantics. Expiry of a browser session does not silently invent a durable command timeout. Reject altered target, input, access, route, approval or revision at execution. Treat missing version proof as unavailable. Add any material new expiry rule through an explicit decision first.

### Migration and rollback

Start with an additive schema and a gate defaulting off. Backfill current cards as visible and unarchived. Existing areas remain usable without inventing agent identities. Leave new drafts empty, provider preset inheritance unchanged and grants unexpanded. Mark historical results with unknown view status as historical. Do not flood Attention with invented unread results. Derive unresolved actions from actual records. Verify a concurrent old client cannot bypass new policy through an older route.

Run fresh, populated and interrupted migration fixtures. Compare card order, open approvals, proposal bytes, reservation ownership, retention scope and event cursor before and after. Test a repeated installer, old and current clients in separate tabs, interrupted backfill and invalid checksums. Disable the new surface first for rollback. Keep recovery and evidence readers. Restore compatible application, database and referenced objects together with writers stopped and an independent backup. Reconcile outstanding external effects after restore. Keep each module independently reviewable and attach the [test receipt](delivery.md#engineering-checklist-for-each-patch).
