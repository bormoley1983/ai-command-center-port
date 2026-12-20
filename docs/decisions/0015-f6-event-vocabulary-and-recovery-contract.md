# ADR 0015 — F6 event vocabulary, causation chaining, and the recovery-required contract

- Status: accepted (F6-1 slice 1)
- Date: 2026-12-18
- Verified at head: `a656975a4012eaa1a1bb188a190039558f792bf0` (F6-0 complete, scope decision recorded; F6-1 implementation follows on `feat/f6-integration-recovery`)
- Scope: this ADR ratifies the F6-0 baseline §4.3 deferred decisions (baseline §6.1: "confirm the event names listed in §4.3 and the ADR 0015 contract (causation chaining from the acceptance decision; the typed recovery-required error contract)"). It defines the F6 event vocabulary, the causation chain, and the error contract. It does NOT define apply/rollback behavior (F6-2) or crash reconciliation (F6-4).

## 1. Event vocabulary (baseline §4.3 — confirmed verbatim)

`src/server/board/events.ts` `EVENT_TYPES` gains exactly the twelve F6
types, each registered at payload version 1 (the map value is the payload
VERSION consumed by `appendEvent`, not a retention class):

| Type                         | Emitted by                              |
| ---------------------------- | --------------------------------------- |
| `operation.intent.recorded`  | F6-1 (apply-intent route)               |
| `operation.preflight.passed` | F6-1 (apply-intent route)               |
| `operation.preflight.failed` | F6-2 (guarded application revalidation) |
| `operation.path.applied`     | F6-2                                    |
| `operation.path.restored`    | F6-2 (rollback)                         |
| `operation.path.uncertain`   | F6-2                                    |
| `operation.completed`        | F6-2                                    |
| `operation.failed`           | F6-2                                    |
| `reconciliation.started`     | F6-4 (startup reconciliation)           |
| `reconciliation.completed`   | F6-4                                    |
| `reconciliation.failed`      | F6-4                                    |
| `run.recovery_required`      | F6-1 contract / F6-4 emission           |

F6-1 registers the FULL vocabulary but emits only the two intake events
(`operation.preflight.passed`, `operation.intent.recorded`); the remaining
events are emitted by the F6-2 and F6-4 slices. Adding a type later is a
code change reviewed together with the projections that consume it — the
existing F1–F5 discipline (`events.ts` header comment).

## 2. Causation chaining from the acceptance decision

Baseline §4.1 requires the intent event to carry a causation id. The chain
implemented in `src/server/runs/apply-intent.ts` (single write
transaction, ADR 0013):

1. `decision.recorded` — the verified, digest-bound acceptance decision,
   written in the same transaction as the intent (never synthesized by the
   intent handler).
2. `operation.preflight.passed` — `causationId` = the decision event id
   (`decisionEvent?.event_id`); payload: `runId`, `operationId`,
   `proposalId`, `proposalDigest`, `conflictCount` (0 at intake — conflicts
   refuse with a typed error instead of emitting this event), `pathCount`,
   `checkedAt`.
3. `operation.intent.recorded` — `causationId` = the preflight event id
   (`preflightEvent.eventId`); payload: `runId`, `operationId`, `kind`
   (`FILE_APPLY_OPERATION_KIND`), `proposalId`, `proposalDigest`,
   `decisionId`, `verifiedReviewId`, `planRevisionId`, `reservationId`,
   `pathCount`.

Every event in the chain carries `actor` and `runId`. The chain is the
audit spine: decision → verified preflight → durable intent. Projections
and F6-4 reconciliation walk it backwards from an intent to its decision.

## 3. Typed recovery-required error contract

Any path whose preconditions cannot be satisfied WITHOUT operator input
fails closed as a TYPED error, never as a silent skip or an ambiguous
state:

- `recoveryRequiredError(operationId, reason)`
  (`src/server/workspace/errors.ts`) → `WorkspaceError` with HTTP **409**
  and the contract message: the reservation and content holds remain
  intact until an explicit resolution is recorded. Holds are never released
  implicitly by the failure.
- The durable row state for such an operation is `recovery_required`
  (migration-34 CHECK vocabulary, ADR 0013) — visible to projections and
  to F6-4 startup reconciliation, which classifies it as PAUSED work.
- `run.recovery_required` is the event-channel counterpart for operator
  surfaces; F6-1 registers the type, emission belongs to F6-2/F6-4 where
  the unresolved condition is detected.
- Related typed refusals on the same route (baseline §2.5, review
  unification): unknown run → `runNotFoundError` (404, resource check
  FIRST); wrong run state → `invalidRunStateError` (400); stale
  `expectedRunVersion` → `staleRunVersionError` (409); preflight conflicts
  → `preflightConflictError` (409, lists ALL conflicts); duplicate digest →
  `operationExistsError` (409); missing/oversized `Idempotency-Key` →
  `invalidIdempotencyKeyError` (400).

## 4. Consequences

- Event names are frozen as of this ADR; renaming requires a new ADR and a
  projection migration review.
- The two intake events are written in the SAME transaction as the
  decision row and the intent row (ADR 0013), so the audit spine cannot
  diverge from durable state at a crash boundary.
- F6-2 and F6-4 MUST emit the events assigned above and MUST use the
  recovery-required contract for every unresolvable-without-operator
  condition; a skipped path is recorded `skipped` WITH a reason that blocks
  operation completion until resolved (never `unchanged`).

## 5. Verification

- `tests/integration/f6-1-apply-intent.test.ts` (28 tests): causation chain
  asserted on the intake events (decision → preflight → intent), typed
  refusal contract (409 conflicts, 409 stale version, 404 unknown run,
  duplicate-digest refusal), no original patch effects on refusal.
- `tests/integration/f6-1-apply-intent-routes.test.ts` (5 tests): route
  guards (anonymous 401, missing CSRF 403, missing Idempotency-Key 400,
  malformed body 400, unknown run typed 404).
