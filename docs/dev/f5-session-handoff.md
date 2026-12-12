# F5 session handoff — developer role (verified 2026-12-11, updated post-review-round-4)

Authoritative artifact for a fresh F5 developer session. State below was verified
with commands on 2026-12-11 (not from memory); re-verify with git before acting —
this file can go stale relative to disk.

## Confirmed next task

**F5-1 review round 4 is REMEDIATED; an independent re-review (REVIEW_REQUEST) of
the exact remediated head is pending with the reviewer (t14).** Round 4
(request `29b2df75`, at `5da0c5d`) came back REVIEW_FAILED with the reviewer's
own QA fully green outside the sandbox — the round-3 P2 (incomplete
identities) was confirmed ADDRESSED; two recovery-boundary findings remained:
P1 (an interrupted response BODY could release the single-active barrier while
remote work was still active) and P2 (the abandon decision was not bound to
the invocation the operator reviewed). Both are fixed with acceptance-derived
regression tests (see `docs/dev/f5-1-verified-reviewer.md`, "Review round 4 —
remediation").

What the next session does, in order:

1. **Consume the round-4 re-review event** (mailbox, request id in
   `developer-review-journal.jsonl`): REVIEW_FAILED → remediate per the
   findings, rerun the affected gates, push, request a new review of the new
   exact SHA. REVIEW_PASSED (with QA evidence) → F5-1 is approved for its SHA;
   the merge of PR #19 is the human operator's action — never merge yourself.
2. **After F5-1 approval:** continue the remaining approved F5 scope (F5-2 …
   F5-6) as commits on THIS branch/MR per the operator's standing same-branch
   directive for the full F5 assignment (no intermediate merge between
   subtasks; the plan's merge dependency applies to the F5-7 integration
   stage). F5-2 scope: ADR 0008 (ordinary/extended cycles, three persisted
   cap-pause decisions bound to the proposal digest, durable run-level
   counters) + the outage retry/fallback rules the plan assigns there.
   F5-7 (integration/evidence) follows. The FINAL head (including task-
   documentation updates) must receive independent review and QA before the
   whole assignment is reported ready for human approval.
3. **If no reviewer event arrives:** reconstruct from the mailbox journal
   (`developer-review-journal.jsonl`) and the reviewer's live state before any
   new send; never resend an uncertain delivery.

## Verified state (2026-12-11, post-round-4 remediation)

- Worktree: `D:\DEV\ai-command-center-port\workflows\f5`, branch
  `feat/f5-0-baseline-contracts`. HEAD is the round-4 remediation commit
  (code + regression tests + task-documentation updates); check
  `git rev-parse HEAD` / `git log` for the exact current head. HEAD ==
  `origin/feat/f5-0-baseline-contracts` after the push, working tree clean.
- 9 commits ahead of `origin/develop` (`7160737`): `1a9d35b` (F5-0 inventory +
  ADR cross-refs), `735c508` (review round 1 P1 — outcome-aware gate docs),
  `8870357` (review round 2 — Windows cleanup race + E2E rate-limit isolation),
  `4233945` (F5-1 implementation), `d1bb366` (session handoff + status docs),
  `a36d617` (round-1 remediation), `01b78d4` (round-2 remediation),
  `5da0c5d` (round-3 remediation), + the round-4 remediation commit. PR #19 =
  the accumulated F5-0 + F5-1 MR per the operator's same-branch directive.
- `origin/develop` = `7160737`; approved plan commit `d5289f8` is an ancestor;
  plan file `docs/first-deliverable-pack/f5-development-plan.md` identical at
  both refs.
- Gates green at the round-4 remediated head: typecheck; lint
  (`--max-warnings 0`); test — 67 files, **1406 passed | 1 skipped** (the skip
  is the POSIX-only launch-barrier test, `it.skipIf(win32)`, by design); build;
  coverage — **all 92 production modules ≥ 90%** lines+branches; e2e — 39
  passed (chromium + webkit + firefox); format clean; `git diff --check` clean.
- Main checkout `D:\DEV\ai-command-center-port` sits on a docs branch —
  do not touch it; all F5 work happens in the `-f5` worktree.

## What already exists — REUSE, do not rebuild

- **Response contract**: `src/server/review/response.ts` — versioned (schema
  version literal 1), strict, bounded; inert `evidenceRef` claims vs resolvable
  `observedCheckIds`; control characters rejected via char-code scan.
- **Invocation store**: `src/server/review/invocations.ts` — claim/complete/
  fail/cancel (terminal transitions only from `dispatched`),
  `recordVerifiedReview` (the ONLY writer of the verified link),
  `findVerifiedApprovedReview` (the derived-verification query behind the
  acceptance gate — full invariant set).
- **Dispatch**: `src/server/review/dispatch.ts` — pre-claim gates (local-only
  policy before any claim), existing-probe-gate capability verification,
  read-only context, atomic outcome-aware finalize, `cancelActiveReviewerReview`.
- **Migration v15**: `src/server/db/migrations-reviewer-invocations.ts` —
  `reviewer_invocations` + partial-unique single-active index + nullable
  `reviews.verified_invocation_id`. Registry: `migrations-baseline.ts` (15
  migrations; append-only, runner checksums enforce immutability).
- **Gates**: `acceptRunProposal` (`src/server/commands/orchestration.ts`) and the
  acceptance decision (`src/server/runs/planner.ts`, `kind=acceptance`) both
  require the verified approved review + current digest; `targetDigest` is
  required for accept and enforced for both decisions (closes F5-0 G4).
- **Routes**: `src/server/routes/runs.ts` — `POST /api/v1/runs/:id/review`
  (dispatch trigger; strict-body `preValidation` guard),
  `POST /api/v1/runs/:id/review/cancel`, additive `reviewerInvocation` on run
  detail; reviews carry `verified`/`verifiedInvocationId`
  (`src/server/proposals/store.ts` `REVIEW_COLUMNS` join).
- **Events**: `src/server/board/events.ts` — 7 F5-1 types
  (`proposal.assembled`, `check.recorded`, `review.recorded`,
  `review.invocation.dispatched/.completed/.failed/.cancelled`).
- **Tests**: `tests/unit/review-response.test.ts`,
  `tests/integration/review-invocations.test.ts`,
  `tests/integration/review-dispatch.test.ts`,
  `tests/integration/review-acceptance.test.ts` + updated
  `command-routes.test.ts`, `command-orchestration.test.ts`,
  `run-planner.test.ts`, four migration-assertion files.
- **Records**: `docs/dev/f5-0-baseline-inventory.md` (contract inventory, gaps
  G1-G11), `docs/dev/f5-1-verified-reviewer.md` (F5-1 task record: condition
  dispositions, findings, design record, review-round-1 remediation),
  ADRs 0007/0008 in `docs/decisions/`.
- **Review round 1 remediation (do not rebuild):** content delivery in
  `buildReviewerContext` (`src/server/review/dispatch.ts` — digest-verified
  proposed content, `changeKind`, `REVIEW_PROPOSAL_CONTENT_LIMIT_BYTES`,
  fail-closed content codes); boundary rechecks (`lapsedClaim`, pre-send claim/
  run recheck, terminal-aware error catches); `revalidateSettingsForDispatch`
  (pre-transmission + pre-apply settings/policy revalidation);
  `buildProbeEvidence` (per-alias `capabilityEvidence` + labelled
  `defaultModelChecks`, persisted on completion AND denials);
  `ProbeRoleGate.aliasCapabilities` (`src/server/provider/probe.ts`, additive —
  gate logic unchanged); `failReviewerInvocation` persists `probeEvidence`
  (`src/server/review/invocations.ts`); finalize current-candidate recheck
  (`stale_candidate`).
- **Review round 2 remediation (do not rebuild):** base content snapshots —
  `beforeIdentity` stores the base bytes content-addressed at intent time
  (`src/server/workspace/tools.ts` `beforeIdentity`; create has no base;
  store failures propagate); both-sides delivery in `buildReviewerContext`
  (`baseContent` for edits/deletes/moves, digest-verified, fail closed
  without base evidence); BOUNDED content reads (`readVerifiedContentObject`
  — refuse above the 192 KiB bound before reading, handle-capped read,
  digest/size/UTF-8 verified); per-invocation AbortController registered
  before the final pre-transmission recheck + `RoleCallDeps.signal` composed
  via `AbortSignal.any` (`src/server/review/dispatch.ts`,
  `src/server/provider/client.ts`).
- **Review round 3 remediation (do not rebuild):** durable uncertainty model
  — `uncertain` non-terminal status + `requestReviewerCancellation`
  (idempotent from 'cancelling') + `markUncertainReviewerInvocation` +
  `abandonUncertainReviewerInvocation` + `getNonTerminalReviewerInvocation`
  (`src/server/review/invocations.ts`); v17 index over
  `status IN ('dispatched','cancelling','uncertain')`
  (`src/server/db/migrations-reviewer-uncertain.ts`);
  `roleCallFailureKind` transport-failure classification
  (`src/server/provider/client.ts`); phase-aware `settleLapsed`
  (pre-transmission / in-flight / response-observed) +
  `cancelActiveReviewerReview` (never terminalizes unobserved settlement) +
  `abandonUncertainReviewerReview` (`src/server/review/dispatch.ts`);
  `POST /api/v1/runs/:id/review/abandon` strict-body route
  (`src/server/routes/runs.ts`); events `review.invocation.cancelling` /
  `.uncertain` / `.abandoned` (`src/server/board/events.ts`); incomplete
  operation identity combinations fail closed in `buildReviewerContext`
  (missing proposed/base identity -> typed tampered failure; create requires
  recorded absent base evidence).
- **Review round 4 remediation (do not rebuild):** header-vs-body-completion
  distinction — `response_incomplete` transport-failure kind
  (`src/server/provider/client.ts`: a body that failed mid-read or a
  declared-oversize body refused BEFORE consumption is a LOCAL settlement;
  errors after a FULLY observed response carry no kind); the dispatch routes
  it through the durable-uncertainty path; the abandon decision is BOUND to
  the reviewed invocation — `abandonUncertainReviewerReview` requires
  `invocationId` + atomic compare with the current barrier holder
  (`src/server/review/dispatch.ts`); the abandon route body is
  `{ reason, invocationId }` with the binding in the idempotency intent
  (`src/server/routes/runs.ts`); the run detail exposes the BARRIER-HOLDING
  invocation ('dispatched'/'cancelling'/'uncertain') via
  `getNonTerminalReviewerInvocation` (the recovery target stays visible).

## Gaps and their resolutions (do not reopen without cause)

- **Fastify strict-body stripping** (verified empirically): fastify 5.12.8 /
  Node 26 STRIPS unknown body properties instead of rejecting them despite
  `additionalProperties: false` (required-field violations still 400). The
  review route enforces strictness with an explicit session-first
  `preValidation` guard (old F4 review bodies → 400). The audit of OTHER
  `additionalProperties: false` routes is a recorded FOLLOW-UP recommendation
  (task record Finding 1) — deliberately NOT built in F5-1; raise with the
  operator/reviewer before doing it.
- **Pre-F5-1 event gap**: proposals/checks/reviews recorded before F5-1 have no
  events; F5-1 does not fabricate history. F5-4 owns the reconciliation/backfill
  decision (task record, G7 section).
- **Single-active index constraint**: the v15 partial-unique index covered
  `status='dispatched'`; round 2 added the non-terminal `cancelling` status
  (v16 extended the index); round 3 added the non-terminal `uncertain` status
  (v17 extended the index to `status IN ('dispatched','cancelling','uncertain')`;
  applied migrations are immutable — the extension is a new version). If a
  FUTURE milestone adds another non-terminal status, that migration MUST
  extend/replace the index again (constraint documented in the migration
  headers).
- **F5-0 G8 pipe fix** (unescaped `|` in the inventory table): applied in the
  F5-1 range as dispositioned.

## Resolved design decisions — do NOT re-litigate

- The EXISTING provider role gate is retained as-is (per-alias BOTH tool-calling
  AND structured-output; `src/server/provider/probe.ts:469-492`). No
  reviewer-specific gate; capability denials are recorded fail-closed.
- Outcome-aware acceptance: only a verified `approved` review authorizes
  ordinary acceptance; `changes_requested` → fix cycle or cap pause; `rejected`
  → never acceptance; cycle-cap choices are F5-2's.
- Nullable FK = representation only; verification is derived (full invariant
  set); the link is written only by `recordVerifiedReview`.
- Same-branch delivery (PR #19 accumulates F5-0 + F5-1) per operator directive.
- No new lifecycle edge for legacy/in-flight runs (existing edges provide the
  safe paths; the acceptance refusal is typed + actionable).
- Severity ladder `info|warning|error|critical` (contract decision; changing it
  is a reviewed schema-version bump).

## Out of scope (authoritative sources)

- F5-2 cycle-cap choices + consent UI, F5-3 retry/fallback scheduling, F5-4
  metrics/flow-issues + event reconciliation, F5-5 retention/deletion, F5-6
  progress log — `docs/first-deliverable-pack/f5-development-plan.md` (the
  approved plan; read-only spec ref).
- Patch application (analysis-only acceptance unchanged) — F4 evidence
  `docs/f4-workspace-evidence.md` "Known limits".
- The strict-body audit of other routes — follow-up recommendation only.
- Merging PR #19 — human operator only (AGENTS.md branch workflow).

## Environment pitfalls (this host)

- Run node/npm ONLY via `cmd.exe /c "cd /d D:\DEV\ai-command-center-port\workflows\f5 && ..."`
  (direct node.exe = Access Denied). Git push ONLY via an `execute_code`
  subprocess (`git push` in the terminal tool stalls ~180s on credentials);
  credentials live in Git Credential Manager — never print/log them.
- No `gh` CLI; GitHub REST API works unauthenticated for PR/CI reads.
- Vitest prints `Unrecognized target environment "ES2024"` warnings — noise,
  not failures.
- Windows sandbox cleanup: `rmSync(root, { recursive: true, force: true,
maxRetries: 10, retryDelay: 200 })` (a dying child briefly holds its CWD
  handle; plain rmSync hits EPERM).
- After editing files with python/node scripts, the `patch` tool may hold a
  stale copy — re-read before patching the same file.
- Coverage gate: `npm run test:coverage` (vitest + `scripts/check-coverage.mjs`,
  per-module ≥90%); module inventory auto-grows with new first-party modules.
- Mailbox events: `C:\Users\localadmin\AppData\Local\HerdrFlows\F5-fdebe5f8fc0f4e4eae1982119174783c\`
  — write atomically (temp + rename), read back to verify, exact schema
  (`flow`, `request_id`, `role`, `event`, `commit`, `details`). Never write
  other mailboxes. Event history this flow: F5-0 (f0921aa3, d1459b76, 9848827a,
  d8410210 JOB_DONE), F5-1 inventory (7dd78827 QUESTION → 18400ac8 reviewer
  ANSWER), gap resolution (0e84f649), merge-gate BLOCKED (9a18b209),
  implementation (13ed28ed → continued as 30b622e8 REVIEW_REQUEST @ 4233945),
  F5-1 round 1 (811705e9 REVIEW_REQUEST @ d1bb366 → REVIEW_FAILED, five
  findings), round-1 remediation re-review (0075b427 REVIEW_REQUEST @ a36d617 →
  REVIEW_FAILED, P1-A/P1-B), round-2 remediation re-review (e06c94ae
  REVIEW_REQUEST @ 01b78d4 → REVIEW_FAILED, P1 remote-vs-local settlement /
  P2 incomplete identities), round-3 remediation re-review (29b2df75
  REVIEW_REQUEST @ 5da0c5d → REVIEW_FAILED, P1 interrupted response body /
  P2 unbound abandon decision), round-4 remediation re-review (pending at
  the round-4 head).

## User working style

- Terse directives; expects autonomous continuation without re-confirmation.
- Sequential scope discipline: one scope/MR closed before the next opens.
- The operator merges; references pull requests as "mr" + number; may direct
  same-branch accumulation (as for PR #19) — confirm such directives are
  per-request, not standing.
