# F0 Bootstrap — Progress and Remaining Work

Last updated: 2026-12-06 (branch `feat/f0-bootstrap`)

> Historical progress log — the single F0 acceptance record is
> [f0-acceptance-checklist.md](../../f0-acceptance-checklist.md) (exact SHAs,
> verdicts, evidence links, red/green records and open-item owners).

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

## Review-fix pass (after the author's self-audit of 7101629)

The self-audit found ~30 gaps (security, correctness, dependencies,
tooling, documentation truthfulness). Fixed on this branch:

- **Security:** Host/Origin rejection now tested
  (`tests/integration/security.test.ts`); IPv6 Host parsing fixed
  (`src/server/loopback.ts`); typed error envelope with correlation IDs
  (`src/server/errors.ts`); baseline security headers; log redaction
  (`src/server/logger.ts`); production config guards (`src/server/config.ts`).
- **Database:** migration runner re-checks applied state inside the write
  transaction (`applyMigration`) + stale-read unit test + cross-process
  holder/runner race (`tests/fixtures/scripts/migrate-child.ts`);
  CHECK/generated-column/JSON1 feature tests added. The race test's
  children are bundled with esbuild and run on plain node (the original
  `node --import tsx` spawn flaked on loaded CI runners); marker waits
  fail fast with the child's stdout/stderr for diagnosability.
- **Dependencies:** removed unused `@fastify/multipart` and `@vitest/ui`;
  `@fastify/static` 8→11 and `zod` 3→4 — `npm audit --omit=dev` clean and
  gated in CI; dev-chain advisories tracked in the backlog (vitest 5 chore).
- **Tooling:** Node pinned via `.nvmrc` + CI `node-version-file`; real
  `.husky/pre-commit` (lint-staged); `--max-warnings 0` gate; ESLint scope
  widened to scripts + root configs; `.env` loaded by dev/start scripts;
  `dev:client`/`start`/`smoke:dist` scripts; compiled-server smoke step in
  CI (`scripts/smoke-dist.mjs`).
- **Documentation:** ADR 0004 Accepted (+ phantom dependency corrected),
  ADR 0005 added (browser runner), ADR 0003 per-criterion status,
  capability matrix committed (`docs/f0-capability-matrix.md`),
  README/DEVELOPMENT/completion-report/CHANGELOG corrected, backlog
  updated (V1 evidence, V1b, chores, migration downgrades).

### Gate status after the review-fix pass (Windows, Node 26.12.1)

- `npm run lint` — PASS (0 errors, 0 warnings, `--max-warnings 0`)
- `npm run typecheck` — PASS
- `npm run test` — PASS (144 passed, 0 skipped)
- `npm run test:coverage` — PASS (global + per-module gates; migrations.ts
  97.7% lines, the rest 100%)
- `npm run build` + `npm run smoke:dist` — PASS (health, typed 403 on
  external Host, shell with security headers, clean shutdown)
- `npm audit --omit=dev` — 0 vulnerabilities
- CI re-green on the review-fix commits: **done** — all 14 checks pass on
  `0c10d61` (push + PR runs, Windows/Linux/macOS: Test, E2E, Lint/Format).

## Second review pass (independent review of f10cfaa, items 1–3: SQLite startup + migration tests)

The reviewer's run showed four CI Test jobs failing with "database is
locked" in the migration concurrency test (children exiting before
STARTED / TABLE_READY). Root cause found and fixed:

- **Root cause (reproduced locally):** `PRAGMA journal_mode = WAL` on a
  _fresh_ database can return SQLITE_BUSY **without invoking the busy
  handler**, so `busy_timeout` alone does not cover it. A synchronized
  two-process fresh-open harness failed **17/60** runs at the WAL pragma
  (stage-attributed); the same signature matched all four CI job
  annotations at f10cfaa. After the fix: **0/40** synchronized runs.
- **`openDatabase` hardening:** bounded retry around the WAL mode switch
  (the resulting mode is verified, not assumed), per-stage failure
  attribution carrying the SQLite code and `cause`, and close-on-failure
  so a partially initialized connection is never left open.
- **Checksum-aware re-check:** `applyMigration`'s in-transaction re-check
  now compares the recorded **checksum**, not just version existence; a
  concurrently applied version with conflicting SQL throws the same
  `ChecksumMismatchError` as the fast path (no silent schema disagreement),
  and transaction failures preserve the SQLite `cause`.
- **Deterministic stale-read race:** the parent pre-initializes the DB and
  migrations table; the runner's applied-versions read parks behind a
  fixture-owned barrier; the holder commits v1 before the runner is
  released — the in-transaction re-check path is exercised on every run.
  Stdout is parsed by complete lines (chunk-split markers could be missed
  and presented as timeouts); cleanup awaits child exit. **Mutation-checked:**
  disabling the re-check turns the test red (runner exits 1 on
  "table widgets already exists"); restoring it turns it green.
- **New coverage:** `tests/integration/db-init-concurrency.test.ts`
  (8 barrier-synchronized racing fresh openers + WAL/integrity assertions;
  deadline-expiry under a held write lock with bounded, attributable
  failure and committed-data preservation), an in-process blocked-WAL test,
  `tests/unit/database-init.test.ts` (fake-db retry branches), and a
  checksum-conflict-under-lock test. Child fixtures now report stage,
  SQLite code, node code and stack with cause unwrapping.
- **Coverage state after this pass:** database.ts 98.4% lines / 90.9%
  branches; migrations.ts 98.4% / 97.0% — lines 228–229 are the
  `runMigrations` wrapper skip branch, reachable only in a
  non-deterministic true race; the deterministic fixture pins the
  `applyMigration` re-check directly (documented deviation).

## Second review pass, item 4: verified restore (restoreDatabase hardening)

The earlier review reproduced a successful `restoreDatabase` call followed
by "file is not a database" on reopen: the implementation only checked
that the backup was a file, overwrote the destination, and deleted the
sidecars afterwards. Fixed and proven with fault-injection tests:

- **Stage-then-validate:** the backup is copied beside the destination and
  validated before the target is touched — opened read-only, `integrity_check`
  must return ok, and the expected schema/migration metadata must be present.
  A corrupted backup (cell-pointer byte surgery on page 2; verified by probe
  that free-space offsets are NOT detected) is refused and the target keeps
  its committed data.
- **Exclusive, offline target:** the target must be a regular file and must
  accept a write transaction (a busy target fails bounded and attributable).
- **Verified replacement with rollback:** the original database and its
  `-wal`/`-shm` sidecars are moved aside to `*.pre-restore` and only removed
  after the replacement is verified. Failure messages distinguish "the target
  was not touched" from "manual recovery required" (both replace and rollback
  failed), and non-file targets (directories) are rejected with a clear error.
- **Fault-injection tests:** `vi.mock('node:fs')` spies wrapping the real
  `copyFileSync`/`renameSync`/`rmSync` force staging failure, rollback
  failure, manual-recovery-when-both-fail, replace-failure-with-nothing-moved-
  aside, stale-sidecar handling, and the directory target — no test-only
  hooks were added to production code.
- **`isCorruptTargetError`** classifies SQLITE_NOTADB (26) / SQLITE_CORRUPT
  (11) and message-only corruption; unit-tested with fake errors.
- **Guidance:** the DEVELOPMENT.md "database is locked" troubleshooting no
  longer tells users to delete `-wal`/`-shm` (a live WAL can hold committed
  data); it now checkpoints (`PRAGMA wal_checkpoint(TRUNCATE)`), verifies
  (`PRAGMA integrity_check`), and points at the validating restore path.
- **Coverage after this pass:** database.ts 96.5% lines / 93.1% branches;
  migrations.ts unchanged at 98.4% / 97.0%. Remaining uncovered lines are
  defensive close-in-catch paths.

## Second review pass, item 5: loopback enforcement in every runtime mode

The loopback HOST guard previously ran only when NODE_ENV=production, so a
non-loopback HOST could still reach `listen()` in development and test, and
`npm start` does not force production mode. Fixed:

- **`parseConfig` now rejects non-loopback HOST values in every mode**
  (development, test, production) at config-parse time — before Fastify is
  even created. The production-only SESSION_SECRET guard is unchanged.
- **Explicit loopback bind:** `explicitBindAddress()` (loopback.ts) maps
  `localhost` to the explicit IPv4 loopback address (DNS-dependent
  resolution is not an explicit bind); `listen()` binds that address. The
  HTTP Host/Origin request checks remain independent of the binding.
- **Unit tests:** non-loopback HOST rejected in each of the three modes;
  loopback hosts (127.0.0.1, ::1, localhost) accepted in each mode;
  `explicitBindAddress` mapping. Existing Host/Origin tests untouched.
- **Compiled-entry verification (smoke:dist, runs on all three OSes in
  CI):** spawning the built `dist/server/index.js` with HOST=0.0.0.0 in
  development, test and production each exits non-zero with the allowlist
  error and never opens a listener (port connect refused); a real IPv6
  `[::1]` bind + `/health` request is asserted where the runner has an
  IPv6 stack (skipped with a notice on EADDRNOTAVAIL/EAFNOSUPPORT). IPv4
  loopback connections were already asserted by the main smoke sections.

## Second review pass, item 6: request lifecycle termination + complete error contract

The review reported FST_ERR_REP_ALREADY_SENT after rejected /health
requests, a missing common error handler, a typed 404 that only existed
when static assets were registered, and a correlation ID separate from
the logged request ID. Fixed:

- **Rejection paths return the sent reply:** `sendError` now returns the
  FastifyReply and the Host/Origin hooks `return sendError(...)` — the
  documented Fastify v5 contract for stopping the lifecycle from an
  async hook.
- **Finding (honest deviation):** on the pinned Fastify 5.12.8 the OLD
  send-without-return pattern did NOT reproduce the double send: a probe
  with the exact f10cfaa hook code (both `inject` and a real HTTP
  socket, full createServer) showed the lifecycle stops when the reply
  is sent, and FST_ERR_REP_ALREADY_SENT never appeared. The reported CI
  log line could not be reproduced from the f10cfaa code on this
  version (job-log download is admin-blocked, so the original log could
  not be re-inspected). The prescribed return-reply contract is
  implemented regardless — it is version-robust — and the canary tests
  below pin the behavior against future Fastify versions.
- **Common error handler + typed 404 independent of static serving:**
  `createServer` registers a typed-404 not-found handler when no client
  build exists, and a `setErrorHandler` mapping framework 4xx and
  unexpected 5xx through `mapErrorToEnvelope` (normalized codes:
  bad_request/not_found/method_not_allowed/.../server_error; generic
  message for 5xx — no internals leak; retryable flag). When a client
  build exists, the SPA-aware handler keeps API/asset paths as typed 404s
  (Fastify v5 forbids setting the not-found handler twice, so exactly
  one is registered per mode).
- **One request identifier:** the envelope's `correlationId` IS the
  Fastify request id (logged under the `reqId` label), echoed as
  `x-request-id`; error logs carry the same id explicitly.
- **Tests (tests/integration/error-contract.test.ts +
  tests/unit/errors.test.ts):** rejected requests never reach later
  hooks/route processing (canary hooks) and log no duplicate-reply
  warning; envelope correlationId matches the logged reqId; unknown API
  routes get the typed envelope with AND without a client build;
  framework validation 400, deliberate 4xx, and unexpected 5xx map to
  the envelope; 5xx messages do not leak internals and are logged under
  the same correlation id.
- **Test-infra note:** `createServer` accepts `loggerInstance` (Fastify
  v5 separates logger config from pino instances) and `clientDir`
  (null disables static serving) so tests can capture logs and pin the
  no-build path.

## Second review pass, item 7: coverage gate measures everything it promises

The client and the server entry were excluded from coverage, the checker
accepted empty/aggregate-only summaries and had no expected-file
inventory, and the negative tests only fed synthetic percentages into the
checker. All three gaps closed:

- **Server entry instrumented (commit f6544b6):** startup, shutdown and
  main-module detection are now exported, injectable functions
  (`startServer`, `createShutdownHandler`, `installShutdownHandlers`,
  `runMain`, `isMainModule`) covered by
  `tests/integration/server-entry.test.ts` (real binds on OS-assigned
  free ports, spied `process.exit`, listener install/dispose). The only
  unmeasured statement is the `isMainModule()` guard body, which runs
  exclusively in a real process and is exercised by `smoke:dist` on all
  three platforms. **index.ts: 98.5% lines / 97.9% branches.**
- **Client instrumented (commit 8aaf6b5):** jsdom component tests
  (`tests/unit/client-app.test.tsx`) cover the App status polling
  (connecting/online/offline, non-ok responses, non-Error rejections,
  version fallback), the K1 polling lifecycle (re-poll, timer
  cancellation, cancelled-guard) and the main.tsx bootstrap (render +
  missing-container error). **App.tsx and main.tsx: 100% lines / 100%
  branches.** Backlog V1b done; vitest browser mode proved unnecessary.
- **Checker hardened (commit 5cab97e):** `collectProductionSources()`
  builds the inventory (every non-test .ts/.tsx under src/**); any
  inventory file missing from the report is a violation; empty and
  aggregate-only summaries are rejected; invalid percentages and files
  with no recorded lines fail (zero branch/function points are accepted
  — istanbul reports them vacuously at 100%); keys are normalized to
  repo-relative slash paths; an empty inventory refuses to pass. Current
  result: "all 16 production modules meet 90% thresholds (inventory
  complete, metrics valid)".
- **Real-pipeline negative verification (CI job
  "Coverage gate verification (ubuntu)"):** the actual
  `npm run test:coverage` is run against two deliberate fixtures — an
  unimported production module (surfaces at 0% via `coverage.all: true`)
  and a partially covered module whose global aggregate still passes —
  and the job asserts the gate FAILS naming both, then removes the
  fixtures and asserts it passes again. Validated locally before push:
  7 violations naming both fixtures, then a clean pass.
- **Per-platform evidence:** every Test job now uploads its full
  `coverage/` directory as a `coverage-<os>` artifact (14-day retention)
  alongside the existing Codecov lcov upload.
- **Coverage state:** 246 tests; All files 98.9% statements / 97.1%
  branches; every first-party module >= 90% lines and branches.

## Second review — items 8-9: capability probe honesty

**Item 8 — filesystem probes no longer overstate what was measured.**

- **Scoping:** every fs probe records `probedIn` (the directory it
  exercised) and accepts an explicit probe directory
  (`runCapabilityProbes({ probeDir })` / per-probe `{ dir }`), so
  consumers can re-probe the actual workspace volume instead of trusting
  a temp-dir capture. Tests pin `probedIn` for a scoped run.
- **Canonical identity now tests alias resolution:** a file symlink (or,
  the privilege-free Windows fallback, a directory junction) must resolve
  to the same canonical path as its target — plain realpath of an
  ordinary file is no longer the claim. When no link type can be created,
  the result is `unproven` (fact `aliasResolutionVerified`).
- **Hardlink probe verifies the link count:** content + inode +
  `nlink === 2` must all hold (facts `inodeShared`,
  `linkCountVerified`); an unverifiable count stays fail-closed. Windows
  NTFS verified: `nlink=2` after `linkSync`.
- **Case probe distinguishes precise outcomes:** ENOENT for the case
  variant is evidence, a successful stat is evidence, and ANY other
  error (access denied, ...) is NOT evidence and yields `unproven`. A
  decisive write-through signal must agree with the lookup; contradictory
  signals are `unproven`, never guessed. Tests cover access-denied
  lookup and both contradiction combinations.
- **Reparse naming is honest:** the probe names exactly what it verifies
  — a Windows junction (symlink `'junction'` type) created and detected
  via lstat (facts `junctionCreated`, `junctionDetected`) — and the
  matrix documents that other reparse types are NOT covered.
- **Unmocked CI publication:** `npm run capabilities:report`
  (`scripts/capability-report.mjs`) runs the real probes with no mocks
  and prints/writes the JSON report (`--out=`, `--dir=`). New CI job
  "Capability probes" runs it on all three OSes, appends it to the job
  summary and uploads `capability-report-<os>` (14-day retention).
  Verified locally on Windows: nine results, all supported except
  `fs.symlinks` (EPERM, expected non-admin behavior).
- **Fact gating documented:** the matrix carries a fact table consumers
  MUST gate on (`isSupported()` alone is not sufficient).

**Item 9 — termination probes prove what they claim.**

- **Ordinary and detached termination are reported separately:**
  `process.termination` (non-detached) and
  `process.detached-termination` (detached on EVERY platform, including
  Windows — the previous revision used a non-detached child there and
  could not prove detached termination). Facts carry the launch mode
  (`launchedDetached`) and the observed outcome (`terminatedOnDemand`,
  `exitVerified`).
- **Exit reason is verified:** a child that exits spontaneously (before
  the kill) is `unproven`, never success; success requires the exit to
  match the probe's kill (SIGKILL on POSIX, non-zero code with no signal
  on Windows).
- **Cleanup is guaranteed on every resolve path:** timers are cleared on
  resolve; a child that survives a refused kill gets a bounded, unref'd
  safety-net kill; the timeout deadline kills and unrefs the child before
  resolving `unproven`. Test: after a timed-out probe the child's exit
  event is asserted (no survivor).
- **Tests:** real spontaneous exit, confirmed termination (both modes,
  exit-verified detail + facts), timeout-with-cleanup, refused kill
  (injected kill), spawn error, spawn throw, alias mismatch, failed
  case-variant write. 55 capability tests total.
- **Process-tree containment explicitly left to F4** (matrix
  "Documented unproven capabilities" item 4).

## Second review — item 10: static serving and dev workflow

- **Verified build output only:** `isVerifiedBuildOutput()` requires an
  `index.html` that references `/assets/` PLUS an existing `assets/`
  directory — the source `src/client/index.html` (dev entry reference,
  no assets/) can never be mistaken for a Vite build. `findBuiltClient`
  and `resolveClientDir` use it; `ACC_CLIENT_DIR` is authoritative and
  fails loudly when it does not point at verified build output (a
  misconfigured override can no longer silently degrade to API-only).
- **Dev proxy from the documented backend host/port:** `vite.config.ts`
  resolves the `/api` proxy target via `devProxyTarget(env)` —
  `HOST`/`PORT` from the environment/`.env` (defaults `127.0.0.1:3000`,
  matching `src/server/config.ts`) instead of hardcoded 3000; unit-tested.
- **Playwright verifies the compiled path:** the webServer command is
  now `npm run build && npm start`, so E2E runs against the compiled
  server serving `dist/client` (same-origin) even from a checkout
  without dist.
- **Bare `/api` reserved:** the SPA fallback treats `/api` and `/api/*`
  (and `/health`) as API surface — bare `/api` returns a typed 404,
  never the shell (GET and non-GET).
- **Fingerprinted-only immutable caching:** `onSend` sets the immutable
  header only for `name-<hash>.<ext>` assets (hash >= 6 chars) under
  `/assets/` on 2xx/3xx responses; unhashed assets keep the conservative
  `max-age=0` default and 404s carry no cache header.
- **Live verification (Windows, this machine):**
  - no-dist two-terminal workflow: Vite (5173) served the source shell,
    its `/api` proxy reached the backend, and the backend WITHOUT dist
    returned a typed 404 for `/` (source tree not served as a build);
  - custom port: backend on `PORT=4100` (3000 dead), Vite proxy
    followed the env and returned the API JSON;
  - compiled same-origin (`npm start`): `/` 200 shell; bare `/api`
    typed 404; hashed asset 200 + `immutable`; unhashed asset 200 +
    `max-age=0` (no immutable); missing asset 404 with no cache header;
  - E2E chromium 2/2 through the new `build && npm start` webServer.
- **Gates:** 271 tests; static-assets.ts 95.0/94.1; total 98.0/95.4;
  lint/typecheck/format clean; build + smoke:dist pass.

## Second review — item 11: board + retry prototype

- **Synthetic board (K6):** `src/client/BoardSpike.tsx` renders two
  columns with three synthetic cards as semantic `<button>` elements;
  clicking a card moves it between columns (the representative
  interaction). Rendered inside the app shell.
- **Idempotent retry (K4):** `POST /api/v1/spike/sync`
  (`src/server/routes/spike.ts`, spike-only, removed with F2) records
  the intent on the first attempt and fails it with a retryable 503
  envelope (the lost-response situation); a retry with the SAME
  requestId applies exactly once; repeats return the original result
  (`applied: false, duplicate: true`); key reuse with a different
  intent is a 409. The client retry re-sends the same
  `crypto.randomUUID()` identity; the applied counter increments once.
- **K2/K8:** the action button is disabled in flight; failures show an
  inline error strip with the retryable message + truncated request
  identity, and recovery is visible ("Synced").
- **Verification:** Playwright `tests/e2e/board-spike.spec.ts`
  (compiled server): card interaction, fail→retry recovery, applied
  counter = 1 (single logical update), both attempts carry the same
  requestId, all requests same-origin. jsdom component tests +
  endpoint integration tests cover the same contract (59 targeted
  tests green).
- **Latent bug found and fixed (Fastify error-handler ordering):**
  item 11's validation test exposed that plugin-registered routes were
  NOT using the server's error handler — Fastify 5.12.8 compiles plugin
  routes immediately on `await server.register(...)`, and route contexts
  capture the error handler at compile time, so the handler installed
  AFTER route registration never applied to plugin routes (verified
  with minimal A/B repros: await-register + handler-last → default
  serialization; handler-first or no-await → custom handler). The
  common error handler is now installed BEFORE `registerRoutes`, so
  every route (health, api, spike, and future F1+ routes) maps
  expected/unexpected errors to the shared envelope. The spike-sync
  validation test pins the regression (it failed before the fix).
- **Framework behavior pinned:** Fastify 5 strips unknown body
  properties during schema compilation (`additionalProperties: false`
  does not reject them); the test documents this instead of asserting
  a rejection Fastify does not perform.

## Second review — item 12: Git fixture environment + upstream case triage (U1)

- **Sanitized Git environment:** fixture Git operations no longer
  inherit the caller's environment. `sanitizedGitEnv()` builds a
  minimal, platform-aware env: only the system values Git needs survive
  (POSIX: PATH/HOME/TMPDIR; Windows: PATH/PATHEXT/SYSTEMROOT/SYSTEMDRIVE/
  COMSPEC/TEMP/TMP/USERPROFILE/HOMEDRIVE/HOMEPATH, matched
  case-insensitively), all inherited `GIT_*` overrides (repo/worktree/
  index/object-store/config/template-dir) and unrelated credentials
  (SSH_AUTH_SOCK, tokens, proxies, askpass) are excluded, a
  deterministic credential-free identity is set, global/system Git
  config is null'd, and `LC_ALL=C` makes porcelain output deterministic.
- **Review-required verification:** `tests/integration/fixture-harness.test.ts`
  points conflicting GIT variables (GIT_DIR/GIT_WORK_TREE/GIT_INDEX_FILE/
  GIT_OBJECT_DIRECTORY + config and identity injection) at ANOTHER
  disposable repo, then creates and operates the Git fixture under the
  polluted env and proves containment: the fixture's own status/index/
  commit are produced, the commit author is the fixture identity (not
  the injected one), and the other repo's HEAD, index bytes and worktree
  file are byte-identical afterwards. Unit tests pin the allowlist
  behavior per platform. The fixture suite's direct git reads now use
  the sanitized env too.
- **Upstream case triage (U1):** all 45 scenarios across upstream
  Modes.swift (20), Approvals.swift (13), CommandCenter.swift (11) and
  Routing.swift (1) at revision 91cad1c8f82579df35cc81f33a08ed49f6217dbd
  are triaged in docs/upstream-test-triage.md: the F0-portable upstream
  behavior (temp-dir fixture isolation) is hardened and verified as
  above; the remaining 44 all require later features (F2–F6) and are
  moved to their owning milestones with the explicit acceptance test
  each must add; the macOS-only microphone scenario stays rejected per
  U1. Attribution recorded (Apache-2.0, behavioral adaptation only —
  no upstream code copied). Backlog U1 marked done for F0 scope.
- **Gates:** 286 tests (19 files); lint/typecheck/format clean;
  coverage gate green (all 18 production modules >= 90%); build +
  smoke:dist pass.

## Second review — item 13: toolchain pins, ADR alignment, backup interchange

- **Exact npm version recorded + enforced:** `engines.npm: "11.20.0"`
  (the npm bundled with Node 26.12.1 — the `.nvmrc` pin; confirmed via
  the Node release index) + `.npmrc` `engine-strict=true` (install/ci
  fails on any other npm). DEVELOPMENT.md records the exact toolchain;
  CI logs node/npm versions per Test job (toolchain evidence in the job
  summary). Verified locally: `npm ci` passes with engine-strict.
- **Direct dependencies exact-pinned:** all 26 direct dependencies
  pinned to their lockfile-resolved versions per the plan's F0
  requirement ("Pin Node, package manager and dependency versions");
  the dependency tree is unchanged (pins == resolved versions; lockfile
  diff is the 27 root specifier entries only). Transitive deps stay
  locked by `package-lock.json` (`npm ci`).
- **ADR 0003 aligned with the actual support contract:** forward-only
  migrations and snapshot-based recovery stated as the contract (PITR
  and downgrades explicitly out, tracked in the backlog); developer-
  machine latency bounds stated as the acceptance criteria (CI bounds
  are regression guards); the restore row updated to the verified-
  restore contract (item 4); platform coverage re-recorded per
  architecture/libc target (Windows x64, Linux x64 glibc, macOS arm64
  covered; Windows ARM64, musl, macOS Intel explicitly NOT covered)
  with the per-Node-release SQLite version note (3.54.0 on 26.12.1,
  3.54.1 on 26.13.1 — local evidence).
- **Measured recovery drill:** `tests/integration/backup-drill.test.ts`
  — backup → loss → verified restore with MEASURED duration asserted
  under the ADR's 5s criterion (local: ~3-5ms), restore-over-live-target
  replacement, and corrupt-backup refusal BEFORE the target is touched
  (pre-restore validation, item 4) with target bytes unchanged.
- **CI artifact interchange:** `scripts/backup-interchange.mjs`
  (export/import via the real db modules; JSON evidence with platform/
  arch/node/SQLite versions + measured restore duration; `--evidence`
  file for job summaries) + three CI jobs chaining
  linux-export → windows-import+export → linux-import, so a backup
  created on one OS is restored (verified-restore path) on another on
  every push. Local round-trip verified on Windows (export → corrupt
  rejected at validation with exit 1 and target untouched → good backup
  re-import over live target).
- **Gates:** 289 tests; lint/typecheck/format clean; coverage gate
  green; build + smoke:dist pass.
