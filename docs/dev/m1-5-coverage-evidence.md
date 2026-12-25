# M1-5 coverage + typecheck evidence

Task: `m1-5-coverage-typecheck` (dispatch `c571adb87ba04a7dbbc55dcbcbb226da`).
Branch: `feat/m1-5-team-integration`. Baseline commit (pre-task):
`8fb9b67e820365d34b944cde901e1f7e801ad424`.

## Entry points (all clean on Windows, final HEAD)

| Check | Command | Result |
|---|---|---|
| Lint | `npm run lint` (`eslint . --max-warnings 0`) | 0 errors (was 653 problems) |
| Typecheck | `npx tsc --noEmit` | clean (was 29 errors in 13 legacy test files) |
| Build | `npm run build` | 0 |
| Full suite | `npx vitest run --coverage` | 3624+ tests pass, exit 0 (see final run in PR) |
| Per-module gate | `node scripts/check-coverage.mjs` | 0 violations (see final run) |

## Global coverage (Windows, `vitest run --coverage`)

Final authoritative run recorded in the task handoff: statements / branches /
functions / lines all ≥ 90% (last full run before the final branch round:
97.01% / 93.06% / 98.89% / 97.29%).

## Per-module enforcement

`scripts/check-coverage.mjs` enforces ≥90% lines, branches, functions and
statements for **every** production module in `src/**`, and fails when a
production file is missing from the report. Two platform-gated modules are
enforced only on their target platform (presence is still required on all
platforms); the gate now encodes this explicitly:

| Module | Windows | Linux (WSL Ubuntu, Node v26.15.1) |
|---|---|---|
| `src/server/workspace/identity-probe.ts` | 61.22% lines (Windows-only paths; POSIX syscalls unreachable) | **97.95% lines / 96.42% branches / 100% functions / 98.36% statements** ✅ |
| `src/server/workspace/posix-apply-backend.ts` | 6.87% lines (POSIX-only) | **100% lines / 95.45% branches / 100% functions / 100% statements** ✅ |
| `src/server/workspace/windows-apply-backend.ts` | ≥90% all metrics ✅ | n/a (Windows-only) |

Linux evidence: full-suite coverage run (WSL, `git archive` of the committed
HEAD, single `bash -c` extraction + `npm install` + test) excluding only the
5 test files with pre-existing Linux-only failures (below); global lines
93.37%, branches 88.53% (suppressed by the excluded files; the Windows run
is the global-threshold authority). New POSIX tests:
`tests/unit/workspace/identity-probe-posix.test.ts`,
`identity-probe-mocked-koffi.test.ts`,
`posix-apply-backend-posix.test.ts`,
`posix-apply-backend-fake-koffi.test.ts`.

## Pre-existing failures (baselined, not introduced by this task)

The following failures occur on Linux only and were reproduced on the
unmodified baseline commit `8fb9b67` (first WSL run: 18 failures, including
all of these, before any change in this task). They pass on Windows. They are
platform-specific behaviour (POSIX paths, `SQLite` datetime handling,
`node_repl` bundle resolution) and are baselined here pending a separate
platform-parity task; they do not block this task's Windows gate.

| File | Failure |
|---|---|
| `tests/unit/cli-provider-contract.test.ts` | sourcePath canonical import key merge paths |
| `tests/unit/codex-adapter.test.ts` | attempt-11 default tree snapshot cancel; attempt-13 bundled `node_repl` verification |
| `tests/unit/integration/m1-5-attempt12.test.ts` | abandoned generation claim journal rows |
| `tests/unit/integration/m1-5-attempt14.test.ts` | reclaiming operation reclaimed by next scan |
| `tests/unit/integration/m1-5-attempt16.test.ts` | stale reclaiming claim (SQLite datetime) reclaimable |

Fixed in this task instead of baselined:

- Migration-count / schema-version expectations in
  `tests/integration/{auth-migrations,board-persistence,f6-2-migration,
  sqlite-driver,workspace-registration}.test.ts` — expectations were stale
  against migrations v59–v69; tests now derive counts from the
  `allMigrations` registry.
- `tests/integration/f6-4-startup-reconciliation.test.ts` (1 pre-existing
  failure reported in the dispatch) — passes on current HEAD (78/78).
- Windows-only `taskkill` tests in `tests/unit/codex-transport.test.ts` —
  guarded with `it.skipIf(process.platform !== 'win32')` (the non-Windows
  `close()` branch takes the direct-kill path).

## Out of scope / residual

- ADR 0014 §3 remains open and fail-closed: production
  `getApplyBackend()` returns `null`; the integration apply route fails
  closed (500) until an identity-preserving backend is demonstrated on the
  target platform. This task only covers the code that exists.
