# Post-M1 P07 — Board projection

D2a desk and D2b attention projections, derived read-only from canonical tables (cards, runs, plan_revisions, run_questions, events) via `src/server/board/projection.ts`; routes in `src/server/routes/board.ts`.

- `GET /api/v1/desk?projectId=<required>&area=&assignee=&state=&pageToken=&limit=` — project-scoped; assignee derived from the latest plan revision's role assignments (no assignee column exists); counts computed before paging; total order queued-first, then queue_order, then card ID. Default limit 50, max 100.
- `GET /api/v1/attention?projectId=&reason=&pageToken=&limit=` — total order by priority (recovery, approval, answer, review), enqueue sequence, enqueued timestamp, request ID; stable resource identity (`question-<id>` or `<reason>-<runId>`).
- `POST /api/v1/attention/search` — guarded read body for conversation-content search; the query never appears in a URL or access log. All projection routes require a session.
- Page tokens bind account scope, filter digest, order and asOfSeq; an unknown or expired token rebuilds from page one.
- Client: `src/client/AttentionPanel.tsx` polls and only advances on a newer `asOfSeq` snapshot, retaining the selected card by stable ID; navigation selects the item's project and card, with the origin recorded for return.

Out of scope (not implemented): P03 Proceed/release, P04 review UI, P06 application, P08 conversation/history, P09 operations.

Tests: `tests/integration/board-projection.test.ts` (red case first: a waiting task in another project is hidden from that project's desk while visible in attention; pagination bound, guarded search, 401), `tests/unit/projection-api.test.ts`.
