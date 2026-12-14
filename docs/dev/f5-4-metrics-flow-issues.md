# F5-4 — Metrics and flow issues (task record)

Status: SCOPED / PLANNED — not started. Checkpointed before implementation
because the deliverable is larger than the remaining session budget of the
F5 developer session that scoped it (the session has been context-compacted
repeatedly). This record is the resume point: the decomposition below is the
work order; each slice is atomic and lands WITH its tests (the per-module 90%
coverage gate blocks committing an untested module).

## Scope (plan F5-4 + spec M0-10)

Derive task, project and global (cross-project) views from durable
state/events and distinct invocations, plus a flow-issues report.

- Elapsed time spans attempt/run creation to terminal time or now.
- Active time sums NONOVERLAPPING persisted planning/execution/review/apply
  intervals, excluding user waits, queues and outage backoff. An interrupted
  interval without an end uses last confirmed activity and is marked PARTIAL
  (never presented as complete).
- Count deduplicated cycles, handoffs and retries (from deduplicated events by
  `event_id`, NOT from invocation-table row counts).
- Show missing usage and prices as UNKNOWN; validate costs and sum separately
  BY CURRENCY, including known/unknown counts.
- Add project, time, model and outcome filters and a flow-issues view with run,
  type, opened time, status and resolution (extended loops, reviewer outages,
  unresolved recovery).
- Acceptance: deterministic fixtures with duplicate events/invocations, open
  and interrupted intervals, missing tokens/prices, multiple currencies and
  filters; totals reconcile at all levels and after restart. The UI identifies
  partial and unknown values rather than presenting zero as fact. Coordinate
  recovery-issue events with F6 and show only evidence actually available.

## Infrastructure inventory (from the F5-0 baseline, sections 6/7)

- Durable events already emitted by F5-1..F5-3 (baseline gap G6 closed):
  `review.recorded`, `review.invocation.dispatched`,
  `review.invocation.completed`, `review.invocation.failed`,
  `review.invocation.cancelled`, `review.cycle.cap_reached`,
  `flow_issue.opened`, `flow_issue.resolved`, `retention.deletion_started`,
  `retention.deletion_completed`, `progress_log.updated`.
- Interval model (F5-0 FIXED the boundaries; F5-4 OWNS the computation): a
  phase interval is `{phase: planning|execution|review|apply, started_at,
ended_at|null, interrupted: bool}` persisted with its run.
- Usage recording: `src/server/provider/usage.ts` records usage with status
  (`reported|missing|invalid-cost|invalid-currency`); the fake provider
  supports these usage modes (loopback-only).
- Baseline gap G8 (this deliverable closes it): no metrics/flow-issues
  projections; usage `missing | invalid` not yet surfaced as unknown.
- Fixtures owned by F5-4 (baseline section 7): metrics projection fixtures
  (duplicate events, partial intervals, missing usage/prices, multiple
  currencies); sanitized proposal/check fixtures shared with F5-1.

## Material design decision (needs an ADR before implementation)

How the phase-interval model is PERSISTED and DERIVED is not yet settled:
the baseline fixes the interval SHAPE and boundary rules but not the storage
mechanism. Options: (a) a new migration persisting interval rows per run;
(b) deriving intervals from the existing run-state transition events
(`started_at`/`ended_at` from transition timestamps, `interrupted` from the
terminal/interruption evidence). This is a material design choice — record an
ADR (next free number after 0008) distinguishing accepted requirements from
assumptions BEFORE writing the projection. Confirm whether F5-1..F5-3 already
emit the interval evidence (last confirmed activity) the partial-interval rule
needs, or whether the events must be extended (baseline: "needs new event types

- interval model").

## Decomposition — atomic, independently verifiable slices

Each slice lands WITH its tests and meets the 90% line/branch floors; the
battery (lint/format/typecheck/test:coverage/build/e2e) is green at every
committed head.

1. **ADR — interval-model persistence + derivation.** Record the design
   decision (persisted rows vs derived-from-events), the partial-interval rule
   (last confirmed activity), and the dedup key. (Docs; no code.)
2. **Interval / active-time computation** (pure module). Given persisted
   phase intervals, compute elapsed time (creation → terminal/now) and active
   time (nonoverlapping sum, excluding waits/queues/outage backoff) and mark
   interrupted-without-end intervals PARTIAL. Tests: duplicate/overlapping
   intervals, an interrupted interval without an end, missing ends, zero-length
   and inverted windows, exclusion of user-wait/queue/backoff time.
3. **Deduplicated event counting** (pure module). Count cycles, handoffs and
   retries from deduplicated events (`event_id`). Tests: duplicate events,
   events from multiple sources, an interrupted chain.
4. **Cost aggregation** (pure module). Sum separately BY CURRENCY with
   known/unknown counts; `missing` usage and `invalid-cost`/`invalid-currency`
   prices surface as UNKNOWN (never zero-as-fact). Tests: multiple currencies,
   missing tokens/prices, invalid currency, known/unknown mixing.
5. **Metrics projection** (task/project/global views). Assemble slices 2–4
   into task, project and cross-project projections from durable state/events.
   Tests: totals reconcile at all levels and after restart; deterministic
   fixtures (duplicate events/invocations, partial intervals).
6. **Flow-issues view.** Run, type, opened time, status, resolution for
   extended loops, reviewer outages and unresolved recovery (consume
   `flow_issue.opened`/`resolved`; coordinate recovery events with F6; show
   only evidence actually available). Tests: each issue type + resolution.
7. **Filters + routes.** Project/time/model/outcome filters over the
   projections; API routes (session guard, CSRF, idempotency where mutating;
   read-only GETs otherwise). Tests: auth/CSRF boundaries, each filter,
   reconciliation through the API.
8. **UI — metrics dashboard.** Identify PARTIAL and UNKNOWN values rather than
   presenting zero as fact. Tests: Playwright metrics flow (extend the F5-7
   e2e harness; F5-4 owns its dashboard assertions).

Integration note (plan line 32): F5-3 and F5-4 were designed independently but
integration MUST use the final shared event/state contract — slice 5/6 consume
the F5-2/F5-3 events as they stand at the F5-3 approved head (`ef16c8b`).

## Resume point

Next concrete step: slice 1 (the interval-model ADR), then slice 2 (the
interval/active-time computation) with its fixture-driven tests. Start from the
F5-3 approved head (`ef16c8b`, PR #19) on the SAME branch per the operator
directive (F5 subtasks continue on the same branch/MR; no intermediate merge
before the F5-7 integration stage).

Budget note: this record was written instead of beginning slice 1 in-session
because a metrics-projection milestone cannot land its first atomic, tested
slice within the remaining context of the session that scoped it — beginning it
would leave uncommitted, coverage-gate-blocked work. The decomposition above is
the handoff.
