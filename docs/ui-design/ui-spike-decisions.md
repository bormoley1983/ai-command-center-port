# UI spike — upstream board interaction decisions (F0 / backlog U2)

Date: 2026-12-05
Upstream reference: [nvlab-pro/ai-command-center @ 91cad1c](https://github.com/nvlab-pro/ai-command-center/tree/91cad1c8f82579df35cc81f33a08ed49f6217dbd/Resources/Mobile) (`index.html`, `app.js` 513 lines, `app.css`, `manifest.webmanifest`). Reviewed revision is the snapshot named in [source reference](../source-analysis/source-reference.md).

Scope: validate upstream board and retry interaction patterns for the port's
same-origin browser UI and record keep/adapt/reject decisions, per the
development plan (F0) and [source reuse plan](../source-analysis/source-reuse.md) ("Existing web
UI: adapt interaction patterns and fixtures"). No upstream code was copied;
this is behavioral analysis. Any F1/F2 code adapted from these patterns must
record attribution here (Apache-2.0, upstream revision above).

## Upstream architecture (observed)

- Single-page vanilla JS, three screens: pairing → board → card.
- Auth: bearer token in `localStorage`, handed over via `?token=*** URL
  query, cleared on 401 back to the pairing screen.
- Updates: full-poll refresh loop — 1500 ms while any card runs, 3000 ms
  idle, paused when the tab is hidden (`visibilitychange` refresh), plus a
  1 s client tick for run clocks from server-provided start timestamps.
- Board: project picker (persisted in `localStorage`), colored stage groups,
  task cards rendered as `<button>` elements (keyboard accessible) with
  marks: awaiting approval, question for you, running + progress, run clock,
  unread, reference.
- Card: message thread (agent/user/system bubbles), markdown-subset
  rendering, approval panel (Allow/Decline bound to a per-request token,
  buttons disabled while deciding), stop button, message composer with
  queue-vs-send label switching.
- Retry/idempotency: remote sends carry `requestID: crypto.randomUUID()`;
  unacknowledged messages persist in `localStorage` and retry as the _same_
  message ("Delivery unconfirmed. Tap Send to retry the same message.").
- Race safety: stale-response guards (`if (state.cardID === id)`) before
  rendering async results; auto-scroll suppressed unless the user is at the
  bottom (80 px threshold).
- Errors: inline issue strip on the card; connection status indicator
  ("Mac online"/"Mac offline"); 401 forces re-auth.
- Safe rendering: everything escaped by default; inline token whitelist
  (code spans, http(s) links only, file references rendered as inert spans,
  never links); code fences escaped.

## Decisions

### KEEP (reuse the pattern in the port)

| #   | Pattern                                                                                            | Port application                                                                                                                             |
| --- | -------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| K1  | Adaptive polling: fast interval while runs are active, slower when idle, refresh on tab visibility | Same mechanism per technical spec: cursor-based event polling, start at 1 s during active/waiting runs, back off when hidden or disconnected |
| K2  | Approval panel bound to a request identity; buttons disabled while deciding                        | Port decisions carry decision IDs and expected run versions; UI disables during the mutation and shows typed errors                          |
| K3  | Stale-response guards before rendering async results                                               | Required with event polling + navigation; compare cursor/card identity before render                                                         |
| K4  | Message idempotency (`requestID`) with retry of the _same_ message                                 | Port mutations carry idempotency keys (technical spec); duplicate key + identical intent returns the original result                         |
| K5  | Card marks information architecture (approval, question, running+progress, clock, unread)          | F2 card list shows lifecycle, pending decisions and latest outcomes per spec                                                                 |
| K6  | Cards as `<button>` elements — keyboard accessible                                                 | F2 board must work "by keyboard and at narrow viewport widths" (spec); keep semantic buttons                                                 |
| K7  | Auto-scroll with at-bottom threshold                                                               | Run/progress log views                                                                                                                       |
| K8  | Inline error strip + connection status indicator                                                   | Port shows typed error envelopes (code, message, correlation ID, retryability)                                                               |
| K9  | Client-side run clocks ticking from server start timestamps                                        | Active-time metrics display (F5)                                                                                                             |
| K10 | Escape-by-default rendering; links restricted to http(s); file references inert                    | Model-controlled text must never become affordances (spec: progress log excludes text that could be mistaken for permission grants)          |
| K11 | Screen/state model board ↔ card with explicit back navigation                                      | F2 navigation structure                                                                                                                      |

### ADAPT (same intent, port-specific mechanism)

| #   | Upstream                                             | Port adaptation                                                                                                                                                                                             |
| --- | ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A1  | Full board/card re-fetch polling                     | Cursor-based `GET /runs/{id}/events?after={seq}&limit={n}`; resync from fresh state snapshot when a cursor expires (technical spec)                                                                         |
| A2  | Bearer token in `localStorage` + `?token=*** handoff | HttpOnly, SameSite=Strict cookies; server-side hashed tokens; CSRF protection on cookie-backed mutations (F1). 401 → login screen (keep the flow, change the mechanism)                                     |
| A3  | `innerHTML` string assembly with manual `escaped()`  | React (pinned stack); default escaping plus explicit link whitelist. The upstream escaping _semantics_ carry over, not the code                                                                             |
| A4  | Hand-rolled markdown subset                          | Keep a minimal hand-rolled subset initially (matches upstream scope: headings, lists, quotes, fences, bold/italic, links, inline code); revisit a vetted library only if F5 needs richer evidence rendering |
| A5  | Poll intervals 1500/3000 ms                          | Spec values: 1 s during active/waiting runs, backoff when hidden/disconnected                                                                                                                               |
| A6  | Project selection persisted in `localStorage`        | Persist per-user selection server-side (app settings) so it survives browsers/devices                                                                                                                       |
| A7  | Unread/pending state in `localStorage`               | Server-authoritative event history; UI derives state from the event stream (DB remains authoritative per spec)                                                                                              |
| A8  | Queue-vs-send label switching                        | Keep the composer states; port adds explicit command approval UI (F4) which upstream lacks                                                                                                                  |

### REJECT (do not carry over)

| #   | Upstream behavior                                                       | Reason                                                                                                        |
| --- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| R1  | Token in `localStorage` and URL query handoff                           | XSS-exfiltratable and leaks via history/referrer; replaced by A2 cookie sessions                              |
| R2  | Bearer `Authorization` header API auth                                  | Spec mandates cookie sessions + CSRF for the loopback UI                                                      |
| R3  | Pairing screen, QR flow, `window.BuroRemote`, relay.js, relay-crypto.js | Remote/relay interoperability is post-M0 (backlog R1/later); M0 is local-first with host-provisioned accounts |
| R4  | `/portrait/` avatar proxy, server-driven `data-theme`                   | Out of M0 scope; revisit with desktop parity work (A3 milestone)                                              |
| R5  | Full innerHTML re-render each poll                                      | Performance, accessibility and focus-loss issues; React state updates replace it                              |
| R6  | Russian UI strings/comments                                             | Port UI is English per spec ("An English responsive board")                                                   |

## Same-origin prototype (F0 evidence)

The port now serves the built client from the Fastify server on the same
origin (static assets + SPA fallback), and the client shell fetches
`/api/v1/info` same-origin with the upstream-style connection status
indicator (K8) and adaptive-poll placeholder (K1 wiring point). This
proves the delivery path F1/F2 build on:

- `GET /` → `dist/client/index.html` (same origin as `/api/v1/*`)
- assets served with immutable caching for hashed filenames
- no CORS, no cross-origin cookies required

F2 replaces the shell with the real board; the spike's decision table above
is the binding input for that work.

## Board + retry prototype (F0 evidence, review item 11)

The client now carries a small SYNTHETIC board prototype
(`src/client/BoardSpike.tsx`) plus a spike-only endpoint
(`POST /api/v1/spike/sync`, `src/server/routes/spike.ts`) that exercises
the kept patterns end to end:

- **K6 (representative interaction):** cards are semantic `<button>`
  elements; clicking a card moves it between the Backlog and Done
  columns (Playwright-verified).
- **K4 (idempotent retry with stable request identity):** "Sync" submits
  with `crypto.randomUUID()`; the endpoint deterministically fails the
  first attempt (retryable 503 envelope — the lost-response situation
  K4 exists for). "Retry" re-sends the SAME requestId; the server
  applies the update exactly once and repeats return the original
  result (`applied: false, duplicate: true`). Key reuse with a
  different intent is a 409.
- **K2 (disabled during mutation):** the action button is disabled
  while the sync is in flight.
- **K8 (inline error strip + recovery):** a failed sync shows the
  retryable message and the truncated request identity; retry recovers
  visibly ("Synced" + applied counter).

Playwright (`tests/e2e/board-spike.spec.ts`, compiled server) asserts:
the retry resolves to ONE logical update (applied counter = 1), the UI
recovers, both attempts carry the same requestId, and every request
uses the app origin. jsdom component tests
(`tests/unit/client-app.test.tsx`) and endpoint integration tests
(`tests/integration/spike-sync.test.ts`) cover the same contract.

Attribution: behavioral patterns only (no upstream code copied). The
full board arrives with F2, which removes this prototype and its spike
endpoint together; the decision table above is the binding input.

## Attribution

No source files were copied or translated in this spike. If F1/F2 code
derives from the patterns above, add entries to the attribution ledger with
upstream URL, revision `91cad1c8f82579df35cc81f33a08ed49f6217dbd`, file
paths and modifications, per [source reuse plan](../source-analysis/source-reuse.md) and the
Apache-2.0 notices in [LICENSE](../../LICENSE).
