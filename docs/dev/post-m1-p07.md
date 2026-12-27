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

## Attempt-4 remediation of review 2d8ffe81-bf5a-4f77-bd0b-07c750f4bfd9 (REVIEW_FAILED on 5d730c8)

- POST /api/v1/attention/viewed now asserts CSRF; missing/mismatched tokens return 403 (integration-asserted). A client Mark viewed action posts the exact resultRef and refreshes via a receipt-aware `viewedRev`, so marking viewed in one tab refreshes unread counts even at an unchanged event watermark.
- Desk rows/tokens are generation- and project-scoped: rows clear on selection change, stale-generation or other-project responses are ignored, and Load more validates generation/project and replaces on a restarted first page.
- Load more (attention and desk) validates the returned watermark: lower watermarks are ignored; restarted first pages replace instead of appending; cursor loss restarts from page one.
- Enqueue identity matches the actual `stateVersion` of the transition into the current state, so a second command approval enqueues at its own transition; recovery summaries include the resume reason.
- Navigation captures the live focused element, selected run, and per-card RunsPanel drafts (goal/answer text), and return restores project, view, focused run, draft, and focus.
- Browser journeys (tests/e2e/board-projection.spec.ts, chromium/firefox/webkit) cover desk project scoping, identical titles, keyboard navigation, and draft preservation; the awaiting_answer journey remains integration-level because E2E does not wire the planner provider.

## Attempt-5 remediation of review 23f2801f-4250-4209-92a7-39834cf21eeb (REVIEW_FAILED on 0436e59)

- Answer drafts are keyed per open question (`runId:questionId`) and restored when the detail/question arrives; goal edits preserve answer drafts, create and answer success clear only the submitted goal or answer key in the parent draft, preserving newer edits and unrelated keys, and the card-switch clear no longer discards restored answers.
- Paused runs surface a `cycleCap` flag when the latest `review.cycle.cap_reached` marker's `pausedAtVersion` binds to the run's current state version; attention and desk show `[cycle cap]`.
- Second-tab marking viewed refreshes via `viewedRev` at an unchanged event watermark (unit-asserted), and a stale desktop session can no longer drop a newer result when navigating back.
- `enqueueForQuestion` returns the earliest `question.asked` event matching the question id; two open questions order by their own asked events (unit-asserted).
- Desktop desk rows are cleared on selection change and stale-generation/other-project responses are ignored; runs-panel answer-draft restoration is jsdom-asserted.

## Attempt-6 remediation of review 494860b3-7457-4e48-8122-c02934fc50c7 (REVIEW_FAILED on c3ec29d)

- Successful create/answer clears only the submitted goal or answer key in the parent draft (draftRef-tracked), preserving newer edits and unrelated keys; failure preserves drafts. Tests cover create/answer success clearing and answer failure preservation.
- Attention navigation passes `actionRef` and `revision`; RunsPanel prefers the matching open question and shows a resolved-link notice when the revision has moved; return restores the actual run (null preserved) and focuses the origin element after render.
- Desk retains confirmed rows within a project across refresh ticks, accepts only newer (or same-watermark, higher-viewedRev) snapshots, and marks stale on failure without dropping rows; load-more replaces on watermark move.
- Attention poll accepts only strictly newer event watermarks or same-watermark higher viewedRev; load-more replaces on watermark move or empty restart and dedupes by requestId.
- Desk unread counts are per resultRef (`unreadCount`); open questions surface in every run state, not only awaiting_answer.

## Attempt-7 remediation (review 2b57c673-5700-4fad-86fd-935b21b42930)

- Draft clearing compares raw input text (not trimmed submission text) and
  only clears local state when it still equals the submitted value, so
  in-flight edits survive success; failure preserves drafts.
- A stale question link (revision moved) no longer falls back to any open
  question: the panel shows the resolved notice and no answer controls.
- RunsPanel reports live manual run selection (`onSelectedRunChange`) so
  attention return restores the older manually selected run.
- Desk: equal-watermark reconnect clears the stale label; stale desk
  actions are disabled; a newer watermark preserves the loaded range
  while a continuation is open; a transient `null` project selection no
  longer resets the watermark; continuations are validated against the
  active token, not the effect generation. A Refresh desk affordance
  exercises these paths.
- Open questions surface on every run state with `answer` reason and
  priority, with `answer` actions only while `awaiting_answer`.

## Attempt-8 remediation (review 18a4d6e7-0511-4c7a-89af-3dc5ef19533f)

- Switching runs clears the targeted actionRef/revision so a question
  from run B never filters run C's questions; normal card entry seeds a
  focusedRun hint so manual selection is recorded and restored.
- Desk preserve-range now marks the preserved range stale instead of
  confirming the unrendered revision as current.
- Attention Load more is generation-bound: a newer continuation
  supersedes an in-flight one, and restart installs bump the snapshot
  version. Mark viewed installs only an exact-watermark receipt with a
  non-decreasing viewedRev, without a stale-poll bypass flag.
- Open questions render read-only (exact question text) on runs in any
  non-awaiting_answer state, keeping the decision independently
  reachable. Cross-project answer journey covered by an integration
  test (answer via API, attention cleared, other project's desk
  unchanged).

## Attempt-9 remediation (review 69f2d968-fc0a-4b05-a76b-9096ee5739f2)

- Attention question links resolve the exact question by ID and run:
  a still-open question stays visible across state-version changes;
  an answered question shows its recorded outcome; an absent question
  at a newer version shows a superseded notice and no answer controls.
- RunsPanel reports auto-selection and creation to the board; the
  board preserves the attention target when the reported run is the
  same one, and pending focus is retained until the detail mounts.
- Desk keeps confirmed and pending revisions separate: a newer
  watermark with an open continuation is held pending and installed
  only on a second sighting, advancing rows and token together;
  continuations discard lower sequences and stale-token failures.
- Attention loadMore discards late lower sequences, guards failures
  by generation/snapshot/token, polls only update last-checked and
  clear errors on install, and Mark viewed invalidates the desk via
  `onViewed`.
- Attention and desk counts now include `active` (actionable,
  non-review requests) alongside pending, unread and distinct cards.

## Attempt-9 remediation (review f40cc3a3-e710-4d63-a590-8f59116b9769, 5 findings)

- Finding 1 (return focus): the origin focus is now tracked on `focusin` from
  the last non-Attention control (`lastFocusRef`); Attention buttons are
  excluded, so answering a question cannot capture the destination control
  as the return target. On return, focus is restored after the detail mounts,
  falling back from the recorded control to `run-<runId>`, then `run-answer`,
  then the board heading.
- Finding 2 (desk revision confirmation): pending revisions are compared by
  the `(asOfSeq, viewedRev)` tuple, so an older receipt at the same watermark
  cannot confirm a newer pending revision. A holding pending revision
  schedules an automatic confirmation fetch after 800ms; on confirmation the
  previously loaded continuation is rebuilt by card ID.
- Finding 3 (unchanged reconnect): an equal `(asOfSeq, viewedRev)` response
  now confirms the current snapshot — clearing the error and advancing
  Last checked — without reinstalling paged rows, and announces the net
  pending change once on reconnection. A late Mark-viewed failure is ignored
  when a newer snapshot has been installed.
- Finding 4 (receipt-versioned continuations): cursor tokens now bind
  `viewedRev` as well as the event sequence; a receipt-only change invalidates
  a continuation and rebuilds from page one. Client continuations replace
  (not append) on a `viewedRev` mismatch.
- Finding 5 (acceptance evidence): the desk journey now asserts distinct
  stable card IDs for identical titles across projects. The provider-gated
  cross-project answer journey remains integration-level (the E2E environment
  does not wire the planner provider, as documented in runs.spec.ts); the
  answer, return, and concurrent-resolution paths are covered by the
  integration and unit suites.

## Attempt-10 remediation (review 5e0e7a33-2ad9-4273-bbf9-d6414f5137bc)

- Focus restoration waits for the origin view's controls to mount and only
  clears the pending target once `document.activeElement` actually lands
  on a candidate; `board-heading` is used only for board origins.
- Desk pending revisions are never replaced by a regression against the
  highest pending tuple; equal confirmed snapshots do not clear the
  stale label while a pending revision is held; pending state clears on
  project change.
- Desk continuation rebuild walks the whole page chain, validating
  project and both revisions on every page, and restarts coherently
  from a fresh first page when an event lands mid-rebuild.
- Attention recovery announces the net pending change once per outage
  against the last confirmed pre-outage count, including recovery via
  equal polls and after a failed Load more.
- A seeded cross-project browser journey (production run stores, no
  provider) opens B from A via Attention, answers, resolves A's
  question in a second tab, and returns to A with draft and focus
  restored. Full suite 3939 passed / 36 skipped; coverage all 217
  modules >= 90%; journeys 9 passed across Chromium, Firefox, WebKit.

## Attempt-11 remediation (review 4e535fd6-bb73-4049-9ab4-802f93ce05e2)

- Desk rebuild validates active project, generation, snapshot and cursor
  after each await before committing; a delayed continuation from a
  superseded generation or project is discarded.
- The rebuild re-fetches exactly the previously displayed range,
  tracked independently of `deskNext` (fully loaded desks with a null
  cursor still rebuild), and re-baselines the comparison after a
  restart so a stable newer revision does not loop.
- Attention resets the recovery notice and announcement guard on every
  outage entry (poll, Load more, Mark viewed), remounts the live region
  via a monotonic counter so identical messages re-announce, and
  clears the notice on healthy repeats. Full suite 3944 passed /
  36 skipped; coverage all 217 modules >= 90%; Chromium and Firefox
  journeys 3/3 each. WebKit's first journey fails identically on the
  clean prior HEAD in this environment (project picker never appears);
  the other two WebKit journeys pass when run individually.

## Attempt-12 remediation (review 08dc7918-ccf5-40c0-bf7d-3b9db10b34b0)

- The desk rebuild is now a single `startDeskRebuild` helper with an
  ownership token (`deskRebuildIdRef`) and an active-token check after
  each await; a delayed fresh first page older than a manually
  installed revision is rejected, and a failed rebuild continuation
  only marks the desk stale while it still owns the rebuild. Load more
  is blocked while a rebuild owns the cursor.
- Confirmation preserves the previously requested depth
  (`deskTargetPagesRef`) until a coherent rebuild commits, and an
  equal refresh resumes a failed rebuild tail instead of silently
  dropping the unconfirmed pages.
- The first WebKit desk journey now passes (3/3 WebKit, 3/3 Chromium,
  3/3 Firefox with `--workers=1` and `--trace=retain-on-failure`); the
  earlier WebKit failure was flaky. Full suite 3949 passed / 36
  skipped; coverage all 217 modules >= 90%.

## Attempt-13 remediation (review 162bc27e-93b4-4e2b-bdbb-42031d759db8)

- Desk rebuild ownership now compares continuations against the live
  baseline (`currentBase`) instead of the original confirmation, so
  a 4-to-5 restart continues coherently at the new tuple instead of
  failing ownership and wedging `deskRebuildActiveRef`. Every exit
  still owned by the rebuild releases it via `releaseOwned`.
- Regression tests now use individually controlled resolve/reject
  deferred fetches: a real 4-to-5 restart with a further cursor and
  manual paging, a viewedRev-only restart, seq 6 asserted visible
  before and immediately after releasing the older seq-5 page, and
  rejection of A's outstanding continuation after B mounts.
- Full suite 3950 passed / 36 skipped; coverage all 217 modules
  > = 90%; Playwright board journeys 9 passed across Chromium,
  > Firefox and WebKit.

## Remediation: review c2a8d636 (attempt 14)

- Finding 1 (High): on rebuild exhaustion (retry bound reached with a cursor
  still outstanding), the success block previously overwrote the requested
  depth with the partial `fetched` count and cleared stale, so an equal
  refresh had no depth gap to resume. The rebuild now retains the previous
  requested range (`deskLoadedPagesRef` untouched) and marks the desk stale,
  so an equal refresh resumes the tail. Regression test: three-page desk,
  three successive mismatches, then a stable equal refresh recovers all
  three pages with exact IDs and no manual paging.
- Finding 2 (Medium): the viewedRev-only restart test previously served
  revision 1 on both the confirmed first page and its continuation. It now
  confirms revision 1 with the continuation deferred, releases the
  continuation at revision 2, and verifies a fresh revision-2 first page
  with a distinct card and cursor is installed and Load more works on the
  remaining cursor.
- Evidence: `npx vitest run tests/unit/board.test.tsx` 71 passed;
  `npm run test:coverage` 3952 passed / 36 skipped, all 217 modules >= 90%;
  lint, `npx tsc --noEmit`, prettier, `npm run build`, `npm run smoke:dist`
  PASS; Playwright `tests/e2e/board-projection.spec.ts --workers=1` 9 passed
  (Chromium, Firefox, WebKit).
