# ADR 0005: Browser Runner and E2E Strategy

## Status

Accepted — 2026-12-05 (F0 review-fix pass; the decision was exercised in F0
but never recorded in an ADR, which the development plan requires).

## Context

The F0 row of `docs/first-deliverable-pack/development-plan.md` requires
deciding "framework, driver, migrations and browser runner in an ADR". The
same-origin client (ADR 0004) needs end-to-end validation: the built shell
must load in real browsers, reach the API on its own origin, and survive the
security headers (CSP, nosniff). CI runs a three-OS matrix, and the spec
requires the UI to work across browsers (Windows, Linux, macOS).

## Decision

Use **Playwright (`@playwright/test`)** as the browser runner:

- Projects: chromium, firefox, webkit (three browser engines).
- Specs live in `tests/e2e`, run via `npm run test:e2e`.
- `playwright.config.ts` orchestrates the server: `webServer` runs
  `npm run dev` on `http://localhost:3000` (the server serves the built
  client same-origin when a build exists).
- CI installs browsers (`npx playwright install --with-deps`), runs with
  `workers: 1` and `retries: 2` on CI, `forbidOnly` on CI.
- The compiled server entry is additionally smoke-tested by
  `scripts/smoke-dist.mjs` (`npm run smoke:dist`) because the E2E webServer
  runs the TypeScript entry under tsx.

## Alternatives considered

- **Cypress** — webkit support is experimental; different runtime model
  (own server, no first-class multi-browser in the free tier); heavier CI
  footprint.
- **Selenium / WebDriver(BiDi)** — more moving parts (driver binaries,
  grid), no trace/video tooling comparable to Playwright's, slower iteration.
- **Puppeteer** — Chromium-centric; WebKit support experimental; no
  test-runner semantics (we would assemble our own).
- **Vitest browser mode** — component-level instrumentation, not E2E
  orchestration; experimental in vitest 2. Kept in mind for the client
  coverage instrumentation tracked as backlog V1b (instrumentation, not a
  replacement for this E2E runner).

## Rationale

Playwright ships all three engines as one dependency, auto-waits for
application state, records traces on first retry (debuggability in CI), is
TypeScript-native, and integrates with the existing toolchain without a
separate driver layer. Its CI cost (browser downloads) is bounded and the
matrix is already funded by the three-OS requirement.

## Validation (F0)

- `tests/e2e/smoke.spec.ts` (shell loads and reaches the API same-origin;
  health endpoint served) runs green in CI on windows-latest, ubuntu-latest
  and macos-latest across all three browser projects.
- The smoke suite doubles as the CSP regression guard: the security headers
  added in the review-fix pass would break the shell in a real browser if
  they blocked the built assets.

## Consequences

### Positive

- One dependency covers three engines; consistent API across projects.
- Trace viewer makes CI failures debuggable without local reproduction.
- No driver/grid infrastructure to maintain.

### Negative

- Browser binaries are a CI download cost (~hundreds of MB) and cache
  management is on us.
- Three browser projects multiply E2E runtime; mitigated with CI workers=1
  and retries=2 (flakes retry once per engine).
- Vitest and Playwright runners coexist; developers must remember
  `test` vs `test:e2e` split (documented in docs/dev/development.md).

## References

- [Development plan F0 row](../first-deliverable-pack/development-plan.md)
- [ADR 0004: Web Framework](0004-web-framework.md)
- [playwright.config.ts](../../playwright.config.ts)
- [Backlog V1b](../backlog.md) (client coverage instrumentation)
