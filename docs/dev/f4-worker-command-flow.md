# F4 worker-loop command flow — design proposal

**Status:** design (not implemented). Guides **F4.6b/c** (worker/review loop) and the
**F4.7a `CommandApprovals`** UI. Grounded in the code at PR #14 HEAD `9dbf3a6`.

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
- Controls: **Approve** (grant — sends `grant` bindings built from the displayed payload),
  **Deny**, and **Execute** (post-grant; disabled until granted). Unrestricted execution is a
  separate, explicitly acknowledged opt-in (server `riskAcknowledgment`).
- Follows RunsPanel contracts: mutations via the board's `onSubmit` (K4 caller-owned
  idempotency key, K8 error strip), `busy` disable (K2), semantic buttons (K6), `data-testid`.
- **Lands WITH its jsdom tests** (client `.tsx` is coverage-gated at 90%).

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
- Whether `Execute` is a separate user action or automatic post-grant (recommend explicit
  user action for the governed surface; the worker may auto-execute only under a grant it
  recorded).
