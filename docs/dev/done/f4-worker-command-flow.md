> **DONE - archived 2026-12-18.** F4 was delivered and merged via PR #14
> (`16cd236`); this design record is retained as historical implementation context.

# F4 worker-loop command flow - design proposal

**Status:** implemented — the command-approval → grant → execute flow this document designs is
built (`CommandApprovals` + `PendingExecution` + the worker-loop routes); original design rationale
retained. Grounded in the code at PR #14 HEAD `9dbf3a6`.

## Purpose

Design the governed command-approval/execution flow end to end: how a command request is
triggered, how the user sees and approves it, how the grant binds to the _exact_ command, how
it executes, and how the `CommandApprovals` UI fits. This is the prerequisite that makes the
UI component buildable in one clean pass.

## Current state (grounded)

### Lifecycle (`src/server/runs/lifecycle.ts`)

- `executing → awaiting_command_approval` — "a command needs its fresh explicit approval".
- `awaiting_command_approval → executing` — "command granted OR denied (denial resumes
  without it)". Either outcome resolves the blocker.
- `awaiting_command_approval → paused` / `→ cancelled` — explicit pause/cancel while blocked.
- Full worker path: `executing → reviewing → awaiting_acceptance → applying → accepted`.
- `awaiting_command_approval` is a **blocker state** (with `awaiting_answer`, `paused`, …).

### Server grant support — already built

- `applyDecision` (`planner.ts`) accepts `grant?: CommandGrantBindings`
  (`store.ts:794`): `{ commandId, executable, arguments, workingDirectory, effectivePolicy }`.
- Command decision vocabulary: **`grant` (bindings required) / `deny`**; either resolves the
  blocker back to `executing`.
- The decisions route (`POST /api/v1/runs/:id/decisions`) validates and passes `grant`
  through (`runs.ts:381–440`).
- The gate (`commands/gate.ts`) binds the grant to the **exact planned command** (F4 review
  #2): `grantMatchesPayload` requires exact field match; the grant binds `commandId` + the
  current frozen revision number; an unresolvable executable is never approved; a later
  deny/supersession invalidates it.

### Orchestration — built this session (F4.6a/d)

- `requestCommandApproval` (`commands/orchestration.ts`): resolves the command + checks
  containment → transitions `executing → awaiting_command_approval`, returns
  `{ display, run }` where `display` is a `ResolvedCommandDisplay` (resolved executable /
  workingDirectory + `containmentStatus`).
- `executeRunCommand`: executes an approved command (the gate verifies the grant), returns
  `CommandExecutionResult`.
- Routes: `POST /runs/:id/commands/:commandId/approval` and `.../execute` (runIdempotentAsync,
  resource-check-first 404, **fail closed** without a verified containment adapter).

## The gaps the worker loop + UI must fill

### Gap 1 — the client cannot pass grant bindings

The client `DecisionInput` (`src/client/runs-api.ts`) has **no `grant` field**, so the UI
cannot bind a grant to a specific command even though the server supports it.

**Fix:** add `grant?: CommandGrantBindings` to the client `DecisionInput` and pass it through
the `decide()` wrapper. (Server route already accepts it.)

### Gap 2 — the UI has no pending-command display source

The resolved display + `containmentStatus` come from `requestCommandApproval` (triggered by
the worker). The run detail (`RunDetail` = run + planRevisions + questions + decisions)
carries the plan's `commands` but **not** the resolved display or containment status.

**Fix (design decision):** expose the pending command display + containment status on the run
detail when the state is `awaiting_command_approval`, so the UI renders it with **no extra
call and no re-trigger risk**. Two implementation options:

- **(a) Persist the display** when the worker triggers the approval (store it on the run /
  a command-approval record) and include it in the run detail. Containment status may be
  re-probed at render.
- **(b) Derive on read:** a run-detail enrichment (or a small `GET
/runs/:id/commands/pending`) re-resolves the executable + re-probes containment for the
  pending command.

Recommend **(a)** — the display shown at approval time should be the one the worker resolved,
and re-probing containment at render keeps the "containment unavailable → pause" state honest.

### Gap 3 — nothing triggers the approval (the worker loop)

No component currently calls `requestCommandApproval`. In the product flow the **worker loop
(F4.6b/c)** does: when execution reaches a plan command step, it requests approval, which moves
the run to `awaiting_command_approval` and persists the display.

## The flow (target)

```
worker (executing) reaches a plan command step
        │  worker → requestCommandApproval(commandId)
        ▼
run: executing → awaiting_command_approval   (display + containmentStatus persisted)
        │
        ▼  UI: run detail shows the pending command (CommandApprovals)
   ┌────┴─────────┐
   ▼              ▼
 grant          deny
 (decide kind=command,
  decision=grant,
  grant={commandId, executable, arguments,
         workingDirectory, effectivePolicy})
   │              │
   ▼              ▼
run → executing  run → executing   (denial resumes without the command)
   │
   ▼  worker → executeRunCommand(commandId)   [gate verifies grant == exact payload]
   ▼
CommandExecutionResult (exitCode, truncated stdout/stderr, timedOut, killed, ownership)
   │
   ▼  run continues (executing) or advances (reviewing → awaiting_acceptance → applying → accepted)
```

**Fail-closed:** if `containmentStatus.available === false` (no verified containment adapter),
the UI must surface the **pause / containment-unavailable** state (M0-04) and the execute path
refuses; the run stays blocked until containment is available or the command is denied.

## `CommandApprovals` component contract (F4.7a)

- Renders when `run.state === 'awaiting_command_approval'`.
- Shows: resolved executable + arguments + workingDirectory + purpose; `containmentStatus`
  (with the unavailable/pause state); access effects.
- Controls: **Approve** (grant — sends `grant` bindings built from the displayed payload) and
  **Deny**. Execution is **NOT** a control here: a grant resolves this pending approval and moves
  the run `awaiting_command_approval → executing`, so this component unmounts the moment a grant
  lands — an Execute button inside it could never be clicked. Execution is a separate post-grant
  surface (see `PendingExecution` below). Unrestricted execution is a separate, explicitly
  acknowledged opt-in (server `riskAcknowledgment`).
- Follows RunsPanel contracts: mutations via the board's `onSubmit` (K4 caller-owned
  idempotency key, K8 error strip), `busy` disable (K2), semantic buttons (K6), `data-testid`.
- **Lands WITH its jsdom tests** (client `.tsx` is coverage-gated at 90%).

## Post-grant Execute surface (`PendingExecution`, F4)

Execution lives in a **separate component** from `CommandApprovals`, because the two surfaces own
different run states and a grant transitions between them:

- `CommandApprovals` renders in `awaiting_command_approval` (Approve/Deny a pending command).
- A grant resolves the approval and moves the run `awaiting_command_approval → executing`, so
  `CommandApprovals` unmounts. The granted command is now **granted-but-not-yet-executed**.
- `PendingExecution` (`src/client/PendingExecution.tsx`) renders in `executing` while the run
  detail's `pendingExecution` list is non-empty — one **Execute** control per command, showing the
  resolved display snapshot the operator approved.

**Server side:** `RunDetail.pendingExecution` (present only while `executing`) lists the run's
command approvals resolved to `granted` whose single-use grant claim is **unconsumed**
(`listPendingExecutionCommands` in `runs/store.ts`; `command_approvals` ⋈ `run_decisions` ⋈
`command_grant_claims`, in plan order). The **gate stays authoritative at execute time** (exact-
payload grant binding, current frozen revision, single-use claim, containment fail-closed) —
`pendingExecution` is the UI's list of Execute-able commands, **not** a re-verification of those;
a stale or later-denied grant still appears in the list and is refused (typed 409) by the gate when
Execute is pressed.

Each Execute is an **explicit user action** through the board's `onSubmit` (K4 caller-owned
idempotency key, K8 error strip) calling the existing `executeCommand()` wrapper — the worker never
auto-executes from this surface. Fail closed (M0-04): a command whose `containmentStatus.available
=== false` surfaces the containment-unavailable alert; the execute path refuses server-side in that
state (the control stays enabled — the gate's refusal is the honest feedback).

## Sequencing (recommended build order)

1. **Client `grant` field** (Gap 1) — small, unblocks grant binding; add to `DecisionInput` +
   `decide()` + a direct test.
2. **Pending-display exposure** (Gap 2, option a) — worker persists the display; run detail
   includes it; server test.
3. **Worker loop command step** (Gap 3, F4.6b/c) — worker calls `requestCommandApproval` at a
   command step; the trigger is exercised end to end.
4. **`CommandApprovals` UI** (F4.7a) — consumes the run-detail display + `decide(grant)` /
   execute; jsdom tests; wire into `RunsPanel`.

Steps 1–2 are small, independently testable, and don't depend on the full worker loop; they
remove the two client/server gaps that currently make the UI unbuildable. Step 3 is the worker
loop proper; step 4 is the UI.

## Open decisions

- Gap 2 option (a) vs (b) — recommend (a).
- Where the pending display is stored (run record column vs a command-approvals table) —
  decide with the worker-loop schema work.
- ~~Whether `Execute` is a separate user action or automatic post-grant.~~ **RESOLVED: explicit
  user action** for the governed surface — the `PendingExecution` component (see above) renders an
  Execute control per granted-but-unclaimed command while the run is `executing`; the worker does
  not auto-execute from it. (The alternative — "the worker may auto-execute only under a grant it
  recorded" — remains a possible future worker capability, out of scope here.)

## Gap 2 implementation detail (pending-command display)

**Problem (verified):** nothing records _which_ command triggered `awaiting_command_approval`.
`command_id` exists on `run_decisions` (the grant binding, v11) and the approval/execute routes
take `commandId` in the path, but the run record has no pending-command field — so `RunDetail`
(`getRun`) cannot expose the resolved display + `containmentStatus` the UI needs.

**Why option (b) (derive-on-read) alone fails:** the UI must know _which_ command is pending to
fetch/derive its display — circular unless the run records it.

**Approach — record the pending command (option a):**

1. **Migration** — new `src/server/db/migrations-command-approvals.ts`, **version 12** (current
   latest is v11 grant-binding), registered in `migrations.ts`. Follow
   `migrations-grant-binding.ts`: a `Migration` = `{version, name, sql[]}` ending with an
   `app_meta.schema_version` bump (the runner checksums each version).
   - `CREATE TABLE command_approvals` — a dedicated table, NOT a `runs` column: a run can have
     several command approvals over its life and we want the display snapshotted at request
     time. Columns: `run_id`, `command_id`, `status` (`pending|granted|denied|superseded`),
     `display_json` (a `ResolvedCommandDisplay` snapshot incl. `containmentStatus`),
     `requested_at`, `resolved_at`.
   - `UPDATE app_meta SET value = '12' WHERE key = 'schema_version'`.
2. **Store** (`src/server/runs/store.ts`): `recordCommandApproval(app, runId, commandId,
display)` (insert a `pending` row), `getActiveCommandApproval(app, runId)` (read the pending
   row), and resolve the row's status on grant/deny in the decision path.
3. **Orchestration** (`src/server/commands/orchestration.ts`): `requestCommandApproval`
   persists the display via `recordCommandApproval` when it transitions to
   `awaiting_command_approval`.
4. **Run detail**: `getRun` (`src/server/routes/runs.ts`) + client `RunDetail`
   (`src/client/runs-api.ts`) include `pendingCommand` (commandId + display + containmentStatus)
   when the state is `awaiting_command_approval`.
5. **Tests (same commit — schema/store/route are coverage-gated):** migration (schema_version
   12), store (record/read/resolve), route (`RunDetail` exposes the pending display),
   orchestration (display persisted on request).

**Worker-loop coupling (Gap 3):** _which_ command is pending is decided by the worker loop (it
walks the plan's commands in order and calls the approval route with that commandId). The
approval route already receives `commandId` in the path, so recording is straightforward; the
_ordering_ logic belongs to the worker loop. Gap 2 can be built independently (the approval
route is the entry point), but end-to-end exercise needs the worker to drive it.

**Build-order update:** Gap 1 is **DONE** (`e631667`). Next: Gap 2 (this section), then the
worker-loop command step (Gap 3), then the `CommandApprovals` UI — which consumes Gap 2's
`RunDetail.pendingCommand` exposure + Gap 1's `decide(grant)`.
