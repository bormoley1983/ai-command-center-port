# 0008. Review-cycle limits and reviewer-outage configuration semantics

Status: accepted as configuration semantics for F5-2/F5-3; the reviewer-outage
configuration is implemented — the configurable retry timing is wired into the
provider settings document by F5 remediation slice 3 (see the storage
resolution below); the review-cycle limits are implemented by F5-2.

The technical specification proposes review-cycle limits ("two ordinary fix
cycles followed by up to two additional cycles with an open flow issue. At the
cap, pause with options to approve a new bounded continuation, reject, or
explicitly accept the unresolved outcome") and reviewer-outage defaults
("retries at 5, 15 and 30 seconds after the first failure, then fallback at
60 seconds only to a configured eligible reviewer. Use a configurable retry
window, keep one active invocation per role and cancel on user request"). The
F5 plan requires these proposed defaults to be settled before implementation
and distinguished from proven configuration semantics. The merged F4 data
layer already enforces a flat run-level budget (`REVIEW_CYCLE_LIMIT = 4`
changes_requested transitions; two ordinary + two extended per its comment).

Decision: adopt the specification's proposed values as CONFIGURATION
DEFAULTS with the semantics pinned, and record explicitly that they are
spec-proposed defaults, not empirically proven measurements. Nothing here
claims measured reliability or quota behavior.

Review cycles:

- The default budget stays the merged data layer's total of 4
  changes_requested transitions per run, expressed as ordinary = 2 followed by
  extended = 2. The split is behavior, not a new total: the first two
  corrections are ordinary; corrections beyond them are EXTENDED and require
  an open flow issue (F5-2 records it) — an extended cycle without an open
  flow issue does not start.
- At the cap the run PAUSES (the existing fail-closed `reviewing -> paused`
  edge) with exactly three options, each persisted as an explicit decision:
  (a) approve a new BOUNDED CONTINUATION — an explicit, counted extension of
  the budget (never an unbounded raise); (b) REJECT the proposal; (c)
  explicitly ACCEPT the unresolved outcome — bound to the reviewed proposal
  digest with persisted consent, showing the specific findings, failed checks
  and skipped checks in the confirmation. Option (c) is a user decision; it
  does not confer verified-review provenance (ADR 0007) and does not mark the
  findings resolved.
- Cycle counters are durable and run-level (sum of per-proposal cycle counts);
  every cycle consumes one unit and is visible in history after restart.

Reviewer outage:

- Defaults: retries at 5, 15 and 30 seconds after the first failure, then a
  fallback attempt at 60 seconds. The retry window and each delay are
  CONFIGURABLE; the values above are the shipped defaults, recorded as
  spec-proposed.
- Fallback destination: ONLY the configured eligible reviewer — the ordered
  permitted reviewer alternatives already modeled in provider settings. The
  service never silently switches destination: each candidate route is
  re-checked against policy (role route, local/cloud classification, operator
  confirmation, local-only policy where requested) at dispatch, and an
  impermissible or exhausted fallback leaves an ACTIONABLE PAUSE with the
  reason, never a silent continue.
- Scheduling: retries are persisted (attempt identity, next-attempt time) so
  they survive restart and are testable with a fake clock; outage backoff time
  is excluded from active time (F5-4 metrics).
- One active invocation per role at any time; user cancellation stops future
  retries and prevents a late response from advancing state.
- Quota: local role invocations have NO default runtime or token/cost quota.
  Review-cycle limits, connection failures, payload bounds and explicit
  cancellation remain enforceable bounds; no new silent quota is introduced.
- Provider failure is reported separately from reviewer findings and from an
  unverified claim (F5-1 response contract).

Storage note: the exact persistence location of the retry/fallback settings
(service-wide provider settings vs per-project override) is deferred to F5-3
within these semantics; it must not change the defaults or the eligibility
rules above. Until F5-2/F5-3 land, the merged F4 flat cap (4) and the absence
of retry scheduling remain the effective behavior — this ADR does not claim
they are implemented.

**F5-3 resolution (remediation slice 3 — review finding 3):** the deferred
storage choice is settled as DECIDED IN F5-3, service-wide: the operator
retry timing is a `retryConfig` field on the single revisioned provider
settings document (migration v33, `retry_config_json`, NULL = not
configured), validated on every write path, resolved at the retry-chain
entry from the CURRENT stored document on every decision (so a settings save
applies to the next decision, including the restart-processing path), and
part of the settings idempotency intent. Absent configuration keeps the
shipped defaults above (they are the consumers' resolution, never
materialized into the row); a malformed stored value (only reachable outside
the validated write paths) fails closed as the actionable pause. The
supported precision is whole seconds — every value times 1000 must be a safe
integer, and the computed absolute deadline is guarded at the chain entry —
so no configured window can produce an unusable epoch-millisecond deadline.
The defaults and the eligibility rules are unchanged, as required. See
[docs/dev/done/f5-3-outages-retries-fallback.md](../dev/done/f5-3-outages-retries-fallback.md)
decision D1 (resolution) and the operator surface in
[docs/running.md](../running.md#configure-litellm).
