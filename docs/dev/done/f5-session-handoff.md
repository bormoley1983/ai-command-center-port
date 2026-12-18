> **DONE — archived 2026-12-18. OBSOLETE.** F5 was delivered and merged via PR #19
> (`725c6f1`); this resume guide is no longer needed — do not start a new F5 developer
> session from it. Historical reference only.

# F5 session handoff — developer role (verified 2026-12-12, F5-1 APPROVED)

Authoritative artifact for a fresh F5 developer session. State below was verified
with commands on 2026-12-12 (not from memory); re-verify with git before acting —
this file can go stale relative to disk.

## Review protocol (operator directive, 2026-12-12 — applies to the REST of F5)

**Hermes (the developer) runs ALL tests, builds and QA.** The Codex Tech Lead
reviews the exact commit and the developer's test evidence using READ-ONLY
project inspection — the reviewer must NOT generate or run QA scripts and must
NOT request shell escalation for QA. If evidence is missing, the reviewer names
the exact check to run and the result needed; the developer runs it and reports.
Review decisions come through the existing mailbox (the established
`developer-review-journal.jsonl` + `<request_id>.json` event flow). Review
requests must therefore carry COMPLETE test evidence (commands + observed
results at the exact head).

## Confirmed next task

**F5-1 is APPROVED: REVIEW_PASSED at `effcec2f94218fbaa808fa96899806d5b38b1d7c`**
(round-6 re-review, request `7938fe1a`; reviewer QA all green incl. an
independent byte-boundary probe; no open findings). PR #19 remains OPEN and
UNMERGED — the merge is the human operator's action; never merge it yourself.

**F5-2 (Corrections, cycle limits and user decisions) is APPROVED:
REVIEW_PASSED at `3b9584596e6f3c5526d67e379e8865403e26e381`** (round-5
re-review, request `3f321d55`; qa PASS 9 checks, 0 findings; every finding
across rounds 1–5 — `c601cdb0`, `89525cd8`, `a5fae831`, `ce85f8ce`,
`3f321d55` — was remediated TDD; Hermes supplied all QA, the read-only
protocol held). The approval is recorded (task record
[f5-2-corrections-cycles.md](f5-2-corrections-cycles.md) + status.md) and
the docs checkpoint is committed. PR #19 remains OPEN and UNMERGED — the
merge is the human operator's action; never merge it yourself.

**F5-3 (Reviewer outage and fallback) is SCOPPED + design settled** — task
record [f5-3-outages-retries-fallback.md](f5-3-outages-retries-fallback.md)
(scope, design decisions D1-D6, acceptance map, implementation plan). Key
decisions: retry/fallback settings persist in the SERVICE-WIDE provider
settings singleton (resolves ADR 0008's deferred storage question — the
fallback destinations `reviewerAlternatives` already live there); a
persisted `reviewer_retry_schedule` (migration v19) + a
`processDueRetries(app, now, deps)` scheduler core driven by an advancable
fake clock (restart-safe, deterministic); retries ONLY the retryable
infrastructure outages F5-1 already classifies (`provider_error` /
transmission / `probe_error` — never `stale` / `capability_denied` /
`cancelled` / durable uncertainty); ordered fallback to the next ELIGIBLE
`reviewerAlternatives` candidate with a policy recheck at dispatch, else an
ACTIONABLE PAUSE (a `reviewer_outage` flow issue on the F5-2 `flow_issues`
table); cancellation stops future retries + refuses late responses; NO
silent quota; provider failure stays distinct from findings.

What the next session does, in order:

1. **Implement F5-3 per the task record** (TDD, red-green): migration v19
   (`reviewer_retry_schedule` + the partial unique index) + the provider
   settings retry config (defaults `[5,15,30]` + `60`); the retry-schedule
   store + `processDueRetries`; dispatch integration (schedule a retry on a
   retryable failure, leave state on a non-retryable one); cancellation +
   late-response refusal; the restart tick; the advancable fake-clock
   fixture (F5-0 section 7, shared with F5-2/F5-4); the acceptance tests per
   the task record's mapping. Then the full gates (typecheck/lint/build/
   format/test/coverage ≥90% per module/e2e), commit + push, and request the
   review of the new exact SHA under the read-only protocol below.
2. **Then F5-4 … F5-6 on the same branch/MR, then F5-7** (integration/
   evidence — the FINAL head, including task-documentation updates, must
   receive independent review and QA before the whole assignment is reported
   ready for human approval).
3. **If no reviewer event arrives:** reconstruct from the mailbox journal
   (`developer-review-journal.jsonl`) and the reviewer's live state before
   any new send; never resend an uncertain delivery.

## Verified state (2026-12-12, F5-1 APPROVED at `effcec2`)

- Worktree: `D:\DEV\ai-command-center-port\workflows\f5` (RELOCATED — PR #22
  moved task worktrees to the Git-ignored `workflows/` folder; the old
  `D:\DEV\ai-command-center-port-f5` path NO LONGER EXISTS), branch
  `feat/f5-0-baseline-contracts`. HEAD is the F5-2 head (verify with
  `git rev-parse HEAD`); the F5-1 APPROVED head is
  `effcec2f94218fbaa808fa96899806d5b38b1d7c` (round-6 remediation) with the
  approval-record docs checkpoint `489d1ff` on top. HEAD ==
  `origin/feat/f5-0-baseline-contracts` after each push, working tree clean.
- The branch was REBASED onto the relocated `develop` (`e334d9f`) before
  round 5 — pre-rebase SHAs are SUPERSEDED: F5-1 implementation is now
  `eea7095`, the round-4 remediation content is now `f6273b5`, + `ab1a49d`
  (worktree-path docs). Old SHAs (`4233945`, `d1bb366`, `a36d617`, `01b78d4`,
  `5da0c5d`, `fc3dcbb`) are no longer ancestors — journal/PR references to
  them are historical. PR #19 = the accumulated F5-0 + F5-1 MR per the
  operator's same-branch directive (open, unmerged, mergeable; head verified
  via the GitHub REST API — no `gh` CLI on this host).
- `origin/develop` = `e334d9f`; approved plan commit `d5289f8` is an
  ancestor; plan file `docs/first-deliverable-pack/f5-development-plan.md`
  identical at both refs.
- Gates at the round-4 head (pre-rebase `fc3dcbb`, reviewer-verified): all
  six gates PASS. Round-5 head (`8a815da`, reviewer-verified): all six host
  gates PASS. Round-6 head (`effcec2`, reviewer-verified): all six host gates
  + an independent byte-boundary probe PASS — REVIEW_PASSED, F5-1 approved.
- Main checkout `D:\DEV\ai-command-center-port` sits on a docs branch —
  do not touch it; all F5 work happens in the `workflows/f5` worktree.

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
- **Records**: `docs/dev/done/f5-0-baseline-inventory.md` (contract inventory, gaps
  G1-G11), `docs/dev/done/f5-1-verified-reviewer.md` (F5-1 task record: condition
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
- **Review round 5 remediation (do not rebuild):** ALL statuses through the
  same bounded body consumption — `callRole` reads the response body (same
  `readBounded`, same timeout/abort signal composition) BEFORE the status
  decides: a fully consumed 401/403/other non-2xx stays the existing
  sanitized TERMINAL provider error (no kind); an UNCONSUMED error body
  (failed mid-read — network/abort/timeout/disconnect — or declared-oversize
  refused before consumption) is `response_incomplete` for ANY status ->
  the dispatch's durable-uncertainty path holds the barrier
  (`src/server/provider/client.ts`); state-independent recovery visibility —
  the run detail exposes `getNonTerminalReviewerInvocation(db, id)`
  REGARDLESS of `run.state` (cancelled/paused/failed runs keep the recovery
  target; omitted when there is no holder; the session guard is unchanged;
  no extra secrets; never claims remote settlement)
  (`src/server/routes/runs.ts`). Tests: real 401/403/503 held-body
  (timeout + disconnect + declared-oversize) durable-uncertainty tests,
  complete-error-body terminal tests, client classification tests, and the
  cancelled/paused/restart run-detail visibility + bound/stale abandon +
  anonymous-401 tests (`tests/unit/provider-client.test.ts`,
  `tests/integration/review-dispatch.test.ts`,
  `tests/integration/command-routes.test.ts`).
- **Review round 6 remediation (do not rebuild):** the response byte bound
  is enforced DURING consumption — `readBounded` (`src/server/provider/client.ts`)
  now reads the response through a shared BYTE-COUNTING STREAMING reader for
  ALL statuses: chunks counted in exact bytes (no UTF-16 code-unit drift),
  cap-crossing BEFORE end-of-body fails closed (the local stream is CANCELLED,
  the typed payload error is marked `response_incomplete` -> durable
  uncertainty / barrier); a within-bound body completes (settled — the status
  decides); the declared-oversize refusal, the composed timeout/caller signal
  and the sanitized errors are retained; the old "fully-read oversize =
  terminal" classification is subsumed (any over-cap body trips the counter
  before end-of-body). Tests: real streamed chunked 503 (no Content-Length)
  crossing the cap while the provider holds the connection open -> cap-crossing
  durable uncertainty + barrier holds; a multibyte body over the byte cap
  (code units under it) fails closed on bytes; within-bound multibyte decode
  across chunk edges; the restart test combines public cancellation + restart
  + recovery on a cancelled (non-reviewing) run.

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

## Out of scope for F5-1 (authoritative sources)

- F5-2 cycle-cap choices + consent UI, F5-3 retry/fallback scheduling, F5-4
  metrics/flow-issues + event reconciliation, F5-5 retention/deletion, F5-6
  progress log — `docs/first-deliverable-pack/f5-development-plan.md` (the
  approved plan; read-only spec ref). These are the NEXT approved scopes
  (F5-2 is now current — see "Confirmed next task").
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
  P2 unbound abandon decision), round-4 remediation re-review (0e3cc190
  REVIEW_REQUEST @ fc3dcbb → REVIEW_FAILED, P1 non-success headers treated as
  complete / P2 recovery target hidden when the run leaves reviewing),
  round-5 remediation assistance (9d6d2132 → ANSWER advisory), round-5
  remediation re-review (2438ae56 REVIEW_REQUEST @ 8a815da → REVIEW_FAILED,
  P2 the bound not enforced during consumption + a non-blocking restart
  test gap), round-6 remediation re-review (7938fe1a REVIEW_REQUEST @ effcec2
  → **REVIEW_PASSED** — F5-1 APPROVED; reviewer QA all green incl. an
  independent byte-boundary probe). NOTE:
  pre-rebase SHAs in this history are historical (the branch was rebased
  onto the relocated develop before round 5); the 2026-12-12 session-resume
  reconciliation records are in `developer-review-journal.jsonl`.

## User working style

- Terse directives; expects autonomous continuation without re-confirmation.
- Sequential scope discipline: one scope/MR closed before the next opens.
- The operator merges; references pull requests as "mr" + number; may direct
  same-branch accumulation (as for PR #19) — confirm such directives are
  per-request, not standing.
