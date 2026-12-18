# F6-3 — Conflict and resolution proposals (task record)

Dispatch: `af99e08cec474f65b0856331658820c8` (runs/f6/state/0004/attempt-1)
Branch: `feat/f6-integration-recovery` · PR #25 · Base HEAD at dispatch: `2bdffa4f63855b06f4a07b8decb7bab0bb17df17`

## Scope (plan docs/first-deliverable-pack/f6-development-plan.md §F6-3)

Present base/current/proposed versions and the conflict reason BEFORE any
write. Resolution must never mutate originals; every resolved or rebased
output is a NEW immutable proposal that invalidates the prior acceptance
and must pass F5 verified review + user acceptance again.

## Design

### New modules

1. `src/server/workspace/text-merge.ts`
   - `isEligibleUtf8Text(buffer)` — size ≤ `MERGE_INPUT_MAX_BYTES` (2 MiB),
     no NUL byte, fatal UTF-8 decode. Binary/oversize/invalid → ineligible.
   - `classifyConflict({base,live,proposed,baseExecutable,liveExecutable,
proposedExecutable,operationKind})` → `explicit-intent` (file_delete /
     file_move — structural), `binary` (any side ineligible), `mode-conflict`
     (executable bits diverge), else `text-merge-eligible`.
   - `gitMergeAvailable()` — `git --version` under `minimalGitEnv()`;
     spawn failure → unavailable (never throws into callers).
   - `mergeThreeWay({base,live,proposed}, deps?)` — inputs are written to
     UNIQUE staging files under a fresh `mkdtemp` system-temp dir (NEVER the
     workspace), merged with `git merge-file -p <live> <base> <proposed>`
     (direct args, no shell), staging removed in `finally`. Env is exactly
     `minimalGitEnv()` (snapshot.ts) — caller `GIT_*`/credential vars can
     never inherit. Outcomes: `clean` (exit 0, merged bytes), `conflicted`
     (exit >0 = conflict count, marker bytes returned as SUGGESTION only —
     never auto-approved), `unavailable` (spawn error / negative exit).
     `deps.spawn` injection for deterministic tests.
   - A clean automatic merge is NOT pre-approved: it still becomes a new
     proposal requiring F5 review + acceptance.

2. `src/server/workspace/conflict-report.ts`
   - `buildConflictReport(app, {projectId, rootPath, proposalId,
contentOptions?, policy?}, {now})` — READ-ONLY. Runs the existing
     F6-1 three-way preflight (`preflightProposal`) for identities +
     conflict reasons, then per path attaches: classification, merge
     availability, and a `VersionView` for base/live/proposed
     (`identity`, `content`, `contentState: available|not-stored|binary|
too-large|read-error`). Content exposure is bounded (same cap), never
     writes the original, and degrades to identity-only when bytes are not
     stored (e.g. base content not in the private content store).
   - The F6-1 apply-intent 409 keeps its exact reviewed shape (reasons per
     path); this builder is the version-presenting producer consumed by the
     resolution flow and the F6-5 recovery UI (F6-5 owns the HTTP surface).

3. `src/server/runs/resolution.ts`
   - `createResolutionProposal(app, {runId, sourceProposalId, actor,
resolutions[]}, deps)` — the resolution flow:
     - Run must be `awaiting_acceptance` (the state a conflict refusal
       leaves it in — the 409 records nothing).
     - Scope guard: every resolution `relPath` must be a path of the SOURCE
       proposal (no scope expansion — typed 400 otherwise).
     - Source operation kind must be `file_edit`/`file_create`;
       `file_delete`/`file_move` conflicts are refused → explicit
       re-proposal through the normal flow (typed 409).
     - `explicit-replace`: resolved bytes supplied by the actor (utf8 or
       base64), digest-bound, stored via `storeProposedContent` +
       `claimContent` (private store; originals untouched).
     - `auto-merge`: requires `file_edit`, all three sides eligible UTF-8
       text, matching executable bits, stored base + proposed content and
       a readable live file, and Git available → `mergeThreeWay`; `clean`
       only (conflicted/unavailable → typed refusal pointing at
       explicit-replace). Merged bytes are stored like any resolved output.
     - Per resolved path a NEW operation intent is recorded
       (`file_edit`/`file_create`, status `intent`, bound to the source's
       frozen plan revision, `authorizedInputIdentity` carrying
       flow/kind/runId/sourceProposalId/sourceProposalDigest/
       resolutionId/resolutionKind) with `before_identity` = the live
       identity RE-CAPTURED at resolution time (the new base the resolution
       is bound to — a changed base therefore changes the proposal) and
       `after_identity` = the resolved identity (`contentStore: true`).
     - Run transition `awaiting_acceptance → executing` (the existing
       patch-rejection edge) preceded by an `acceptance`/`reject` decision
       bound to the exact state version, then `submitRunProposal` with the
       new intent ids → the NEW proposal (status `proposed`, fresh
       `proposalDigest`).
     - Source supersession: `transitionProposal → superseded` when the
       transition is valid; a terminal source (`accepted`/`rejected`)
       cannot transition — supersession is then recorded in the history
       row and the prior acceptance is invalidated by DIGEST BINDING
       (`evaluateAcceptancePolicy` accepts only the run's LATEST proposal;
       a decision against the old digest fails `proposalConflictError`).
     - History: an insert-only `f6_resolutions` row (migration 37) with the
       per-path resolution detail (kinds, digests, sizes, source operation
       ids, base/live digests, merge outcome, supersession state). No
       UPDATE/DELETE path exists in code.
     - Everything after resolution recording is ONE transaction
       (reentrant `withWriteTransaction`); merge/read work happens before
       it, so a refusal mid-flow records nothing.
   - Nothing in this flow writes to the workspace originals: reads are
     bounded fs reads + content-store reads; merge staging is system-temp;
     resolved bytes land only in the private content store.

### Errors (proposals/errors.ts additions)

- `invalidResolutionError` (400), `resolutionNotFoundError` (404),
  `resolutionRefusedError` (409) — same WorkspaceError contract.

### Migration 37 — `f6-resolutions`

`f6_resolutions(id PK, run_id FK, source_proposal_id FK,
resolution_proposal_id FK UNIQUE, kind CHECK IN auto-merge|explicit-replace|
mixed, actor, details_json, created_at)` + run index. Insert-only history.

## Acceptance criteria mapping (plan §F6-3 + test list)

| Spec test requirement                         | Where covered                                                                                              |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| stale preimages before apply                  | f6-1 preflight base-drift (existing) + resolution re-captures live base; apply-time preflight re-validates |
| race after preflight                          | f6-3-resolution: base changes between resolution and apply-intent → apply refuses again (fail closed)      |
| clean text merge                              | unit f6-3-text-merge (fake spawn + real git), integration auto-merge                                       |
| conflicting text merge                        | unit (markers + count), integration (refusal → explicit-replace)                                           |
| Git unavailable                               | unit (spawn error → unavailable), integration (refusal path)                                               |
| binary conflicts                              | unit classification, integration explicit-replace only                                                     |
| operation-type conflicts (delete/move)        | unit classification `explicit-intent`, integration refusal                                                 |
| stale resolution                              | resolution records live base; apply preflight base-drift refuses a since-staled resolution                 |
| concurrent user edits                         | live re-capture at resolution + apply-time preflight (existing F6-1 coverage)                              |
| no mutation before renewed approval           | integration: originals + Git index hashed before/after resolution; new proposal status `proposed`          |
| exact digest binding                          | integration: new proposalDigest differs; old-digest acceptance → `proposalConflictError`                   |
| no credential / unsafe git config inheritance | unit: captured env carries only the minimalGitEnv allow-list                                               |
| rejection leaves originals intact             | integration: refusal paths leave workspace hashes unchanged                                                |

## Implementation notes (reconciles the plan sketch above with the shipped code)

- The resolution flow does NOT transition the run. It records a fresh
  proposal (status `proposed`) via `assembleProposal` and supersedes the
  source via `transitionProposal(source → superseded)`; the run stays in
  `awaiting_acceptance` and the NEW proposal must pass its own F5 verified
  review + acceptance (the plan's "fresh immutable proposal, verified
  review and acceptance"). `decisionVersionAfter` reports the run's current
  state version (optimistic-concurrency anchor).
- A terminal source proposal (`accepted`/`rejected`/`superseded`) is a typed
  `proposalConflictError` (409) refused with NO side effects; supersession is
  therefore only ever applied to a live source.
- Resolved bytes are UTF-8 (`ResolutionPathInput.content`); there is no
  base64 path in the shipped flow.
- `git merge-file` unavailability and the merge `unavailable` outcome have no
  dependency seam in `resolution.ts`, so they are covered by a narrow,
  file-scoped `vi.mock` of `text-merge.js` with an injected `spawn`
  (`tests/integration/f6-3-resolution-merge-branch.test.ts`); classification
  and the content store stay real.

## Verification results (actual)

Commands (run from the worktree root `D:\DEV\ai-command-center-port\workflows\f6`):

- `npx tsc --noEmit` → exit 0.
- `npx eslint --max-warnings 0 <every changed/added source + test file>` → exit 0.
- F6-3 suites: `npx vitest run tests/unit/f6-3-text-merge.test.ts
tests/integration/f6-3-conflict-resolution.test.ts
tests/integration/f6-3-resolution-merge-branch.test.ts` → **81 passed**.
- Full suite + gate: `npm run test:coverage` → **125 files, 2599 passed |
  9 skipped (2608), 0 failed**.

Per-module coverage (full-suite run, `coverage/coverage-summary.json`);
gate target is ≥90% lines AND branches (and functions/statements) per
first-party module:

| Module                                       | Lines  | Branches       | Functions |
| -------------------------------------------- | ------ | -------------- | --------- |
| `src/server/workspace/text-merge.ts`         | 100%   | 97.87% (46/47) | 100%      |
| `src/server/workspace/conflict-report.ts`    | 97.46% | 90.36% (75/83) | 100%      |
| `src/server/runs/resolution.ts`              | 95.37% | 90.42% (85/94) | 100%      |
| `src/server/db/migrations-f6-resolutions.ts` | 100%   | 100%           | 100%      |

All four F6-3 modules meet the ≥90% lines/branches per-module gate.

Remaining uncovered branch paths in `resolution.ts` (lines 165, 181, 188,
201, 243, 373, 393, 416×2 = 9 of 94) are DEFENSIVE guards unreachable
through the public API with valid input, recorded here as the narrowly
justified set (no gate exclusion is used or needed — the module still
passes at 90.42%):

- 165 `run === undefined`, 181 `project === undefined`, 201 `kindRow?.kind`
  RHS — FK-constrained rows always exist for a resolved source proposal.
- 188 `operations.length === 0` — an F6 proposal always carries ≥1 operation
  path (reachable only from a hand-corrupted DB).
- 243 `!isUnder(absPath, projectRoot)` — path-traversal guard; upstream
  `recordOperationPaths` sanitizes relPath, so a valid proposal cannot carry
  an escaping path.
- 373/393 `source.plan_revision_id ?? undefined` RHS — F6 runs always freeze
  a plan revision before `awaiting_acceptance`.
- 416 `input.actor ?? deps.actor ?? 'unknown'` — `actor` is a required
  `string` on `ResolutionInput`.

The repo-wide `coverage:check` gate still reports **14 violations**, ALL
pre-existing and UNRELATED to F6-3 (client LoginForm/RetentionPanel/RunsPanel,
board-polling, commands/gate, db/transaction, progress-log/mutation-backend,
provider/client, review/dispatch, review/retry-dispatch, routes/runs,
runs/planner, worker/correction-handoff, workspace/snapshot). This matches
the known-red `develop` coverage CI (vitest 5.1.2 upgrade, #26); no F6-3
module appears in the violation list.

## Limits / carried forward

- HTTP exposure of the report (authenticated route) belongs to F6-5
  (recovery UI consumes this builder); the apply-intent 409 keeps its
  reviewed F6-1 shape.
- `git merge-file` label cosmetics use staging file names; markers are a
  suggestion only and are never stored as a proposed postimage.
- Base content for merges must already be in the private content store
  (F5 propose flow stores postimages; base side degrades to identity-only
  exposure and explicit-replace when absent).
