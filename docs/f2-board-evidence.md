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
   - Browser: the Git fixture registers through the real form against
     the COMPILED server and shows the "Git repository" badge + `.git`
     exclusion (`tests/e2e/board.spec.ts` "registers the Git fixture
     through the form…").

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

## Gates (at `9a7937d`)

- `npm run lint`, `npm run format:check`, `npm run typecheck`: OK.
- `npm run test:coverage`: **590/590** tests; ≥90% lines AND branches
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
npm run test:coverage                      # unit + integration (590)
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
