> **DONE — archived 2026-12-18.** F5 was delivered and merged via PR #19 (`725c6f1`);
> every slice and the final full-head independent verdict are REVIEW_PASSED. Completed
> task record — kept in the `done/` folder per the development-log policy.

# F5-4 — Metrics and flow issues (task record)

Status: IN PROGRESS — slices 1–8 COMPLETE (slices 4–7 REVIEWER-APPROVED at
e721aaf / 2415f23 / 54a66ff / 3924959); slice 8 (metrics dashboard)
rounds 1–5 review (2xP2+1xP3, 1xP2+1xP3, 1xP3, 1xP2, 1xP3) remediated,
fix under Tech Lead re-review. The deliverable is
larger than a single session's budget; this record is the running work order.
The decomposition below is the plan; each slice is atomic and lands WITH its
tests (the per-module 90% coverage gate blocks committing an untested module).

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

1. **ADR — interval-model persistence + derivation. DONE** —
   [ADR 0009](../../decisions/0009-f5-4-metrics-interval-model.md): DERIVE the
   phase intervals from the run's durable event stream (`run.created` +
   `run.transitioned`), no separate interval table; the state→phase/activity
   mapping beside the lifecycle; elapsed/active/partial rules; outage-backoff
   exclusion via the retry schedule; the pre-F5-1 gap surfaced as unknown/
   partial (never fabricated); dedup by `event_id`. (Docs; no code.)
2. **Interval / active-time computation. DONE** —
   `src/server/metrics/intervals.ts` (+ `tests/unit/metrics-intervals.test.ts`,
   17 tests): the state→phase/activity mapping (exhaustive over `RunState`),
   `derivePhaseIntervals` (contiguous, nonoverlapping, open final interval) and
   `computeRunTimeMetrics` (elapsed bounded at the terminal transition / an
   interrupted end / now; active time summing ACTIVE phases with overlaps merged
   — never double-counted; waits/queues/blockers excluded; open/interrupted
   intervals PARTIAL, a terminal run NOT partial). Mutation-checked.
3. **Deduplicated event counting. DONE** —
   `src/server/metrics/event-counts.ts` (+ `tests/unit/metrics-event-counts.test.ts`,
   9 tests): `deduplicateByEventId` (first occurrence wins; a replay never
   inflates a count) + `countDeduplicatedEvents` — `reviewCycles` (every
   `review.recorded`), `workerHandoffs` (the `changes_requested` subset handed
   back to the worker), `retries` (`reviewer.retry.scheduled`). The event
   mapping is documented in the module (never a silent guess). Mutation-checked
   (breaking the dedup fails 2 tests). Tests: dedup, replays, multiple sources,
   an interrupted chain, malformed/missing payloads, empty input.
4. **Cost aggregation** (pure module). DONE —
   `src/server/metrics/costs.ts` (+ `tests/unit/metrics-costs.test.ts`,
   21 tests): `aggregateCosts` sums known costs separately BY CURRENCY with
   per-currency known/unknown counts plus global known/unknown totals.
   `total` is an explicit `null` (UNKNOWN/unavailable — never zero-as-fact,
   always JSON-serializable) when a bucket has no known cost or the sum of
   its known costs overflows; a reported zero cost is a numeric 0.
   Availability is ORDER-INDEPENDENT: each currency's known costs are
   collected and summed in a canonical ascending order, so the same cost
   multiset always yields the same total decision. Attribution: a
   COST-side unknown (`invalid-cost`, or `reported` failing cost
   re-validation) with a valid currency attributes to that currency's
   bucket; a currency-side unknown (`missing`/`invalid-currency` status or
   malformed code) is GLOBAL-only even when it retains a valid-looking code
   (the recorded status is the authority). `isKnownCostRecord` re-validates
   cost/currency defensively. Buckets sorted by code (deterministic).
   Tests: multiple currencies, missing usage/prices, invalid cost/currency,
   mixed known/unknown, zero cost known, unknown-only bucket null total,
   overflow unavailability, status-authoritative global-only attribution,
   empty input, defensive bad values.
5. **Metrics projection** (task/project/global views). DONE —
   `src/server/metrics/projection.ts` (+ `tests/unit/metrics-projection.test.ts`,
   26 tests): `projectMetrics` assembles the slices 2–4 primitives into
   task (run), project and cross-project views from the durable run
   inputs, plus the M0-10 contract elements the review requires:
   - time: `derivePhaseIntervals`/`computeRunTimeMetrics` extended with
     interrupted-run evidence (`lastConfirmedActivityAt` caps the open
     non-terminal interval's ACTIVE time at the last confirmed activity and
     marks the run PARTIAL — ADR 0009 rule 5; ELAPSED stays creation-to-now
     for a non-terminal run per rule 3; a terminal run is never truncated)
     and persisted retry-wait windows (`retryWaits`) subtracted from the
     REVIEW phase's active time ONLY (rule 4 — a later phase's time is real
     work, never backoff; open waits exclude review activity up to now);
   - counts: `countDeduplicatedEvents` over `event_id`-deduplicated events;
   - costs: `aggregateCosts` over `invocation_id`-deduplicated usage;
   - tokens (M0-10): per-field prompt/completion/total known/unknown
     counts over distinct invocations; missing/negative/non-finite values
     are UNKNOWN (null), a reported zero is numeric 0;
   - ownership: a durable `event_id`/`invocation_id` under TWO runs is
     conflicting ownership — REJECTED (throws, deterministic message)
     instead of emitting views that cannot reconcile; same-run duplicates
     are replays (first wins); TWO input rows with the same durable runId
     are also REJECTED (one input per run — no doubled tasks/evidence, no
     run under two projects);
   - reconciliation policy: scope currency/token totals compose
     HIERARCHICALLY from the displayed child totals in canonical ascending
     order (no hidden raw re-summation at parent levels), so the hierarchy
     reconciles exactly with the displayed numbers even when a contribution
     rounds away; overflow/unavailability is sticky upward; counts sum
     exactly. Re-derivation is pure — after a restart the same durable rows
     yield deep-equal projections. Tasks sorted by runId, projects by
     projectId. Tests: task assembly, terminal-vs-open partial, same-run
     replays (events/invocations/tokens), cross-run ownership rejection
     (both orders, both scopes), token aggregation (zeros, missing,
     negative/NaN, unknown price, overflow, scope reconciliation),
     interruption bounding + partial propagation, retry-wait exclusion
     (closed/open/invalid/junk, reconciliation), non-exact currency
     reconciliation + upward-sticky overflow, deterministic ordering,
     restart stability, empty input, review-only wait exclusion across a
     reviewing->executing transition, duplicate-runId rejection (same and
     different projects, both orders).
6. **Flow-issues view.** DONE —
   `src/server/metrics/flow-issues.ts` (+ `tests/unit/metrics-flow-issues.test.ts`,
   34 tests): `buildFlowIssueView` assembles the report (run, type, opened
   time, status, resolution) from the durable `flow_issue.opened`/`resolved`
   events. EVIDENCE-ONLY: a row exists only if an event exists; missing
   reason/resolution/identity stay null (never fabricated); an orphan
   resolution shows with `openedAt: null`; malformed payloads are ignored
   defensively. TYPE-AGNOSTIC (the D2 application-level vocabulary): the
   three concern categories are covered without special-casing — extended
   loops (`extended_review_cycle`), reviewer outages (`reviewer_outage`),
   and unresolved recovery: with no F6 recovery events in the stream the
   view shows NO recovery rows (nothing fabricated); when F6's recovery
   events land (any type), they surface as rows like any other issue and an
   OPEN one IS an unresolved recovery — the F6 coordination point is the
   type-agnostic event consumption, documented in the module header.
   Replays deduplicate by `event_id` (first wins; a replayed resolution
   never overwrites the first evidence); as-of filtering ignores events
   dated after `now`. IDENTITY: the store's INTEGER `flowIssueId` is
   normalized at the view boundary (safe integers -> decimal strings;
   strings preserved; anything else null). Pairing within a (run, type)
   group: exact `flowIssueId` match closes the open row; a KNOWN-id
   resolution never closes a DIFFERENT known issue (fallback only to an
   identity-less open row when unambiguous — otherwise the resolution is
   an orphan and the open row is preserved); a no-id resolution falls
   back to the earliest unmatched open row. FALLBACK PRECEDENCE: fallback
   candidates must PRECEDE the resolution in durable canonical (occurredAt,
   eventId) sequence — an older resolution never attaches to a
   later-opened issue). Precedence uses the durable event `seq` when BOTH
   events carry it (authoritative chronology — event IDs are UUID
   identities without chronology and never settle a tie); WITHOUT
   sequence evidence only a STRICTLY earlier `occurredAt` qualifies (a
   timestamp tie is refused — the resolution stays an orphan — rather
   than fabricating precedence). Exact-ID pairing is identity evidence
   and is not precedence-bound (same-timestamp exact pairs still pair). ARRIVAL-ORDER
   INDEPENDENCE: events process in canonical (occurredAt, eventId) order
   in TWO passes (opens first, then resolutions), so pairing never
   depends on input order — tied timestamps included. Rows sorted
   deterministically (sortKey/runId/type/issueId). Tests: each issue type
   - resolution,
     orphan resolution, missing-evidence nulls, identity adoption, malformed
     payloads, replays, as-of, reverse-order determinism, comparator
     tie-breaks (both directions of every arm), numeric-id normalization +
     exact pairing, known-id mismatch -> orphan, identity adoption,
     [resolve,open] + tied-timestamp pairing, orphan ordering, fallback
     precedence (older resolution stays orphan, later issue stays open,
     both orders; legitimate earlier-open pairing kept), timestamp ties
     (no-seq refusal; seq-authoritative later-seq refusal; seq-enabled
     same-millisecond adoption in both fallback branches), malformed
     resolved payloads, unrelated events, empty input.
7. **Filters + routes.** DONE —
   `src/server/metrics/filters.ts` + `src/server/metrics/adapter.ts` +
   `src/server/routes/metrics.ts` (+ `tests/unit/metrics-filters.test.ts`
   29 tests, `tests/unit/metrics-adapter.test.ts` 9 tests,
   `tests/integration/metrics-api.test.ts` 18 tests; projection.ts gained
   ADDITIVE optional evidence fields `ProjectedInvocation.model` /
   `ProjectedRunInput.outcome` — the projection itself never reads them):
   - filters (pure): `parseMetricsFilters`/`parseFlowIssueFilters` with a
     STRICT query contract (unknown params, array values, empty values,
     unparseable date bounds -> typed 400 `MetricsFilterError`, the F0
     error contract maps it); `applyMetricsFilters` (project exact,
     creation-time closed window, outcome exact — evidence-only, a run
     without outcome evidence never matches; model narrows INVOCATIONS,
     never drops runs — time/events are not invocation evidence);
     `filterFlowIssueRows` (project via the run->project map, time over
     the opening-or-resolution evidence — evidence-only).
   - adapter (durable reader): `readMetricsInputs` (runs + transitioned
     events -> StateTransition[] + per-run events + invocations with
     their durable route model; usage honestly `missing` — usage is
     validated at call time (F3) but not persisted per invocation, so
     costs/tokens show UNKNOWN, never zero-as-fact; terminal state ->
     outcome evidence), `readFlowIssueEvents` (WITH the durable seq;
     run_id column else numeric payload.runId else skipped),
     `readRunProjectMap`. Malformed evidence (bad JSON, non-object,
     unknown states, NULL run_id) is skipped, never guessed; FK ON makes
     orphan-run guards unnecessary (documented).
   - routes: GET /api/v1/metrics/projection + GET
     /api/v1/metrics/flow-issues — session guard on every route;
     READ-ONLY surface (no mutations -> no CSRF/idempotency machinery;
     a future mutating metrics route must add both, F0 contract);
     projection re-derived per request (nothing cached); registered in
     index.ts behind the auth db.
   - Round-1 review remediation (request f0b3d149, 3xP2 + 1xP3):
     - P2-2 usage persistence (round-2 extended): the validated verdict
       is persisted on EVERY observed-response refusal path — invalid
       reviewer content, invalid evidence, settings-drift refusal, a
       lapsed claim and a stale-run late response all keep the consumed
       usage via `persistObservedUsage` (INSERT OR IGNORE, state-free;
       failure/cancellation/uncertainty rules unchanged). A real
       fake-provider dispatch with invalid content + valid usage
       (reported-cost mode) proves the recorded verdict flows through to
       known currency/token totals counted exactly once via the API.
       Round-3 P2: the stale_candidate refusal branch (a replacement
       proposal made the candidate stale during the call) also persists
       the observed verdict — the review-dispatch stale-candidate test
       now asserts the recorded usage row. Migration v27 `invocation_usage`
       (invocation_id PK, status recorded|missing|invalid, validated
       token/price fields, recorded_at); `completeReviewerInvocation`
       persists the role call's VALIDATED usage verdict atomically with
       the completion (dispatch.ts success path captures
       `call.usage`/`call.usageStatus`); the adapter maps rows to the
       slice-4 vocabulary (recorded->reported, invalid->invalid-cost,
       missing/NO ROW->missing — legacy invocations stay unknown, never
       zero-as-fact). Known currency/token totals now flow through the
       API; survive a database reopen (tested); invalid evidence is
       stored AS the invalid verdict (fields null).
     - P2-1 retry waits (round-2 corrected): the adapter derives bounded
       `retryWaits` from the durable `reviewer_retry_schedule` lifecycle.
       The DISPATCH boundary is the durable `reviewer.retry.dispatched`
       event keyed by schedule ID (round-2 P2: `updated_at` is mutable —
       the invocation-link write moves it — and a settle boundary would
       swallow the retry's ACTIVE execution time): dispatched schedules
       are bounded at the dispatch event; pending schedules are OPEN
       windows (exclude review active time up to now); schedules ended
       before dispatch (cancelled/expired/settled with no dispatch event)
       bound at `settled_at`. ADR 0009 rule 4 (review phase only). No
       durable interruption evidence exists, so open runs keep the
       partial/unknown treatment (documented; F6 recovery events will
       carry interruption evidence when they land).
     - P2-3 snapshot coherence: all evidence reads (runs, events,
       invocations, usage, schedules) run inside ONE `withReadTransaction`
       (new deferred-BEGIN/COMMIT helper, depth-tracked, joins an outer
       write transaction); the flow-issue route reads events + the
       run->project map in one snapshot (`readFlowIssueSnapshot`).
       Two-connection file-backed regression included.
     - P3 model-filter test strengthened: exact contributor narrowing
       (known/unknown counts + per-currency totals per model), a
       nonexistent model yields no contributors while run/time/event
       metrics stay intact.
   - Tests: auth boundaries (401 no/invalid cookie, 200 with session,
     GET without CSRF token, POST 404), each filter through the API,
     reconciliation THROUGH the API (project = sum of tasks, global = sum
     of projects, costs unknown-count reconcile), strict-query 400s,
     flow-issue rows + filters, injected-clock route contract, adapter
     mapping + malformed-evidence refusal, filter evidence-only rules,
     usage persistence + reopen + invalid/missing verdicts, retry-wait
     derivation (pending/dispatched/cancelled) + exact active values +
     reconciliation through the API, snapshot coherence, migration v27
     count assertions updated across the four migration suites.
8. **UI — metrics dashboard.** DONE —
   `src/client/metrics-api.ts` + `src/client/MetricsDashboard.tsx` (+
   SignedInShell view switch Board|Metrics; `tests/unit/metrics-dashboard.test.tsx`
   14 tests, `tests/unit/metrics-api.test.ts` 3 tests, client-app view-switch
   test, `tests/e2e/metrics.spec.ts` Playwright flow):
   - M0-10 rendering contract: null cost/token totals render UNKNOWN
     (never zero-as-fact) with known/unknown counts; PARTIAL durations
     carry the badge (task + scope partialRunCount); missing text
     evidence (resolution/reason/opened) renders UNKNOWN; explicit
     loading/error/empty states (never a blank that reads as zero);
     non-finite durations render UNKNOWN.
   - The dashboard reads the slice-7 API (two session-guarded GETs on
     mount; read-only). The flow-issues section shows the slice-6 view
     rows (run, type, opened, status, resolution) from the durable
     events.
   - E2E (extends the F5-7 harness: same webServer/DB provisioning and
     signIn helper): the spec seeds a minimal durable fixture through
     the live e2e database (the same second-connection write pattern
     global-setup.ts uses) — one OPEN run with a completed invocation
     WITHOUT usage evidence (costs/tokens must render UNKNOWN) plus one
     RESOLVED and one OPEN flow-issue event — then signs in through the
     real UI, switches to the Metrics view and asserts PARTIAL/UNKNOWN
     identification + the issue rows. Selectors are exact
     (`data-runid` attribute match — hasText substring matching would
     collide across parallel workers sharing the database).
   - Full e2e suite green (42/42 across chromium/firefox/webkit).
   - Round-3 review remediation (request b84fb8c1, 1xP3 — clearing an
     empty filtered result could display the empty-workspace message
     while the replacement request was pending): FIXED — `loading` is
     set SYNCHRONOUSLY with every query change (applyQuery handler), so
     the previous response and its empty-state labels never render
     against a different, still-pending query; the loading state keeps
     the filter form available (round-2 invariant). Regression exactly
     as the reviewer verified: deferred third response — start on a
     nonempty unfiltered result, apply an empty-filtered response,
     Clear, assert metrics-empty NEVER appears while pending (loading
     shows), resolve, assert the run row returns. The rejected-filter
     e2e case now also asserts the seeded run's row after Clear.

Integration note (plan line 32): F5-3 and F5-4 were designed independently but
integration MUST use the final shared event/state contract — slice 5/6 consume
the F5-2/F5-3 events as they stand at the F5-3 approved head (`ef16c8b`).

## Resume point

Slices 1–4 are COMPLETE: ADR 0009 (the interval-model decision), the
interval/active-time model (`src/server/metrics/intervals.ts`), the
deduplicated event counter (`src/server/metrics/event-counts.ts`) and the
per-currency cost aggregation (`src/server/metrics/costs.ts`) — each an
atomic, tested commit with the battery green. Slice 4 is
REVIEWER-APPROVED: REVIEW_PASSED at e721aaf (round 4, request
3d0f2033, 0 findings; rounds 1–3 findings 2xP2+1xP3 then 1xP2 then 1xP2
all remediated and re-reviewed). Slice 5 (the metrics projection,
`src/server/metrics/projection.ts`) is implemented with its tests and the
battery green. Slice 5 is REVIEWER-APPROVED: REVIEW_PASSED at 2415f23
(round 3, request bbd1ec7e, 0 findings; round-1 4xP2 — cross-run replay
ownership, currency reconciliation precision, interruption/retry-wait
evidence, token metrics — and round-2 2xP2+1xP3 — interrupted elapsed
semantics, review-only wait exclusion, duplicate runId inputs — all
remediated and re-reviewed). Slice 6 (the flow-issues view,
`src/server/metrics/flow-issues.ts`) is implemented with its tests and the
battery green. Slice 6 is REVIEWER-APPROVED: REVIEW_PASSED at 54a66ff
(round 4, request 171ffa21, 0 findings; round-1 3xP2 — numeric issue
identity dropped, known-id mismatch closing the wrong issue,
arrival-order-dependent pairing — round-2 1xP2 — fallback attaching an
older resolution to a later-opened issue — and round-3 1xP2 — UUID
eventId tie-break fabricating precedence on same-millisecond ties — all
remediated and re-reviewed; fallback precedence uses the durable event
`seq` when evidenced and refuses timestamp ties without sequence
evidence). Slice 7 (filters + routes — `src/server/metrics/filters.ts`,
`src/server/metrics/adapter.ts`, `src/server/routes/metrics.ts`: the
strict-query filters, the durable-state adapter and the read-only
session-guarded GET /api/v1/metrics/projection +
/api/v1/metrics/flow-issues) is implemented with its tests and the
battery green; its commit is under Tech Lead review (reviewer t20). The
next concrete step after the slice-7 verdict is slice 8: the UI metrics
dashboard (PARTIAL/UNKNOWN identification; Playwright metrics flow).
Work continues on the F5-3 approved
head's branch
(`feat/f5-0-baseline-contracts`, PR #19) per the operator directive (F5
subtasks continue on the SAME branch/MR; no intermediate merge before the
F5-7 integration stage).

Budget note: F5-4 is a multi-session-scale milestone. The operator authorized
continuing in-session; slices land incrementally as atomic, tested commits (the
coverage gate blocks an untested module), so progress is always committable and
the record above is the running work order for any resumption.
