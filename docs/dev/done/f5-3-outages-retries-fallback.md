> **DONE — archived 2026-12-18.** F5 was delivered and merged via PR #19 (`725c6f1`);
> every slice and the final full-head independent verdict are REVIEW_PASSED. Completed
> task record — kept in the `done/` folder per the development-log policy.

# F5-3 — Reviewer outages, retries and fallback

Status: **scopped + design settled; implementation in progress** (PR #19,
branch `feat/f5-0-baseline-contracts`). Prerequisites met: F5-1
(reviewer-approved at `effcec2`) and F5-2 (reviewer-approved at `3b95845`).

Authoritative sources: [f5-development-plan.md](../../first-deliverable-pack/f5-development-plan.md)
(section "F5-3 — Outages, retries and fallback"), [ADR 0008](../../decisions/0008-review-cycle-and-outage-configuration.md)
(reviewer-outage configuration semantics — accepted), the technical
specification's reviewer-outage section, and the [F5-0 baseline
inventory](f5-0-baseline-inventory.md) (gap G7, section 7 fixtures, the
deferred storage decision).

## Scope

When a service-owned reviewer invocation FAILS with a retryable provider
outage (connection failure, timeout, 5xx, incomplete transmission — NOT a
reviewer finding, NOT a malformed-response/capability/stale/cancelled
failure), F5-3:

1. **Persists retry timing + attempt identity + an actionable pause reason**
   so scheduling survives restart and is fake-clock testable.
2. **Applies the agreed retry window** — retries at 5, 15 and 30 seconds
   after the first failure (ADR 0008 shipped defaults; the window and each
   delay are CONFIGURABLE) — then a **fallback attempt at 60 seconds**.
3. **Falls back ONLY to the configured eligible reviewer** — the ordered
   permitted reviewer alternatives already modeled in provider settings
   (`reviewerAlternatives`). The service NEVER silently switches
   destination: each candidate route is RE-CHECKED against policy (role
   route, local/cloud classification, operator confirmation, local-only
   policy where requested) at dispatch.
4. **Leaves an ACTIONABLE PAUSE with the reason** when the fallback is
   impermissible or exhausted — never a silent continue.
5. **Keeps outage backoff separate from active time** (F5-4 metrics consume
   this; the schedule persists the interval boundaries).
6. **Cancellation stops future retries and prevents a late response from
   advancing state**; at most ONE active invocation per role (F5-1 already
   enforces the single-active index); policy + proposal identity are
   rechecked at dispatch AND completion.
7. **Handles restart + ambiguous provider outcomes under the replay-safe
   rules** (spec §"restart"): a persisted retry schedule resumes after
   restart; an uncertain in-flight effect pauses with its evidence rather
   than being replayed blindly (F5-1's `provider_settlement_uncertain` /
   `response_incomplete` durable-uncertainty path is preserved).
8. **Reports provider failure separately from reviewer findings and from an
   unverified claim** (F5-1 response contract) — the retry/fallback path
   never conflates an outage with a review outcome.
9. **Introduces NO local runtime or usage quota** (spec + ADR 0008): local
   role invocations keep no default runtime/token/cost quota; review-cycle
   limits, connection failures, payload bounds and explicit cancellation
   remain the enforceable bounds.

Out of scope (later deliverables): F5-4 metrics projections that CONSUME
the outage intervals (F5-3 only persists them); F5-5 retention of the
retry records; F6 crash reconciliation beyond the replay-safe pause.

## Design decisions

### D1 — Retry/fallback settings: a typed config with ADR 0008 shipped defaults (provider-settings API surface is a documented follow-up)

ADR 0008 deferred "service-wide provider settings vs per-project override"
to F5-3. **Decision: service-wide** — the retry window is one global
configuration concern, and the fallback DESTINATIONS (`reviewerAlternatives`,
`roleOverrides`, `models`, `endpoint`) already live in the single revisioned
provider settings document, so a per-project override would create a second
source of truth for eligibility with no spec requirement.

**Implementation refinement (slice 1):** the retry/fallback timing is a
typed, validated config structure with the ADR 0008 shipped defaults
(retry delays `[5, 15, 30]` seconds, fallback delay `60` seconds — recorded
as spec-proposed), defined in the retry-scheduling module and INJECTED into
the scheduler (defaulting to the shipped values). The operator-editable
provider-settings API surface (a `retryConfig` field on the settings
document) is a **documented follow-up within ADR 0008's semantics**: the
config structure + defaults + eligibility rules are settled here, and
wiring the settings API surface later does NOT change them. This keeps
F5-3's first slices off the reviewed F3 settings surface while satisfying
"configurable" (a named, validated, injectable config — not magic numbers).

**Resolution (F5 remediation slice 3 — review finding 3, P2):** the
documented follow-up is IMPLEMENTED — the operator-editable `retryConfig`
field now rides the versioned provider settings document:

- **Storage** (migration v33): `provider_settings.retry_config_json`
  (NULL = not configured). Service-wide, on the single revisioned settings
  document, exactly as D1 decided — no second source of truth for
  eligibility; the shipped defaults are NEVER materialized into the row.
- **Validation** (every write path): the route's JSON-schema body check +
  the zod `retryConfig` schema (mirroring `normalizeOutageConfig` — a
  non-empty list of non-negative finite seconds + a non-negative finite
  fallback delay) + the normalize re-check inside `saveProviderSettings`
  (typed 400 for direct callers). The timing is part of the idempotency-
  bound intent (a same-key save with different timing conflicts, never
  silently replays). A malformed value can only enter OUTSIDE the validated
  write paths (external tampering).
- **Resolution at use** (the chain entry): `scheduleNextOutageAttempt` —
  the function the review route's stage-2 completer AND the scheduler's
  `settleAndChain` call in production with NO injected config — resolves
  the effective timing from the CURRENT stored settings on EVERY decision
  (injection > stored > defaults). A settings save therefore applies to the
  next decision with no restart; the restart-processing path (the lifecycle
  scheduler after a file-database close/reopen) reads the same document. A
  malformed STORED config fails CLOSED as the actionable pause (the
  `reviewer_outage` flow issue + the paused run naming the invalid timing)
  — never a silent fallback to the defaults, never a wedged chain.
- **Defaults preserved**: an absent `retryConfig` (the NULL-column state,
  including rows predating v33) resolves to the shipped ADR 0008 defaults
  `[5, 15, 30]`s + `60`s — the pre-wiring behavior is unchanged.
- **Supported precision + bounds (round-1 finding 2)**: the supported
  precision is WHOLE seconds and every value must satisfy
  `value * 1000` a safe integer (`normalizeOutageConfig` + the zod schema +
  the route's RAW-body pre-gate); the chain entry additionally guards the
  computed ABSOLUTE deadline (window start + offset must remain a safe
  integer epoch-ms) and fails CLOSED as the actionable pause — an
  unschedulable deadline is never persisted.
- **Decode-safe read (round-1 finding 3)**: `retry_config_json` is
  decoded/validated at READ — a syntactically invalid stored value (only
  reachable by external tampering) surfaces as the explicit
  `retryConfigDecodeError` marker instead of throwing from the load, and
  BOTH chain consumers fail closed with the actionable pause: the initial
  outage chain and the due-row restart preflight. A recoverable settings
  update (a valid PUT over the tampered column) restores the chain.
- **Revision-drift rule preserved (round-1 reviewer note)**: the existing
  rule for already-queued retries is UNCHANGED — a retry row records the
  settings revision at its claim, and the due-row preflight rechecks it; a
  settings SAVE during an outage therefore DRIFTS the revision and PAUSES
  the pending chain actionably (the operator's save takes effect on the
  next episode, never mid-retry). A settings save can pause a pending
  chain under that rule — by design.
- **Operational configuration** (operator surface): documented in
  [running.md](../../running.md#configure-litellm) (the settings API `retryConfig`
  field + the restart semantics); production-entry regressions cover
  CHANGED settings (the stored timing drives initial scheduling, the
  fallback timing and the restart-processing chain — `retry-dispatch.test.ts`
  + `retry-scheduler.test.ts`, finding-3 describes) and INVALID settings
  (typed 400, stored document unchanged — `provider-settings-routes.test.ts`).

### D2 — Persisted retry schedule + a `processDueRetries(app, now, deps)` scheduler core

Retries are persisted (ADR 0008: "attempt identity, next-attempt time …
survive restart and are testable with a fake clock"). A new migration adds a
`reviewer_retry_schedule` table:

- `id`, `run_id`, `proposal_id`, `proposal_digest`, `plan_revision_id`,
  `role`, `failed_invocation_id` (the F5-1 invocation that failed),
  `attempt_number` (1-based: 1→retry@+5s, 2→retry@+15s, 3→retry@+30s,
  then fallback), `phase` (`retry` | `fallback`), `route_alias`/`route_model`
  (the destination for THIS scheduled attempt — same route for a retry, the
  next eligible alternative for a fallback), `next_attempt_at` (epoch ms),
  `status` (`scheduled` | `dispatched` | `settled` | `cancelled` | `expired`),
  `created_at`, `updated_at`, `settled_at`.
- A partial unique index enforces ONE pending schedule per (run, role) —
  the single-active-invocation invariant extended to the schedule.

`processDueRetries(app, now, deps)` is the scheduler core: it selects
`scheduled` rows with `next_attempt_at <= now`, rechecks policy + proposal
identity at dispatch (D3), claims a NEW F5-1 reviewer invocation for the
scheduled route, dispatches the reviewer, and settles the schedule row
(`settled`/`expired`/`cancelled`) atomically with the outcome. The
PRODUCTION scheduler ticks `processDueRetries` on an interval and once at
startup (restart resumes the persisted schedule); TESTS drive it with an
advancable fake clock (advance time → call `processDueRetries`), never real
timers. This keeps scheduling deterministic and restart-safe.

### D3 — Retryable-vs-terminal failure classification + policy recheck at dispatch

F5-1 already classifies invocation failures by `failure_code`. F5-3 retries
ONLY the retryable INFRASTRUCTURE outages: `provider_error` (connection /
timeout / 5xx), `transmission`-class codes, and `probe_error` — NOT
`stale`, `stale_candidate`, `capability_denied`, `cancelled_during_call`,
`provider_settlement_uncertain` (durable uncertainty pauses, never blind
replay), or a gate rejection. A non-retryable failure leaves the run in its
existing F5-1/F5-2 state (no retry scheduled). At each scheduled dispatch
AND at completion, the route is rechecked against policy (role route
permitted, classification, operator confirmation, local-only where
requested) and the proposal identity (run/proposal/digest/plan revision) —
a route that became impermissible or a proposal that moved on converts the
scheduled attempt into the ACTIONABLE PAUSE (D4), never a silent switch.

**Round-1 refinement (request `4243d52a`, P2-5):** F5-1 recorded
`provider_error` for EVERY fully observed response failure — transient 5xx
and permanent 401/403/other-4xx/invalid-envelope alike — so the scheduler
could consume the retry budget and fall back on a PERMANENT rejection. The
retryable set is now narrowed to the transient infrastructure outages only:
fully observed 408/429/5xx are recorded as the retryable `provider_transient`
(the client marks them via an observed-response disposition); permanent
observed rejections (401/403 auth, other 4xx, invalid JSON/envelope) stay the
NON-retryable `provider_error`; a probe REACHABILITY failure (connection
refused / timeout — the connection/timeout outage this section retries) is the
retryable `probe_error`. Durable uncertainty for incomplete responses
(`provider_settlement_uncertain`) is unchanged (pause with evidence, never a
blind replay). The retryable set is exactly
`provider_transient` / `transmission`-class / `probe_error`.

### D4 — Ordered fallback + actionable pause

After the retry window is exhausted (attempts 1–3 failed), a FALLBACK
schedule (`phase='fallback'`) targets the NEXT configured eligible reviewer
alternative in `reviewerAlternatives` order. **Anchor (resolved against
ADR 0008 in the slice-3 review, finding F4):** the retry window — and the
fallback deadline — is measured from the episode's FIRST failure (the
persisted `window_start_at`, migration v21): retries are due at
`window_start + 5/15/30s` and the fallback at `window_start + 60s` —
ABSOLUTE deadlines, so attempt duration never stretches the window and a
late attempt keeps its absolute deadline (this record's earlier
"last_failure + 60s" wording is superseded by the accepted ADR's single
window). Each fallback candidate is policy-rechecked (D3), and the fallback
target is always DISTINCT from the failed route (a settings list repeating
the primary among its alternatives never re-dispatches the failed primary —
finding F2). If NO eligible alternative remains, or the fallback itself is
impermissible (the endpoint does not offer it, or it fails its own
capability gate) or exhausts the route with a permanent provider rejection,
the run pauses with an ACTIONABLE reason carrying the target-specific detail
(the existing `reviewing -> paused` fail-closed edge + a `reviewer_outage`
flow issue reusing the F5-2 `flow_issues` table, type `reviewer_outage`) —
the pause carries the attempt history + the reason, never a silent continue,
a silent destination switch, or a silent outage end (finding F1).

### D5 — Cancellation + late responses

User cancellation (the existing `POST /runs/:id/cancel` boundary, F5-0
inventory line 56 "F5-3 cancellation boundary") marks pending schedule rows
`cancelled` and cancels any `dispatched` invocation (F5-1
`cancelReviewerInvocation`). A late response from a cancelled/lapsed
invocation CANNOT advance state (F5-1's stale/cancelled gates already refuse
terminal-invocation writes; F5-3 preserves this and ensures a cancelled
schedule never dispatches). One active invocation per role is preserved
through the schedule (the partial unique index + F5-1's single-active
index).

### D6 — No silent quota; provider failure ≠ findings

The retry/fallback path introduces NO runtime/token/cost quota (spec +
ADR 0008). Provider failure is recorded as an invocation FAILURE
(`failure_code`), never as a reviewer finding or an unverified claim (F5-1
response contract); the retry/fallback machinery only ever reacts to
infrastructure outages.

## Acceptance mapping (plan F5-3 acceptance tests)

| Acceptance test                                  | Coverage                                                                                                                                      |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| fake-clock scheduling and exhaustion             | `processDueRetries` driven by an advancable fake clock: retries fire at +5/+15/+30s, exhaustion after attempt 3 → fallback scheduled          |
| permitted and forbidden fallback                 | fallback to an eligible alternative dispatches; an impermissible alternative (policy recheck) is refused → actionable pause, no silent switch |
| local-only denial                                | a local-only task policy denies a cloud alternative → the fallback is impermissible → actionable pause                                        |
| cancellation at each boundary                    | cancel before a retry fires (schedule cancelled, never dispatches); cancel mid-dispatch (invocation cancelled, late response refused)         |
| late responses                                   | a late/late-settling response from a cancelled or superseded invocation cannot advance state (F5-1 gates preserved)                           |
| restart                                          | a persisted `scheduled` row survives a restart; the startup tick resumes it (fake-clock)                                                      |
| configurable retry timing (finding 3 remediation) | the operator `retryConfig` on the settings document drives initial scheduling, the fallback timing and the restart-processing chain (changed settings — production-entry regressions); invalid settings are refused with the typed 400 and leave the stored document unchanged; absent settings keep the shipped ADR 0008 defaults; a malformed stored config (tampering) fails closed as the actionable pause |
| duplicate triggers                               | duplicate retry triggers / concurrent `processDueRetries` do not double-dispatch (single-active index + atomic settle)                        |
| provider failure distinguished from findings     | an outage is an invocation FAILURE (retry/fallback), never a finding or unverified claim; a reviewer `changes_requested` is NOT retried       |
| no local runtime/usage quota silently introduced | no quota field/gate added; review-cycle limits + payload bounds + cancellation remain the only bounds                                         |

## Implementation plan (TDD, red-green)

1. **Migration v19** (`reviewer_retry_schedule` + the partial unique index)
   - the `flow_issues` type vocabulary already open (no new CHECK — F5-2
     left `type` CHECK-free for exactly this).
2. **Provider settings**: add the retry/fallback config (defaults
   `[5,15,30]` + `60`) to the settings schema + a typed reader.
3. **Retry-schedule store** (`src/server/review/retry-schedule.ts`):
   schedule/claim/settle/cancel + `processDueRetries`.
4. **Dispatch integration**: on a retryable `failReviewerInvocation`,
   schedule the retry/fallback; on a non-retryable failure, leave state.
5. **Cancellation integration**: cancel pending schedules + late-response
   refusal.
6. **Restart**: the startup tick resumes the persisted schedule.
7. **Fake-clock fixture** (F5-0 section 7: an advancable clock shared with
   F5-2/F5-4).
8. **Acceptance tests** per the mapping above; gates (typecheck/lint/build/
   format/test/coverage ≥90% per module/e2e).

## Status

- [x] Scope + design decisions settled (this record).
- [x] **Slice 1** (commit `c4d67f6`): migration v19 (`reviewer_retry_schedule` + the one-pending-per-(run,role) partial unique index) + the
      retry-schedule store (schedule/get/list-due/claim/settle/cancel +
      events) + 20 unit tests + the v19 migration pins + the F5-3 event
      types + the `reviewer_outage` flow-issue type + `retryScheduleError`.
      Gates green (test 1533 passed | 1 skipped; coverage 98/98 ≥90%; e2e
      39). The store is fake-clock testable (the caller owns
      `nextAttemptAt`).
- [x] **Slice 2 DONE** (part 1: commit `c26f7e3`; part 2: commit `9805272`,
      remediated in the round-1 review below): - **Part 1 — the retry config** `review/retry-policy.ts`: the typed,
      injectable `ReviewerOutageConfig` (ADR 0008 shipped defaults
      `[5,15,30]`s + `60`s), `normalizeOutageConfig` (fail-closed
      validation), the retryable-outage classification
      (`provider_error`/`transmission`/`probe_error` — never
      stale/capability/cancelled/uncertain/gate codes), and the PURE
      `decideOutageSchedule` decision (retry window → single fallback to
      the next eligible route → exhaustion). 9 unit tests. - **Part 2 — the scheduler core + the chaining hook**
      `review/retry-dispatch.ts` + `tests/integration/retry-dispatch.test.ts`
      (21 tests): `processDueRetries` (select due → claim the schedule
      ATOMICALLY FIRST → recheck the run state + the proposal identity +
      the settings revision → re-dispatch the reviewer through the
      existing F5-1 `dispatchReviewerReview` → settle + chain) and
      `scheduleNextOutageAttempt` (a retryable outage → the persisted
      retry/fallback schedule or the ACTIONABLE PAUSE: a `reviewer_outage`
      flow issue + the run pauses at the plan-approval resume surface; a
      non-retryable failure is a no-op). Fail-closed: a stale schedule
      (run left reviewing / candidate changed / settings removed or
      drifted) settles `expired`; a concurrent-pass claim refusal skips
      (never double-dispatches); a `not-applied` re-dispatch expires
      WITHOUT chaining (the F5-1 barrier + recovery own it — never a blind
      replay). The mid-call-cancellation and concurrent-claim tests use
      the repo's established gatedFetch / vi.mock pass-through patterns.
      Coverage at the part-2 head: lines 99.5%, branches 94.4% — the 4
      remaining uncovered branch paths are defensive fallbacks provably
      unreachable through the validated settings write path (the
      alternatives/index fallback, the run-undefined stateVersion default,
      and the two always-set `failureReason` fallbacks). - **Route-targeted FALLBACK re-dispatch — the focused follow-up**
      (design note carried forward): `dispatchReviewerReview` targets the
      CURRENT resolved reviewer route, so a same-route RETRY re-dispatches
      through it directly; a FALLBACK to an alternative route needs
      route-targeted dispatch (a `targetRoute` extension on the dispatch
      input / `callRole`, or a route-targeted claim+call path). The
      fallback SCHEDULE is persisted durably here; a due FALLBACK is left
      PENDING (never silently mis-dispatched to the current route) until
      that step lands. - Gates at the part-2 head (`9805272`): typecheck/lint/build/format
      PASS; test 1563 passed | 1 skipped; coverage all 100 production
      modules ≥90% (per module); e2e 13 passed (chromium). - **Review round 1** (request `4243d52a`, reviewer Codex `t20`) →
      **REVIEW_FAILED** (1×P1 + 5×P2 + 1×P3). Remediated TDD in this
      commit: - **P1 — the chain BINDS the failed invocation + its policy**: the
      schedule now records the failed invocation's id, proposal
      identity, recorded route, claim-time settings revision and the
      dispatch's local-only constraint (migration **v20** adds the
      `local_only` column). A retry re-dispatch carries the bound
      local-only constraint into the F5-1 gate; a settings-revision
      drift pauses actionably. A local-only call can never silently
      move to a changed/cloud destination, and an old attempt can never
      seed a retry for a new proposal. - **P2-1 — batch robustness**: one schedule's pre-transmission
      typed 409 (the single-active barrier — e.g. a manual review
      invocation active) settles that row `expired` and the BATCH
      CONTINUES (the per-row guard); an unexpected storage error
      propagates (never misreported as a concurrency expiry). - **P2-2 — drift pauses actionably**: a candidate change / settings
      removal / settings-revision drift while the run still owns the
      outage settles the row AND applies the D3 actionable pause (a
      `reviewer_outage` flow issue + the plan-approval resume surface)
      — never a silent outage end, with zero provider sends for the
      stale attempt. - **P2-3 — atomic settle + continuation**: the local settlement,
      the chained schedule or pause and their events commit as ONE
      transaction (an injected write failure rolls the whole unit back
      — no partial outcome, no settled-without-continuation row, no
      partial exhaustion issue/event). - **P2-4 — cancelled rows preserved**: a concurrently CANCELLED
      schedule stays terminal at settlement (no throw, no chaining). - **P2-5 — retryability narrowed** (see the D3 refinement): only
      transient observed failures chain; permanent rejections never
      consume the retry budget. - **P3 — one ordered eligible list**: the fallback availability
      count and the route selection consume the SAME ordered
      eligible-alternative list (the fallback targets the first
      CONFIGURED alternative, never a stale leading alias). - Gates at the round-1 remediation head: typecheck/lint/build/
      format:check PASS; test 1571 passed | 1 skipped; coverage all 101
      production modules ≥90% (per module). The redundant dispatch-conflict
      handler was consolidated into the per-row batch guard (identical
      outcome), keeping retry-dispatch.ts branches ≥90%. - **Review round 2** (request `d1347051`, reviewer Codex `t20`) →
      **REVIEW_FAILED** (1×P1 + 4×P2); the round-1 findings were confirmed
      addressed. Remediated TDD in this commit: - **P1 — the TOCTOU claim-binding gap**: the scheduler's route/
      candidate/settings-revision rechecks happened OUTSIDE the F5-1
      invocation claim, and the dispatch independently re-read + claimed
      the CURRENT candidate/route — a settings save committing between
      the recheck and the claim could slip the retry onto a changed
      destination. Fix: the re-dispatch carries the schedule's EXPECTED
      binding (settings revision + resolved route identity + proposal
      identity) into the F5-1 claim, which validates it against the
      CURRENT settings/route/candidate under the claim's OWN write
      transaction (a typed conflict leaves NO claim behind). Regression:
      a deterministic intervening settings save → the claim refuses, zero
      proposal sends to the changed destination. - **P2-a — drift detected DURING the dispatch**: a settings/policy
      drift refused at the transmission/apply gate (`settings_drifted` /
      `policy_revoked` / `stale_candidate`) now settles AND pauses
      actionably (the run still owns the outage) instead of silently
      expiring the only pending row. Regression: the apply-gate drift
      settles + pauses (a `reviewer_outage` issue + the plan-approval
      resume surface), no further attempt chained. - **P2-b — the batch guard over-translated 409s**: the guard now
      handles ONLY the DISCRIMINATED invocation-claim barrier refusal
      (`ReviewerInvocationBarrierError`, a WorkspaceError-409 subclass)
      as a pre-transmission conflict; every other error (incl. a
      post-response finalization 409 and unexpected settlement errors)
      propagates. The nested conflict-settlement catch propagates a
      non-409 settle error (never masking a stranded row with an expiry). - **P2-c — the stranded `dispatched` row after a rollback**: the
      round-1 P2-3 rollback leaves the claimed row `dispatched` (later
      ticks load only `scheduled`; the active-schedule index blocks a
      replacement) — the earlier "the next pass resumes" comment was
      WRONG (corrected in the test). **RECOVERY CHECKPOINT (recorded; a
      slice-4 prerequisite):** production ticking is NOT yet enabled
      (dispatch integration = slice 3, restart/recovery tick = slice 4),
      so this cannot strand a live review yet; before the production tick
      is enabled, a recovery checkpoint MUST reconcile a stranded
      `dispatched` schedule row to its exact retry invocation and safely
      complete the settle/pause WITHOUT another provider send (covering
      the ambiguous case conservatively under the F5-1 barrier). - **P2-d — the discovery probe retried permanent HTTP**: the probe
      now carries a transient/permanent DISPOSITION for the discovery
      failure — connection/timeout/408/429/5xx are transient (the
      retryable `probe_error`); a permanent discovery HTTP rejection
      (e.g. /v1/models 404/400) is the non-retryable `provider_error`.
      Regression: a /v1/models 404 does NOT chain; a /v1/models 503 does. - Gates at the round-2 remediation head: typecheck/lint/build/
      format:check PASS; test 1575 passed | 1 skipped; coverage all 101
      production modules ≥90% (per module); e2e (chromium) see the review
      request. - **Review round 3** (request `97a8997d`, reviewer Codex `t20`) →
      **REVIEW_FAILED** (1×P2 — a direct consequence of the round-2 P1 /
      P2-b fixes); the reviewer ACCEPTED the round-2 P1 in-transaction
      binding check, the apply-gate drift tests, the discriminated barrier
      handling, the discovery disposition and the documented slice-4
      recovery checkpoint. Remediated TDD in this commit: - **P2 — the expected claim-time binding refusal escaped the batch
      guard**: the round-2 P1 in-claim binding validation raised a PLAIN
      `WorkspaceError` 409, which the round-2 P2-b guard (discriminating
      ONLY `ReviewerInvocationBarrierError`) let escape — stranding the
      schedule row `dispatched`, leaving the run `reviewing` with no
      actionable pause and skipping the remaining due rows. Fix: the
      refusal now raises the DISCRIMINATED `ReviewerRetryBindingError`
      (a WorkspaceError-409 subclass with a `retryBindingRefusal`
      marker); the batch guard handles it by atomically expiring the
      schedule AND pausing the run if it still owns the outage (a
      concurrently CANCELLED row is preserved terminal; unrelated errors
      still propagate). Regressions: a settings save AND a candidate
      change injected immediately before the atomic claim (the TOCTOU
      boundary — there is no natural yield between the preflight and the
      claim, so a pass-through claim mock places the drift there) settle
      the row AND pause, with zero proposal sends, no retry invocation
      and the batch continuing to a second due row. - Gates at the round-3 remediation head: typecheck/lint/build/
      format:check PASS; test 1577 passed | 1 skipped; coverage all 101
      production modules ≥90% (per module); e2e (chromium) see the review
      request. - **Review round 4** (request `101200a7`, reviewer Codex `t20`) →
      **REVIEW_FAILED** (1×P2 — the remainder of the round-3 P2 at the
      dispatch's EARLY gates); the reviewer CONFIRMED the round-3 fix (the
      typed refusal correctly handles settings/candidate drift detected
      inside the claim; both pass-through claim tests verified) and
      accepted the Hermes gate evidence. Remediated TDD in this commit: - **P2 — expected drift could still escape BEFORE the typed claim
      check**: a local-only retry passed the scheduler's preflight on
      local settings; a settings save landing after that read but before
      the dispatch's own settings read made the dispatch's EARLY gates
      throw PLAIN errors (settings removed → `providerNotConfiguredError`
      at dispatch.ts:926; local-only denial → `localOnlyDenialError` at
      dispatch.ts:932) which the discriminating batch guard let escape —
      stranding the row `dispatched`, leaving the run `reviewing` with no
      actionable pause and skipping the remaining due rows (the claim-
      injection regressions could not catch this: they inject drift AFTER
      both early gates). Fix: for an EXPECTED-BINDING retry, both early
      gates now raise the SAME typed `ReviewerRetryBindingError` the
      claim raises, so the batch guard settles the row AND pauses
      actionably (a MANUAL dispatch keeps its existing typed errors;
      unexpected failures still propagate). Regressions: a pass-through
      settings mock places the drift exactly in the preflight → dispatch-
      read window; the local-only case (the reviewer route moves to cloud
      at a new revision) AND the settings-removal case each verify zero
      proposal sends, no retry invocation, an expired schedule, the
      persisted `reviewer_outage` pause, and the batch continuing to a
      second due row. RED verified first (both tests fail at HEAD with
      the plain errors escaping the guard), then GREEN with the fix. - Gates at the round-4 remediation head: typecheck/lint/build/
      format:check PASS; test 1579 passed | 1 skipped (75 files); coverage
      all 101 production modules ≥90% (per module); e2e (chromium) see the
      review request.
- [x] **Slice 3 DONE + REVIEWER-APPROVED** (review request `baa132f1`,
      verdict REVIEW_PASSED at commit `6e487272fafaf09b42d77247f2bb698520bcd81e`,
      zero findings; part 1: commit `dc4b455`; part 2: the dispatch
      integration below; review rounds 2–5 remediated G1/G2, H1/H2/H3,
      I1/I2, J1): - **Part 1 — route-targeted FALLBACK dispatch**: the fallback
      re-dispatch binds the schedule's RECORDED target route through a
      `targetRouteAlias` extension on the dispatch input — the phase-1
      gates recheck the target (still a configured alias; the local-only
      policy applies to the TARGET itself via the new
      `evaluateLocalOnlyModel`/`findModelRoute` settings entry points),
      the F5-1 claim binds it (the expected-binding validation checks the
      TARGET under its own write transaction — a removed/drifted target is
      the DISCRIMINATED `ReviewerRetryBindingError` the batch guard
      settles AND pauses actionably, D4), the probe capability-verifies
      the target's OWN alias (`extraAliases` + `extraAliasGates` — the
      gap-8 rule: a fallback target never inherits the default model's
      results), the transmission/apply revalidations and the role call
      target it too. A same-route RETRY rides the current resolved
      reviewer route (unchanged). The due-FALLBACK 'pending-route-
      targeting' hold from slice 2 is REMOVED (a due fallback now
      re-dispatches on its recorded target). - **Part 2 — dispatch integration**: the review route's apply is the
      new `dispatchReviewerReviewWithOutageChain` wrapper
      (`review/retry-dispatch.ts`): the INITIAL dispatch failure chains
      the persisted retry window. Design decisions recorded here: - The wrapper lives in `retry-dispatch.ts` (it already imports
      `dispatch.ts` — no cycle) and is the review route's ONLY dispatch
      entry; the scheduler's re-dispatch path does NOT use it
      (`settleAndChain` settles the row and chains atomically — double
      chaining is impossible). - The chaining runs INSIDE the idempotent ledger's apply (at most
      once per key): a duplicate request replays the stored result
      WITHOUT re-chaining (regression-tested); a chaining failure
      releases the ledger claim (a visible failure + a retry that
      re-applies — never a silent loss). **[Superseded by the slice-3
      review F3 below: the ledger's apply is now the DISPATCH only and
      the chaining is an idempotent stage-2 completer run AFTER the
      ledger, so a chaining-write failure can never release the key —
      the committed outcome stays associated with it and a same-key
      replay completes the missing schedule without another provider
      call.]** - `failedAttemptNumber: 1` (the initial dispatch IS attempt 1; the
      first retry is attempt 2 at +5s — the ADR 0008 window starts at
      the first failure). The exhaustion pause is unreachable for the
      initial dispatch (attempt 1 always schedules a retry; the
      settings-removal path still pauses actionably via the hook). - An ALREADY-pending schedule keeps ownership of the chain (the
      one-pending-per-(run,role) invariant — e.g. the operator
      re-dispatched manually while a retry was pending): the wrapper
      skips (the existing schedule rechecks the proposal identity +
      settings at its own dispatch). The store's in-transaction
      single-pending check is the race backstop (a typed 409 then
      propagates — visible, never silent). - The route response contract is UNCHANGED (the dispatch result is
      returned verbatim; the chaining outcome is durable state — the
      schedule + events). - Non-retryable failures / completion / durable uncertainty leave
      the state untouched (each pinned by a test: observed 401 ->
      `provider_error` no schedule; completed no schedule; transport
      failure -> `provider_settlement_uncertain` not-applied no
      schedule). - Tests (RED verified first — 9 wrapper tests failed at HEAD with the
      missing export + the route test with no pending schedule; then
      GREEN): the dispatch-integration describe (retryable 503 chains
      attempt 2 bound to the failed invocation — identity/route/
      revision/localOnly/failureCode + the `reviewer.retry.scheduled`
      event; unreachable endpoint chains `probe_error`; non-retryable /
      completed / not-applied leave state; pending-schedule skip;
      localOnly carried; injected config window; internal clock) + the
      route-level wiring test (POST /runs/:id/review against an
      unreachable endpoint -> 200 failed/probe_error + the pending
      schedule; a duplicate key replays without re-chaining) + the
      part-1 route-targeted tests (committed in part 1). - Gates at the slice-3 head: lint/format:check/typecheck PASS; test
      1613 passed | 1 skipped (75 files); coverage all 101 production
      modules ≥90% (lines 97.8%, branches 94.61%); build PASS; e2e 39
      passed (chromium/firefox/webkit). - **Review round 1 (slice 3)** (request `0f54e816`, reviewer Codex
      `t20`) → **REVIEW_FAILED** (5×P2 — F0..F4); the reviewer confirmed
      the focused successful-fallback path (the recorded alias through
      claim/evidence/transport, the ledger replay skip) and accepted the
      slice-3 gate evidence. Remediated TDD (each finding RED-verified
      first — all 8 new regression tests fail at HEAD with the fix
      absent): - **F0 — a missing default suppressed the fallback target's OWN
      capability probes** (`probe.ts`): when discovery SUCCEEDED but
      the default model was not offered, `capabilityReady` was false
      and the probe skipped the target alias's own checks — the target
      was reported available with no capability evidence and dispatch
      refused it on the DEFAULT's failed availability. Fix: when
      discovery succeeds but a headline check fails, the caller's
      TARGET aliases are STILL capability-probed themselves (own
      availability + own checks); the default's headline checks stay
      unproven. Regression: discovery lists ONLY the alternative ->
      the fallback is probed itself, receives the review and the run
      advances (awaiting_acceptance); no call ever targets the missing
      default. - **F1 — an impermissible/exhausted fallback ended the outage
      silently** (`retry-dispatch.ts`): a fallback the endpoint does
      not offer or that fails its own capability gate
      (`capability_denied`), or a fallback exhausting the route with a
      permanent observed provider rejection (`provider_error`), settled
      the only row `expired` and left the run reviewing with no issue
      and no pause. Fix: those FALLBACK outcomes settle AND apply the
      actionable pause with the target-specific reason (the D3/D4
      machinery); cancellation, durable uncertainty and review-result
      validation failures keep their existing paths (they are not
      outage outcomes). Regressions: missing-target + unsupported-
      target (default offered) each assert zero proposal sends, a
      terminal schedule and the durable target-specific pause; a
      permanent 401 on the fallback asserts the pause and exactly one
      proposal-bearing send (never re-sent). - **F2 — the fallback could re-dispatch the SAME failed primary**
      (`retry-dispatch.ts`): valid settings may list the resolved
      primary as the first alternative; the fallback then targeted the
      failed primary again, skipping a distinct configured backup.
      Fix: the fallback target set excludes the failed invocation's
      recorded route alias; when no DISTINCT alternative remains the
      availability count drops and the policy EXHAUSTS into the
      actionable pause. Regressions: a list containing the primary
      then a distinct backup selects the backup; a list containing
      only the primary pauses actionably. - **F3 — a chaining-write failure could transmit the review
      twice** (`retry-dispatch.ts` + `routes/runs.ts`): the wrapper
      wrote the schedule separately from the committed dispatch
      outcome; if that write (or its event) failed, the idempotency
      ledger RELEASED the key (apply had no effect) and a same-key
      retry called the provider again — a second proposal-bearing
      call and a restarted retry window. Fix: the ledger's apply is
      the DISPATCH only; the chaining is an idempotent STAGE-2
      completer (`completeOutageChainFromOutcome`) run AFTER the
      ledger — the committed outcome stays associated with the key,
      and a same-key replay completes the missing schedule from the
      RECORDED outcome without another provider call. The window
      anchor is the invocation's RECORDED terminal time (so a
      replay-completed chain never stretches the window to the replay
      time). Regression (route-level): an injected schedule-INSERT
      abort after an observed 503 -> first POST 500 with the outcome
      committed + the key holding it; same-key POST after removing
      the injection -> 200 duplicate, ONE proposal-bearing call, ONE
      initial invocation, ONE schedule bound to it. - **F4 — the chain read the ADR delays as successive gaps**
      (`retry-policy.ts` + `retry-schedule.ts` + migration **v21**):
      with instant failures the production entry point scheduled the
      retries at +5/+20/+50s instead of ADR 0008's +5/+15/+30s from
      the FIRST failure, and the task record's "last_failure + 60s"
      fallback anchor contradicted the ADR's single window. Fix:
      `decideOutageSchedule` returns ABSOLUTE deadlines anchored at
      the persisted episode window start (migration v21 adds
      `window_start_at` to `reviewer_retry_schedule`; the store
      requires it — a missing/negative anchor is a typed refusal);
      the chain inherits the anchor across attempts; the wrapper
      anchors at the invocation's recorded terminal time. The
      task-record D4 wording is resolved against the accepted ADR
      (single window; fallback at window start + 60s). Regressions:
      the rewritten pure-policy unit tests (absolute deadlines,
      fallback anchor pinned) + an integration fake-clock test driven
      from the initial dispatcher through a LATE tick (scheduler
      +60s): the chained deadline stays window-absolute (+15s, never
      a gap-based +65s). - Gates at the round-1 remediation head: see the review request
      (lint/format:check/typecheck, full test suite, per-module coverage,
      build, e2e). - **Review round 2** (request `a1b2c3d4`, reviewer Codex `t20`) →
      **REVIEW_FAILED** (2×P2 — G1/G2, both F3-area idempotency gaps);
      the reviewer CONFIRMED the round-1 fixes (F0 probe independence,
      F1 fallback terminal codes + preserved cancellation/uncertain/
      review-validation paths, F2 exclusion basis, F4 terminalAt anchor +
      inheritance + absolute +5/+15/+30/+60 deadlines, v21 default
      compatibility). Remediated TDD (both new route-level regressions
      RED-verified first — the three new tests fail at `c15703c` with
      the fix absent): - **G1 — a same-key replay could start an already-handled outage
      again** (`retry-dispatch.ts` + migration **v22**
      `reviewer_outage_chain_records`): stage 2 checked only a
      CURRENTLY pending schedule — a settled/expired/cancelled original
      row let the replay create another attempt 2 for the same
      invocation (immediately due: the retained terminalAt anchors the
      window at the first failure), and a previously SUPPRESSED outcome
      (another chain owned the run) could revive once that chain ended.
      Fix: stage-2 completion is tracked DURABLY by the initial
      invocation — 'scheduled' (written atomically with the first
      schedule), 'paused' (atomically with the pause) or 'superseded'
      (the recording of the deliberate non-chaining: a pending schedule
      keeps ownership, the run left the review, or the bound candidate
      changed). Before completing a genuinely missing stage, the run +
      the bound candidate must still OWN the failure. Regressions:
      (a) same-key replay after the last scheduled row goes terminal
      while the run stays reviewing -> the stored result replays, no
      new schedule, no outage transition, no re-transmission; (b) a
      previously suppressed outcome replayed after the owning chain
      ends -> the stored result replays, no new schedule, no outage
      transition. The existing failed-schedule-write replay case keeps
      passing. - **G2 — the key acquired the dispatch outcome only AFTER the
      invocation failure commits** (`dispatch-bridge.ts` +
      `invocations.ts` + `dispatch.ts` + `routes/runs.ts` + migration
      **v22** `reviewer_dispatch_bridge`): if the ledger's result
      update failed (or the server stopped between the two commits),
      the key kept its pending sentinel WITHOUT the invocation
      identity; when it aged out, the ledger deleted it and re-applied
      the full dispatch — after a fully observed 503 the invocation is
      terminal, so the F5-1 barrier permitted another proposal-bearing
      send for the same key. Fix: the review route passes its
      idempotency key into the dispatch; the F5-1 claim records the
      key -> invocation association ATOMICALLY with the claim (the
      review dispatch bridge). A re-apply after a stale-claim reap
      recovers the recorded outcome from the bridge (terminal failed ->
      the exact failed result; completed/cancelled/abandoned -> their
      reconstructed outcomes; a NON-terminal invocation -> the F5-1
      barrier owns it, the route refuses — never a blind replay), and
      finishes the ledger + the outage chain from it WITHOUT
      retransmission (`review.dispatch.replayed` event). Regression:
      an injected ledger result-update abort after an observed 503,
      the ledger clock advanced past staleness, same-key replay -> one
      proposal-bearing call, one initial invocation, one schedule
      anchored at its recorded terminalAt (windowStartAt + nextAttemptAt). - Gates at the round-2 remediation head: see the review request
      (lint/format:check/typecheck, full test suite, per-module coverage,
      build, e2e). - **Review round 3** (request `f5aecb90`, reviewer Codex `t20`) →
      **REVIEW_FAILED** (1×P1 + 2×P2 — H1/H2/H3, the bridge's durability
      boundaries); the reviewer CONFIRMED the round-2 fixes (the
      claim-time association is the right boundary, the barrier-owned
      refusal is appropriate, the recorded terminalAt preserves the
      window anchor, G1's durable dispositions close the sequential
      terminal + superseded replay cases) and the gate evidence.
      Remediated TDD (RED verified: all four new route-level regressions
      fail at `c8aab71` with the fix absent). Migration **v23**
      (review-dispatch-bridge-intent) extends the bridge. - **H1 (P1) — the bridge preserved the key + invocation but LOST
      the original intent when it outlives the ledger row**: a
      released/reaped claim let a fresh same-key request with a CHANGED
      localOnly (or a different run — the bridge's runId was never
      checked) claim the key, recover the old failure, and schedule the
      chain under the NEW request's policy (the local-only constraint
      could later send the proposal to a cloud fallback; one run's key
      could retrieve another run's invocation). Fix: the bridge now
      persists the ORIGINAL operation intent (the ledger's canonical
      intent hash + local-only) atomically with the claim, and the
      recovery validates the recovering request's run + intent against
      it — a changed run or intent CONFLICTS (typed
      `dispatchBridgeConflictError` 409) BEFORE any old outcome data is
      returned or work scheduled. The claim-side write refuses to
      replace an existing association with an UNRELATED claim (typed
      conflict). Stage 2 binds the ORIGINAL local-only policy (the
      recovered operation's), never a changed replay request's.
      Regressions (route-level, release path — an injected
      receipt-write abort releases the ledger row while the bridge
      survives): (a) a CHANGED localOnly intent -> 409 conflict, no
      old outcome, no scheduled work, no re-transmission; (b) the same
      key freshly claimed for ANOTHER run -> 409, the earlier run's
      invocation is never retrieved (the other run gets no
      invocation/schedule); (c) a VALID same-intent replay -> the
      original outcome recovers (marked as a replay) and the chain
      binds the original localOnly. Plus the claim-guard unit test
      (matching re-claim re-associates; unrelated intent/run claims
      are refused). - **H2 (P2) — bridge recovery changed the response contract**: the
      normal completed dispatch returns the committed run snapshot +
      outcome + reviewId; recovery fabricated a reduced completed
      object, and the first recovery was reported `duplicate:false`
      despite replaying a committed dispatch. Fix: dispatch
      finalization preserves the ORIGINAL response as the immutable
      receipt (the bridge's `outcome_json`, written BEFORE the ledger
      finalizes); recovery returns the EXACT committed result (the
      same fields + review identity) when the receipt exists — the
      crash-edge fallback (the server stopped between the invocation
      commit and the receipt write) keeps the deliberate reconstruction
      from the invocation record (documented limitation: reduced for
      the terminal non-failure cases). The recovered response is marked
      as a replay (`duplicate:true`). Regression (route-level): a
      successful review + an injected ledger result-write failure +
      stale-claim reap + same-key replay -> the SAME committed result
      fields + review identity, `duplicate:true`, ONE proposal-bearing
      send. The failed-outcome recovery test is kept. - **H3 (P2) — the ownership reads were outside the write
      transaction**: two connections completing the same recorded
      outcome could both see no disposition + no pending schedule
      (surfacing a conflict instead of replaying cleanly), and a run /
      candidate moving between the read and the write could produce a
      stale schedule from a superseded outcome; the supersession
      transaction had the same split. Fix: the disposition read, the
      live run + candidate reads, the pending-ownership read AND the
      decision's write (the schedule/pause + record, or the
      supersession record) commit as ONE write transaction
      (BEGIN IMMEDIATE — the writer lock serializes the two
      connections). Regression: two same-outcome completions resolve
      with ONE schedule + ONE disposition (the second replays cleanly
      off the committed record); the pre-existing run-gone /
      candidate-changed / pending-ownership supersessions now commit
      atomically with their reads. - Gates at the round-3 remediation head: see the review request
      (lint/format:check/typecheck, full test suite, per-module coverage,
      build, e2e). - **Review round 4** (request `4f75563a`, reviewer Codex `t20`) →
      **REVIEW_FAILED** (2×P2 — I1/I2, the receipt boundary + the
      same-intent claim ownership); the reviewer CONFIRMED H1 closed
      (the recovery intent + run checks run before reading old outcome
      data; stage 2 uses the original local-only policy), H3 closed (the
      ownership reads + disposition under the same write transaction
      including supersession) and the H2 receipt + duplicate flag for the
      tested ledger-finalization failure. Remediated TDD (RED verified:
      the I1 route regression + the two I2 claim tests fail at `b92e926`
      with the fix absent). - **I1 (P2) — a receipt write failure AFTER a successful review
      commit still changed the recovered response**: the
      invocation/review/run transition commit BEFORE the route writes
      outcome_json; a receipt UPDATE failure (a recoverable LOCAL write
      failure, not just a process interruption) releases the ledger
      claim, and the same-key retry returned a permanently REDUCED
      completed result (omitting the run snapshot, outcome and
      reviewId). Fix: the recovery now reconstructs the EXACT committed
      completed response from durable evidence — the verified review
      linked to the invocation (`getVerifiedReviewForInvocation`: the
      outcome + review identity) + the run snapshot — so the recovered
      result carries the same fields as the original. The reduced
      representation remains ONLY for an invocation an operator later
      resolved that never produced an original response (no verified
      review linked) — the distinct recovery representation the
      reviewer noted as appropriate. Regression (route-level): a
      successful review + an injected abort on the receipt write (the
      bridge UPDATE) -> the review IS committed; replay -> the EXACT
      committed completed response (outcome approved, reviewId, run
      snapshot awaiting_acceptance, invocation identity),
      duplicate:true, ONE proposal-bearing send. - **I2 (P2) — a matching intent could replace the invocation
      association for the same key**: request A reads no bridge row and
      stalls before claiming; a second connection reaps A's stale
      ledger claim + completes the same key with an observed 503 (the
      run still reviewing, the barrier free); when A resumes, its claim
      sees the same run + intent, REPLACES the committed bridge row,
      clears the receipt and sends the proposal a second time. A
      matching intent identifies the SAME logical operation and must
      not authorize a new invocation. Fix: the claim transaction REFUSES
      a different invocation under an existing bridge key (typed
      `DispatchBridgeConflictError` 409 — the first association +
      receipt are preserved; the receipt write is scoped to the bound
      invocation and an existing receipt is immutable); the route routes
      the refusal to existing-outcome recovery (or the in-progress
      result), never a second invocation. Regressions: (a) the claim
      guard — a matching re-claim is REFUSED (the first association
      preserved; unrelated intent/run claims equally refused); (b) the
      deterministic interleaving — recovery initially sees NO bridge,
      B wins (claim + fail + receipt), A's claim sees the WINNING
      association and refuses (first association + receipt preserved),
      and A's recovery then replays B's committed outcome. - Gates at the round-4 remediation head: see the review request
      (lint/format:check/typecheck, full test suite, per-module coverage,
      build, e2e). - **Review round 5** (request `30d1ccd1`, reviewer Codex `t20`) →
      **REVIEW_FAILED** (1×P2 — J1, the completed-response recovery read
      the run's CURRENT row); the reviewer CONFIRMED I2 (the first bridge
      association preserved, a second invocation under the same key
      refused, receipt updates scoped to the bound invocation with an
      empty receipt, the claim-conflict handler reruns intent-checked
      recovery) and the I1 verified-review link (the original outcome +
      review ID). Remediated TDD (RED verified: the J1 regression fails at
      `63cc9f0` with the fix absent). Migration **v24**
      (review-completion-snapshot). - **J1 (P2) — the recovered completed response read the run's
      current row**: the original response returns the exact snapshot
      produced by the review transition; if the route's outcome-receipt
      write fails (a recoverable local write failure), the review still
      commits and leaves the run awaiting acceptance — the operator can
      then accept the analysis-only proposal before replaying the review
      key, and the recovery returned AND cached the later accepted state + state version as the original review result. Fix: the review's
      completion transaction now persists the ORIGINAL run snapshot
      (migration v24 `review_completion_snapshots`, keyed by the
      completed invocation, written atomically with the review + run
      transition via `recordReviewCompletionSnapshot`); the completed
      recovery reads that review-time snapshot — never the run's later
      current row. A committed review ALWAYS has its snapshot, and a
      snapshot persistence failure rolls the review commit back with it.
      The durable-evidence reconstruction's reduced representation
      remains only for an invocation with no committed review + snapshot
      (an operator-resolved / legacy edge that never produced an
      original response). Regression (route-level, the receipt boundary + the run mutation): a successful review with an injected abort on
      the ROUTE outcome-receipt write -> the review IS committed (the
      snapshot is atomic with it); the operator accepts the proposal
      through the NORMAL acceptance endpoint (the run moves to accepted,
      state + version advance); the same-key replay -> the replay
      retains the REVIEW-TIME state (awaiting_acceptance) + state
      version, the original review ID, duplicate:true, and ONE
      proposal-bearing send. - Gates at the round-5 remediation head: see the review request
      (lint/format:check/typecheck, full test suite, per-module coverage,
      build, e2e).
- [x] **Slice 4** DONE: cancellation integration (cancel pending schedules +
      late-response refusal) + the restart tick (resume the persisted
      schedule). The round-2 P2-c RECOVERY CHECKPOINT (reconcile a stranded
      `dispatched` schedule row without another provider send) is a
      prerequisite of the production tick. - **Cancellation integration — DONE (D5 implemented as written;
      reviewer-confirmed design decision).** The PUBLIC run-cancel boundary
      (`POST /runs/:id/cancel`) now runs the cancellation integration
      ATOMICALLY (one write transaction): (1) `requestRunReviewerCancellation`
      (new, `dispatch.ts`) REQUESTS cancellation of the run's `dispatched`
      reviewer invocation (dispatched -> cancelling, NON-terminal; aborts
      the in-flight call when this process owns it) — an `uncertain`
      invocation stays barrier-owned (the documented abandonment/recovery
      path resolves it), no invocation -> nothing; (2)
      `cancelRetrySchedules` cancels every pending schedule (stops future
      retries — ADR 0008; the scheduler already refuses a cancelled row at
      dispatch); (3) the run transitions to `cancelled`. A terminal run
      NEVER implies the external call settled (the F5-1 gates are
      preserved). - **DESIGN DECISION (recorded; user-confirmed):** D5 as written —
      "cancels any `dispatched` invocation" — is implemented as a
      cancellation REQUEST (dispatched -> cancelling, NON-terminal), NOT
      terminalization. This CHANGES the prior run-cancel behavior (the
      route previously left the invocation `dispatched`); the existing
      round-5/6 test expectation (`dispatched` -> `cancelling`) is
      updated accordingly. The "recovery target stays visible on a
      cancelled run" invariant is PRESERVED (cancelling is still a
      barrier holder). An `uncertain` invocation is NOT touched by
      run-cancel (the F5-1 barrier owns it). - Tests (RED verified first — the two D5 behavior regressions fail at
      the round-5 head with the fix absent): "cancel before a retry fires
      — the pending schedule is cancelled and NEVER dispatches"; "cancel
      mid-dispatch — the dispatched invocation moves to cancelling";
      "an uncertain invocation stays barrier-owned"; "run-cancel with no
      active invocation succeeds". The existing round-5/6 run-cancel
      test's status expectation is updated (`dispatched` -> `cancelling`). - **Restart tick + P2-c recovery checkpoint — DONE.** - `reconcileStrandedDispatchedSchedules` (`retry-dispatch.ts`) — the
      P2-c recovery checkpoint: reconciles STRANDED `dispatched` schedule
      rows (claimed for dispatch but never settled — the process died
      between `claimRetrySchedule` and `settleAndChain`) to their exact
      retry invocation and safely completes the settle/pause WITHOUT
      another provider send. Conservatively under the F5-1 barrier: the
      row settles `expired`, the run pauses actionably (a
      `reviewer_outage` issue + the plan-approval resume surface) while
      still `reviewing`, and a barrier-owned retry invocation
      (`dispatched`/`uncertain`) is LEFT to the F5-1 barrier (the
      abandonment/recovery path resolves it). The settlement + pause +
      a `reviewer.retry.reconciled` event commit as ONE transaction.
      `listDispatchedRetrySchedules` (`retry-schedule.ts`) selects the
      stranded rows; the `reviewer.retry.reconciled` event type is
      registered in the closed `EVENT_TYPES` vocabulary. - `resumePersistedSchedules` (`retry-dispatch.ts`) — the restart
      tick: FIRST the recovery checkpoint (reconcile stranded rows),
      THEN the scheduler core (`processDueRetries`) resumes the due
      `scheduled` rows — so the active-schedule index never blocks a
      replacement. Idempotent (a second tick finds nothing). - **Production-tick wiring:** `createServer` (`index.ts`) runs the
      restart tick at startup (after the F4.1 reservation
      reconciliation, before the route registration), awaited with a
      try/catch (a failure is logged — never crashes startup; the tick
      is idempotent and the next tick/restart retries). Actor `system`. - Tests (RED verified first — the P2-c regressions fail at the D5
      head with the functions absent): "reconciles a stranded `dispatched`
      row — settled expired + the run pauses, WITHOUT another provider
      send"; "leaves a barrier-owned retry invocation to the F5-1
      barrier"; "the restart tick reconciles stranded rows BEFORE resuming
      the due scheduled rows, and is idempotent"; "the STARTUP tick
      (createServer) runs the recovery checkpoint at server startup".
- [x] **Slice 5** DONE: the advancable fake-clock fixture (F5-0 §7) + the
      acceptance tests per the mapping above. - **Fake-clock fixture** (`tests/fixtures/advancable-clock.ts`) — the
      F5-3-owned advancable clock (F5-0 §7, shared with F5-2/F5-4):
      `createAdvancableClock(startMs)` returns `{ now, nowMs, advance, setTime }`
      — `now` is the injectable `now?: () => Date` closure the stores /
      scheduler / routes already accept; `advance(ms)` / `setTime(ms)` move
      the fake time so a test drives a retry window tick by tick (advance to
      a deadline -> `processDueRetries` -> the attempt whose deadline passed
      fires). Deterministic (no real-time coupling). - **Acceptance tests** (`retry-dispatch.test.ts` "F5-3 acceptance
      mapping (slice 5)"), driven by the advancable clock: fake-clock
      scheduling and exhaustion (retries fire at the ABSOLUTE +5/+15/+30s
      deadlines; the window exhausts -> the fallback is scheduled at +60s
      bound to the eligible alternative); provider failure distinguished
      from a finding (an outage is an invocation FAILURE + a chained retry,
      never a review; a `changes_requested` review is recorded, NOT retried);
      no local runtime/usage quota (the outage config carries ONLY the
      retry/fallback knobs); restart (a persisted `scheduled` row survives a
      restart; the startup tick `resumePersistedSchedules` resumes it);
      duplicate triggers (a repeated tick never double-dispatches a settled
      row); cancellation at the boundary (a cancelled schedule is never
      dispatched). The permitted/forbidden-fallback + local-only-denial rows
      are validated by the existing reviewer-approved slice-2/3 dispatch-level
      suites (noted in the suite header); the late-response row is preserved
      by the F5-1 gates. - A `saveSettings` test-helper fix: it now reads the CURRENT settings
      revision (so repeated saves within one test work; the first save on a
      fresh DB still uses expectedRevision 0 — unchanged behavior).
- [ ] Gates + reviewer request.

### Round-1 review of slices 4+5 (request `83fdd5e4`, commit `26a82ea`) — REMEDIATION

The reviewer **REVIEW_FAILED** slices 4+5 with **5×P2** (K1–K5). It CONFIRMED
the D5 non-terminal cancellation + uncertain-invocation preservation are
appropriate and accepted the existing permitted/forbidden-fallback + local-only
suites. The five P2s + remediation status (same branch `feat/f5-0-baseline-contracts`):

- **K5 — DONE (`e0355c8`).** The startup retry-resume log serialized the WHOLE
  result (each redispatched outcome embedded the full `ReviewDispatchResult`:
  the invocation's RAW reviewer result with findings + the run snapshot + probe
  evidence). The log now carries operational COUNTS only. Regression: capture
  the startup log via an injected pino logger for a resumed retry whose reviewer
  result carries a fixture marker; RED-verified (the buggy log leaked the marker
  - snapshot; the fix logs counts only). Also fixed two latent INVALID
    reviewer-response fixtures the K5 regression exposed (the slice-5
    `CHANGE_REQUESTED` used severity `major` — the enum is info/warning/error/
    critical — plus a plural `evidenceRefs` key the strict finding schema rejects,
    so that test passed on a validation failure rather than a real
    changes_requested review; both fixtures are now schema-valid + the test
    asserts the run advanced to `executing`).
- **K4 (part 1) — DONE (`88902ec`).** The run-cancel route aborted the
  in-flight reviewer call's `AbortController` INSIDE the cancellation
  transaction; a stale `expectedStateVersion` 409 rolled the cancellation back
  but the abort (a non-DB side effect) had already fired, killing a live call
  whose cancellation was refused. Fix: `requestRunReviewerCancellation` only
  REQUESTS the cancellation; the route aborts via the new
  `abortActiveReviewerCallController` ONLY AFTER the transaction commits.
  Regression: a gated REAL retry + the public run-cancel route with a STALE
  version — RED-verified (the pre-fix code aborts the in-flight call despite the
  rolled-back cancellation; the fix leaves it running). **K4 parts 2–3**
  (claim-time schedule/run validation; concurrent cancellation as a per-row
  terminal outcome) — **CONFIRMED covered** by the existing reviewer-approved
  suites: part 2 by the round-2 P1 expected-binding in-claim validation (the
  claim re-validates settings/route/candidate under its own write transaction) +
  the scheduler's run-state recheck; part 3 by round-1 P2-4 (`settleAndChain`
  preserves a concurrently cancelled row terminal — no settle, no chaining) +
  the concurrent-pass claim refusal. The finding's six test rows map to existing
  passing tests: stale-version rejection keeps the call running (the `K4:`
  run-cancel test); cancellation before invocation claim + a cancelled schedule
  never dispatching (the D5 "cancel before a retry fires" + the slice-5
  boundary test); cancellation during the call + a late response not advancing
  the run (the D5 "cancel mid-dispatch" + the F5-1 stale-completion / mid-call
  cancel tests); unrelated due work continuing (the round-1 P2-1 / round-3 P2
  batch-continuation tests). All green in the full suite; the re-review can
  confirm the mapping.
- **K1 — DONE (`ed39faf`).** The headline: the ONLY production caller ran a
  SINGLE startup pass — retries did NOT run during normal uptime. Fix:
  `createRetryScheduler` — a lifecycle-managed scheduler (awaited startup pass +
  periodic interval, SERIALIZED passes, `stop()` on server close, unref'd
  interval, controllable `tick()` wakeup, `onError` never crashes it).
  `createServer` starts it (awaited) + stops it on close; the K5 summary log
  moved into `onPass`. Regressions (`tests/integration/retry-scheduler.test.ts`):
  a NOT-YET-DUE row in a FILE-BACKED database CLOSED + REOPENED (real
  persistence across restart) is left `scheduled` by the startup pass, then
  processed once the clock passes its due time; `stop()` halts it.
- **K2 — DONE (`0459770` schema + `e16332a` link + `bd681f9` recovery).**
  Recovery reconciled a stranded `dispatched` row to the run's CURRENT
  non-terminal invocation (misattribution; a retry that already committed a
  terminal failure before the settlement failure was missed). Fixed in three
  increments: (1) **v25 migration** adds
  `reviewer_retry_schedule.retry_invocation_id` (nullable, no FK — the
  application-layer-owned-link convention); (2) the link is recorded
  **atomically with the invocation claim** — `ClaimReviewerInvocationInput.
retryScheduleId` → `claimInternal` records it in the claim's own write
  transaction (the dispatch-bridge pattern), the scheduler's retry re-dispatch
  carries `schedule.id`; (3) `reconcileOneStrandedSchedule` reconciles to the
  **EXACT linked invocation** — linked+TERMINAL → terminal evidence,
  linked+NON-TERMINAL → unresolved barrier ownership, NO link → conservative
  (never substituting the run's current non-terminal invocation). The
  reconciled event names the exact invocation. Regressions **RED-verified**
  (stashing the rework fails the terminal-linked + misattribution tests while
  the link-at-claim test still passes): link-at-claim, terminal-linked
  evidence after restart (no provider send), unrelated active invocation NOT
  misattributed (barrier not weakened).
- **K3 — DONE (`00fef1d` schema + `b1e4af6` logic).** The recovery checkpoint
  treated EVERY stranded `dispatched` row as orphaned — a SECOND service
  instance on the same database would expire the FIRST instance's LIVE retry.
  Fixed in two increments, mirroring the F4.1 workspace-reservation ownership
  model the finding names (`reservations.ts:481`, v9 `owner_pid`, F4 review
  #9): (1) the **v26 migration** adds `reviewer_retry_schedule.owner_pid` and
  `claimRetrySchedule` records the OWNER PROCESS (`deps.pid ?? process.pid`);
  (2) `reconcileOneStrandedSchedule` **re-reads the row under the recovery
  transaction** and reconciles ONLY when the recorded owner is **provably
  dead** — live owner → the row is KEPT (a second instance never expires a
  live retry; counted considered-but-not-reconciled), NULL owner (legacy /
  unknown) → left alone (conservative: never invalidate what cannot be proven
  orphaned), dead owner → reconciled via the K2 exact linked invocation. The
  liveness predicate is injectable (`ProcessDueRetriesDeps.isProcessAlive`,
  default: the F4.1 real-PID helper `process.kill(pid, 0)` — ESRCH dead,
  EPERM/indeterminate alive-conservative); `createServer` exposes it
  (`CreateServerOptions.isProcessAlive`). Regressions **RED-verified**
  (stashing the logic fails the owner-recording, live-owner and NULL-owner
  tests while the dead-owner positive path + all existing recovery tests pass).
- **Coverage-gate remediation (`136aa91` + `3fcf696`).** The per-module
  coverage gate at `b1e4af6` flagged two violations introduced by the K1–K3
  remediation: `src/server/index.ts` functions 88.88% (the scheduler's
  `onError` callback was never exercised — no test made a production
  scheduler pass fail) and `retry-dispatch.ts` branches 89.39% (the K3
  default-liveness path `deps.isProcessAlive ?? isProcessAlive` + the K2
  linkedTerminal `abandoned` operand untested). Three regressions (the K5
  capture-logger pattern; the G2 uncertain→abandoned sequence): a throwing
  liveness predicate fails the startup pass → `onError` reports it, the
  server starts, the stranded row is untouched (transaction rollback, no
  pause, no partial outcome); NO predicate injected → recovery uses the REAL
  PID liveness (a live-process-owned row is never expired — the production
  default is the conservative one); a linked ABANDONED invocation is
  reconciled as terminal evidence, left untouched. Plus a trailing-newline
  style fix for the v25 migration (`3fcf696`).
- Gates at the FINAL remediation head (`3fcf696`, all run from the worktree):
  `npm run lint` PASS (0 warnings); `npm run format:check` PASS;
  `npm run typecheck` PASS; `npm run test` **1672 passed | 1 skipped
  (76 files)**; `npm run test:coverage` **exit 0 — all 109 production
  modules meet the 90% thresholds** (inventory complete, metrics valid;
  overall 97.74% lines / 94.6% branches / 99.86% functions);
  `npm run build` PASS; `npm run test:e2e` **39 passed** (chromium /
  firefox / webkit). Gate provenance: lint/typecheck/test/coverage ran at
  `136aa91`; the delta to `3fcf696` is a single trailing newline in the v25
  migration SQL (whitespace-only — cannot affect them); format:check passed
  at the exact `3fcf696` content and e2e ran at `3fcf696`.
- [x] Round-1 K1–K5 remediation COMPLETE; the full battery green at
      `3fcf696`. Round-8 review request (id `24b0e1c1-7286-4967-ac5f-a70cc6735349`)
      to reviewer t20.

### Round-8 review of the round-1 remediation (request `24b0e1c1`, commit `1988f8c`) — REMEDIATION

The reviewer **REVIEW_FAILED** at `1988f8c` with **4×P2 + 1×P3**. It CONFIRMED
the round-1 fixes — the production interval + file-backed restart evidence
(K1), the retry invocation link atomic with its claim (K2), the recovery re-read
protecting terminal rows + the PID check protecting a live second service (K3),
the summary-only success log (K5) — and ACCEPTED the gate evidence (1672 passed
| 1 skipped, coverage 97.74/94.6 across all 109 modules at `136aa91`, format /
build / e2e-39 at `3fcf696`; the reviewer ran no tests/builds). The cancellation
mapping (the K4 parts 2–3 confirmation) was judged INSUFFICIENT — the remaining
races sit at the ledger / claim boundaries. The five findings + remediation
(TDD, each RED-verified by stashing the fix; same branch `feat/f5-0-baseline-contracts`):

- **P2-1 — the run-cancel abort ran INSIDE the ledger transaction (`4feef6c`).**
  The round-1 K4 fix deferred the abort past the nested cancellation
  transaction, but the route's apply callback runs INSIDE `runIdempotent`'s
  ledger write transaction (the nested `withWriteTransaction` does not commit
  independently): a ledger result-write or final-COMMIT failure rolled the
  cancellation back WHILE the live call was already aborted. Fix: the abort
  runs only AFTER `runIdempotent` returns successfully (the target captured by
  the executed mutation; a duplicate replay captures none; a stale-version 409
  throws before the abort). Regression (RED-verified — at HEAD the injected
  ledger INSERT failure leaves the call aborted): a gated live retry + a
  `run.cancel` ledger INSERT failure (a SQLite trigger on `idempotency_keys`)
  after apply → the call stays live + the database is unchanged (run reviewing,
  invocation dispatched, schedule dispatched); a committed cancel (trigger
  dropped) STILL aborts the owned call; the K4 stale-version test is unchanged.
- **P2-2 — the pre-claim cancellation gap (`b0f0944`).** The in-claim expected
  binding checked settings/route/candidate but NOT a reviewing run or a
  still-dispatched schedule; the link UPDATE matched any status + silently
  accepted a missing row. A public cancel on a second connection landing after
  the dispatch gates but before the atomic claim committed a fresh invocation
  attached to the CANCELLED schedule (a provider probe + new invocation could
  occur; an even earlier cancel made the scheduler try to expire an
  already-cancelled row + abort the batch). Fix: `claimReviewerInvocation`
  validates, under the claim's OWN write transaction (when `retryScheduleId` is
  set), that the schedule exists + is `dispatched` + unlinked AND the run is
  still `reviewing` — the refusal is the discriminated `ReviewerRetryBindingError`
  the batch guard resolves as a per-row terminal outcome (a cancelled row
  preserved terminal; the batch continues); NO claim is left behind. Regression
  (RED-verified — stashing the fix commits a fresh invocation): a public cancel
  injected immediately before the real invocation claim → no fresh invocation,
  no provider probe (the claim precedes the probe), the cancelled row stays
  terminal, an unrelated due row proceeds. The K2 link-at-claim test now claims
  the schedule first (the real flow's dispatched state at the invocation claim).
- **P2-4 — shutdown did not drain the running scheduler pass (`0c04f3a`).**
  `stop()` cleared the interval but returned while a pass could still await a
  provider response; the owned-db close hook could close the database before
  that pass recorded its result / settled the claim, stranding durable work on
  an orderly shutdown. Fix: `createRetryScheduler` tracks the in-flight pass;
  `stop()` stops new ticks AND awaits the in-flight pass (drain) before
  returning. The server's owned-db close hook awaits the drain (a
  `drainRetryScheduler` handle set when the scheduler is created) before closing
  the database (Fastify runs onClose hooks in registration order). Regression
  (RED-verified — stashing the fix leaves `stop()` resolving immediately): a
  gated role call; `stop()` during the gate does NOT resolve; the gate is
  released; the pass settles the row; `stop()` resolves; the database closes
  cleanly. The existing stop() tests await the now-async `stop()`.
- **P2-3 — the next tick could not recover a stranded row after a LOCAL failure
  in a live process (`931ee30`).** If the provider outcome committed and then
  settlement/chaining threw, the row stayed `dispatched` under the scheduler's
  OWN live pid — the K3 liveness check skipped it on every pass until process
  exit (the active index blocked a replacement). Fix: the scheduler records its
  own failed attempts (a `settleAndChain` wrapper hook → `knownFailedScheduleIds`)
  and the recovery reconciles a stranded row in that set REGARDLESS of the
  owner's liveness (the owning scheduler KNOWS the attempt finished); rows NOT
  in the set keep the K3 protection (a live owner / a second instance mid-
  dispatch keeps its row — the K3 live-owner tests are unaffected). Regression
  (RED-verified — stashing the fix leaves the row `dispatched`): a one-off
  chain-write failure (run A) strands the row under the scheduler's live pid;
  the next tick reconciles it to the EXACT linked invocation (no provider send,
  no re-dispatch); an unrelated due row (run B) advances.
- **P3 — the missing-link branch asserted "nothing was transmitted" for ANY
  missing case (`eae62db`).** The linked-invocation lookup caught ANY error, so
  an unavailable/unreadable invocation (a storage failure) or a dangling link
  (the record genuinely absent) produced that same UNSUPPORTED audit assertion.
  Fix: the lookup returns a DISCRIMINATED state — no-link (the attempt never
  claimed; "nothing was transmitted" is SUPPORTED) / found / dangling-absent
  (the typed 404 not-found — a KNOWN record absence) / dangling-unreadable (an
  unexpected storage failure). The two dangling cases are distinguished and each
  states transmission COULD NOT BE ESTABLISHED (the conservative reason); the
  reconciliation event records the dangling id with a null status. Regression
  (RED-verified — stashing the fix yields the old "nothing was transmitted"
  reason): a stranded row whose `retry_invocation_id` points at a non-existent
  invocation is reconciled with the "transmission COULD NOT BE ESTABLISHED" /
  "KNOWN record absence" reason — never "nothing was transmitted".
- Gates at the FINAL round-8 remediation head (`eae62db`, all run from the
  worktree): `npm run lint` PASS (0 warnings); `npm run format:check` PASS;
  `npm run typecheck` PASS; `npm run test:coverage` **exit 0 — all 109
  production modules meet the 90% thresholds** (inventory complete, metrics
  valid; overall 97.73% lines / 94.65% branches / 99.86% functions); full suite
  **1677 passed | 1 skipped (76 files)**; `npm run build` PASS;
  `npm run test:e2e` **39 passed** (chromium / firefox / webkit).
- [x] Round-8 remediation COMPLETE; the full battery green at `eae62db`.
      Round-9 review request to reviewer t20 (fresh id).

## Round-9 review of the round-8 remediation (request `215c1429`, commit `9b87a76`) — REMEDIATION

The round-9 verdict (`REVIEW_FAILED`, 2×P2 at `9b87a76`) **confirmed all five
round-8 fixes** (P2-1 ledger-boundary abort, P2-2 claim-transaction validation,
P2-3 known-failed recovery, P2-4 shutdown drain, P3 dangling-link wording) and
**accepted the gate evidence** (the reviewer ran no tests/builds; it verified the
post-`eae62db` delta is documentation only). It opened two new P2 findings —
sibling paths that bypass the round-8 handlers — both remediated here.

- **P2 — a public cancel could still abort the batch before the claim.** The
  round-8 regression injects the cancel only at the invocation claim. Two earlier
  boundaries abort the batch: (a) a cancel landing **after `claimRetrySchedule`
  but before the scheduler's run read** hits the run-left-reviewing settle on an
  already-cancelled row — `settleRetrySchedule` throws a typed conflict that,
  unwrapped, escapes the per-row guard; (b) a cancel landing **after the run read
  but before the dispatch's run read** hits the dispatch's EARLY run-state gate,
  which threw a plain invalid-run-input error that likewise escapes. Fixes:
  (1) the run-left-reviewing settle now HONORS an already-terminal schedule state
  (a typed conflict = the row changed under us — its terminal state is preserved;
  any storage error still propagates); (2) `settleAndPauseForDrift` honors an
  already-terminal row inside its transaction (no settle/pause when the row is no
  longer `dispatched`); (3) the dispatch's EARLY run-state gate routes a claimed
  retry's refusal (expected binding) through the typed `ReviewerRetryBindingError`
  the batch guard handles per-row (a cancelled row preserved terminal; the batch
  continues) — a manual dispatch keeps its existing error. Regressions (RED
  verified — `git stash push -- src/`, all fail at HEAD with the exact targeted
  bug): a public cancel lands immediately after the schedule claim (boundary 1 —
  the unwrapped settle throws `retry schedule … is cancelled, not dispatched`)
  and at the dispatch's early state gate (boundary 2 — the plain
  `Invalid run input … (got cancelled)` escapes); in both the cancelled row stays
  terminal, no invocation occurs, and the second due row proceeds in the same
  pass. Deterministic injection: the schedule-claim pass-through mock's `after`
  hook (boundary 1) + the settings mock's read hook (boundary 2 — the scheduler's
  settings recheck sits in the window).
- **P2 — a dispatch FINALIZATION failure stranded a row under its own live pid.**
  The round-8 known-failed hook wrapped only `settleAndChain` (after the dispatch
  returned). A dispatch REJECTION — e.g. a completion-event write failure rolling
  back the finalize transaction after a fully observed approval — was never
  recorded, so the row stayed `dispatched` under the scheduler's own LIVE pid and
  every later tick skipped it (the K3 liveness check). Fix: the WHOLE attempt is
  tracked from the schedule claim — `onAttemptStarted` records the id,
  `onAttemptCompleted` clears it on success, and any throw (dispatch rejection,
  preflight settlement failure, settlement/chaining failure) leaves it recorded so
  the next recovery pass reconciles the stranded row. The attempt body is split
  into `runClaimedRetryAttempt` so the tracking spans the dispatch +
  `settleAndChain`; the settleAndChain-only hook is superseded (kept optional, no
  longer invoked). Regression (RED verified — `expected 'dispatched' to be
'expired'` at HEAD): inject a `review.invocation.completed` write failure after
  a fully observed approval, then tick again without restarting — the exact linked
  invocation (barrier-held, status `dispatched`) is reconciled, the schedule is
  terminal (`expired`) with an actionable pause (a `reviewer_outage` issue), no
  second provider send occurs (exactly one invocation), and unrelated due work
  advances.
- Both findings landed as ONE commit (`e7a33d1`) — the changes are entangled via
  the attempt-body extraction.
- Gates at the round-9 remediation head (`e7a33d1`, all run from the worktree):
  `npx eslint . --max-warnings 0` PASS; `npm run format:check` PASS;
  `npx tsc --noEmit` PASS; `npm run test:coverage` **exit 0 — all 109 production
  modules meet the 90% thresholds** (inventory complete, metrics valid; overall
  97.73% lines / 94.66% branches / 99.86% functions); full suite **1680 passed | 1
  skipped (76 files)**; `npm run build` PASS; `npm run test:e2e` **39 passed**
  (chromium / firefox / webkit).
- [x] Round-9 remediation COMPLETE; the full battery green at `e7a33d1`.
      Round-10 review request to reviewer t20 (fresh id `5058781b`).
- [x] **Round-10 review: REVIEW_PASSED at `ef16c8b`** (request `5058781b`, 0 findings). The
      reviewer approved F5-3 slices 4+5 at the pinned commit — confirmed both round-9 boundary
      regressions (the cancellation placed at the exact TOCTOU boundaries: after the schedule claim /
      during the settings recheck; the cancelled row stays terminal, no invocation, the next row
      proceeds), the discriminated early-gate refusal (a manual dispatch keeps its error; unrelated
      storage errors propagate), the drift-settlement terminal preservation, the whole-attempt
      tracker (starts only after the claim; covers preflight / dispatch finalization / settlement),
      the serialized recovery acting on tracked IDs only while the row is still `dispatched`, and the
      finalization regression (recovery through the exact linked invocation + barrier preservation +
      second-row progress without retrying the interrupted call). Gate evidence accepted (the reviewer
      ran no tests/builds; the post-`e7a33d1` delta verified documentation-only). **F5-3 slices 4+5
      are DONE + REVIEWER-APPROVED at `ef16c8b`** — the approval binds to that SHA; the next scope
      (F5-4..6) starts from the approved head.
- [ ] **Slice-3 remediation (finding 3, P2 — production retry timing): IMPLEMENTED, AWAITING REVIEW.**
      The D1 documented follow-up is implemented — the operator-editable `retryConfig` rides the
      versioned provider settings document (migration v33 `provider-retry-config`; NULL = not
      configured), validated on every write path (route JSON schema + the zod schema mirroring
      `normalizeOutageConfig` + the normalize re-check in `saveProviderSettings`; part of the
      settings idempotency intent), and resolved at the chain entry (`scheduleNextOutageAttempt`)
      from the CURRENT stored document on EVERY decision — so the initial dispatch chain AND the
      restart-processing chain (the lifecycle scheduler) apply the validated operator configuration
      with no restart, a settings save applies to the next decision, and a malformed stored config
      (external tampering) fails CLOSED as the actionable pause. The ADR 0008 defaults are
      preserved (absent -> `[5,15,30]`s + `60`s — the consumers' resolution, never materialized).
      Implementation + tests: commit `ecd72a7`; this record's update + the ADR 0008 storage
      resolution + the operator surface in `docs/running.md` ride the docs commit on top (the
      post-`ecd72a7` delta is documentation-only). Production-entry regressions (RED-verified
      against the pre-fix fixed-default behavior): CHANGED settings (stored timing drives initial
      scheduling + the fallback timing + the restart-processing chain after a file-DB close/reopen)
      and INVALID settings (typed 400, stored document unchanged) + default preservation + the
      injection seam + the malformed-stored-config pause. Gates at `ecd72a7`: typecheck 0 / lint 0
      / build OK / test **2223 passed | 1 skipped** (108 files) / coverage **all 140 production
      modules meet the 90% gate** (97.58% lines / 94.86% branches overall) / e2e **81 passed** /
      prettier clean. The slice-3 review request goes to reviewer t20; the verdict binds to the
      docs-commit HEAD (the final full SHA including this record).
- [ ] **Slice-3 round 1: REVIEW_FAILED at `2b872c8`** (request `2939fa9a`, 4xP2 — verdict consumed
      + journaled). The reviewer confirmed the production wiring (route + scheduler reach
      `scheduleNextOutageAttempt` with production deps; absent timing keeps the defaults; changed
      timing bound to the idempotency intent) and found: (1) fastify ajv coerces/strips the HTTP
      body before zod sees `retryConfig` (null/bool/numeric-string could persist coerced; unknown
      keys silently dropped); (2) finite non-negative seconds that cannot yield a usable integer
      epoch-ms deadline (fractional, overflow) pass the write gates then fail the schedule store;
      (3) invalid JSON in `retry_config_json` throws from the load before the scheduling catch (the
      due-row path loads it pre-chain) — the existing regression used valid JSON with an invalid
      shape; (4) the changed-timing regression calls the helper directly + the HTTP regression only
      verifies storage — no review-route timing regression. **Round-2 remediation committed at
      `3ab8ddc`**: (1) a preValidation RAW-body strict-shape gate (`providerRetryConfigSchema`)
      refuses malformed timing at the HTTP boundary before coercion/stripping (typed 400 + unchanged
      settings pinned for null/boolean/numeric-string/unknown-key/misspelled/fractional/overflow);
      (2) whole-second precision + safe-integer-ms bound in `normalizeOutageConfig` + the zod schema
      + the boundary gate, and a chain-entry guard on the computed absolute deadline (unschedulable
      retry + fallback deadlines pause actionably; the largest schedulable config persists its exact
      deadline); (3) decode-safe read (`retryConfigDecodeError` marker) with BOTH consumers failing
      closed (initial chain + due-row restart preflight) + a recoverable settings update; (4) a
      production review-route regression (store changed timing -> retryable outage through POST
      /api/v1/runs/:id/review -> first persisted deadline = the configured 1s, fixed clock). The
      revision-drift rule is preserved and the save-can-pause-pending-chain clarification recorded
      (D1). Gates at `3ab8ddc`: typecheck 0 / lint 0 / test **2229 passed | 1 skipped** (+6) /
      coverage **all 140 modules >= 90%** / build OK / e2e **81 passed** / prettier clean.
      **AWAITING REVIEW** at the docs-commit HEAD (round-2 review request to reviewer t20).
