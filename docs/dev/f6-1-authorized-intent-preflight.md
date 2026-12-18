# F6-1 — Authorized intent and preflight (task record)

Status: implementation complete; independent review pending at the commit
recorded below. Branch `feat/f6-integration-recovery`, base `a656975`
(F6-0, REVIEW_PASSED receipt `5d8b9b98-…`).

## Scope (plan F6-1)

Bind the exact approved revision, verified review, consent (acceptance
decision), policy and reservation, and journal expected pre/post identities
with full three-way preflight — WITHOUT writing originals.

## Delivered

- `src/server/db/migrations-f6-intent.ts` (migration 31): `operations`
  additions for durable intent state, `operation_paths` journal table
  (expected preimage/postimage identities per path), unique indexes as the
  storage backstop for the duplicate-intent guard.
- `src/server/workspace/conflicts.ts`: the SINGLE-source durable blocking
  predicate (`hasUnresolvedEvidence`, `blocksConflictingWork`,
  `listBlockingOperations`, `findOverlappingClaims`) with exported state
  vocabularies (active claims, unresolved evidence, verified release).
- `src/server/workspace/preflight.ts`: full three-way preflight
  (saved base vs LIVE state vs proposed), read-only, all conflicts
  collected per path: unsafe-path (guard refusals, live link/special-file
  identities), collision (case-insensitive + ancestor overlap), overlap
  (durable claims, own operations excluded), base-drift, base-unrecorded,
  unsupported-metadata (vocabulary validation; link/other proposed
  identities refused pending ADR 0014), missing-content (retention claim
  row + content-directory presence, fail-closed), identity-uncapturable.
  Conflict details carry paths/kinds/digests only — never content/secrets.
- `src/server/runs/apply-intent.ts`: `applyIntent` — ONE transaction:
  run exists + `awaiting_acceptance` + expected version; the ONE
  acceptance policy (`evaluateAcceptancePolicy` with `patchRequired`);
  proposal/run project binding; duplicate-intent guard (unresolved
  evidence → typed recovery-required, holds intact); held reservation for
  run+project; frozen plan-revision binding; full three-way preflight;
  then decision + intent + per-path journal + causation-chained events
  (`operation.preflight.passed` → `operation.intent.recorded`, ADR 0015)
  and run advance `awaiting_acceptance → applying`. No original writes.
- `src/server/routes/runs.ts`: authorized apply-intent route wiring.
- ADR 0013 (durable intent storage) and ADR 0015 (event vocabulary and
  recovery contract) in `docs/decisions/`.

## Verification (this revision)

- `npx vitest run`: 115 files, 2369 passed, 3 skipped (recorded platform
  skips: symlink EPERM on this Windows host).
- New suites: `tests/unit/f6-1-conflicts.test.ts` (30),
  `tests/unit/f6-1-preflight.test.ts` (34),
  `tests/unit/f6-1-preflight-mocked-fs.test.ts` (5 — defensive
  live-identity branches driven with a controlled `lstatSync`; the path
  guard refuses links/hard links/special files before live capture, so
  those branches are unreachable with real fixtures on every platform),
  `tests/integration/f6-1-apply-intent.test.ts` (30),
  `tests/integration/f6-1-apply-intent-routes.test.ts`.
- `npm run test:coverage` + `node scripts/check-coverage.mjs`: all 145
  first-party production modules meet the 90% lines/branches/functions/
  statements per-module gate (AGENTS.md).
- `npm run typecheck` and `npx eslint src tests scripts`: clean.

## Limits / carried forward

- Mutation modes stay disabled pending the platform safety-contract proof
  (F6-0 scope decision, ADR 0014); F6-1 records intent only — no original
  patch effect is possible from this slice.
- Post-restart process-ownership proof remains F6-4.
