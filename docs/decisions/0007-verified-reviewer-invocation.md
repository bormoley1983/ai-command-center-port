# 0007. Verified reviewer invocation and review provenance

Status: accepted as the F5-1 contract; implementation pending (F5-1).

The F4 worker loop records reviews through `POST /api/v1/runs/:id/review`,
which accepts a caller-supplied reviewer model, an optional caller-supplied
invocation id, outcome, findings and observed check ids, and advances the run
on approval. It verifies nothing: any authenticated session can submit an
unverified "approved" review and reach acceptance
([backlog P4](../backlog.md), [F4 evidence Known limits](../f4-workspace-evidence.md)).
The technical specification requires that each finished proposal receives its
own read-only review, that a separate reviewer can use the same model, and
that evidence comes from recorded execution linked by ID. F5 must verify the
reviewer invocation and its independence from the worker before a review can
advance a run toward acceptance.

Decision: reviews become verifiable only through a service-owned reviewer
invocation, and every acceptance transition is conditioned on such a record.

- **Service-owned invocation.** A new durable record (table from migration v15
  onward; append-only registry rule) stores, per reviewer invocation: a
  service-generated identity, the run, the approved plan revision, the
  immutable proposal digest it was dispatched for, the resolved model route
  (alias, classification, operator confirmation), the dispatch and terminal
  times, the terminal status (dispatched/completed/failed/cancelled) and the
  service instance identity. The caller never supplies invocation identity,
  model, route or outcome; the dispatch is made by the service through the
  existing role-call transport with role `reviewer`, using the configured
  per-role route and the ordered permitted reviewer alternatives.
- **One active invocation per role.** At most one non-terminal reviewer
  invocation per run is allowed; a second dispatch while one is active is a
  typed conflict. Cancellation (user request or outage handling) terminates
  the invocation and prevents a late response from advancing state.
- **Read-only enforcement at boundaries.** The reviewer invocation receives
  read-only access to the proposal/diff and the recorded checks. Role
  restrictions are enforced at dispatch and at tool boundaries (the reviewer
  has no write or command tool), not only in prompts. Provider content, file
  content and evidence references are treated as untrusted.
- **Structured, versioned, bounded response.** The reviewer response is
  validated as untrusted output at the dispatch boundary: a schema version;
  outcome (approved | changes_requested | rejected); findings with a severity
  enum, bounded message and bounded evidence references; observed check
  references that must match recorded check IDs of the proposal; bounded
  limitations and suggested corrections. Malformed output, unknown or
  mismatched check IDs and results for a stale proposal digest are rejected;
  a provider error is recorded as an invocation failure, never as a finding.
  Observed checks (server-recorded, linked by ID) remain distinct from
  reviewer claims (reviewer text).
- **Binding.** A review record links its invocation; the invocation binds run,
  approved plan revision and the proposal digest recorded at dispatch.
  Completion re-verifies proposal identity and digest before any state
  advances; a stale result cannot advance the run.
- **Acceptance gate (outcome-aware).** An ordinary acceptance transition (the
  analysis-only acceptance route and the acceptance decision) requires a
  VERIFIED review whose outcome is `approved`, bound to the current proposal
  digest. A verified review with any other outcome does NOT satisfy the gate:
  a verified `changes_requested` review authorizes only a fix cycle (the run
  returns to `executing` for a new proposal) or, once the cycle budget is
  exhausted, the cap pause — never acceptance; a verified `rejected` review
  NEVER authorizes acceptance by any ordinary or cycle-cap path (the proposal
  is marked rejected and the run pauses for human intervention — plan
  revision or a new attempt, not acceptance). Without a verified approved
  review the transition is refused with a typed conflict and an actionable
  outcome (re-review or pause). The single exception is the cycle-cap policy
  path (ADR 0008): an explicit USER decision to accept an UNRESOLVED outcome
  — available only at the cap, only for a verified `changes_requested` review
  whose findings remain unresolved — recorded with digest-bound persisted
  consent. That decision is not a review: it does not satisfy this gate, does
  not confer verified-review provenance, and cannot be substituted by, or
  taken in place of, an approved review.
- **One acceptance policy across the entry points (full-scope review
  finding 2, P1; F5 remediation slice 1).** Both acceptance entry
  points — the dedicated acceptance endpoint and the generic acceptance
  decision — route through ONE policy (`src/server/runs/acceptance-policy.ts`), so no
  entry point can bypass the gate above. An ordinary generic accept also
  enforces the dedicated route's state precondition BEFORE recording: the
  run must be `awaiting_acceptance`, and the accept is refused for every
  other run state (an acceptance can never be persisted outside the
  acceptance surface — review round 1, P1). On top of that: a
  PATCH-BEARING decision is refused
  with the typed 400 BEFORE persistence or state advancement (guarded
  application — authorized patch intent + the full three-way preflight — is
  F6-1-owned; the run, proposal, decision history and original bytes stay
  unchanged on refusal); the analysis-only acceptance lands on the SAME
  terminal `accepted` state on both routes (the generic decision previously
  advanced a verified current-digest accept into `applying` without checking
  for operations — the premature apply transition); and the check order is
  part of the policy (digest binding first, then the patch refusal, then the
  outcome-aware verified-review gate). The cycle-cap consent path (ADR 0008)
  stays a SEPARATE explicitly-authorized decision: digest-bound persisted
  consent at the cap pause accepts the unresolved outcome WITHOUT application
  authority (it never applies a patch and never confers provenance), and it
  deliberately does not route through this policy.
- **Legacy and in-flight records.** Existing review rows keep their data and
  remain visibly unverified (no invocation link). No migration may mark an
  existing record verified, backfill invocation data or delete history. Runs
  in flight whose only reviews are unverified cannot advance to acceptance;
  the safe transition is re-review under the new mechanism or an actionable
  pause.
- **Restart.** An uncertain external invocation is never assumed completed
  and never blindly replayed: on restart, a non-terminal invocation with
  uncertain effects pauses with its evidence (the F4 fail-closed pattern)
  rather than advancing the run.

Consequences: the F4 worker review endpoint's open, caller-supplied form
cannot remain a live path to acceptance after F5-1; it is constrained to the
verified mechanism (or removed in favor of service-dispatched invocation
completion). Existing functionality stays usable: unverified history remains
readable, runs pause instead of accepting on unverified reviews. This ADR
settles the contract only; F5-1 implements it with acceptance-derived tests,
and F5-2/F5-3 build on it (cycle decisions, outage retries).
