# M1-5 coverage + typecheck evidence

Task: `m1-5-coverage-typecheck` (dispatch `c571adb87ba04a7dbbc55dcbcbb226da`).
Branch: `feat/m1-5-team-integration`. Baseline commit (pre-task):
`8fb9b67e820365d34b944cde901e1f7e801ad424`.
Final HEAD for this evidence: `8dbd7c2eb8d8dcf2c348dfdb463f016420552dbe`.

## Entry points

### Windows (final HEAD `8dbd7c2e`)

| Check                 | Command                                      | Result                                                                                        |
| --------------------- | -------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Lint                  | `npm run lint` (`eslint . --max-warnings 0`) | 0 errors (was 653 problems)                                                                   |
| Typecheck             | `npx tsc --noEmit`                           | clean (was 29 errors in 13 legacy test files)                                                 |
| Build                 | `npm run build`                              | 0                                                                                             |
| Full suite + coverage | `npx vitest run --coverage`                  | exit 0 — Test Files 196 passed \| 3 skipped (199); Tests 3642 passed \| 32 skipped (3674)     |
| Per-module gate       | `node scripts/check-coverage.mjs`            | exit 0 — "all 202 production modules meet 90% thresholds (inventory complete, metrics valid)" |

Global coverage (Windows): Statements 97.17% (12568/12934), Branches
93.42% (9038/9674), Functions 99.03% (2160/2181), Lines 97.13%
(12339/12703). Re-verified at rebased HEAD `3b25b5f3e1db8fc4efc9b0e28393627ed63d2cc6`
and again after Prettier formatting (80 files, no semantic change): same
3642 passed / 32 skipped, same global metrics except Lines 97.13%
(12339/12703), per-module gate PASS. Format check (`npm run format:check`)
now PASS. Limitation: `npm run smoke:dist` fails locally on Windows with
"IPv6 loopback server exited early" (environment-specific, unrelated to
coverage/typecheck); CI `Test (windows-latest)` failed only at the same
Smoke step while its coverage step passed. macOS CI result is
CI-produced/pending (tests-only job; coverage gate on Windows/Ubuntu),
per operator disposition 2026-12-26.

### Linux (WSL Ubuntu, Node v26.15.1, npm 11.20.0)

The committed CI command runs unmodified: `npx vitest run --coverage`
(full suite, no exclusions), from a `git archive` of the committed HEAD
(single script: `m15-linux-gate.sh` — extract, `npm install`, coverage,
gate, POSIX module metrics).

| Check                                         | Result                                                                                                                 |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Full suite + coverage                         | exit 0 — Test Files 198 passed \| 1 skipped (199); Tests 3663 passed \| 11 skipped (3674)                              |
| Global coverage                               | Statements 97.40% (12598/12934), Branches 93.64% (9059/9674), Functions 98.89% (2157/2181), Lines 97.57% (12041/12340) |
| Per-module gate                               | exit 0 — "all 202 production modules meet 90% thresholds"                                                              |
| `src/server/workspace/identity-probe.ts`      | 97.95% lines / 96.42% branches                                                                                         |
| `src/server/workspace/posix-apply-backend.ts` | 100% lines / 95.45% branches                                                                                           |

## Per-module enforcement

`scripts/check-coverage.mjs` enforces ≥90% lines, branches, functions and
statements for **every** production module in `src/**`, and fails when a
production file is missing from the report. Two platform-gated modules are
enforced only on their target platform (presence is still required on all
platforms): `identity-probe.ts` and `posix-apply-backend.ts` are gated to
`['linux']` only. Their Windows numbers are low by construction
(Windows-only / POSIX-only syscall paths), which is why the gate encodes
the platform instead of hiding them.

New POSIX tests: `tests/unit/workspace/identity-probe-posix.test.ts`,
`identity-probe-mocked-koffi.test.ts`, `posix-apply-backend-posix.test.ts`,
`posix-apply-backend-fake-koffi.test.ts`.

## Linux-only failures — fixed, not baselined

All six Linux-only failures found in the first WSL run were root-caused and
fixed (they had been reproduced on the unmodified baseline `8fb9b67`
before any change in this task, confirming they pre-date this task):

- `tests/unit/integration/m1-5-attempt12.test.ts`,
  `m1-5-attempt14.test.ts`, `m1-5-attempt16.test.ts` — fixture INSERTs
  stored `workspace_root` as `'C:\\\\proj'` (two literal backslashes, from
  a four-backslash template literal) while `canonicalRoot()` returned
  `'C:\\proj'` (one backslash). Windows `resolve()` normalizes both to the
  same path; Linux treats `\` as a literal character, so the root check in
  `reconcileInterruptedApplies` skipped the row. Fixtures now store the
  identical single-backslash spelling.
- `tests/unit/codex-adapter.test.ts` — attempt-13 fixture hard-coded
  `codex.exe` / `node_repl.exe` names; `verifyNodeReplIdentity` correctly
  expects `node_repl` on non-Windows. Fixture now picks the extension by
  platform. Attempt-11 relaxed the failure-message assertion to the shared
  `/process tree/` substring (PowerShell snapshot failure on Windows,
  generic stop-not-confirmed failure elsewhere; both mark uncertain).
- `tests/unit/cli-provider-contract.test.ts` — the "all-lowercase source
  path" test relies on a case-insensitive filesystem (lowercased spelling
  of a created temp dir denotes the same path). Guarded with
  `it.skipIf(process.platform !== 'win32')`, matching its Windows-only
  premise.
- `tests/unit/codex-branches3.test.ts` — same `.exe` fixture issue in the
  relative-path case; made platform-correct.

Fixed in this task instead of baselined:

- Migration-count / schema-version expectations in
  `tests/integration/{auth-migrations,board-persistence,f6-2-migration,
sqlite-driver,workspace-registration}.test.ts` — stale against
  migrations v59–v69; tests now derive counts from the `allMigrations`
  registry.
- `tests/integration/f6-4-startup-reconciliation.test.ts` (1 pre-existing
  failure reported in the dispatch) — passes on current HEAD (78/78).
- Windows-only `taskkill` tests in `tests/unit/codex-transport.test.ts` —
  guarded with `it.skipIf(process.platform !== 'win32')`.

## macOS disposition (not an advertised platform)

`PosixApplyBackend` loads `libc.so.6` and uses `renameat2`, which are
Linux-specific; `identity-probe`'s POSIX path does the same. macOS is
therefore **not an advertised platform for the identity-bound backend**:
`probePlatformApplyBackend` fails closed there (catch → unavailable) and
production `getApplyBackend()` returns `null` on every platform. The
real-syscall tests are guarded to Linux only
(`tests/unit/workspace/identity-probe-posix.test.ts`,
`posix-apply-backend-posix.test.ts`, and the ADR 0014 platform-backends
integration suite runs only on `win32`/`linux`). The macOS CI matrix job
still runs the full suite; it exercises the fail-closed paths, not the
Linux-only syscalls. A macOS identity-bound backend would be a separate
ADR 0014 proof obligation. CI treatment: `.github/workflows/ci.yml`
runs `npm test` (no coverage gate) on `macos-latest` and
`npm run test:coverage` on `windows-latest` / `ubuntu-latest`. No macOS
runner was available in the development environment, so the macOS
test-suite result is CI-produced, not developer-supplied.

## Out of scope / residual

- ADR 0014 §3 remains open and fail-closed: production
  `getApplyBackend()` returns `null`; the integration apply route fails
  closed (500) until an identity-preserving backend is demonstrated on the
  target platform. This task only covers the code that exists.
