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
