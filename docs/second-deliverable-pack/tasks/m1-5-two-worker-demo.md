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
