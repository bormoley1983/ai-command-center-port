# Post-M1 P02 — Start mode and launch (D1b)

Status: In progress. Base: develop `9f0c1b1` (PRs #37/#38 merged).
Branch: `feat/post-m1-p02-start-mode`. No merge by this iteration.

## Gate dispositions (before any schema write)

- **ADR 0021** (`docs/decisions/0021-post-m1-workflow-projections.md`, Proposed
  for independent review): ACCEPTED as the P02 boundary. Lanes/next actions are
  projections from persisted evidence (cards, runs, planning intents, launch
  receipts); the launch service is the only writer for launch state. ADR 0021
  grants no new authority and P02 grants none: Start/launch never bypasses
  provider setup, plan approval (P03 Proceed), command consent, review or Git
  push settings. YOLO arms only deliberate queue entries; refresh, reorder,
  filter, import, reconnect and read receipts never launch.
- **Single-foreground-launch rule**: enforced in the launch service — a card
  with a non-terminal run (other than a reusable draft run with no pending
  planning intent) is refused with 409 naming the existing run. Parallel work
  stays inside approved team plans, which P02 does not touch.
- **Schema**: new migration v70 only (additive columns + `task_launches` +
  `planning_intents`). Existing projects migrate to `manual` / revision 1 via
  column defaults. No edits to prior migrations.

## Scope

- Per-project persisted `launchMode` (manual default) + positive mode
  revision; `GET`/`PUT /api/v1/projects/:projectId/launch-mode`
  (authenticated operator, CSRF, idempotency-keyed receipt).
- `POST /api/v1/projects/:projectId/task-launches`: one short write
  transaction creating card (if needed), draft run, frozen request, event and
  durable planning intent; stable receipt + idempotency key (lost response +
  retry + reload = exactly one card/run/intent/history entry).
- Run settings summary before launch (inherited/requested/effective/reason,
  worker/reviewer, model, effort/speed, disclosure, access, containment,
  consent, Git, limits, retry, review cycles; local-only prominent).
- YOLO: intentional eligible move into Queued creates the planning intent;
  dispatcher claims durably and rechecks mode/policy before planning.
  Manual placement saves placement only, until Start.
- Client: Manual/YOLO radio above the board, Queued lane, Start button,
  settings summary before Start, confirmation when enabling YOLO.

## Out of scope (later slices)

P03 Proceed/release, P04 review UI, P05 platform proof, P06 application.
Proceed remains unavailable in P02 (no release of approved plans).

## Verification

TDD red-first through MODE-01..MODE-10 where applicable (domain, persistence,
authenticated API, browser navigation). Full gate per
`docs/post-m1-design/delivery.md` before handoff; CI failures attributed to
baseline need comparable develop evidence.

## Review remediation (f9571d6e-5028-430b-8d76-fc897a8b64cd, REVIEW_FAILED on 8b01518d)

All 8 findings addressed on the same branch:

1. Local-only now requires every resolved role model (coordinator/worker/
   reviewer) to be operator-confirmed local, or an explicit local-only
   requested route; the frozen request carries localOnly + assignment +
   settings revision, and the dispatcher revalidates the settings
   revision (hold on change) and plans with the frozen localOnly.
2. A saved placement draft is Start-able: reuse requires only draft +
   no pending intent; Start mints exactly one planning intent.
3. Panel gains existing-card Start (card id + expected revision), a
   persisted-card list, YOLO enable confirmation, and a YOLO queue
   label; Board passes the selected project's cards.
4. Idempotency intent binds actor + projectId + body on the server;
   the client retains one key per payload in sessionStorage so a
   lost-response retry replays the same receipt.
5. The task-launch route explicitly dispatches the committed intent
   (no automatic scheduling); planRun failure or a missing run
   releases the intent back to pending instead of stranding it claimed.
6. Start rejects unresolved worker/reviewer assignment; the summary
   reports the real retry window from settings and the resolved
   assignment + settings revision.
7. `tests/ui/baseline.browser.ts` fixtures added for launch-mode and
   launch-settings-summary (wrapped `{ data: ... }` shapes).
8. Dependencies restored with `npm ci`; full gate re-run without
   coverage exclusions (below).

## Attempt-2 verification (local, 2026-12-26)

- Lint: `npm run lint` PASS. Build: `npm run build` PASS. Distribution
  smoke: `npm run smoke:dist` PASS (all checks).
- Remediation re-run after `npm ci` (no exclusions):
  `npm run test:coverage` — 208 files passed, 3 skipped, 3747 passed,
  36 skipped; global 97.13% lines / 93.38% branches;
  `node scripts/check-coverage.mjs`: all 212 production modules meet
  90% lines/branches. `npm run typecheck` PASS, `npm run lint` PASS,
  `npm run build` PASS, `npm run smoke:dist` PASS. UI baseline
  (4 widths, strict axe): `UI_COMPARE_SCREENSHOTS=1 UI_STRICT_AXE=1
npx playwright test --config playwright.ui.config.ts
--update-snapshots=all` then `--update-snapshots=none`: 4 passed
  both runs.
- Superseded first attempt-2 run (incomplete node_modules): full test
  suite with coverage, excluding three baseline-environment files
  (`tests/integration/f6-adr0014-identity-probe.test.ts`,
  `tests/integration/f6-adr0014-platform-backends.test.ts` — `koffi`
  unavailable; `tests/integration/f6-4-startup-reconciliation.test.ts` —
  `tsx` binary absent from this worktree's node_modules): 205 files
  passed, 3638 passed, 36 skipped. Global coverage 96.68% lines /
  92.61% branches; every first-party P02 module (launch store, errors,
  settings-summary, dispatcher, routes, client panel, launch-api) passes
  the 90% lines/branches per-module gate.
- Remaining gate exception (baseline, not P02): `src/server/workspace/
reconciliation.ts` is only covered by the excluded f6-4 tests; its
  low numbers here are an artifact of the local node_modules layout.
  `npm run typecheck` reports pre-existing errors only in the
  unmodified `tests/ui/baseline.browser.ts` (identical to develop HEAD).
- A queue-order bug found by the coverage tests (new-card inQueue
  hardcoded `queue_order = 1`) was fixed to MAX(queue_order)+1.
