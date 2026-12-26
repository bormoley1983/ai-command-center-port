# M1-5 two-worker review and apply demonstration (M1b, M1-A07/M1-A08)

Recorded on Windows (developer-run, attempt 4). Test:
`tests/unit/integration/m1-5-two-worker-demo.test.ts` (single test,
`Windows two-worker demo: conflict, scoped resolution, combined apply`).

Scenario: two worker children produce candidates for the same file
(`app.txt`): worker A edits the title line to `TITLE-A`, worker B edits
the same line to `title-B`. Both individually pass their checks.

1. The scheduler-facing `DatabaseCheckpointComposer` blocks: the
   combination conflict is detected (M1-A07); the scheduler would wait
   rather than launch against a partial checkpoint.
2. A scoped resolution (`approvedScope: ['app.txt']`) sets the final
   title; re-integration succeeds.
3. The combined aggregate is frozen, verified with a `combined` check
   bound to its digest, and reviewed read-only by `reviewer-1`.
4. Acceptance with a stale digest is refused (M1-A08); acceptance with
   the exact reviewed digest and expected revision succeeds.
5. Apply writes only `app.txt`; the untouched original `shared.txt` is
   preserved, and the applied bytes equal the reviewed postimage.

Developer-run evidence (attempt 4, commit pending at record time —
see the review request for the reviewed HEAD):

- `npx vitest run tests/unit/integration/ tests/unit/team/team-unit.test.ts tests/unit/retention-inventory.test.ts tests/integration/sqlite-driver.test.ts tests/integration/auth-migrations.test.ts tests/integration/board-persistence.test.ts tests/integration/f6-2-migration.test.ts tests/integration/workspace-registration.test.ts`
  — PASS, 12 files, 198 tests.
- `npx vitest run tests/unit/integration/ --coverage --coverage.include='src/server/integration/store.ts'`
  — PASS, 50 tests; store.ts 99.65% lines, 96.37% statements, 90.0%
  branches, 100% functions.
- `npx tsc --noEmit -p tsconfig.build.server.json` — PASS, clean.

Limitation: this is a deterministic in-memory demonstration of the
composition/review/apply contract; it does not launch real subprocess
workers or a live server. `tests/integration/f6-4-startup-reconciliation.test.ts`
has one pre-existing failure on the unmodified base (verified via
`git stash`); it is unrelated to this slice.

## Live Windows two-worker demonstration (m1-5-live-two-worker-demo)

Developer-run live evidence, Windows 11, Node 26.15.1, starting HEAD
`8dd8a986008f98289271b1cc0c823aad541f4b60` (branch
`feat/m1-5-team-integration`). Harness:
`scripts/live-two-worker-demo/run-live-demo.ts` + `worker.mjs`.
Command:

```
npx tsx scripts/live-two-worker-demo/run-live-demo.ts
```

Two real `node` worker processes dispatched to LiteLLM at
`http://192.168.100.49:4000` (model `glimmer:single-low`; API key
read from environment only, never recorded). Worker `child-b` was
interrupted on first launch (exit 42, no candidate) and reconciled
by respawn. Observed PASS:

- counts: dispatched 4, interrupted 1, respawns 1, candidates 2
  (child-a first line `TITLE-A`, child-b first line `title-B`)
- combination conflict blocked on `app.txt`; scoped resolution
  (`approvedScope: ['app.txt']`) composed successfully
- separate read-only reviewer worker process approved via LiteLLM
- stale-digest acceptance refused (M1-A08); exact-digest acceptance
  and apply to a real temp directory passed exact-byte check
  (`app.txt` = `TITLE\nbody\nfoot\n`, 16 bytes; `shared.txt` unchanged)
- aggregate `503a5b2e-6922-4c6f-9c60-a5afa9220570`, digest
  `0ac2cfa5be221ca4ecd78e52e9f66a253aa817b5e5bbc64e43f4da35efb2e34e`

Remediation after review `74294b038987442e9ccac525a1a8ef1f`
(REVIEW_FAILED, 2 findings): child-b interruption now occurs after
the LiteLLM request completes but before any durable candidate is
written (ambiguous post-dispatch outcome), reconciled by respawn;
and candidates are validated (first line exactly `TITLE-A`/`title-B`,
remaining lines match base, trailing-newline tolerant) before
registration. Re-run developer evidence: same command — PASS,
counts dispatched 4, interrupted 1, respawns 1, candidates 2;
aggregate `208abbfe-acee-4d50-aa82-7346462afa87`, digest
`6b7b87a99228c2a3e7df968404e98c132391a78a8145837525e45b23d2495874`,
finalAppBytes 16. Regression: `npx vitest run
tests/unit/integration/m1-5-two-worker-demo.test.ts` — PASS, 1 test.

Regression checks (developer-run):
`npx vitest run tests/unit/integration/m1-5-two-worker-demo.test.ts`
— PASS, 1 test. `npx tsc --noEmit -p tsconfig.live-demo.json` — only
pre-existing error `src/server/workspace/safe-apply-backend.ts(3,34)`
(TS6133, untouched file). Limitations: apply uses the documented
`legacyOnly` test path; production F6 apply remains fail-closed
pending ADR 0014 §3 proof (separate iteration). Endpoint is plain
HTTP on a private LAN host, as in prior F6-6 evidence.
