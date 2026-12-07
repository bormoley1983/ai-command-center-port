# F0 Bootstrap Completion Report

> **Historical document — not the acceptance record.** The single F0
> acceptance record is [f0-acceptance-checklist.md](../../f0-acceptance-checklist.md)
> (second review, item 14). This report predates the second-review fix
> pass (items 1–14) and its numbers are frozen at the revision below;
> the checklist carries the exact SHAs, verdicts and evidence links.

## Executive Summary

F0 Bootstrap implementation is complete; acceptance is recorded in
[f0-acceptance-checklist.md](../../f0-acceptance-checklist.md) and awaits
independent verification on the final commit (per AGENTS.md, the
implementer's own reports are not that sign-off). This report describes
the project skeleton, persistence layer, capability probes, UI spike,
three-platform CI with full quality gates, and the review-fix pass that
closed the gaps found in the author's self-audit of the F0
implementation (commit 7101629), plus the second-review pass (items
1–14, commits `71218ea`…`aaca10b`).

This report replaces an earlier draft written mid-F0 that had gone stale
(it declared completion while listing finished work as "remaining" and
quoted outdated test counts). The numbers below were re-verified when this
revision was written.

**Independence note:** the F0 self-audit that drove the review-fix pass was
performed by the author of the code. Per AGENTS.md that is not an
independent review; PR #7 still requires an independent reviewer's sign-off
before merge.

## Final State (verified)

- **Tests:** 144 vitest unit/integration tests passing (0 skipped), plus
  the Playwright E2E smoke (2 specs × chromium/firefox/webkit) in CI.
- **Coverage:** every first-party module meets the 90% lines/branches/
  functions/statements gate (global via vitest + per-module via
  `scripts/check-coverage.mjs`); most modules are at 100%. migrations.ts
  sits at 97.7% lines — its only uncovered branch is a cross-process skip
  path that cannot be exercised in-process.
- **Lint:** 0 errors, 0 warnings, enforced with `--max-warnings 0`; scope
  covers src, tests, scripts and root config files.
- **Typecheck:** clean under strict mode.
- **Build:** `tsc` + `vite build` succeed; the compiled server is verified
  by `npm run smoke:dist` (health envelope, typed 403 on external Host,
  same-origin shell with security headers, clean shutdown).
- **CI:** green on windows-latest, ubuntu-latest and macos-latest, now
  including two new gates: production dependency audit
  (`npm audit --omit=dev`) and the compiled-server smoke step.
- **Security baseline (tested, not just implemented):** loopback-only
  binding; Host/Origin validation with bracketed-IPv6 support; typed error
  envelope (code, message, correlationId, retryable); baseline security
  headers (nosniff, X-Frame-Options, CSP frame-ancestors, referrer-policy);
  log redaction paths; production config guards (default SESSION_SECRET
  and non-loopback HOST are rejected at startup).

## What F0 Delivered

1. **Skeleton** — Fastify 5 server (loopback), `/health` + `/api/v1/info`,
   Zod-validated config with production guards, shared Pino logging,
   graceful shutdown, single-source version with a drift test.
2. **Persistence** — `node:sqlite` layer (ADR 0003 Accepted): WAL, FK
   enforcement, busy_timeout ordering, cached statements, `VACUUM INTO`
   backup/restore, and a transactional checksummed migration runner with an
   in-transaction re-check for concurrent runners.
3. **Capability probes** — eight fail-closed probes with platform-faked
   coverage parity, plus the committed matrix in
   `docs/f0-capability-matrix.md`.
4. **UI spike** (backlog U2) — keep/adapt/reject decisions recorded against
   the pinned upstream revision; same-origin client serving prototype;
   Playwright E2E (ADR 0005).
5. **CI/CD** — three-OS matrix with lint/typecheck/test/coverage/build/
   smoke/audit gates; Codecov upload; build artifacts.
6. **Test infrastructure** — synthetic fixture harness (U1 groundwork),
   real-SIGKILL crash recovery, cross-process migration concurrency race,
   security validation suite, per-module coverage gate with its own tests.
7. **Documentation** — ADR 0003 (Accepted; per-criterion status), ADR 0004
   (Accepted; final configuration), ADR 0005 (browser runner), capability
   matrix, F0 summary/progress/validation docs, corrected README /
   DEVELOPMENT / CHANGELOG.

## Review-Fix Pass (self-audit → fixes)

The author's audit of 7101629 found ~30 gaps. Fixed in this pass:

- **Security:** Host/Origin rejection is now tested (it was implemented but
  untested, hidden behind a coverage exclusion); IPv6 Host-header parsing
  bug fixed (`[::1]:3000` was misparsed); error responses unified onto the
  spec envelope with correlation IDs; baseline security headers added; log
  redaction configured; production config guards added; `@fastify/static`
  8 → 11 and `zod` 3 → 4 cleared the production advisories.
- **Correctness:** migration runner re-checks applied state inside the
  write transaction (TOCTOU fix) with a unit test and a cross-process
  holder/runner race test; false docstring claims removed; 404s under
  `/assets/` are no longer marked immutable-cached.
- **Dependencies:** unused `@fastify/multipart` and `@vitest/ui` removed;
  `npm audit --omit=dev` is clean and gated in CI; dev-chain advisories
  (vitest 2 → 5) triaged into the backlog as a dedicated chore.
- **Tooling:** Node pinned via `.nvmrc` + CI `node-version-file`; the
  pre-commit hook made real (`.husky/pre-commit` + lint-staged — previously
  claimed in docs but absent); `--max-warnings 0` gate; ESLint scope
  widened; `.env` actually loaded by `dev`/`start` scripts; `dev:client`,
  `start` and `smoke:dist` scripts added.
- **Documentation:** false claims in README/DEVELOPMENT/completion report
  corrected; ADR 0004 marked Accepted and its phantom dependency removed;
  ADR 0003's "all now covered" replaced with per-criterion status; ADR 0005
  added; capability matrix committed; backlog updated (V1 evidence, V1b
  browser coverage, vitest chore, migration downgrades).

## Process Deviations (recorded honestly)

- **Red/green evidence:** the development plan asks each patch to include
  red/green test evidence. The initial F0 commits did not capture red-phase
  artifacts. The review-fix pass followed red → green (new tests were run
  against unfixed code and their failures demonstrated before fixing).
- **Browser coverage:** `src/client` was validated by E2E only during the
  first F0 pass; the review-fix pass instrumented it with jsdom component
  tests (backlog V1b done — see the F0 acceptance checklist for the exact
  evidence).
- **Backward migrations:** an original ADR 0003 criterion; the
  forward-only immutable-version design is deliberate and tracked in the
  backlog.
- **Platform coverage:** Windows ARM64, Linux musl and macOS Intel have no
  CI runners; recorded in the ADR 0003 status section.

## Remaining F0 Items

- ~~**U1** (adapt upstream test cases)~~ — done at `b7bdcc4`: sanitized
  Git fixture environment + 45-scenario upstream triage
  ([upstream-test-triage.md](../../upstream-test-triage.md)); the F0-portable
  isolation behavior is verified by
  `tests/integration/fixture-harness.test.ts`.
- **Independent review** of PR #7 — required by AGENTS.md; this report
  is authored by the implementer and is not that sign-off. The
  acceptance checklist records what the reviewer verifies.

## Next Phase: F1 Local Account

Prerequisites are met: skeleton, tested security baseline, concurrency-safe
migration runner, CI gates. F1 work items: account/credential/session
migrations, host setup/reset, login/logout UI, session management, rate
limiting, CSRF tokens — plus wiring the server to open the database
(currently exercised by tests and tooling only).
