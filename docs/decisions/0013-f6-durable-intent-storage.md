# ADR 0013 — F6 durable intent storage: migration-34 extension of `operations`, not an events journal

- Status: accepted (F6-1 slice 1)
- Date: 2026-12-18
- Verified at head: `a656975a4012eaa1a1bb188a190039558f792bf0` (F6-0 complete, scope decision recorded; F6-1 implementation follows on `feat/f6-integration-recovery`)
- Scope: this ADR ratifies the F6-0 baseline §4.1 deferred decision (baseline §6.1: "decision deferred to F6-1 with ADR 0013"). It defines WHERE the durable apply intent lives. It does NOT define the apply/rollback behavior itself (F6-2) or the crash reconciliation (F6-4).

## 1. Context

The [F6-0 baseline](https://github.com/bormoley1983/ai-command-center-port/blob/8f8223add6fdaf6d392f7f8a49f9d2f88208d521/docs/dev/f6-0-baseline-fault-model.md) (§4.1) requires, per
guarded application: one `operations` row plus an F6 intent extension carrying
at minimum the authorized decision id, the accepted proposal digest (exact,
including canonical `analysisResult`), the reservation id, the three-way
preflight result, an intent event with causation id, and the expected
postimage digests per path. Two mechanisms were on the table:

1. a **migration-34 extension** of the existing `operations` /
   `operation_paths` tables, or
2. an **events-based journal** (intent reconstructed from appended events).

The baseline §4.1 atomicity requirement (review round 1 finding 1; round-4
finding 2 unification) is the binding constraint: the verified, digest-bound
acceptance decision and the durable apply intent must be recorded in **one
transaction**, and that transaction exists on exactly ONE route — the F6
apply-intent route (`POST /api/v1/runs/:id/apply-intent`), the only intent
writer. The dedicated `/acceptance` route stays analysis-only and the generic
`/decisions` route records decisions only; both refuse patch-bearing
proposals (baseline §2.5, G1).

## 2. Decision

**Migration 34 (`f6IntentMigration`, `src/server/db/migrations-f6-intent.ts`)
extends the existing tables. An events-based journal is REJECTED.**

Schema changes (registered in `src/server/db/migrations-baseline.ts`;
`app_meta` schema marker advances to `34`; prior versions 32 =
worker-handoff-remediation, 33 = retry-config):

- `operations` gains `proposal_digest TEXT`, `decision_id TEXT REFERENCES
run_decisions(id)`, `preflight_result TEXT` (the full three-way preflight
  document — baseline digest vs proposal base vs live identity, per path —
  stored as durable intake evidence).
- `CREATE UNIQUE INDEX idx_operations_run_proposal_digest ON operations
(run_id, proposal_digest)` — "one operation per accepted digest per run"
  becomes a STORAGE invariant.
- `operation_paths` is rebuilt (copy → drop → rename, value-compatible: the
  original carried no CHECK and every existing state remains in the new set)
  with an explicit CHECK vocabulary extending the baseline §4.2 model:
  `pending | applied | completed | restoring | restored | unchanged |
uncertain | recovery_required | skipped`. `restoring` retains its blocking
  claim (round-5 finding 1); `skipped` is recorded WITH a reason that blocks
  completion until resolved (round-2/3 findings — a policy-skipped path is
  never `unchanged`).

## 3. Rationale

- **One source of truth.** The operation/intent row is the unit the unique
  key, the blocking predicate `blocksConflictingWork(operation)` (baseline
  §4.4) and F6-4 startup reconciliation must all consult. A journal-only
  intent would leave three sources of truth (ledger, journal, operation
  status) that can disagree after a crash — exactly the class F6-4 must
  never have to guess at.
- **The duplicate-apply race is closed in storage.** Two concurrent writers
  for the same accepted digest serialize on the unique index; the loser gets
  a constraint violation, not a second operation. An events journal cannot
  enforce this without a separate lock table anyway.
- **The decision binding stays honest.** `decision_id` is an enforced FK to
  `run_decisions(id)`, and the decision row is written in the SAME
  transaction as the intent (apply-intent route, one
  `withWriteTransaction`). A decision without its intent, or an intent
  without a verified decision, is a crash-recovery case F6-4 must classify —
  never a state F6-1 may create (baseline §4.1). The intent references a
  decision verified and written within the same transaction; it is never
  synthesized by the intent handler.
- **Preflight evidence is durable.** `preflight_result` preserves the exact
  intake-time three-way comparison, so F6-2 revalidation and F6-4
  reconciliation can distinguish "preflight passed at intake" from "state
  changed since".
- **Migrations are immutable.** Like every migration, a change here means a
  NEW version, never an edit (the runner enforces by checksum).

## 4. Consequences

- The apply-intent route is the ONLY code path that records an F6 intent;
  the two pre-existing decision routes are patch-refusal seams (round-4/5
  unification). Any future intent writer must go through the same
  transaction shape or this ADR must be revised.
- `operations` now carries F6 columns that pre-F6 rows leave NULL; F6-4
  reconciliation treats legacy `intent`/`started` rows with unresolved
  `reconciliation_status` (or NULL F6 fields) as PAUSED, never migrated
  (baseline §4.5).
- The rebuilt `operation_paths` CHECK makes invalid states a storage error
  rather than an application bug; projections and F6-2/F6-4 writers must use
  the extended vocabulary.
- Events remain the audit/projection channel (ADR 0015); the row is the
  authoritative state. The two are written in the same transaction, so they
  cannot diverge at a crash boundary.

## 5. Verification

- `tests/integration/f6-1-apply-intent.test.ts` (28 tests): decision + intent
  atomicity, unique-key duplicate refusal, stale-decision/stale-version 409s,
  typed preflight conflicts, idempotent replay, restart of intent-only
  operations, no original patch effects on refusal.
- `tests/integration/f6-1-apply-intent-routes.test.ts` (5 tests): route
  guards — anonymous 401, missing CSRF 403, missing Idempotency-Key 400,
  malformed body 400, unknown run typed 404 (resource check first).
- Migration applied on every suite run (in-memory DB + `allMigrations`);
  `f6-fixtures.test.ts` covers the fault-injection fixture layer.
