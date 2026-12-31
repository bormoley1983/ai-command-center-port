# Changelog

## Unreleased

- F0 bootstrap complete: Fastify server skeleton (loopback-only, Host/Origin
  validation, typed error envelope with correlation IDs, security headers,
  graceful shutdown), /health and /api/v1/info endpoints, Zod-validated
  configuration with production guards, redacted Pino logging.

- SQLite persistence layer on `node:sqlite` (ADR 0003 Accepted): WAL, FK
  enforcement, busy_timeout ordering, cached statements, `VACUUM INTO`
  backup/restore, and a transactional checksummed migration runner with a
  concurrent-runner re-check inside the write transaction.

- Capability probes (filesystem/process/tool) with fail-closed semantics and
  a committed per-platform capability matrix (docs/acceptance/f0-capability-matrix.md).

- Same-origin client serving with a React shell; UI spike decisions recorded
  against the pinned upstream revision; Playwright E2E smoke suite
  (chromium, firefox, webkit).

- Test infrastructure: synthetic fixture harness, real-SIGKILL crash
  recovery, cross-process migration concurrency race, security validation
  suite, and a per-module coverage gate.

- CI matrix (Windows/Linux/macOS) with lint (zero warnings), typecheck,
  unit/integration tests, global + per-module 90% coverage gates, build,
  compiled-server smoke test and production dependency audit; Node pinned
  via .nvmrc.

- Dependency hardening after the F0 self-review: removed unused
  @fastify/multipart and @vitest/ui; upgraded @fastify/static 8→11 and
  zod 3→4 (production advisories cleared, `npm audit --omit=dev` clean);
  dev-chain advisories tracked for a dedicated vitest 5 upgrade in the
  backlog.

- Documentation truthfulness pass: ADR 0004 Accepted, new ADR 0005
  (browser runner), corrected README/DEVELOPMENT/completion report, and an
  honest per-criterion validation status in ADR 0003.

- Aligned M0 scope, architecture decisions, source reuse and acceptance gates with the first deliverable pack.

- Defined the first usable deliverable, architecture proposal, user decisions and test-first patch breakdown.

- Prepared first-deliverable implementation questions and acceptance planning.

- Added an ignored agent coordination workspace and specification-driven, test-first, coverage, and independent-review guidance.

- Added a source implementation reuse plan and acceptance gates for source-derived components, tests, and attribution.

- Compared the source implementation with the port plan and strengthened write coordination, policy, review, process recovery, and provider isolation requirements.

- Documented the agreed MVP, multi-agent workflows, routing, safety, and first vertical slice.

- Established project direction, source traceability, development backlog, compatibility criteria, and a snapshot of the reference documentation.
