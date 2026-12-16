# 0012. Worker correction handoff semantics

Status: accepted as the F5 remediation contract for slice 2 (full-scope review
finding 1, P1); implemented in this slice.

The technical specification requires: "On actionable findings, send the full
findings and relevant diff to the worker through the permitted provider route,
constrain fixes to the approved scope and review the next proposal." Plan F5-2
adds: "Create a new immutable proposal and a new reviewer invocation for each
revision." The independent full-scope review (finding 1, P1) established that
the correction loop never delivered its inputs to a worker invocation:
actionable findings returned the run to `executing` and the findings/diff were
only EXPOSED through the session-guarded HTTP surface (the run-detail
`fixCycle` context + the fix-cycle diff route) — production provider calls
covered planning and review only. The session-endpoint interpretation has no
identified scope approval.

Decision: wire the missing delivery as a durable, policy-gated worker
correction handoff (`src/server/worker/correction-handoff.ts`, migration v31,
`POST /api/v1/runs/:id/worker/correction`), with the semantics below.

## Handoff content and route

- The handoff delivers the FULL actionable findings + limitations + suggested
  corrections, the failed/skipped recorded checks, the bounded
  revision-scoped diff (the SAME content-verified builder the fix-cycle diff
  route uses — `workspace/fix-diff.ts`; only the bound proposal's own
  operations), the approved (frozen) plan revision and the current-proposal
  binding (proposal identity + digest) — scoped to the bound proposal ONLY
  (no scope escalation).
- Delivery is through the WORKER provider role (`callRole('worker')`) — the
  permitted provider route — gated exactly like the reviewer dispatch:
  provider configured, route resolved, local-only policy when requested,
  capability probe. Denials fail closed: pre-claim denials consume nothing; a
  probe/capability denial is RECORDED on the handoff (auditable probe
  evidence) and the run stays usable.
- The worker's response is validated as UNTRUSTED output (a versioned, bounded
  contract — `worker/correction-response.ts`). Malformed output is a recorded
  `invalid_output` failure — never a proposal, never a finding.

## Fresh revision and the separate review

- On a valid response, the handoff submits the FRESH IMMUTABLE proposal
  (`submitRunProposal` — a new digest; the run -> `reviewing` edge) in the
  SAME transaction as the handoff completion (all-or-nothing; a submission
  failure rolls the whole finalize back). The handoff record carries the
  validated result + the new proposal binding.
- The SEPARATE review of that revision is the EXISTING verified reviewer
  dispatch (`POST /review` dispatches a new invocation for the run's current
  candidate — a new reviewer invocation for each revision, per plan F5-2).
  The loop stays operator-driven step by step (plan approval, command grants,
  review dispatch, handoff, acceptance are each explicit) — consistent with
  the product's approval-heavy design. No automatic chaining is introduced.
- The handoff NEVER applies file changes: its only effect is an internal
  record (the delivered evidence + the correction record). Guarded
  application of exact bytes remains F6-owned (F6-1/F6-2). The workspace
  bytes are unchanged across a handoff (asserted by tests).

## Barrier, cancellation, restart

- SINGLE ACTIVE handoff per run: the partial unique index on
  `worker_handoffs(run_id) WHERE status='dispatched'` is the
  database-level enforcement; a second dispatch while one is active is a
  typed 409. `dispatched` is the ONLY non-terminal status
  (dispatched | completed | failed | cancelled).
- Cancellation: the run-cancel boundary requests the handoff cancellation
  atomically with the cancel writes; the in-flight call is aborted AFTER the
  transaction commits (the K4 pattern). A late response is NEVER applied (the
  finalize re-checks the claim, the run state and the bound candidate — the
  stale-completion gates). `POST /worker/correction/cancel` is the explicit
  operator recovery for a stranded handoff.
- Restart: the durable row is the restart evidence. The startup
  reconciliation (`reconcileWorkerHandoffsOnStartup`, wired into the server
  entry) NEVER auto-re-dispatches: a dispatched handoff whose run has a newer
  proposal was applied through another path before the crash — it is recorded
  completed, bound to the newer proposal; any other dispatched row keeps the
  barrier (the explicit cancellation is the recovery).

## Documented deviations / open items

- LEAN failure semantics (deliberate deviation): a local settlement without
  an observed response records a terminal `provider_settlement_uncertain`
  failure instead of the reviewer invocation's durable uncertainty barrier.
  The handoff's ONLY effect is an internal record (no workspace write, no
  external side effect to reconcile), so releasing the barrier is safe: a
  retry may spend provider quota twice but can never duplicate state. The
  reviewer invocation's uncertain/abandon machinery remains the richer
  precedent for calls with external effects.
- Usage consumption is NOT persisted for handoffs in this slice: the
  `invocation_usage` registry is reviewer_invocations-specific (FK);
  extending usage recording to handoffs needs a migration + decision
  (recorded as a follow-up in the M0-06 evidence).
- The handoff is operator-triggered (no UI control yet); the UI trigger is
  recorded as a follow-up in the M0-06 evidence. The route surface + the
  production service wiring are the slice's deliverable.
- Current-candidate determination inside the handoff module uses ROWID order
  (insertion order == assembly order): `listProposals`' `(created_at, id)`
  order has an arbitrary UUID tiebreak under clock ties. The reviewed
  fix-cycle context uses the `(created_at, id)` order; under a pathological
  tie the two could disagree — the handoff then fails closed (stale
  candidate), never applying the wrong revision.
