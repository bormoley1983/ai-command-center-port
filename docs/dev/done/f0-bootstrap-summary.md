# F0 Bootstrap - Implementation Summary

> Historical document — the single F0 acceptance record is
> [f0-acceptance-checklist.md](../../f0-acceptance-checklist.md). The status
> below was accurate at its revision (commit 7101629 + the first
> review-fix pass); the second-review fix pass (items 1–14) is recorded
> in the checklist and the progress log.

## Status

Complete — all F0 exit criteria verified; CI green on Windows, Linux and
macOS (commit 7101629, 2026-12-05). The author's self-audit then drove a
review-fix pass (security tests, migration concurrency, dependency
hardening, tooling gates, documentation truthfulness — details and honest
deviation notes in the completion report); CI is re-green on the
review-fix commits (all 14 checks at 0c10d61). Awaiting independent
review and maintainer merge (PR #7).

## Completed Work

### 1. Project Structure ✅

- Created TypeScript project with strict mode
- Set up package.json with pinned dependencies
- Configured ESLint, Prettier, Vitest, Playwright
- Established src/server, src/client, src/shared structure

### 2. Development Tooling ✅

- TypeScript configuration (typecheck config + separate server build config)
- Vite config for frontend build
- Vitest config with 90% coverage thresholds (global)
- Playwright config for E2E tests
- ESLint config with TypeScript rules
- Prettier config (`.prettierrc.json`) covering src/tests/scripts
- `.gitattributes` pinning LF checkouts on all platforms
- Git ignore patterns

### 3. CI/CD Pipeline ✅

- GitHub Actions workflow (.github/workflows/ci.yml)
- Matrix testing: Windows, Linux, macOS — triggered on all branch pushes
  and pull requests, with concurrency cancellation
- Lint, typecheck, test, coverage, build jobs; E2E jobs with Playwright
- Coverage reporting (Codecov, ubuntu)
- All jobs green at commit 7101629

### 4. Architecture Decision Records ✅

- ADR 0003: SQLite driver selection — **Accepted** (`node:sqlite` validated
  on Windows locally and Linux/macOS in CI; binding constraints recorded;
  per-criterion validation status after the review-fix pass)
- ADR 0004: Web framework selection (Fastify) — **Accepted** (final
  configuration recorded; phantom dependency in the original draft
  corrected)
- ADR 0005: Browser runner (Playwright) — **Accepted**

### 5. Application Skeleton + Persistence ✅

- Fastify server with loopback binding, Host/Origin validation
  (bracketed-IPv6 aware), typed error envelope with correlation IDs,
  baseline security headers, graceful shutdown — rejection paths covered by
  `tests/integration/security.test.ts` and `npm run smoke:dist`
- Health check endpoint (/health), API info endpoint (/api/v1/info)
- Configuration with Zod validation + production guards (default secret and
  non-loopback HOST rejected); structured logging with Pino (redaction)
- SQLite persistence layer (`src/server/db/database.ts`): WAL, FK,
  busy_timeout, prepared-statement caching, `VACUUM INTO` backup/restore
- Transactional, checksummed migration runner (`src/server/db/migrations.ts`)
  with an in-transaction re-check for concurrent runners

### 6. Validation Suites ✅

- `tests/integration/sqlite-driver.test.ts` (29 tests): migrations,
  backup/restore, latency bounds, simultaneous opens, CHECK constraints,
  generated columns, JSON1, migration concurrency (stale-read unit test +
  cross-process holder/runner race)
- `tests/integration/crash-recovery.test.ts` (5 tests): real SIGKILL crash
  cycles, committed-data survival, uncommitted rollback, multi-process
  simultaneous start, cross-process write-lock regression
- `tests/integration/security.test.ts` (12 tests): Host/Origin rejection
  (incl. bracketed IPv6), typed error envelope, security headers
- `tests/unit/config.test.ts` + `tests/unit/loopback.test.ts` +
  `tests/unit/version.test.ts`: production guards, Host parsing, version
  drift
- `tests/integration/fixture-harness.test.ts` (13 tests): synthetic
  non-Git and Git (M0-02 shape) fixture projects
- `tests/unit/capabilities.test.ts` (42 tests): fail-closed capability
  probes with platform-faked branch coverage on every runner
- `tests/unit/check-coverage.test.ts` (8 tests): prove the per-module
  coverage gate fails for uncovered code and sub-threshold modules
- `tests/unit/server.test.ts` + `tests/integration/static-assets.test.ts`
  - `tests/e2e/smoke.spec.ts`: server and same-origin client serving

### 7. Capability Probes ✅

- `src/server/capabilities/index.ts`: canonical identity, hardlinks,
  symlinks, case sensitivity (fact-based), reparse/junction detection,
  process spawn, detached termination (injectable timing), git
- Fail-closed policy: unproven capabilities stay disabled in dependent
  features; `facts` carry structured findings

### 8. UI Spike (backlog U2) ✅

- `docs/ui-spike-decisions.md`: keep/adapt/reject decisions for the
  upstream `Resources/Mobile` UI (pinned revision 91cad1c)
- Same-origin client serving prototype (`src/server/static-assets.ts`)
- U1 (upstream test adaptation) deliberately left open in the backlog

### 9. Coverage Enforcement ✅

- Vitest global thresholds: 90% lines/branches/functions/statements
- `scripts/check-coverage.mjs`: per-module gate (vitest cannot enforce
  per-file thresholds) — fails CI for uncovered code, demonstrated by
  its own test suite
- Current state: every first-party module meets the gates (most at 100%;
  migrations.ts 97.7% lines — its uncovered branch is a cross-process skip
  path). Windows and Linux verified; platform-faked tests keep parity.

## Exit Criteria — Final State

- [x] Fresh `npm ci` works on all platforms (CI matrix, every run)
- [x] `npm run lint` passes (0 errors)
- [x] `npm run typecheck` passes
- [x] `npm run test` passes — 144 tests, 0 skipped
- [x] `npm run test:coverage` passes — global + per-module 90% gates
- [x] `npm run build` succeeds; compiled server smoke-tested same-origin
      (`npm run smoke:dist`, also a CI step on all three platforms)
- [x] CI passes on Windows, Linux, macOS (all checks green at 7101629 and
      re-green on the review-fix commits at 0c10d61)
- [x] SQLite driver validated and pinned (ADR 0003 Accepted)
- [x] Security baseline tested: loopback binding, Host/Origin validation
      (incl. bracketed IPv6), cross-origin rejection, typed error envelope,
      security headers (CSRF token flow and sessions are F1 scope)
- [x] UI spike documented (decisions + same-origin prototype)
- [x] Capability probes established, fail-closed, covered on every platform;
      committed matrix in docs/f0-capability-matrix.md
- [x] All ADRs updated with results (0003/0004 Accepted, 0005 added)
- [x] Production dependencies advisory-free (`npm audit --omit=dev` gated
      in CI); dev-chain advisories triaged in the backlog

## Notes

### Node.js Access (resolved)

- Direct `node.exe` execution is denied on the dev machine; Node commands
  run through `cmd.exe /c` (Node 26.12.1, npm 12.2.2). CI uses
  `actions/setup-node` with `node-version-file: .nvmrc` (26.12.1) on all
  three platforms.

### Dependencies

- Dependencies are pinned exactly in package-lock.json (`npm ci`
  reproduces them on every platform); package.json uses caret ranges.
- Production dependencies are advisory-free (`npm audit --omit=dev` = 0,
  gated in CI). Remaining dev-chain advisories (vitest 2) are tracked for
  a dedicated vitest 5 upgrade in docs/backlog.md.

### Coverage Requirements

- 90% lines/branches/functions/statements, global and per-module
  (AGENTS.md). Vitest enforces the global thresholds;
  `scripts/check-coverage.mjs` enforces the per-module gate.
- Platform-conditional code must be covered on every runner via
  platform-faked tests (see ADR 0003 and the capabilities test suite).

## Next Steps

F1 (Local Account) per `docs/first-deliverable-pack/development-plan.md`:
migrations for accounts/credentials/sessions, host setup/reset,
login/logout, rate limiting, CSRF token validation. Branch from
`origin/develop` after this PR merges.

## References

- [Development Plan](../../first-deliverable-pack/development-plan.md)
- [Technical Specification](../../first-deliverable-pack/technical-specification.md)
- [ADR 0003: SQLite Driver](../../decisions/0003-sqlite-driver.md)
- [ADR 0004: Web Framework](../../decisions/0004-web-framework.md)
- [ADR 0005: Browser Runner](../../decisions/0005-browser-runner.md)
- [Capability Matrix](../../f0-capability-matrix.md)
- [Backlog](../../backlog.md)
- [F0 Validation Results](f0-validation-results.md)
- [F0 Progress Log](f0-bootstrap-progress.md)
- [F0 Completion Report](f0-completion-report.md)
