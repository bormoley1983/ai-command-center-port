# F6-1 — Authorized intent and preflight (task record)

Status: round-5 review remediation complete; independent review requested at
the commit recorded in `result.json`. Branch `feat/f6-integration-recovery`,
base `a656975` (F6-0, REVIEW_PASSED receipt `5d8b9b98-…`).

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

## Review remediation — round 5 findings (REVIEW_FAILED at `e9f760e`)

1. **Collision semantics ignored path-component relationships**
   (`src/server/workspace/conflicts.ts`). `findOverlappingClaims` compared
   normalized path strings only, so an incoming path UNDER a claimed
   directory (or an ancestor of a claimed file) was not reported. Fixed:
   overlap is now `pathsOverlap(claimPath, requestedPath)` (component-wise
   prefix-or-equal, either direction), one claim per overlapping
   (claim, requested) pair, and each claim carries `requestedPath` so the
   preflight conflict names the path that was actually requested.
   Blocking reason is evaluated per claim row (active-claim wins, then
   unresolved-evidence).
2. **Executable-bit drift not compared** (`src/server/workspace/preflight.ts`).
   `identitiesMatch` compared digest and size only, so a file that gained
   or lost the executable bit after capture did not produce base-drift.
   Fixed: the file/file branch now also requires
   `(base.executable ?? false) === (live.executable ?? false)`, mirroring
   the snapshot comparison precedent (`src/server/workspace/snapshot.ts`).
3. **Content-store objects trusted on presence alone**
   (`src/server/workspace/preflight.ts`). A claimed digest was accepted if
   the object existed, even when the bytes were corrupted or the object was
   not a regular file. Fixed: the fence now requires a regular file whose
   size matches the proposal AND whose sha-256 matches the digest; any
   mismatch yields the new `content-corrupt` conflict kind and blocks
   before any intent is recorded. Presence failures stay `missing-content`
   (fail-closed).

## Verification (this revision)

- `npx vitest run`: 115 files, 2379 passed, 3 skipped (recorded platform
  skips: symlink EPERM on this Windows host).
- New suites: `tests/unit/f6-1-conflicts.test.ts` (35),
  `tests/unit/f6-1-preflight.test.ts` (37),
  `tests/unit/f6-1-preflight-mocked-fs.test.ts` (7 — defensive
  live-identity branches driven with a controlled `lstatSync`; the path
  guard refuses links/hard links/special files before live capture, so
  those branches are unreachable with real fixtures on every platform;
  includes the round-5 executable-drift and content-corruption proofs),
  `tests/integration/f6-1-apply-intent.test.ts` (30),
  `tests/integration/f6-1-apply-intent-routes.test.ts`.
- `npm run test:coverage` + `node scripts/check-coverage.mjs`: all 145
  first-party production modules meet the 90% lines/branches/functions/
  statements per-module gate (AGENTS.md).
- `npm run typecheck` and `npx eslint src tests scripts`: clean.

## Review round 6 (REVIEW_FAILED at 88f9f74 — findings OPEN)

Request `4f5a6e3f-47b9-451f-bce4-d2247bb77930` (superseding round 5
`c04ded8c-…`). The reviewer verified the three round-5 findings are
remediated and independently reran the four F6-1 suites (109 passed);
the broader full-suite/coverage claims were not independently rerun.
Two NEW P1 findings block approval — carried forward to the next
remediation turn:

1. **P1 — unverified handles / TOCTOU**
   (`src/server/workspace/preflight.ts:150-165`, `:277-318`,
   `:393-416`). A guarded path is resolved, then lstat/readFileSync the
   pathname AGAIN without verifying an opened handle against the guard
   identity; a concurrent replacement of the file or an ancestor with a
   symlink between checks can make preflight read an outside file and
   accept its digest as the live preimage, even though links and
   unverifiable identities must fail closed. The content-object integrity
   check reopens the object after lstat the same way. Required: verified
   handles + ancestor containment, or fail closed when the platform
   guarantee is unavailable; deterministic swap tests.
2. **P1 — effective policy not bound**
   (`src/server/runs/apply-intent.ts:151-156`, `:259-275`; `preflight.ts:195`).
   Acceptance eligibility is evaluated but only the constant policy label
   `f6-1-acceptance` is persisted; the actual effective workspace policy
   (exclusion rules / case rules per plan F6-1 line 51-53
   "…reservation owner and effective policy") is not loaded, rechecked,
   enforced for every reviewed path, or persisted with the intent. Policy
   narrowing after proposal/review is therefore undetectable. Required:
   resolve the current effective policy, enforce it for every reviewed
   path, persist its identity/snapshot in the transaction; cover narrowing
   before acceptance and the unchanged-policy case.

## Limits / carried forward

- Mutation modes stay disabled pending the platform safety-contract proof
  (F6-0 scope decision, ADR 0014); F6-1 records intent only — no original
  patch effect is possible from this slice.
- Post-restart process-ownership proof remains F6-4.
