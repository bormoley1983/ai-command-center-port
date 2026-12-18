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

## Review remediation — round 7 (both round-6 P1 findings FIXED)

Both round-6 P1 findings are remediated in this working revision
(commit recorded in the handoff for this attempt):

### Finding 1 — verified handles / TOCTOU (fixed)

- `src/server/workspace/preflight.ts` — `liveIdentity()` now captures the
  live identity through a SINGLE verified handle (`openSync` with
  `O_NOFOLLOW` + `fstatSync(fd)` + `readFileSync(fd)` + best-effort
  `closeSync`, no pathname re-stat): kind, size, executable bit and the
  sha256 digest all come from the same opened object. `ENOENT` maps to
  `absent`; `ELOOP`/`EPERM` (symlink substitution) fail closed as a
  refused `{kind:'other'}` identity; any other capture failure returns
  `null`, which the caller records as an `identity-uncapturable`
  conflict.
- `resolveToolPath` (`src/server/workspace/path-guard.ts`) returns the
  observed `dev`/`ino` of the resolved object; `runPreflight` captures
  that expectation in the SAME branch that produced the path
  (`expectedIdentity`) and passes it to `liveIdentity`, which re-checks
  the handle's `fstat` dev/ino against it and refuses (returns `null` →
  `identity-uncapturable` conflict) when the handle disagrees with the
  guard-observed expectation — an ancestor swap between guard resolution
  and capture fails closed instead of racing a pathname re-open.
- Content-object verification (`proposed.identity.kind === 'file'` with
  `contentStore === true`) reads the stored object through ONE verified
  handle (`openSync` + `O_NOFOLLOW`): digest and size are read from the
  same handle that was opened and stat-checked; the close is best-effort
  in a `finally`.
- Deterministic swap tests: `tests/unit/f6-1-preflight-mocked-fs.test.ts`
  (8 cases) mocks `node:fs` and deterministically swaps the file or an
  ancestor between guard resolution and identity capture, asserting the
  fail-closed `identity-uncapturable` / `base-drift` outcomes without any
  real filesystem race.

### Finding 2 — effective policy bound (fixed)

- New `src/server/workspace/policy.ts`: `resolveEffectivePolicy(app, options)`
  resolves the CURRENT effective workspace policy (exclusion rules:
  injected override, else static defaults + the private-data entry for
  the project's private data dir; case rules: injected or platform
  default) and `policyDigest(rules, caseSensitive)` hashes the canonical
  rule set (order-insensitive) into a stable digest; `policySnapshot`
  produces the persistable `{digest, caseSensitive, exclusions}` binding.
- `src/server/runs/apply-intent.ts` resolves the effective policy ONCE
  per transaction BEFORE preflight, passes it into `preflightProposal`
  (`PreflightInput.policy`), where the guard enforces exactly those
  exclusion/case rules on EVERY reviewed path — so the enforced rules
  and the persisted binding cannot drift — and persists
  `policyDigest` + `policySnapshot` in the `authorizedInputIdentity`
  recorded inside the SAME transaction as the intent (atomic with the
  intent row). Policy narrowing after proposal/review changes the bound
  digest and is detectable, never silent.
- Test coverage: `tests/unit/f6-1-policy.test.ts` (9 cases) covers
  digest stability/order-insensitivity, narrowing detectability, case-rule
  flips, default/injected/private-data resolution and snapshot binding;
  integration tests in `tests/integration/f6-1-apply-intent.test.ts`
  cover the transactional binding end-to-end, including "a narrowed rule
  set changes the bound digest" (round-7 finding 2).

## Round-8 remediation (REVIEW_FAILED request 6f570398-4a9e-40a4-93a2-f0f0e8d75c57, P1-B)

- `src/server/workspace/preflight.ts` now captures the guard-observed
  existence state alongside dev/ino
  (`expectedIdentity.exists`), and the live-handle capture validates it
  against the handle it opens through:
  - guard-observed ABSENT target but the pathname opens at capture time:
    refused as `identity-uncapturable` WITHOUT reading bytes — an
    ancestor may have been swapped for a link to an outside directory
    since the guard walk (O_NOFOLLOW protects only the final component),
    so containment of the opened object cannot be established. The
    legitimate creation flow is unaffected: the guard still observes
    absence and the handle open reports ENOENT, which stays a benign
    `absent` (new regression test asserts this).
  - guard-observed EXISTING target but the handle open reports ENOENT at
    capture time: refused as `identity-uncapturable` — the object
    changed or an ancestor was swapped between resolution and capture;
    an observed replacement/removal is never accepted as a benign
    absent state. This closes the residual window where an out-of-policy
    file swapped in after the guard walk could otherwise be read through
    a same-directory O_NOFOLLOW handle and match a saved base.
- Tests (`tests/unit/f6-1-preflight-mocked-fs.test.ts`, +3 cases):
  deterministic ENOENT-on-open against a guard-observed-existing target
  (fail closed, no absent transition); deterministic ancestor-swap
  scenario (guard-absent target opens; refused uncapturable, zero
  reads through the uncontained handle asserted); and the creation-flow
  mirror (guard-absent + ENOENT stays `absent`, creation proposal
  passes).

## Verification (round-8 revision)

- `npm run typecheck` — exit 0.
- `npx eslint src tests scripts` — clean.
- F6-1 suites (`tests/unit/f6-1-preflight.test.ts`,
  `tests/unit/f6-1-preflight-mocked-fs.test.ts`,
  `tests/unit/f6-1-policy.test.ts`,
  `tests/integration/f6-1-apply-intent.test.ts`) — 91 passed.
- Full suite + `npm run test:coverage` — 116 files passed; all 146
  production modules meet the 90% line/branch thresholds.
- Full suite `npx vitest run` — 116 files passed.
- `npm run build` — OK (re-verified after commit).

## Round-9 remediation (review b7f741a5 — P1: unbounded special-file open)

The round-8 review (request
`b7f741a5-2c7b-4cbd-aa61-0fbacbf99366`, `REVIEW_FAILED` at `1711bb4`)
confirmed the guard-existence remediation and the four targeted suites
(91 tests), with one remaining P1: the synchronous capture open
`openSync(path, O_RDONLY | O_NOFOLLOW)` (preflight.ts:173-174 at the
reviewed revision) blocks indefinitely on POSIX when a FIFO is
substituted for the final path after `resolveToolPath` returns —
O_NOFOLLOW does not prevent the wait-for-writer block. The call runs
inside the apply-intent write transaction on the event loop, so an
untrusted workspace race could hang the server and hold the
transaction instead of failing closed. The reviewer flagged the same
pattern for the content-object open (then preflight.ts:478).

### Fix

- **Bounded opens at both sites.** The capture open (`liveIdentity`)
  and the content-object open now pass `constants.O_NONBLOCK` on POSIX
  (`process.platform === 'win32' ? 0 : constants.O_NONBLOCK`; Windows
  has no FIFOs). A FIFO substituted after the guard walk now returns
  immediately from the open; the `fstatSync` special-file branch then
  refuses the identity (identity-uncapturable / content-corrupt) and
  no bytes are read through the handle.
- **Deterministic mocked-fs regressions**
  (`tests/unit/f6-1-preflight-mocked-fs.test.ts`, +6 cases):
  FIFO/socket/character-device/block-device substitution over an
  existing target (it.each) — refused uncapturable, `live` null, zero
  reads through the handle; FIFO substituted for a guard-ABSENT target
  — refused uncapturable (never reported as `other`, which could match
  an `other` base); capture-open flag assertion — O_NONBLOCK set on
  POSIX, intentionally absent on win32; symlink observed through the
  capture handle — reported as refused `other` (fail-closed against
  any recorded base, not uncapturable, zero reads).
- **Bounded real-FIFO regression on supported POSIX platforms**
  (`tests/unit/f6-1-preflight.test.ts`, `describe.skipIf(win32)`,
  3 cases via `mkfifo`): capture open with the exact flags
  (O_RDONLY|O_NOFOLLOW|O_NONBLOCK) returns <2000 ms and stats
  `isFIFO()`; FIFO planted at the workspace target — preflight
  completes <4000 ms with the `unsafe-path` guard refusal; FIFO
  planted as the content object — completes <4000 ms with the exact
  `content-corrupt` detail. On Windows these skip by design; the flag
  contract and the special-file identity branches stay covered
  cross-platform by the mocked-fs suite.

### Verification (round-9 revision)

- `npm run typecheck` — exit 0.
- `npx eslint src/server/workspace/preflight.ts
tests/unit/f6-1-preflight.test.ts
tests/unit/f6-1-preflight-mocked-fs.test.ts --max-warnings 0` —
  clean.
- F6-1 suites (6 files: preflight, preflight-mocked-fs, apply-intent,
  policy, conflicts, apply-intent-routes) — 101 passed, 3 skipped
  (POSIX-only FIFO cases on win32).
- `npm run test:coverage` — full suite green; all 146 production
  modules meet the 90% line/branch thresholds. preflight.ts branch
  coverage 117/129 = 90.70%; the remaining uncovered branches are the
  win32 flag ternaries (OS-specific by design) and defensive branches
  unreachable behind parseIdentity/guard refusals.
- `npm run build` — OK.

## Limits / carried forward

- Mutation modes stay disabled pending the platform safety-contract proof
  (F6-0 scope decision, ADR 0014); F6-1 records intent only — no original
  patch effect is possible from this slice.
- Post-restart process-ownership proof remains F6-4.
