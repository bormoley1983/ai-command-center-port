# F6-3 — Conflict and resolution proposals (task record)

Dispatch: `af99e08cec474f65b0856331658820c8` (runs/f6/state/0004/attempt-1); review-remediation dispatch `447a18a8eef3480ebe96a07a4b953678` (runs/f6/state/0004/attempt-2)
Branch: `feat/f6-integration-recovery` · PR #25 · Base HEAD at dispatch: `2bdffa4f63855b06f4a07b8decb7bab0bb17df17`

> **Rebase onto `develop` (2026-12-18).** Per operator direction this branch was
> rebased onto `origin/develop` `ac078144a2a22cb6a4bfed62e3e3077a8b21a940`
> (UI #28/#29/#30). The rebase rewrote every branch commit, so the historical
> review HEADs cited below (`245d5e0`, `5e86ef7`, `9592b34`) no longer exist on
> the branch — same content, new SHAs. No F6 source/test file overlaps the UI
> commits, so the F6-3 diff is unchanged by the rebase. Post-rebase the worktree
> needed `npm install` (develop added `@axe-core/playwright`, used by
> `tests/ui/baseline.browser.ts`); `tsc --noEmit` is exit 0 and the full suite +
> coverage gate are green (0 violations). Pre-rebase HEAD is backed up at tag
> `f6-3-pre-rebase-backup` (`1320308`). The rebased branch was force-pushed with
> `--force-with-lease` (lease = dispatch base `2bdffa4`) so PR #25 now reflects
> the full rebased F6-0…F6-3 work at the review HEAD; no external work was
> overwritten (`2bdffa4` is an ancestor of the pre-rebase backup).

First review (request `b1207384-0c0c-40af-893a-75570a71e21a`, reviewer t20)
returned REVIEW_FAILED with 6 P1 findings at `245d5e0bc0f263936cff28498a656b7e78171ce3`;
this slice remediates them (see "Review remediation" below). Re-review
request `9bcb65fc-1e3a-49c2-ba9e-477dce04d112` (reviewer t20) at remediation
HEAD `5e86ef7ff1dd9a1531e6bc1d5c0760e9e7265f2e` returned **REVIEW_FAILED with
4 new P1 findings**: the prior transition / absent-identity / content-store
improvements were acknowledged, but the full fresh-review flow, operation-kind
preservation, bounded store-object reads and the safe-read growth bound remain
open (see "Re-review results" below). This continuation slice remediates all
four (N1–N4) — see "N1–N4 remediation" below — and requests a fresh re-review;
F6-3 awaits the reviewer's verdict at the new HEAD.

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

- The resolution flow transitions the run `awaiting_acceptance → reviewing`
  (the F6-3 lifecycle edge, trigger "conflict resolution superseded the
  proposal; a fresh one needs review") so the NEW proposal obtains its own
  F5 verified review through the service-owned pipeline (`review/dispatch.ts`
  is gated on `reviewing`). It records the fresh proposal (status `proposed`)
  via `assembleProposal` and supersedes the source via
  `transitionProposal(source → superseded)`; the NEW proposal must pass its
  own F5 verified review + acceptance (the plan's "fresh immutable proposal,
  verified review and acceptance"). `decisionVersionAfter` reports the
  post-transition state version (optimistic-concurrency anchor). This
  supersedes the original "does NOT transition" design note, which review
  finding 2 correctly identified could never obtain fresh review.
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

## Review remediation (attempt-2, dispatch `447a18a8`)

First review (request `b1207384-0c0c-40af-893a-75570a71e21a`, reviewer t20,
at `245d5e0`) returned REVIEW_FAILED with 6 P1 findings. The reviewer
independently ran the three F6-3 suites (81 passed) and reviewed the exact
HEAD. All findings are addressed or explicitly re-scoped in this slice (the
re-review below found three addressed only partially and one remediation bug):

| #   | Finding (abridged)                                                                                                                                                                                                                                                                     | Disposition                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | Live-path reads in `resolution.ts` / `conflict-report.ts` used bare `existsSync`/`readFileSync`/`statSync` — no workspace guard, size limit, special-file protection, or fail-closed swap handling; a symlinked path could read outside the project and a FIFO could block the server. | RESOLVED — new `src/server/workspace/safe-read.ts` (`captureLiveFile`): guard-resolves against the workspace root (refuses escapes, ancestor/final symlink, hardlink, reparse point, special file, protected path and case collision BEFORE any bytes), opens once with `O_RDONLY                                                                                                                                                                                                                                                                | O_NOFOLLOW`(+ POSIX`O_NONBLOCK`so a swapped-in FIFO cannot block the synchronous server), re-verifies identity via`fstat`(fail-closed`identity-race` on replace-by-rename/symlink swap), enforces an 8 MiB pre-read bound (`too-large`before reading), refuses non-regular files (directory/FIFO/char/block/socket), and closes the fd in`finally`(no leak). Both the`resolution.ts`live-base capture and the`conflict-report.ts` live/proposed reads route through it. Unit-tested (`tests/unit/safe-read.test.ts`: guard escape, directory target, final symlink/reparse, ELOOP substitution, oversized-before-read, identity-race, fd-leak) + integration (`finding 1`: a non-regular-file or oversized live target is refused fail-closed — 409, no history row, source proposal NOT superseded). |
| 2   | Flow left the run in `awaiting_acceptance` while reviewer dispatch is gated on `reviewing` — the fresh proposal could never obtain verified review.                                                                                                                                    | RESOLVED — added the `awaiting_acceptance → reviewing` lifecycle edge; `createResolutionProposal` transitions the run to `reviewing` (with a `decisionVersionAfter` bump and a `run.transitioned` audit event) so the new proposal flows through the service-owned review pipeline. Integration (`finding 2`) proves the `reviewing` transition + decision-version bump and that the fresh proposal stays non-terminal (not superseded/accepted/rejected — still needs its own verified review + acceptance).                                    |
| 3   | Absent live file recorded `undefined` base identity → F6-1 preflight refused the fresh proposal as `base-unrecorded`.                                                                                                                                                                  | RESOLVED — absent live base now records an explicit `{ kind: 'absent' }` identity. Tested THROUGH the actual `preflightProposal` (no `base-unrecorded` conflict) with originals untouched.                                                                                                                                                                                                                                                                                                                                                       |
| 4   | Resolved postimage omitted `contentStore: true`, so a missing/corrupt resolution object could pass preflight and authorize intent.                                                                                                                                                     | RESOLVED — resolved postimage identity persists `contentStore: true`; the actual acceptance preflight verifies the object. Tested through `preflightProposal`: present → no `missing-content`; object removed → exactly one `missing-content` conflict (fail closed).                                                                                                                                                                                                                                                                            |
| 5   | Resolving a subset of source paths silently dropped the unresolved operations from the superseded proposal.                                                                                                                                                                            | RESOLVED — every non-resolved source operation is retained with its original identities (absent base/proposed sides carried as ABSENT, never fabricated). Tested: multi-path retain with a null base (new file) + null proposed (delete) identity preserved verbatim.                                                                                                                                                                                                                                                                            |
| 6a  | `SideReport` exposed only digest/size/state, not the base/current/proposed versions F6-3 requires.                                                                                                                                                                                     | RESOLVED — `SideReport` exposes bounded safe content previews (≤ 4096 chars, truncation-marked) with explicit `not-stored`/`binary`/`too-large`/`read-error` states. Tested (`finding-6a`): truncation + withheld preview for not-stored sides.                                                                                                                                                                                                                                                                                                  |
| 6b  | No production callers / API routes / product presentation / CSRF / E2E.                                                                                                                                                                                                                | RE-SCOPED to F6-5 — §F6-3 requires presenting versions + merge/resolution behavior and does NOT include authenticated routes or UI; §F6-5 explicitly owns "authenticated, keyboard-accessible views of conflict and recovery status," "safe resolution," and "permission … denial." Building the authenticated HTTP surface + product UI + E2E in F6-3 would be the silent scope expansion the project guidance forbids. F6-3 delivers the consumed primitives (report + resolution) at ≥90% coverage; F6-5 wires them into the product surface. |

Net (as attempted): findings 1, 2, 3, 4, 5, 6a addressed with tests through
the real preflight/apply and safe-read paths; 6b re-scoped to its owning slice
with plan-section justification (not silently dropped or expanded). The
re-review (request `9bcb65fc`, HEAD `5e86ef7`) returned REVIEW_FAILED —
findings 1, 3 and 5 are addressed only at the live-path / identity level
(the deeper store-object, base-byte-publication and operation-kind
requirements remain open as new findings N3, N1, N2), and the safe-read
remediation itself has a growth-bound bug (N4). See "Re-review results".

## Re-review results (attempt-2, request `9bcb65fc-1e3a-49c2-ba9e-477dce04d112`)

Reviewer t20 reviewed exact HEAD `5e86ef7ff1dd9a1531e6bc1d5c0760e9e7265f2e`
(diff vs `245d5e0`), independently ran the four F6-3 suites (108 passed), and
returned **REVIEW_FAILED with 4 P1 findings** (receipt
`F6-mailbox/9bcb65fc-…-d112.json`, journaled `receipt_verified`; reviewer noted
HEAD was two local commits ahead of the remote-tracking branch — expected, the
F6-3 commits are unpushed). All four are OPEN and require a fresh bounded
remediation slice:

| #   | Location                                               | Finding (abridged — full text in the receipt)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| --- | ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| N1  | `resolution.ts:238-269,357-381`; `dispatch.ts:529-564` | The new base identity records the captured live digest but never **stores** the captured live bytes. On central drift the digest has no proposal-content object, so service-owned reviewer dispatch (which requires + verifies the exact base object) transitions the proposal to `reviewing` but it can never obtain a verified review. Publish + durably reference the captured base bytes before assembling the proposal; test actual dispatch through fresh verified approval + acceptance with previously-unstored drifted live content. (Deepens original finding 3.)                                                                           |
| N2  | `resolution.ts:396-454`                                | Carrying unresolved path identities into one new `file_edit` intent changes every retained operation kind and collapses grouping — a carried delete/move becomes `file_edit`; create/delete/move source semantics and paired paths are lost. The test checks only identity JSON and misses that the operation itself changed. Retain original operation kinds + grouping (or refuse partial resolution when not representable); test reviewer/apply semantics for mixed edit/create/delete/move. (Deepens original finding 5.)                                                                                                                        |
| N3  | `resolution.ts:265-286`; `conflict-report.ts:250-288`  | Base and proposed **store** objects still use `readStoredContent`, which joins an unvalidated digest and calls unbounded pathname `readFileSync`. Corrupt/adversarial store objects can follow symlinks, block on special files, load without limit, or return bytes that do not match the advertised digest; those bytes may appear in previews or be used as merge input. Route through the existing bounded verified content-object reader, validate digest syntax, verify digest/size before exposing or merging; add corruption/link/oversized/special-file tests. (Deepens original finding 1 — the store-object path, not just the live path.) |
| N4  | `safe-read.ts:126-145`                                 | The `fstat` size check before `readFileSync(fd)` does not bound the read if another process grows the already-open file after `fstat` (`readFileSync` consumes to EOF). The capture can exceed the stated 8 MiB limit and return the size from an earlier snapshot rather than the bytes actually hashed. Read at most `maxBytes`+sentinel through the verified descriptor, refuse growth / inconsistent size+metadata; add a deterministic growth-during-read regression. (Bug in the original finding 1 remediation.)                                                                                                                               |

The verification evidence below was accurate for the code state reviewed at
`5e86ef7`; it does **not** imply the four findings are resolved. Outcome for
this slice = `review_remediation` (4 open P1 findings, empty dispositions per
protocol).

## N1–N4 remediation (this continuation slice)

All four findings from re-review `9bcb65fc` (HEAD `5e86ef7`) are remediated
below with regression tests; originals are still never modified.

- **N1 — publish the captured base bytes.** `resolution.ts` §6 now stores the
  captured live (possibly drifted) base bytes via `storeProposedContent` and
  records the base identity as `{ kind: 'file', digest, size,
executable, contentStore: true }` of the CAPTURED bytes (or an explicit
  `{ kind: 'absent' }` when the live file is absent). The fresh proposal's base
  side therefore resolves to a real, digest-verified store object — the exact
  precondition service-owned reviewer dispatch (`review/dispatch.ts`
  `readVerifiedContentObject`) requires — so a drifted base can obtain a verified
  review instead of stranding the proposal in `reviewing`. Test `N1`
  (asserts the resolved base identity is the captured drifted digest marked
  `contentStore`, and that `readVerifiedStoredContent` returns those bytes).
- **N2 — preserve operation kinds + grouping.** `resolution.ts` §6b/§7b now
  groups every unresolved source operation by its SOURCE `operationId` and
  retains each group under its ORIGINAL operation kind (reused from the §4
  `pathMap`, not collapsed into `file_edit`): a carried `file_delete`/`file_move`
  stays that kind with its absent postimage carried ABSENT (never fabricated),
  and a multi-path edit stays grouped under one retained operation. Test `N2`
  (asserts pathB/pathC share one retained operation id distinct from the
  resolution intent, kinds `file_edit`/`file_edit`/`file_delete` survive, and the
  delete's postimage stays null).
- **N3 — bounded verified store-object reads.** `resolution.ts` (base/proposed
  reads) and `conflict-report.ts` (preview + merge inputs) now read store objects
  through `content-store.ts` `readVerifiedStoredContent`: it validates the digest
  syntax, opens through the guarded/`O_NOFOLLOW` descriptor path, reads at most
  the bound (`DEFAULT_CONTENT_MAX_BYTES` = 8 MiB), and REFUSES oversized objects,
  bytes whose digest does not match, and symlinks/special files — so corrupt or
  adversarial store objects can no longer be exposed in previews or fed to a
  merge. Tests: the `readVerifiedStoredContent` describe block (ok bytes;
  oversized refuse; corrupted-digest refuse; invalid-digest refuse; 8 MiB bound).
- **N4 — safe-read growth bound.** `safe-read.ts` `captureLiveFile` replaced the
  post-`fstat` `readFileSync(fd)` (which consumes to EOF and could exceed the
  bound if the file grows after `fstat`) with a bounded `readSync` loop reading at
  most `maxBytes`+1 (sentinel) and refusing growth (`bytesRead > maxBytes` →
  `too-large`) or an inconsistent size (`bytesRead !== stats.size` →
  `identity-race`). Regression coverage in `tests/unit/safe-read.test.ts`
  (oversized-before-read, identity-race).

## Finding #1–#2 remediation (re-review `5d0ba0fe`, HEAD `9592b34`)

The follow-up re-review `5d0ba0fe-9647-4c04-8c48-022bc1d48a75` at HEAD `9592b34`
(the N1–N4 remediation commit) returned REVIEW_FAILED with two further P1
findings. Both are remediated below with regression tests; originals are still
never modified.

- **Finding #1 — unbounded / followable content-leaf open
  (`content-store.ts` `readBoundedContentBytes`).** The bounded reader
  `lstat`-checked a regular file and then opened the _pathname_ with
  `openSync(path, 'r')` — no `O_NONBLOCK`, no `O_NOFOLLOW`. On POSIX an attacker
  swapping the leaf for a FIFO between `lstat` and `open` blocks the synchronous
  event loop indefinitely (a FIFO open without `O_NONBLOCK` blocks until a writer
  appears) before `fstat` can reject it; both conflict reporting and resolution
  call this reader, including inside the resolution write transaction. Fix: open
  the leaf with `O_RDONLY | O_NOFOLLOW | (win32 ? 0 : O_NONBLOCK)` so a
  symlink/FIFO/socket swap fails closed (`ELOOP`/`ENXIO`) and can never block,
  while the existing `fstat` dev/ino identity check still refuses a regular-file
  swap that succeeds. `O_NONBLOCK` is a no-op on a regular file, so the normal
  path is unaffected; this mirrors the F6-1 safe-read capture guard. Regression
  tests (`content-store.test.ts`): (a) a controlled special-file swap at the
  content leaf is refused fail-closed (runs on every host — Windows has no FIFOs,
  so a controlled `fstatSync` swap stands in for the `lstat`→`open` race);
  (b) the open carries `O_NOFOLLOW` and (POSIX) `O_NONBLOCK`, asserted by
  capturing the `openSync` flags, `skipIf(win32)`.
- **Finding #2 — multi-path source-operation split / reorder (`resolution.ts`).**
  Partially resolving a path from a multi-path source operation (i) placed
  resolved paths in a new shared `file_edit` intent and the remaining paths in a
  _different_ retained intent — splitting the source grouping — and (ii) placed
  all resolved paths ahead of all retained operations — reordering the source
  plan, so a mixed multi-path or order-dependent change could have different
  semantics after resolution even though unresolved paths were carried. Fix:
  emit exactly one fresh intent per SOURCE `operationId`, in SOURCE order; each
  intent carries ALL of that source operation's paths, with resolved paths taking
  the new postimage and retained/unresolved paths keeping their original
  identities (an absent postimage stays absent, never fabricated). The intent's
  kind is the source operation's kind (a carried `file_delete`/`file_move` stays
  that kind), and the `resolution` / `resolution-retain` authorized input is
  attached to an intent only when that source operation actually carries a
  resolution. `assembleProposal` then sees one intent per source operation in
  source order, so the assembled proposal and apply plan preserve the source
  grouping and ordering. Regression tests
  (`f6-3-conflict-resolution.test.ts`): (a) a partially-resolved multi-path
  operation keeps the resolved and retained paths of the SAME source operation
  under one fresh operation id (the resolved path is no longer split from its
  retained siblings) while a distinct source operation (the delete) stays
  separate and its kind survives; (b) a new "preserves SOURCE operation order"
  test resolves only the middle of three single-path edits and asserts the
  assembled proposal lists the paths in source order (X, Y, Z — the resolved Y is
  not hoisted ahead), with three distinct operation ids, correct per-path
  postimages, and the original workspace file Y untouched.

## efc9fd61 remediation (re-review `efc9fd61`, HEAD `93ee438`)

The follow-up re-review `efc9fd61-…` at HEAD `93ee438` (the Finding #1–#2
remediation commit) returned REVIEW_FAILED with **one remaining P1**:

> `resolution.ts:234-257,378-390,443-467` — a resolved path always retains its
> SOURCE operation kind even when the recaptured LIVE existence changes (a
> `file_create` whose target APPEARED keeps `file_create` with a file base;
> a `file_edit` whose target was DELETED keeps `file_edit` with an absent
> base). The proposal then carries contradictory semantics and the derived
> apply plan invokes create-on-existing / edit-on-absent, which the plan
> REFUSES — so those resolutions can never safely complete. Fix: re-propose
> with the correct explicit operation kind preserving grouping/order, OR
> refuse unsupported existence-changing resolutions with an actionable
> conflict; add F6-1 resolution→review→apply-plan tests for both cases.

This slice remediates it in commit `9decfe1` by doing BOTH the reviewer's
preferred options — re-derive the kind AND refuse the unrepresentable case:

- **Re-derive the operation kind from the recaptured live base**
  (`resolution.ts` §6). A per-path `reDerivedKindByPath` map records, for each
  resolved path, the kind that matches the base the resolution actually
  RECORDS: an ABSENT live base (deleted original) records an explicit absent
  before-identity → the operation is a **`file_create`**; a PRESENT live base
  (appeared or unchanged original) records a file before-identity → the
  operation is a **`file_edit`**. The carried intent (§7) adopts this re-derived
  kind instead of the source kind, so the proposal never carries a kind that
  contradicts its own recorded base and the derived apply plan is non-refusing.
- **Refuse unrepresentable existence changes.** When the resolved paths of ONE
  source operation recapture to CONFLICTING kinds (one deleted, one present — a
  single operation cannot both create and edit), the resolution is REFUSED with
  an actionable typed conflict (`resolutionRefusedError`) naming the operation
  and the conflicting kinds, with NO side effects (the refusal rolls the whole
  write transaction back: source untouched, no history row). The actor must
  resolve each path in its own proposal.
- Grouping and order are preserved unchanged from the Finding #2 remediation
  (one fresh intent per source `operationId`, in source order); only the KIND
  of a resolution-carrying intent is re-derived.

Regression tests (`tests/integration/f6-3-conflict-resolution.test.ts`,
describe block "createResolutionProposal — re-derived operation kind (F6-3
review efc9fd61)") cover BOTH reviewer cases plus the refusal, each asserted
through the recorded base identity AND the derived apply-plan kind:
(a) a `file_create` source whose target APPEARED re-derives to `file_edit`
(edit, not create-on-existing); (b) a `file_edit` source whose target was
DELETED re-derives to `file_create` (create, not edit-on-absent); (c) a source
operation whose resolved paths recapture to conflicting kinds (`file_edit` +
`file_create`) is refused with an actionable "conflicting operation kinds"
conflict and leaves the source proposal unsuperseded with no history row.

## c03fdf6e remediation (fresh review @ HEAD `014e699`; iteration 0004 attempt-4)

The fresh independent review of the complete F6-3 slice at exact HEAD `014e699`
(request `c03fdf6e-fd15-4513-b134-a2431ba3a316`, reviewer t20) returned
REVIEW_FAILED with 4 findings (3 P1 + 1 P2). The reviewer confirmed the slice's
positive contracts (guarded bounded live/stored reads, explicit absent-base and
content-store identities, source operation order/grouping, the fresh immutable
proposal + reviewing transition, bounded previews, single-path create/edit
remapping and refusal when both conflicting paths are explicitly selected, and
workspace originals preserved) and re-ran the four F6-3 Vitest suites (121
passed) plus the coverage gate from the existing report (154 modules ≥90%). The
4 findings are remediated in this slice on top of `014e699`:

- **P1-1 — partial multi-path operation kind** (`src/server/runs/resolution.ts`):
  the re-derived `intentKind` was computed only from the selected/resolved paths
  and then applied to retained siblings carrying their original bases, so a
  two-path `file_edit` resolving only the deleted path emitted `file_create` for
  both. The emitted kind is now validated against the **complete** operation
  including retained identities; a resolved path whose re-derived kind conflicts
  with a retained sibling's kind is refused (`resolutionRefusedError`, 409)
  before any publish.
- **P1-2 — filesystem rollback on refusal** (`resolution.ts`,
  `src/server/workspace/content-store.ts`): the conflicting-kind refusal happened
  **after** content-store publication, orphaning digest files (SQLite cannot roll
  back filesystem side effects). `storeProposedContent` now reports `created`, the
  command tracks every freshly created object and **compensating-cleans** them on
  rollback (best-effort; never masks the original error); dedup-reused objects are
  never tracked, so rollback cannot strand a shared reference. Design recorded in
  **ADR 0016** (`docs/decisions/0016-f6-3-resolution-content-rollback-and-reviewability.md`);
  publish-after-commit and temporary staging were rejected because the record-time
  fence `assertContentBytesPresent` requires the objects during the transaction.
- **P1-3 — reviewer-delivery reviewability** (`resolution.ts`): a resolution could
  supersede a reviewable source and leave the fresh proposal ineligible for
  verified review (an explicit replacement >192 KiB, a base+replacement pair
  > 192 KiB, or a binary recaptured base). `assertReviewableResolvedContent` now
  > validates the resolved postimage and each recaptured base against the **actual**
  > reviewer-delivery contract (`REVIEW_PROPOSAL_CONTENT_LIMIT_BYTES` = 192 KiB,
  > strict UTF-8 round-trip, and the aggregate bound) **before** publishing or
  > superseding, raising a 409 that leaves the reviewable source intact.
- **P2-4 — unavailable postimage reporting**
  (`src/server/workspace/conflict-report.ts`): an unchanged live base with a
  missing/unreadable proposed object reported `clean-three-way` / "applies
  cleanly". The clean branch now checks postimage availability first and reports a
  `content-conflict` with the reason "the proposed postimage is unavailable
  (STATE)…" before the operator decides.

**Tests (red-first, derived from each finding):** 8 regression tests appended to
`tests/integration/f6-3-conflict-resolution.test.ts` in a new describe
`createResolutionProposal — c03fdf6e remediation`: P1-1 partial multi-path kind
conflict refusal (proposal stays `proposed`, no `f6_resolutions` row); P1-2
rollback leaves **no** orphaned digest files (and a dedup-reused object survives
rollback); P1-3 oversize replacement / oversize base+replacement pair / binary
recaptured base each refused 409 before supersede; P2-4 unchanged-base + missing
postimage reports `content-conflict` (control: stored postimage reports
`clean-three-way`).

**Verification (this slice):** `npx tsc --noEmit` clean; `eslint --max-warnings 0`
clean on all changed files; prettier clean; F6-3 four-suite run **126 passed /
1 skipped**; full `npm run test:coverage` **passed** — vitest exited 0 (whole
suite green) and `node scripts/check-coverage.mjs` printed "all 154 production
modules meet 90% thresholds (inventory complete, metrics valid)" (Statements
97.51%, Branches 94.05%, Functions 99.19%, Lines 97.49%). The `c03fdf6e`
re-review verdict is **PENDING** — F6-3 is marked complete only after a fresh
independent review passes the resulting new HEAD (older reviews do not approve a
new HEAD).

## 24e225af remediation (fresh review @ HEAD `fe7662f`; iteration 0004 attempt-5)

The fresh independent review of the complete F6-3 slice at exact HEAD `fe7662f`
(request `24e225af-5d9a-4190-a729-971080c12eb8`, reviewer t20) returned
REVIEW_FAILED with 3 findings (2 P1 + 1 P2). The reviewer re-ran the four
requested suites plus the text-merge and safe-read suites (170 passed,
1 skipped) and re-ran the coverage gate against the existing report (all 154
production modules met both 90% thresholds); it confirmed the positive
contracts (prior partial-operation contradiction refused, direct kind-conflict
cleanup preserves deduplicated objects, per-path reviewer limits enforced,
unchanged-file report flags unavailable postimages) and reproduced two of the
findings with temporary integration probes (removed after execution). The
3 findings are remediated in this slice on top of `fe7662f`:

- **P1 — aggregate reviewer-delivery budget** (`src/server/runs/resolution.ts`,
  `src/server/review/dispatch.ts`): reviewability was validated one path at a
  time, but verified dispatch enforces the 192 KiB bound across the _entire_
  candidate proposal including retained paths, so two ~100 KiB replacements in
  one proposal could supersede a reviewable source even though dispatch's byte
  budget would reject the result. Validation now checks the **full candidate**
  (every path, retained included) against the same delivery validator dispatch
  uses (aggregate 192 KiB, per-object bound, strict UTF-8 round-trip) **before**
  publishing or superseding; an over-budget candidate is refused (409) leaving
  the reviewable source intact.
- **P1 — transaction-scoped filesystem compensation**
  (`src/server/runs/resolution.ts`, `src/server/db/transaction.ts`,
  `src/server/workspace/content-store.ts`): compensating cleanup of freshly
  published content-store objects was tied to the resolution _call's_ catch, not
  the _owning transaction's_ rollback. A successful nested resolution followed
  by an outer throw rolled back the proposal/history but orphaned both published
  byte objects; and for a direct refusal the cleanup ran after SQLite released
  its write lock, so another connection could reuse a digest in the window before
  unlink. Compensation is now registered against the **outermost write
  transaction** via `registerRollbackCleanup(app, cleanup)` and runs **before
  ROLLBACK** while the `BEGIN IMMEDIATE` lock is still held; the cleanup list is
  held in a local (and the WeakMap) so the transaction's catch iterates it
  directly. Committed transactions discard the cleanups (published objects are
  referenced by committed state). Design recorded in **ADR 0017**
  (`docs/decisions/0017-f6-3-aggregate-reviewability-budget-and-transaction-scoped-compensation.md`).
- **P2 — create-branch postimage classification**
  (`src/server/workspace/conflict-report.ts`): the unavailable-postimage guard
  covered only an unchanged _existing_ file. A `file_create` whose target has no
  live file and an unavailable proposed object entered the earlier
  `clean-three-way` branch with no reason. The missing/unreadable-postimage
  classification now also applies to the create branch, reporting a
  `content-conflict` with an explicit reason before the operator decides.

**Tests (red-first, derived from each finding):** four regression tests appended
to `tests/integration/f6-3-conflict-resolution.test.ts` (P1 aggregate: two
~100 KiB replacements in one proposal refused before supersede, source stays
reviewable; P1 transaction: a successful nested resolution followed by an outer
throw leaves **no** orphaned digest files, and a direct-refusal cleanup runs
under the lock; P2 create: a create with no live file + unavailable proposed
object reports `content-conflict` with a reason, control: available postimage
reports `clean-three-way`), plus two focused unit tests in
`tests/unit/transaction.test.ts` (`registerRollbackCleanup` is a no-op outside a
tracked write transaction, and runs the registered cleanup **before** ROLLBACK
when the transaction aborts).

**Coverage restructure (this slice):** `src/server/db/transaction.ts` was at
85% branches (17/20) after the F2 addition — below the per-module 90% gate.
The unreachable `rollbackCleanups.get(app) ?? []` fallback in the transaction
catch was removed by capturing the cleanup list in a local before the `try` (the
outermost transaction always sets it, so every reachable catch path sees a
defined list), and the previously-uncovered `registerRollbackCleanup` no-op
branch (called outside a transaction) is now exercised by a unit test.
`transaction.ts` is now **100% lines / 94.44% branches (17/18) / 100%
functions / 100% statements**; the single remaining uncovered branch is the
pre-existing dead `pendingEvents.get(app) ?? []` fallback in
`dispatchCommittedEvents` (line 99, F5-6 code, unchanged by this slice).

**Verification (this slice):** `npx tsc --noEmit` clean;
`eslint --max-warnings 0` clean on all changed files; `tests/unit/transaction.test.ts`
**15 passed**; full `npm run test:coverage` **passed** — vitest exited 0 (whole
suite green) and `node scripts/check-coverage.mjs` printed "all 154 production
modules meet 90% thresholds (inventory complete, metrics valid)" (Statements
97.5%, Branches 94.05%, Functions 99.13%, Lines 97.48%). The `24e225af`
re-review came back as request `5417278f-b417-47f3-a712-9531126043d5`
(**REVIEW_FAILED**, 2 P1 findings) at HEAD `ac401de` — see the
`5417278f remediation` section below; F6-3 is marked complete only after a fresh
independent review passes the resulting new HEAD (older reviews do not approve a
new HEAD).

## 5417278f remediation (fresh review @ HEAD `ac401de`; iteration 0004 attempt-6)

The fresh review of the `24e225af` remediation (request
`5417278f-b417-47f3-a712-9531126043d5`, reviewer t20, HEAD `ac401de`, PR #25)
returned **REVIEW_FAILED** with two P1 findings. Both are remediated in this
slice (iteration 0004 **attempt-6**, `dispatch_id`
`09226dca986a4ab9a67b1e385de08cc6`); the reviewer ran the four F6-3 suites
(118 passed) and `coverage-summary.json` passed `check-coverage.mjs` for all 154
production modules at `ac401de`.

### P1-A — source superseded without verifying the assembled candidate

The reviewer reproduced: store both paths' content → remove the retained
`keep.ts` postimage → resolve `pathB` → HTTP 201 / new proposal / `keep.ts`
superseded — while `dispatch(applyPlan(...))` on the new proposal fails
`proposal_content_unavailable` ("no content object is stored at digest …").
`verifyCandidateDelivery` ran only at APPLY (`dispatch.ts:114`), so the F6-3
promise ("any changed base or bytes require a fresh immutable proposal, VERIFIED
review and acceptance") was broken: superseding a reviewable source into a
candidate that delivery verification would reject. The aggregate byte budget
(`c03fdf6e` P1-1) charged only `resolution.ts`'s own `storeProposedContent` calls
and skipped the retained path's pre-existing object, so the budget could pass
while the candidate was undeliverable.

**Fix.** `createResolutionProposal` now verifies the assembled candidate with the
SAME fail-closed delivery validator dispatch uses at apply — `verifyCandidateDelivery`
(exported from `src/server/review/dispatch.ts`, returns a structured
`{ ok, code?, reason?, operationEntries? }`) — BEFORE the source is superseded
(`resolution.ts` §8). A refused candidate raises `resolutionRefusedError` (409);
because the whole operation runs inside one `withWriteTransaction` and the
refusal throws inside it, the supersede + `f6_resolutions` INSERT + any published
objects all roll back, so the source proposal is preserved. The retained-path
existence check (`§7`) remains a cheap early guard; `verifyCandidateDelivery` is
the authoritative content-object check (it reads each proposed identity's digest
and fails closed on a missing object, which the budget-only charge skipped).

### P1-B — compensating cleanup ran a second pass outside the rollback lock

The `c03fdf6e` P1-2 fix wrapped `withWriteTransaction` in a `try/catch` that ran
`cleanupPublishedContent(publishedDigests)` a SECOND time on every failure path,
on a map that was never cleared after the rollback hook already consumed it. That
second pass ran AFTER `ROLLBACK` released the lock, so a separate-connection
publisher recreating + registering the same digest in that window could have its
object deleted by the stale second unlink.

**Fix.** The `try/catch` wrapper and the second `cleanupPublishedContent` pass
are REMOVED. Compensating cleanup is tied to the OWNING transaction's rollback
hook ALONE (registered via `registerRollbackCleanup`, run BEFORE `ROLLBACK` while
the `BEGIN IMMEDIATE` lock is held — the sole cleanup site). The publisher-recreate
race window no longer exists. The rollback hook only deletes digests the
resolution NEWLY created (`created === true`); dedup-reused objects
(`created === false`, e.g. a publisher's pre-existing object) are never tracked,
so resolution cleanup can never delete an object it did not create.

### Regression tests

Two integration tests added to
`tests/integration/f6-3-conflict-resolution.test.ts` (describe `5417278f
remediation`):

- **P1-A** `refuses a resolution whose RETAINED path postimage is missing, before
superseding the source` — reproduces the reviewer probe EXACTLY (store both
  paths' content, `rmSync` the retained path's postimage object, resolve the other
  path) and asserts 409 `no content object is stored`, the source proposal stays
  `proposed` (NOT superseded), `f6_resolutions` count 0, and no new proposal
  persists (whole transaction rolled back). Uses `verifyCandidateDelivery` (the
  real dispatch validator), not a re-implementation.
- **P1-B** `rollback hook compensates newly published objects and never deletes a
publisher pre-existing object` — a publisher pre-publishes object X (the digest
  the resolution dedups against for pathA) and the base; a rolled-back resolution
  pathB resolves to a NEW object Y. Asserts the rollback hook compensated (Y is
  deleted) AND the publisher's pre-existing X survives (resolution cleanup never
  deletes an object it did not newly create — dedup reuse is untracked). The full
  multi-connection publisher-recreate race (interleaving a separate-connection
  publisher between the hook pass and the removed catch pass) is a concurrency
  window a deterministic single-threaded integration test cannot reproduce; the fix
  removes the second pass entirely (no window), and this test guards the
  dedup-tracking + compensation guarantees that make a publisher's object safe.

### Dispatch record (attempt-5 → attempt-6)

Attempt-5 (iteration 0004, `dispatch_id` `c19c6d96…`) completed cleanly: its
`dispatch.json`, `submitted.json`, `result.json` and `remediation.json` (the
`review_remediation` handoff reporting review `5417278f`'s REVIEW_FAILED with the
two P1 findings as the open items) are all present. There is **no** orphan
`started.json` and **no** driver re-dispatch anomaly. The current iteration is
0004 **attempt-6**, `dispatch_id` `09226dca986a4ab9a67b1e385de08cc6` — its
`dispatch.json`, `submitted.json` and `started.json` all match. This attempt-6
slice remediates both `5417278f` P1 findings and requests a fresh review against
the resulting new HEAD. (An earlier draft of this section mis-described attempt-5
as an orphan `started.json` with an empty `remediation.json` and cited a
`dispatch_id` `5202a8d5…` that does not exist anywhere in the run state;
it is corrected here.)

## Verification results (actual)

Commands (run from the worktree root `D:\DEV\ai-command-center-port\workflows\f6`):

- `npx tsc --noEmit` → exit 0.
- `npx eslint --max-warnings 0 <every changed/added source + test file>` → exit 0.
- F6-3 suites (incl. the `safe-read` and `content-store` unit suites): `npx
vitest run tests/unit/f6-3-text-merge.test.ts
tests/integration/f6-3-conflict-resolution.test.ts
tests/integration/f6-3-resolution-merge-branch.test.ts tests/unit/safe-read.test.ts
tests/unit/content-store.test.ts`
  → **5 files, 127 passed | 1 skipped (128)** (the single skip is the POSIX-only
  `O_NONBLOCK`/`O_NOFOLLOW` flag assertion, `skipIf(win32)` on this host). The
  three added tests are the efc9fd61 re-derived-operation-kind regressions.
- Full suite + gate: `npm run test:coverage` → **126 files, 2669 passed |
  10 skipped (2679), 0 failed**; `coverage:check` → **all 154 production
  modules meet the ≥90% thresholds (0 violations)**.
- 24e225af remediation re-run (this slice, HEAD = remediation commit): `npx
vitest run tests/unit/transaction.test.ts` → **15 passed**; `npm run
 test:coverage` → vitest exit 0 + **all 154 production modules meet the ≥90%
  thresholds (0 violations)**; `transaction.ts` now 100% lines /
  94.44% branches (17/18) / 100% functions / 100% statements.
- 5417278f remediation re-run (attempt-6, this slice): F6-3 suite `npx vitest
run tests/integration/f6-3-conflict-resolution.test.ts` → **87 passed** (was 86;
  the +1 is the P1-3 oversize-recaptured-live-base coverage test); `npx tsc
--noEmit` → exit 0; `npx eslint --max-warnings 0 src/server/runs/resolution.ts
src/server/review/dispatch.ts
tests/integration/f6-3-conflict-resolution.test.ts` → exit 0; `npm run
test:coverage` → **all 154 production modules meet the ≥90% thresholds (0
  violations)**; `resolution.ts` now 97.02% lines (163/168) / **90.14% branches
  (128/142)** / 100% functions; `dispatch.ts` 97.58% lines (364/373) / 90.12%
  branches (292/324) / 97.22% functions (35/36).

Per-module coverage (full-suite run, `coverage/coverage-summary.json`);
gate target is ≥90% lines AND branches (and functions/statements) per
first-party module:

| Module                                       | Lines            | Branches         | Functions |
| -------------------------------------------- | ---------------- | ---------------- | --------- |
| `src/server/workspace/text-merge.ts`         | 100% (53/53)     | 97.87% (46/47)   | 100%      |
| `src/server/workspace/conflict-report.ts`    | 95.6% (87/91)    | 92.92% (92/99)   | 100%      |
| `src/server/runs/resolution.ts`              | 97.02% (163/168) | 90.14% (128/142) | 100%      |
| `src/server/workspace/content-store.ts`      | 100% (65/65)     | 97.61% (41/42)   | 100%      |
| `src/server/workspace/safe-read.ts`          | 100% (42/42)     | 97.72% (43/44)   | 100%      |
| `src/server/db/migrations-f6-resolutions.ts` | 100% (1/1)       | 100% (0/0)       | 100%      |

All six F6-3 modules (including `safe-read.ts` and `content-store.ts`, added
or extended during remediation) meet the ≥90% lines/branches per-module gate.

Remaining uncovered branch arms are defensive / race / platform guards
unreachable through the public API with valid input, recorded here as the
narrowly justified set (no gate exclusion is used or needed — each module
still passes ≥90% branches):

- `resolution.ts` (128/142 = 90.14% branches; 14 uncovered): defensive / race /
  platform guards plus the `verifyCandidateDelivery` refusal/error arms added by
  the 5417278f P1-A fix. The validator's `{ ok:false }` refusal path IS exercised
  by the P1-A regression test; the residual uncovered arms are the same class of
  defensive guards as before — `run === undefined` and `project === undefined`
  (FK-constrained rows always exist); `kindRow?.kind ?? 'file_edit'` RHS;
  the `liveCapture.status === 'identity-race'` consumer arm (race detection is
  unit-covered in `safe-read.test.ts`); `source.plan_revision_id ?? undefined`
  RHS; and `input.actor ?? deps.actor ?? 'unknown'` fallbacks. The P1-3
  oversize-recaptured-live-base guard (`resolution.ts:160`) is now COVERED by
  the new attempt-6 regression test; the efc9fd61 kind re-derivation branches
  (`reDerivedKindByPath`, `intentKind` adoption, conflicting-kind refusal) remain
  covered by their three regression tests.
- `conflict-report.ts` (92/99 = 92.92%): 114 `safePreview(bytes === null)`;
  170 `project?.root_path ?? ''` RHS; 175 guard-null conditional;
  184 `kindRow?.kind ?? 'file_edit'` RHS; 365 `run?.state ?? 'unknown'` /
  `deps.now?.() ?? new Date()` RHS.
- `content-store.ts` (41/42 = 97.61%): 278 the `fstat` dev/ino identity-mismatch
  refusal inside `readBoundedContentBytes` (a TOCTOU swap between `lstat` and
  `open` that cannot be deterministically injected; the digest/size/oversize arms
  ARE covered by the N3 tests, and the new P1-A controlled-swap test covers the
  fail-closed refusal at the `open` flags and the non-regular `fstat` arm).
- `safe-read.ts` (43/44 = 97.72%): 111 `process.platform === 'win32' ? 0 :
O_NONBLOCK` — the review/CI host is win32, so the POSIX `O_NONBLOCK` arm is
  the uncovered one; it is reachable only on non-Windows platforms.

The repo-wide `coverage:check` gate now reports **0 violations** — all 154
production modules meet the ≥90% lines/branches/functions/statements thresholds
(`inventory complete, metrics valid`). The 14 pre-existing violations recorded
before the rebase (client LoginForm/RetentionPanel/RunsPanel, board-polling,
commands/gate, db/transaction, progress-log/mutation-backend, provider/client,
review/dispatch, review/retry-dispatch, routes/runs, runs/planner,
worker/correction-handoff, workspace/snapshot) were resolved by the `develop`
changes incorporated via the rebase onto `origin/develop` `ac07814`; no F6-3
module was ever in the violation list, and the six F6-3 modules' coverage in the
table above is unchanged by the rebase. This supersedes the earlier "known-red
`develop` coverage CI (vitest 5.1.2, #26)" note, which no longer applies at the
rebased HEAD.

## Limits / carried forward

- **F6-3 remediated for N1–N4, Finding #1–#2, the efc9fd61 P1, the c03fdf6e
  findings (P1-1..P1-3, P2-4), the 24e225af findings (2 P1 + 1 P2) and the
  5417278f findings (P1-A candidate-delivery verification, P1-B unlocked second
  cleanup pass); the fresh re-review verdict at the new attempt-6 HEAD is
  PENDING.** The 24e225af remediation (see the section
  above) is committed on top of `fe7662f` with ADR 0017, four integration +
  two transaction unit regression tests, and the `transaction.ts` coverage
  restructure (100% lines / 94.44% branches); the full suite and the 90%
  coverage gate are green at the remediation HEAD. F6-3 is marked complete only
  after a fresh independent review passes that HEAD. The c03fdf6e remediation is
  committed on top of `014e699` with ADR 0016 and 8 regression tests. The attempt-2 re-review (`9bcb65fc`, HEAD `5e86ef7`)
  returned 4 P1 findings (N1–N4), remediated in commit `9592b34`. The follow-up
  re-review (`5d0ba0fe`, HEAD `9592b34`) returned 2 P1 findings (content-leaf
  unbounded/followable open; multi-path source-operation split/reorder),
  remediated in commit `93ee438` (see "Finding #1–#2 remediation"). The
  follow-up re-review (`efc9fd61`, HEAD `93ee438`) returned 1 P1 (operation kind
  retained across an existence change), remediated in commit `9decfe1` (see
  "efc9fd61 remediation") with three regression tests. (Historical: at that point
  the HEAD was `9decfe1`, one commit ahead of `origin/feat/f6-integration-recovery`.)
  The branch has since advanced through `014e699` and the c03fdf6e remediation
  recorded above; F6-3 is marked complete only after a fresh review passes the
  final remediation HEAD.
- **Dispatch-record anomaly (RESOLVED by driver re-dispatch — moot).** The
  remediation turn for `9decfe1` was originally dispatched as iteration 0004
  attempt-3 with `dispatch_id` `5d08c7d92ef346c684a8a4755d406fea`, but
  `runs/f6/state/0004/attempt-3/` was left holding ONLY an orphan `started.json`
  (no `dispatch.json`/`submitted.json`/`result.json`, zero journal entries).
  Per `iteration_flow.py` `step()`, an attempt folder with no `dispatch.json` is
  re-dispatched by the driver with a fresh `dispatch_id`. The driver did exactly
  that: this work runs under iteration 0004 **attempt-5**, `dispatch_id`
  `c19c6d96b10749ab8f1c543fdf23680a` (a clean `dispatch.json` + `submitted.json`
  - matching `started.json`), so the orphan `5d08c7d9` record is superseded and
    no developer-side reconciliation was required. The uncertain `5d08c7d9` intent
    was never resent (AGENTS.md / protocol: never resend uncertain intent; never
    delete unrelated records). The re-review of the final HEAD now proceeds under
    the clean attempt-5 dispatch.
- Product surface for conflict/resolution — authenticated HTTP routes, the
  recovery UI, CSRF protection and the E2E proof — belongs to F6-5
  ("authenticated, keyboard-accessible views of conflict and recovery
  status" / "safe resolution" / "permission and stale action denial"), which
  consumes this builder; F6-3 deliberately delivers only the consumed
  primitives to avoid the silent scope expansion AGENTS.md forbids
  (review finding 6b). The apply-intent 409 keeps its reviewed F6-1 shape.
- `git merge-file` label cosmetics use staging file names; markers are a
  suggestion only and are never stored as a proposed postimage.
- Base content for merges must already be in the private content store
  (F5 propose flow stores postimages; base side degrades to identity-only
  exposure and explicit-replace when absent).
