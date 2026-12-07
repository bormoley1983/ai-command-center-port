# F2 board & workspace — M0-02 evidence (first deliverable)

Status: **F2 complete** — the F2 half of acceptance row M0-02
(`docs/first-deliverable-pack/development-plan.md`) is evidenced below.
The snapshot-comparison half ("compare approved snapshot to eligible live
files") lands with **F4** and is deliberately NOT claimed here
(development-plan rule: no unimplemented items as complete).

Branch: `feat/f2-board-workspace` (base `cdc367a` = merged `origin/develop`).

## Commit chain

| Commit    | Scope                                                                      |
| --------- | -------------------------------------------------------------------------- |
| `d59291c` | F2.1 workspace registration — canonical identity, exclusions, migration v3 |
| `6e25643` | F2.2 board persistence — cards, attempts, events, idempotency ledger (v4)  |
| `a7c201b` | F2.3 board API — projects, cards, attempts, cursor events                  |
| `8c4d76d` | F2.4 board UI — real board replaces the spike; spike removed               |
| `9a7937d` | F2.5 M0-02 acceptance evidence — integration + browser story               |
| `2007ec1` | F2.5 evidence doc                                                          |
| `16ca728` | Review remediation — all seven P2 findings (see below)                     |

## Review remediation (independent review of `2007ec1`)

All seven P2 findings fixed on this branch; evidence per finding:

1. **Only one project registerable in the browser** — the registration
   form is now reachable once projects exist via an "Add project" action
   (toggle + Cancel); the freshly registered project is selected.
   Covered by `board.test.tsx` (Add project describe) and the E2E test
   "registers a Git fixture AND a non-Git directory through the UI".
2. **Switching projects could leave actions bound to the previous
   record** — project and card controls render only when the loaded
   record matches the current selection (`detail.project.id ===
selectedProjectId`, `cardDetail.card.id === view.cardId`); loading
   indicators cover the mismatch. Covered by the "hides controls of the
   previous project" test + the K3 stale guards.
3. **Failed refresh could strand the board stale under "Live"** — the
   poller advances the cursor only after the consumer applied the events
   (`onEvents` rejection holds the cursor and re-delivers at the active
   interval); a `project.registered` event reloads the project list
   (other-tab registrations become visible). Covered by
   `board-polling.test.ts` (cursor-hold) + `board.test.tsx`
   (project.registered reload).
4. **Polls could overlap and move the cursor backwards** — single flight:
   only one poll request in flight; visibility/active-state changes
   during a poll apply at the end of the tick. Covered by
   `board-polling.test.ts` (single-flight + active-flip tests).
5. **Detail GET could recreate a deleted workspace directory** — probes
   never create directories (`resolveProbeDir` returns undefined for a
   missing dir → fail-closed `unproven`); the snapshot reports an
   unavailable root explicitly. Covered by `capabilities.test.ts`
   (missing probe directory) + `board-routes.test.ts` (unavailable root
   not recreated).
6. **Private-data guard could check the wrong directory** — the guard
   and the reported exclusion derive from the ACTIVE database
   (`privateDataDirFor(db)`), not `config.dbPath`; in-memory databases
   skip the guard (nothing persistent to protect). Covered by
   `workspace.test.ts` + `workspace-registration.test.ts` (active-db
   guard).
7. **Expired/revoked session left the board open** — any board request
   401 notifies the app shell, which re-probes the session and falls
   back to the login view. Covered by `board-api.test.ts` (handler on 401) + `client-auth.test.tsx` (login view fallback).

## Criteria → evidence

M0-02 (F2 half): "Add Git with staged, modified and untracked files and a
non-Git directory. Reject duplicate aliases and overlapping roots. Restart
and recover board/card data." Plus the F2 exit criteria: event reconnect
recovers ordering; actions remain available at narrow viewport and by
keyboard.

1. **Git fixture (staged/modified/untracked) + non-Git directory**
   - Fixture shape asserted from real `git status --porcelain -uall`:
     `A  src/staged.txt`, ` M src/app.txt`, `?? scratch/notes.txt`
     (`tests/integration/m0-02-acceptance.test.ts` §1; harness
     `tests/fixtures/harness.ts` `createGitProject`).
   - Both register through the production API with the correct
     `gitDetected` flag; the Git project's presented exclusions cover
     `.git` (`m0-02-acceptance.test.ts` §3; also
     `tests/integration/workspace-registration.test.ts`).
   - Browser: the Git fixture AND a non-Git directory register through
     the real form against the COMPILED server (one browser test, F2
     review finding 1); the Git fixture shows the "Git repository" badge
     - `.git` exclusion (`tests/e2e/board.spec.ts` "registers a Git
       fixture AND a non-Git directory through the UI").

2. **Duplicate aliases and overlapping roots rejected consistently**
   - Duplicate alias → 409 `conflict` "already registered"; duplicate
     root → 409; nested/overlapping root → 409 "overlaps"
     (`m0-02-acceptance.test.ts` §4; `tests/integration/board-routes.test.ts`).
   - Unit-level: conflict error strip + correlation id (`tests/unit/board.test.tsx`).

3. **Restart recovers board/card data**
   - Server closed and a fresh `createServer` booted over the SAME
     database file: the pre-restart session survives (persisted rows),
     both projects recover with `gitDetected` preserved, cards recover
     in both projects, and the finished attempt's history + result
     summary survive (`m0-02-acceptance.test.ts` §6).
   - DB-level recovery (open/close/reopen) additionally covered by
     `tests/integration/board-persistence.test.ts`.

4. **Event reconnect recovers ordering**
   - Cursor polling resumes from the persisted cursor: nothing new is
     re-delivered, a post-restart mutation appends exactly one new
     event with `seq` strictly greater than the cursor, and pages are
     strictly ascending with no gaps/duplicates
     (`m0-02-acceptance.test.ts` §7; `board-routes.test.ts` cursor
     tests; `tests/unit/board-polling.test.ts` cursor retention +
     cancelled-guard tests).

5. **Actions available at narrow viewport and by keyboard**
   - Narrow viewport (400 px < 40rem breakpoint): the card grid
     computes to a SINGLE column and the card remains visible and
     clickable (`tests/e2e/board.spec.ts` "keeps actions available at
     a narrow viewport").
   - Keyboard: a card opens by focus + Enter alone, and the card
     screen's back button works by keyboard
     (`board.spec.ts` "opens a card with the keyboard alone (K6)");
     cards are semantic `<button>`s with visible focus
     (`src/client/board.css`, `tests/unit/board.test.tsx`).

## UI spike decisions compliance

`docs/ui-spike-decisions.md` (binding): K1–K11 kept, A1–A8 adapted,
R1–R6 rejected. Adaptive cursor polling (1 s active / 3 s idle / 5 s
hidden+disconnected, `activeSignal` reschedule), stale-response guards
(generation counters, deferred-response tests), same-key retry (K4),
inline error strip + connection status (K8), board↔card navigation
(K11). The BoardSpike prototype, spike route and spike tests were
REMOVED in `8c4d76d` (per the decisions doc + backlog U2).

## Gates (at `16ca728`, review remediation)

- `npm run lint`, `npm run format:check`, `npm run typecheck`: OK.
- `npm run test:coverage`: **605/605** tests; ≥90% lines AND branches
  globally and per first-party module (coverage-gate script enforces).
- `npm run build`: OK.
- E2E (chromium): **10/10** (4 auth + 4 board + 2 smoke) against the
  compiled server. Firefox/WebKit browsers are not installed in the
  local worktree (`npx playwright install` not run here); CI installs
  all browsers (`npx playwright install --with-deps`) and runs the
  full matrix — CI is the authoritative cross-browser evidence.

## Reproduce

```
npm ci
npm run test:coverage                      # unit + integration (605)
npx playwright test --project=chromium     # E2E (needs dist build)
```

## Environment

- Windows 11, Node v26.13.1, git 2.53.0.windows.3.
- Known tooling hazard (documented in-code where it applies): this
  machine's write pipeline redacts credential-shaped literals to `***`;
  test credentials are assembled at runtime and idempotency-key header
  objects use bracket assignment. See
  `src/client/board-api.ts` and `tests/integration/m0-02-acceptance.test.ts`
  comments.
