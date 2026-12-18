# 0009. F5-4 metrics interval model — derivation from the durable event stream

Status: ACCEPTED and IMPLEMENTED (F5-4). The interval-model mechanism recorded
here (DERIVE the projections from the durable event stream rather than
persisting parallel state) was implemented in F5-4 and confirmed by the F5-4
slice reviews (the F5-4 task record, docs/dev/done/f5-4-metrics-flow-issues.md,
declares slices 1-4 COMPLETE with this decision in force). Recovery/crash
reconciliation of events remains F6-owned (F6-4). Historical note: the status
line remained "proposed ... implementation pending" until the F5 remediation
slice 4 reconciled it with the F5-4 record — the original proposal status is
superseded.
Material design choice — recorded per the project guidance before the
projection is built. Accepted requirements (the interval shape, the elapsed /
active / partial rules, the per-currency unknown handling, the dedup requirement)
come from the F5-0 baseline inventory §6.3 and the F5 plan (F5-4) + spec M0-10;
the MECHANISM chosen here (derive vs. persist) is this ADR's decision.

## Context

F5-4 must derive task, project and global (cross-project) metrics — elapsed
time, active time, deduplicated cycles/handoffs/retries, per-currency costs —
from durable state/events, and show missing usage/prices as unknown. The F5-0
baseline fixes the interval MODEL but not its storage:

> "Interval model (F5-4 owns computation; F5-0 fixes boundaries): a phase
> interval is `{phase: planning|execution|review|apply, started_at,
ended_at|null, interrupted: bool}` persisted with its run; elapsed time =
> attempt/run creation to terminal time or now; active time = sum of
> NONOVERLAPPING persisted intervals, excluding user waits, queues and outage
> backoff; an interrupted interval without an end uses last confirmed activity
> and is marked partial (never presented as complete)."

> "Deduplication: cycles/handoffs/retries counted from deduplicated events
> (event_id), not from row counts of invocation tables."

The runs store today persists NO phase-interval rows: a `RunRecord` carries
`state`, `stateVersion`, `resumeState`, `createdAt`/`updatedAt` and
`cycleExtension` only. But the run lifecycle is already fully durably audited:
`createRun` writes a `run.created` event and every `transitionRun` writes a
`run.transitioned` event carrying `{from, to, stateVersion, reason?}` with an
`occurred_at` timestamp — all in the same transaction as the state write (the
repo's "Write state and events together" contract). The event stream also
already carries the F5-2/F5-3 evidence F5-4 counts: `review.cycle.cap_reached`,
`flow_issue.opened`/`resolved`, `reviewer.retry.scheduled`/`dispatched`/
`settled`/`cancelled`, `reviewer.outage.exhausted`, `reviewer.retry.reconciled`,
`reviewer.outage.chain.recorded`, and the F5-1 review chain
(`review.invocation.*`, `review.recorded`).

One documented gap: "proposals/checks/reviews recorded before F5-1 have no
events (F5-4 owns the explicit reconciliation/backfill decision)" (events.ts).

## Decision

DERIVE the phase intervals from the run's durable event stream; do NOT add a
separate persisted interval table. Concretely:

1. **Interval construction.** For each run, read its ordered events
   (`run.created` + `run.transitioned`, by `seq`). The run's start is
   `run.created.occurred_at`. Each transition's `occurred_at` is the boundary
   between the `from` state's interval end and the `to` state's interval start.
   A state's interval is `[entered_at, exited_at | null]`; the state after the
   LAST transition has `exited_at = null` (it is the current state). This
   yields the baseline's `{phase, started_at, ended_at|null, interrupted}`
   shape without a second source of truth.

2. **State → phase + activity classification.** Each run state maps to a phase
   and an activity class; the mapping lives beside the lifecycle
   (`runs/lifecycle.ts`) so it evolves with the state machine:
   - PRE-PHASE: `draft` (the run exists but no work phase has started).
   - PLANNING phase: `planning` (ACTIVE), `awaiting_plan_approval` (WAIT).
   - EXECUTION phase: `executing` (ACTIVE), `awaiting_command_approval` (WAIT),
     `awaiting_answer` (WAIT).
   - REVIEW phase: `reviewing` (ACTIVE), `awaiting_acceptance` (WAIT).
   - APPLY phase: `applying` (ACTIVE).
   - BLOCKER: `paused`, `conflicted` (WAIT — excluded from active time).
   - TERMINAL: `accepted`, `rejected`, `cancelled`, `failed` (the run has
     ended; the final interval closes at the terminal transition).
     ACTIVE states contribute active time; WAIT states are user waits / queues /
     operator intervention and are EXCLUDED (the plan's "excluding user waits,
     queues"). Outage backoff inside a review is excluded via the retry
     schedule's own persisted intervals (rule 4).

3. **Elapsed vs. active time.** Elapsed time = run creation (`run.created`) to
   the terminal transition's `occurred_at`, or to "now" for a non-terminal run.
   Active time = the sum of the NONOVERLAPPING ACTIVE-phase intervals from rule
   1/2 (construction from ordered transitions is already nonoverlapping; the
   sum must still guard against any overlap so a total can never double-count).

4. **Outage backoff exclusion.** A reviewer outage's backoff is the wait
   between a retryable failure and the next scheduled attempt. The F5-3 retry
   schedule persists `nextAttemptAt` / the window anchors, and the
   `reviewer.retry.scheduled`/`settled` events bound each backoff. F5-4
   subtracts those backoff windows from the REVIEW phase's active time so an
   outage never counts as review work (the plan: "keep outage backoff separate
   from active time").

5. **Partial (interrupted) intervals.** A phase interval with `ended_at = null`
   on a run that is NOT actively working (a crash / an interruption before a
   terminal transition) is marked `interrupted` and its end is the LAST
   CONFIRMED ACTIVITY — the run's latest durable event `occurred_at` (the
   event stream is the activity record). A partial interval is surfaced as
   PARTIAL, never presented as a complete duration, and never as zero.

6. **Pre-F5-1 gap — reconcile, never fabricate.** Runs (or reviews) recorded
   before the F5-1 event chain have no `review.*`/proposal events. F5-4 does
   NOT backfill invented intervals: activity without event evidence is surfaced
   as UNKNOWN/PARTIAL (consistent with "show missing usage and prices as
   unknown"), the run-level `created_at`/state still bounding what IS known. An
   explicit reconciliation pass may mark the boundary; it must never synthesize
   durations the events do not support.

7. **Deduplication key.** Cycle / handoff / retry counts are computed from
   DEDUPLICATED events by `event_id` (each event counted once), never from
   invocation/schedule row counts — a replayed or duplicated event can never
   inflate a count. Retry counts read the F5-3 `reviewer.retry.*` events.

8. **Costs (per currency).** Usage/cost aggregation reads the provider usage
   record (`src/server/provider/usage.ts`, statuses `reported|missing|
invalid-cost|invalid-currency`). Costs are summed SEPARATELY BY CURRENCY;
   `missing` usage and `invalid-cost`/`invalid-currency` prices are UNKNOWN
   (counted, never zeroed). This is independent of the interval model but is
   part of the same F5-4 projection.

## Rationale

- **Single source of truth / no drift.** The event stream is ALREADY the
  durable audit log written transactionally with every state change. A second
  persisted interval table would duplicate it and could drift from the events
  (the exact "two sources of truth" hazard the baseline's dedup rule guards
  against). Deriving keeps events authoritative.
- **Restart-safe by construction.** Events persist; totals reconcile after
  restart (the F5-4 acceptance requirement) because the derivation reads the
  same durable stream before and after a restart.
- **No schema churn.** Avoids a migration (and its exact-count registry pins)
  for data that is already durably recorded.
- **The partial rule is derivable.** "Last confirmed activity" is the last
  durable event's `occurred_at` — no extra column needed.
- **Consistent with the unknown-handling philosophy.** The pre-F5-1 gap is
  surfaced as unknown/partial rather than fabricated, matching F5-4's
  "missing usage/prices as unknown, never zero-as-fact" contract.

## Consequences

- F5-4 implements a pure projection over the event stream (no new tables for
  intervals); the state→phase/activity mapping is added beside the lifecycle
  and unit-tested (every state classified; ACTIVE/WAIT/TERMINAL/PRE-PHASE).
- The projection is deterministic and fake-clock testable (event `occurred_at`
  drives the durations); the acceptance fixtures (duplicate events, partial
  intervals, missing usage/prices, multiple currencies, filters) exercise the
  derivation directly.
- Cost: derivation reads the event stream per run (bounded by run lifetime);
  project/global views aggregate across runs. If a later scale concern appears,
  a materialized view can be added WITHOUT changing the contract (events remain
  authoritative) — the decision is reversible.
- The pre-F5-1 reconciliation is a documented limitation: pre-F5-1 activity is
  unknown/partial, never a fabricated duration. F6 owns crash reconciliation;
  F5-4 shows only the evidence actually available.

## Alternatives considered

- **Persist interval rows (a new table + migration).** Rejected: duplicates the
  event stream (drift risk), adds a migration + registry pins for data already
  durable, and is not restart-safer than deriving from the persisted events.
- **Count from invocation/schedule TABLE rows.** Rejected: the baseline's
  dedup rule explicitly forbids row counts (duplicates/replays inflate them);
  event_id dedup is authoritative.
- **Fabricate pre-F5-1 intervals from `created_at`/state.** Rejected: it would
  present invented durations as fact — the exact "zero/unknown as fact" failure
  F5-4 exists to prevent.
