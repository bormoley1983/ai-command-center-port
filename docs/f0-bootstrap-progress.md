# F0 Bootstrap — Progress and Remaining Work

Last updated: 2026-12-05 (branch `feat/f0-bootstrap`)

## Completed

### Foundation (commit 1a88dd6, c03fc87)
- TypeScript strict-mode project, pinned dependencies, package-lock.json
- Fastify server skeleton: loopback binding, Host/Origin validation,
  `/health` and `/api/v1/info` endpoints, Zod config, Pino logging
- ESLint 9 flat config, Prettier, Vitest (V8 coverage), Playwright config
- GitHub Actions CI matrix (Windows/Linux/macOS): lint, typecheck, test,
  coverage, build, E2E jobs
- ADR 0003 (SQLite driver), ADR 0004 (web framework)
- DEVELOPMENT.md, .env.example

### SQLite driver validation (commit 66ab963) — ADR 0003 Accepted
- `tests/integration/sqlite-driver.test.ts` (24 tests): WAL, FK enforcement,
  prepared statements, transactions, migration runner (apply/order,
  idempotency, failure rollback, checksum drift, duplicate detection,
  non-Error failures), backup/restore via `VACUUM INTO`, event-loop
  latency bounds, simultaneous opens, in-memory databases
- `tests/integration/crash-recovery.test.ts` (4 tests): real SIGKILL crash
  cycles, committed-data survival, uncommitted rollback, integrity_check,
  multi-process simultaneous start with writer serialization
- Binding constraints recorded in ADR 0003 (VACUUM INTO outside
  transactions; serialize/deserialize unreliable; createRequire pattern
  for node:sqlite under Vite)

### Build pipeline (commits 66ab963, and coverage-gate commit)
- Split typecheck (noEmit) and server build (NodeNext emit) configs
- Minimal React client shell; `npm run build` produces dist/server + dist/client
- Compiled server smoke-tested: health, info, cross-origin 403
- Robust main-module detection (realpath)

### Synthetic fixture harness (this commit)
- `tests/fixtures/harness.ts`: deterministic sandboxes, non-Git projects,
  Git projects with the exact M0-02 shape (staged/modified/untracked),
  credential-free and machine-config-free Git identity, `gitStatus(-uall)`
- `tests/fixtures/scripts/crash-child.mjs`: crash/concurrent-writer child
- `tests/integration/fixture-harness.test.ts` (13 tests)

### Capability probes (this commit)
- `src/server/capabilities/index.ts`: fail-closed probe suite —
  canonical identity, hardlinks, symlinks, case sensitivity (fact),
  reparse/junction detection, process spawn, detached termination
  (injectable timing), git availability
- Unproven capabilities are reported and must stay disabled in dependent
  features; `facts` carry structured findings (e.g. caseSensitive)
- `tests/unit/capabilities.test.ts` (35 tests): real-environment contracts
  plus mocked failure paths for every branch

### Coverage enforcement (this commit)
- Vitest global thresholds: 90% lines/branches/functions/statements
- `scripts/check-coverage.mjs` (+ `.d.mts`): per-module gate — vitest
  cannot enforce per-file thresholds, so CI runs this against the
  coverage-summary.json after the test run (AGENTS.md requirement)
- `tests/unit/check-coverage.test.ts` (8 tests): proves the gate fails
  for uncovered production code and modules below threshold (the
  development plan's "CI proves it fails" evidence)
- Coverage exclusion narrowed to `src/server/index.ts` (entry bootstrap,
  smoke-tested) with documented rationale; the previous blanket
  `src/**/index.ts` exclusion was hiding the capabilities module

## Current gate status (Windows, Node 26.12.1)
- `npm run lint` — PASS (0 errors, 0 warnings)
- `npm run typecheck` — PASS
- `npm run test` — PASS (93 passed, 1 platform-skipped)
- `npm run test:coverage` — PASS (global ≥90%; per-module check passes)
- `npm run build` — PASS; compiled server smoke-tested

## Remaining F0 work
1. ~~**UI spike (backlog U2)**~~ Done: `docs/ui-spike-decisions.md` records
   keep/adapt/reject decisions for the upstream `Resources/Mobile` UI
   (@ 91cad1c); same-origin serving implemented (`src/server/static-assets.ts`)
   with the client shell polling the API same-origin; E2E smoke spec added.
2. ~~**CI cross-platform confirmation**~~ Done: the CI matrix is green on
   Windows, Linux and macOS at commit 7101629 (Test, E2E and Lint/Format
   jobs, 14/14 checks). Platform-conditional coverage gaps found on
   POSIX runners were fixed with platform-faked tests (coverage parity
   on every runner).
3. **Independent review** of this task per AGENTS.md (reviewer independent
   of the author). PR #7 is open for it.

## Gate status after UI spike (Windows, Node 26.12.1)
- `npm run lint` / `typecheck` — PASS
- `npm run test` — PASS (108 passed, 1 platform-skipped)
- `npm run test:coverage` — PASS (global ≥90%; per-module gate passes)
- `npm run build` — PASS; compiled server smoke-tested same-origin:
  `GET /` → shell, `GET /api/v1/info` → JSON, unknown `/api/*` → typed 404

## Known issues
- ~~The concurrent-writer crash test flaked under full-suite parallel
  load~~ **Resolved**: root cause found via a CRLF-checkout reproduction —
  `PRAGMA journal_mode = WAL` ran before `PRAGMA busy_timeout`, so the
  pragma failed immediately ("database is locked") when another writer was
  mid-transaction. Fixed in `database.ts` and the crash-child script;
  regression test added ("openDatabase does not fail while another process
  holds the write lock"); ADR 0003 constraint #6. 10/10 stress runs after
  the fix.
- `node:sqlite` is experimental in Node 26; the validation suite is the
  regression gate, and CI runs it on every push on all three platforms.

## Final state (commit 7101629, 2026-12-05)
- CI green on all three platforms (Test, E2E, Lint/Format — 14/14 checks).
- 110 tests, 0 skipped on every platform; coverage 100% on all
  first-party modules (Windows and Linux verified).
- crash-recovery suite is now 5 tests (cross-process write-lock regression
  test added); capabilities suite is platform-faked for coverage parity.
- CI-only failures fixed during validation: pragma ordering (flake),
  Windows CRLF checkout + shebang (SyntaxError), coverage-step timing
  bounds (now CI-conditional regression guards — ADR 0003 #7), and the
  per-module gate on POSIX (platform-faked tests — ADR 0003 #8).
- F0 is ready for independent review and merge (PR #7 → develop).