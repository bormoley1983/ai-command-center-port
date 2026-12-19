# F6-6 slice 2 — M0-06 to M0-08 revision-pinned evidence matrix

- Slice: F6-6, second bounded slice (M0-06–M0-08 only). M0-09–M0-11 are out of
  scope for this slice and are not claimed by it. M0-01–M0-05 are covered by
  `docs/f6-6-m0-01-05-evidence.md` (REVIEW_PASSED at `1298200`).
- Candidate HEAD: `1298200ae6612efe950c63c1be9dd0d0dd3d1bd3`
  (branch `feat/f6-integration-recovery`).
- Criteria source: `docs/first-deliverable-pack/development-plan.md` § Acceptance
  matrix; F6-6 section of `docs/first-deliverable-pack/f6-development-plan.md`.
- Rule: an entry is `VERIFIED` only where automated evidence exists at the
  candidate HEAD. Human-gated or browser-E2E evidence that has not been
  collected is recorded as `GAP` — never claimed.

## Execution provenance

- This slice changed no production code. The full gate at the parent revision
  (`1ce874f`) is recorded in the M0-01–M0-05 matrix; the guard test for this
  slice is added in this commit and run before it is pinned.
- Browser E2E results at this candidate were **not** collected in this turn;
  rows requiring them are `PARTIAL`, not `VERIFIED`. The F5 provider-backed
  full-lifecycle browser evidence and M0-06 usable browser triggering path are
  documented deferred follow-ups in `docs/backlog.md` (V5 Review and outcome).

## Matrix

| Case  | Criterion (summary)                                                                                                                                                                                                                                                   | Evidence at candidate HEAD                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Status                                                                                |
| ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| M0-06 | Complete an analysis-only attempt and a patch attempt. Force worker corrections through the ordinary and extended review limits. Exercise reviewer outage, same-route fallback, denied fallback and user cancellation. Check reviewer has no write or command tool    | F5 deterministic evidence: `docs/dev/done/f5-1-verified-reviewer.md` (read-only reviewer), `docs/dev/done/f5-2-corrections-cycles.md`, `docs/dev/done/f5-3-outages-retries-fallback.md`. Tests: `tests/integration/worker-correction-routes.test.ts`, `tests/integration/worker-correction-handoff.test.ts`, `tests/unit/worker-correction-response.test.ts`, `tests/integration/cycle-decisions.test.ts`, `tests/integration/fix-cycle-diff.test.ts`, `tests/integration/review-dispatch.test.ts`, `tests/integration/review-invocations.test.ts`. Provider-backed full-lifecycle browser E2E (correction/outage/fallback/cancellation) and the M0-06 usable browser triggering path: **not collected** — deferred follow-ups in `docs/backlog.md` | PARTIAL — API/state-transition verified; provider-backed browser E2E GAP              |
| M0-07 | Accept a current proposal and compare exact resulting bytes. Reject another and preserve history and original patch-target files. Recheck Git index, branch and user modifications. Show warning and record explicit consent for unresolved findings or failed checks | F5 acceptance evidence: `docs/dev/done/f5-5-acceptance.md`. Tests: `tests/integration/review-acceptance.test.ts`, `tests/integration/f6-3-conflict-resolution.test.ts`, `tests/integration/f6-3-resolution-merge-branch.test.ts`, `tests/integration/workspace-proposals.test.ts`, `tests/integration/f6-2-apply.test.ts`, `tests/integration/f6-2-identity-safety.test.ts`. Browser E2E and Git/non-Git filesystem assertion run at this candidate: **not collected**                                                                                                                                                                                                                                                                              | PARTIAL — API/filesystem assertions verified; browser E2E GAP                         |
| M0-08 | Modify an original between review and apply, then between apply preflight and a write. Show comparison and require a new review and acceptance for a resolved revision. Inject mid-batch failure and intervening edit before rollback                                 | Tests: `tests/unit/f6-1-preflight.test.ts`, `tests/integration/f6-2-identity-safety.test.ts`, `tests/integration/f6-2-apply.test.ts`, `tests/integration/f6-2-rollback.test.ts`, `tests/integration/f6-3-conflict-resolution.test.ts`. Per-file fault injection and digest assertions are covered by the F6-1/F6-2 suites above; the recovered path report at this candidate was **not collected** as a standalone artifact                                                                                                                                                                                                                                                                                                                         | PARTIAL — fault-injection/digest tests verified; standalone recovered-path report GAP |

## Known gaps carried forward (not claimed)

1. M0-06 provider-backed full-lifecycle browser E2E and usable browser
   triggering path (deferred follow-ups in `docs/backlog.md`).
2. M0-07 browser E2E / Git + non-Git filesystem assertion run at this
   candidate; M0-08 standalone recovered path report.
3. M0-09–M0-11: separate F6-6 slices; M0-11 additionally requires a
   sanitized offline Windows manual run.
