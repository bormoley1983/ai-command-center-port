# Post-M1 P09 — Operations (D2c, D6c, S5)

Base: `e0dd12d1eab663ef5f1c2c1d3ceeb6fb7d042cd4` (develop, PR #41 P07 and
PR #42 P03 merged). Scope: active-run visibility and durable
recovery-ownership accounting only. No P04 review UI, P06 application,
P08 conversation, or scheduler claim-logic changes.

## What was delivered

- **D2c Coordinator** — `GET /api/v1/operations/active-runs`
  (`src/server/routes/operations.ts`, session-guarded) projecting
  durable state into Active / Waiting / Recovery tabs via
  `buildActiveRunsView` (`src/server/operations/active-runs.ts`):
  run, reservation, resources, counted budget, queue position,
  last-observed time, stale flag, blocking reason, owner certainty.
  Client: `CoordinatorPanel` (`src/client/CoordinatorPanel.tsx`) +
  `operations-api.ts`, mounted as the shell's Coordinator view.
- **D6c / S5 durable accounting** — migration 77
  (`scheduler_budget_accounts` + append-only
  `scheduler_budget_ledger`) and `src/server/operations/accounting.ts`.
  Claims are checked and recorded inside one write transaction, so two
  independent schedulers sharing the SQLite file respect one limit.
  Over-limit claims record a durable `waiting` row; retries are
  counted rows against the same limit; idempotency keys make replays
  return the original row (no duplicate child claim).
- **Restart with unknown owner** — `reconcileBudgetAccountingOnRestart`
  flags active rows with unknown (NULL) or provably dead owners as
  `uncertain`: still counted against the limit, surfaced in the
  Recovery tab, never auto-released. Workspace reservations with an
  unknown owner likewise stay `held` through the existing startup
  reconciliation (`reconcileStaleReservations`) and appear in both
  Active and Recovery.

## Tests

- `tests/unit/operations-accounting.test.ts` — shared-limit across two
  schedulers, durable waiting, idempotent replay, retry counting,
  release/settle, unknown/dead-owner restart, held-reservation case.
- `tests/unit/coordinator-panel.test.tsx` — Active rendering, Recovery
  tab switch, error state.
