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
2. **CI cross-platform confirmation:** the suite runs on Windows locally;
   Linux/macOS confirmation comes from the CI matrix on push (the SQLite
   validation, crash-recovery and fixture tests are platform-independent
   by design; reparse tests are platform-conditional).
3. **Independent review** of this task per AGENTS.md (reviewer independent
   of the author).

## Gate status after UI spike (Windows, Node 26.12.1)
- `npm run lint` / `typecheck` — PASS
- `npm run test` — PASS (108 passed, 1 platform-skipped)
- `npm run test:coverage` — PASS (global ≥90%; per-module gate passes)
- `npm run build` — PASS; compiled server smoke-tested same-origin:
  `GET /` → shell, `GET /api/v1/info` → JSON, unknown `/api/*` → typed 404

## Known issues
- The concurrent-writer crash test flaked once under full-suite parallel
  load (child exit 1); it has passed 6/6 isolated runs and every full run
  since. Child stderr is now captured into the assertion message, so a
  recurrence is diagnosable. If it reappears in CI, investigate with the
  captured stderr before changing timing.
- `node:sqlite` is experimental in Node 26; the validation suite is the
  regression gate, and CI runs it on every push on all three platforms.