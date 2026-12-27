# Post-M1 P07 — Board projection

D2a desk and D2b attention projections, derived read-only from canonical tables (cards, runs, plan_revisions, run_questions, events) via `src/server/board/projection.ts`; routes in `src/server/routes/board.ts`.

- `GET /api/v1/desk?projectId=<required>&area=&assignee=&state=&pageToken=&limit=` — project-scoped; assignee derived from the latest plan revision's role assignments (no assignee column exists); counts computed before paging; total order queued-first, then queue_order, then card ID. Default limit 50, max 100.
- `GET /api/v1/attention?projectId=&reason=&pageToken=&limit=` — total order by priority (recovery, approval, answer, review), enqueue sequence, enqueued timestamp, request ID; stable resource identity (`question-<id>` or `<reason>-<runId>`).
- `POST /api/v1/attention/search` — guarded read body for conversation-content search; the query never appears in a URL or access log. All projection routes require a session.
- Page tokens bind account scope, filter digest, order and asOfSeq; an unknown or expired token rebuilds from page one.
- Client: `src/client/AttentionPanel.tsx` polls and only advances on a newer `asOfSeq` snapshot, retaining the selected card by stable ID; navigation selects the item's project and card, with the origin recorded for return.

Out of scope (not implemented): P03 Proceed/release, P04 review UI, P06 application, P08 conversation/history, P09 operations.

Tests: `tests/integration/board-projection.test.ts` (red case first: a waiting task in another project is hidden from that project's desk while visible in attention; pagination bound, guarded search, 401), `tests/unit/projection-api.test.ts`.

## Remediation of review 72e4851480614478a6e55da40d7faca2 (REVIEW_FAILED on f696f51)

- Attention is account-wide (no home-project filter), paged via `next`, with counts; generation-scoped snapshots, equal/newer-watermark acceptance, older-snapshot rejection, confirmed data preserved with decisions suspended on poll error.
- Board stores the attention origin and offers a return control; desk projection is fetched and rendered with lane, reason and pending count, preserving selection by card ID.
- Projections derive from all runs/questions per card: distinct identities per question and per state+run+revision; enqueue uses the earliest event; stale-watermark tokens restart from page one; synchronous single-snapshot computation.
- Unread counts are per-actor viewed receipts bound to exact `run-<id>-<stateVersion>` result revisions via `POST /api/v1/attention/viewed` (stored in `app_meta`, no schema migration).
- `limit=0` and negative limits return typed 400 on both GET routes.

## Remediation of review 23d9293f-4d92-4003-aefc-e709635235e6 (REVIEW_FAILED on 43d97c5)

- AttentionPanel captures the live origin via originProvider (project, view, card, focused run, focus target); navigation focuses the exact run/card and return restores project, view, focused run and focus. Polls replace only on strictly newer watermarks; delayed Load more pages are discarded when the snapshot changed.
- Desk is keyed to the selected project, re-fetched on runsTick/polling changes, marked stale on failure, paged via Load more desk, and stale-project responses are ignored.
- POST /api/v1/attention/viewed now requires CSRF and validates the exact `run-<id>-<stateVersion>` against an awaiting_acceptance run (typed 400 otherwise). A client markViewed helper posts with the CSRF token.
- Enqueue identity uses the earliest question.asked event for questions and the earliest run.transitioned into the current state for approvals, inside a single read transaction.
