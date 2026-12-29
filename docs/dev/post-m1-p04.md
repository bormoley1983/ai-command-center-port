# Post-M1 P04 — Review UI (D1c)

Base: fresh develop `e0dd12d1eab663ef5f1c2c1d3ceeb6fb7d042cd4` (PR #42, P03 execution, merged).

## What landed

- `src/server/runs/review-surface.ts` — server-computed, read-only review
  surface: eligible actions by state (plan approve/reject, answer,
  command approve/deny, rerun review, analysis accept/reject, cycle-cap
  decisions), plan-revision summaries with `Superseded` labelling,
  latest proposal digest/operations/checks/reviews, review-cycle
  consumption vs effective budget, reviewer availability, and receipts
  (exact checks + decision records). Final acceptance is offered only
  for analysis-only proposals with a verified approved review on the
  current digest; a model never receives an acceptance action.
- `GET /api/v1/runs/:id/review` (authenticated) in
  `src/server/routes/runs.ts`. `?expectedStateVersion=` pins the read;
  a stale pin returns 409 `{error:'stale_version', reason,
  expectedStateVersion, currentStateVersion, readLink}` — never a
  stale surface.
- `src/client/ReviewSurface.tsx` — renders only server-eligible
  actions. Final acceptance requires a separate confirmation checkbox
  bound to the current digest/version; a stale 409 preserves the
  parent-owned draft answer, clears the confirmation, shows the reason
  and fresh read link, and returns focus to the Review heading.
  Wired into `RunsPanel` for reviewing / awaiting_acceptance / paused,
  with accept via the existing analysis acceptance route, reject via
  the decision route, and rerun via the existing review dispatch route.
- Error detail: `BoardApiError` now carries the parsed error body so
  stale-review payloads reach the component.

## Not implemented (excluded)

P06 application (D1d), P05 writes, P02 launch/placement, P03 execution
drivers, board projection, conversation/history. Full D1c browser
cycle (two-tab stale confirmation, reviewer-outage recovery UI) is
covered at service/route/component level here; the live two-tab
browser journey remains an open gate.

## Tests

`tests/unit/review-surface.test.ts`,
`tests/unit/review-surface-component.test.tsx`,
`tests/integration/review-surface-routes.test.ts` (7 tests).

## Review remediation (t20, request a64467d6-802d-447a-b682-ca58be4bee98)

- Confirmation is now bound to the run/version/digest tuple; a refresh to a
  new revision requires fresh consent (same-mount rerender test).
- Stale GET clears confirmation and drops the old surface; rejection is
  bound to the displayed proposal digest.
- Proposal history is selectable; each proposal shows its own analysis
  result, operations, checks and reviewer outcomes/limitations; only the
  current proposal exposes actions.
- Paused cycle actions are gated by `getCycleCapOptions`; ordinary pauses
  advertise no cycle actions.
- Limitation: no live two-tab Playwright journey was run — no Playwright
  browsers are installed in this environment (`~/.cache/ms-playwright`
  absent). The stale-refusal, draft-preservation, confirmation-clear and
  refocus semantics are covered by the component and route tests; the
  browser job remains an operator/CI gate.

## Remediation notes (attempt-2, HEAD after c579a3d)

- Reviewer status now derives from actual records: active invocation,
  pending reviewer retry schedule (`getPendingRetrySchedule`) and open
  `reviewer_outage` flow issue (`getOpenFlowIssue`); the UI shows retry
  attempt/next time/failure code or outage reason instead of a bare
  unavailable flag.
- Board stale-decision classification (`isStaleDecisionError`) applies to
  both submit and retry paths; a transient failure followed by a
  digest-conflict 409 clears the pending retry.
- Remaining gate: two-tab Playwright journey requires browser-enabled CI
  (no Playwright browsers installed here).

## Remediation notes (attempt-5, review d9dfd512)

- `authorizedAlternatives` now derives from `eligibleReviewerRoutes`
  (retry-dispatch policy, filtered by configured model aliases), not
  the run action list; authorization is kept distinct from
  `reviewerAvailable`. Fixed a pre-existing `no-case-declarations`
  lint error in `review-surface.ts`.
- `readError` now preserves the error body as `detail`, so the stale
  409 reason/readLink reach the ReviewSurface (previously dropped).
- RunsPanel parent-refresh test: confirm digest A, second tab moves
  the run to B, event-driven refresh reads only `expectedStateVersion=8`,
  consent is cleared, then the parent handler accepts B; detail
  refresh failure keeps the current surface.
- P04 two-tab Playwright case (`tests/e2e/p04-review-ui.spec.ts`,
  `--grep P04`): stale refusal, fresh acceptance exactly once, and
  reviewer-outage alternatives. Executed locally with Chromium
  installed: 2 passed.

## Remediation notes (attempt-5, review d9dfd512, continued)

- Full coverage (excluding the pre-existing failing
  tests/integration/f6-4-startup-reconciliation.test.ts, which fails
  the same way at the base commit): 4129 passed / 40 skipped.
  RunsPanel.tsx 94.23% statements / 90.28% branches / 98.93%
  functions / 93.77% lines; ReviewSurface.tsx branches >= 90%.
  `coverage:check` then reports only the pre-existing
  src/server/workspace/reconciliation.ts violations that arise from
  excluding the f6-4 suite.
- Final typecheck, lint, format:check, build and smoke:dist pass;
  P04 Playwright (`--grep P04`) passes 2/2 with Chromium installed.


## Remediation notes (attempt-6, review c6cb80b7)

- P1: tests/e2e/p04-review-ui.spec.ts is now a UI-driven two-tab
  journey: tab 1 confirms analysis A and accepts through the
  displayed control after a second tab replaces it with B, the stale
  digest decision is refused with no persisted decision, polling is
  released and the surface refreshes to B with fresh consent, the
  superseded A stays selectable in proposal history, and B is accepted
  exactly once. A rejection case drives the displayed reject control.
  The settings-writing reviewer-outage case moved to
  tests/e2e/p04-outage.spec.ts under playwright.p04.config.ts
  (sole spec, workers 1, ignored by the main config), asserting the
  outage and alias-filtered alternatives in the rendered UI.
  Chromium `--grep P04`: 2 passed; p04 config: 1 passed. Final gate
  (attempt-6): unit suite excluding the pre-existing failing f6-4
  suite 4130 passed / 40 skipped; global coverage 96.59% statements,
  92.65% branches, 98.78% functions, 96.55% lines; RunsPanel.tsx
  94.65% statements / 90.28% branches / 100% functions / 94.22% lines;
  coverage:check reports only the pre-existing
  src/server/workspace/reconciliation.ts violations from the f6-4
  exclusion; `--workers=1` p04 + runs.spec.ts: 3 passed; full
  `npm run test:e2e` (all projects): 108 passed. A fixed seed clock
  made the two proposals tie on created_at (ordering by id), causing
  intermittent stale-acceptance success; the seed now uses an
  advancing clock.

## Remediation notes (attempt-7, review 7b431b34)

- The two-tab e2e now captures the displayed click's POST to
  /api/v1/runs/:id/acceptance and asserts digest A in the request
  body, HTTP 409 with code `conflict` naming both digests; the
  pinned-refresh stale path asserts `review-stale` and focus on
  `review-heading`; the fresh acceptance asserts exactly one POST
  for digest B, HTTP 200, `duplicate: false`, and `run.transitioned`
  to `accepted` count 0 after refusal / 1 after fresh consent, in
  addition to the accepted-proposal check. Chromium `--grep P04`:
  two-tab case stable across repeated runs.
