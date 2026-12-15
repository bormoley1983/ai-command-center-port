# M1-0 Seam Matrix

The dependency/seam record required by M1-0 work item 1 ([task spec](../tasks/m1-0-contracts.md)):
for every M1 consumer, the owning M0 module, input/output, side effects and
the commit/test that verifies the seam, with explicit states. Per the task
README, every named seam is verified against actual code before use; this
matrix is the verification record.

## Baseline record

| Field                       | Value                                                                                                                                                                                                                                                                                 |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Reviewed `develop` SHA      | `e8b08cc` (merge of PR #8 — the M1 task specifications)                                                                                                                                                                                                                               |
| F0 implementation reference | `feat/f0-bootstrap` @ `36b42ff` — PR #7 open, awaiting independent review; CI 28/28 green (confirmed at this PR head, 2026-12-06 — the acceptance checklist distinguishes code-final `aaca10b` from the PR head); acceptance record: `docs/f0-acceptance-checklist.md` on that branch |
| F1–F6 merged status         | not started — no branches or PRs; each remains a prerequisite per task                                                                                                                                                                                                                |
| Upstream reference          | `91cad1c8f82579df35cc81f33a08ed49f6217dbd` (nvlab-pro mirror), Apache-2.0; behavioral adaptation only — no upstream code copied ([source-reuse policy](../../source-reuse.md))                                                                                                        |

State vocabulary (per the task spec):

- **verified** — code + tests exist and CI is green on the F0 implementation
  branch; pending merge into `develop` (PR #7). If the PR #7 review forces
  changes before merge, every affected row must be re-verified against the
  changed code (readiness update procedure, step 3) — "verified" always
  names the branch head it was verified at.
- **pending** — not implemented yet (F1–F6) or awaiting merge.
- **changed** — a verified seam was modified after this record; requires the
  contract-change process below.

## F0 seams (verified at `36b42ff`, pending merge)

Exports and tests were re-verified against the branch code when this matrix
was written.

| Seam                                           | Owning module                                                                                                                                                                                                                                                                | Input → output                                                                                                                                                                                                | Side effects                                                  | Verified by                                                                                                                                                                                                  |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Config parsing + fail-closed guards            | `src/server/config.ts` (`parseConfig`, `Config`)                                                                                                                                                                                                                             | env vars → typed config; placeholder session secret rejected in production                                                                                                                                    | none (pure)                                                   | `tests/unit/config.test.ts`                                                                                                                                                                                  |
| Loopback allowlist (all modes) + explicit bind | `src/server/loopback.ts` (`parseHostHeader`, `isLoopbackHostname`, `explicitBindAddress`)                                                                                                                                                                                    | host header/hostname → loopback verdict, bind address                                                                                                                                                         | none (pure)                                                   | `tests/unit/loopback.test.ts`, `tests/integration/security.test.ts`                                                                                                                                          |
| Error contract (shared envelope)               | `src/server/errors.ts` (`sendError` returns the reply, `mapErrorToEnvelope`)                                                                                                                                                                                                 | error → `{code, message, correlationId, retryable}` envelope; `correlationId` = `request.id` = `x-request-id`                                                                                                 | response write                                                | `tests/unit/errors.test.ts`, `tests/integration/error-contract.test.ts`                                                                                                                                      |
| Server entry + request guards                  | `src/server/index.ts` (`createServer`, `runMain`)                                                                                                                                                                                                                            | options → Fastify instance; Host/Origin loopback checks; error handler installed BEFORE route registration (plugin routes capture it at compile time); typed 404                                              | listen/bind                                                   | `tests/integration/server-entry.test.ts`, `tests/unit/server.test.ts`                                                                                                                                        |
| Verified-build-output static serving           | `src/server/static-assets.ts` (`isVerifiedBuildOutput`, `findBuiltClient`, `resolveClientDir`, `registerStaticAssets`)                                                                                                                                                       | candidate dirs → verified build only; source tree can never pass; `/api` reserved; fingerprinted-only immutable caching                                                                                       | filesystem reads                                              | `tests/integration/static-assets.test.ts`, `tests/unit/vite-config.test.ts`                                                                                                                                  |
| DB lifecycle (open/backup/verified restore)    | `src/server/db/database.ts` (`openDatabase`, `backupDatabase`, `restoreDatabase`, `AppDatabase`, `execWalWithRetry`, `isTransientLockError`)                                                                                                                                 | path/options → database handle; WAL switch with bounded retry; restore stages + validates read-only before touching the target, rolls back on failure                                                         | database file + sidecars                                      | `tests/integration/sqlite-driver.test.ts`, `crash-recovery.test.ts` (real SIGKILL), `backup-drill.test.ts` (measured <5s), `db-init-concurrency.test.ts` (cross-process), `tests/unit/database-init.test.ts` |
| Migration runner (immutable, forward-only)     | `src/server/db/migrations.ts` (`runMigrations`, `applyMigration`, `migrationChecksum`, `ChecksumMismatchError`), `db/migrations-baseline.ts` (`baselineMigration`, `allMigrations`)                                                                                          | migrations → `schema_migrations` records (version + checksum); in-transaction recheck; conflict → `ChecksumMismatchError`                                                                                     | database writes (transactional)                               | `tests/integration/sqlite-driver.test.ts`, `tests/fixtures/migrations-concurrency.ts`                                                                                                                        |
| Capability probes (fail-closed)                | `src/server/capabilities/index.ts` (nine probes: `probeCanonicalIdentity`, `probeHardlinks`, `probeSymlinks`, `probeCaseSensitivity`, `probeReparseDetection`, `probeProcessSpawn`, `probeGit`, ordinary + detached termination; `CapabilityResult` with `probedIn` scoping) | scoped probe dirs → supported/unsupported/unproven + facts; unproven ⇒ dependent features disabled                                                                                                            | temp dirs, child processes (cleaned up on every resolve path) | `tests/unit/capabilities.test.ts` (55 tests), `scripts/capability-report.mjs`, CI `Capability probes` job (3 OS, unmocked)                                                                                   |
| Spike idempotency (K4 pattern)                 | `src/server/routes/spike.ts` (`spikeRoutes`)                                                                                                                                                                                                                                 | `POST /api/v1/spike/sync` `{requestId, cardId, toColumn}` → first attempt retryable 503; same-requestId retry applies exactly once; repeats return the original result; key reuse with different intent → 409 | in-memory record map (spike-only, removed with F2)            | `tests/integration/spike-sync.test.ts`, `tests/e2e/board-spike.spec.ts`                                                                                                                                      |
| Health + info routes                           | `src/server/routes/health.ts`, `routes/api.ts`                                                                                                                                                                                                                               | `GET /health`, `GET /api/v1/info`                                                                                                                                                                             | none                                                          | `tests/integration/security.test.ts`, `server-entry.test.ts`                                                                                                                                                 |
| Synthetic fixture harness + sanitized Git env  | `tests/fixtures/harness.ts` (`createSandbox`, `createNonGitProject`, `createGitProject`, `sanitizedGitEnv`, `gitStatus`, `gitAvailable`, `syntheticContent`)                                                                                                                 | seeds → sandboxed project fixtures; Git env allowlisted (no inherited `GIT_*`/credentials); deterministic content                                                                                             | temp dirs, local git ops                                      | `tests/integration/fixture-harness.test.ts` (incl. conflicting-`GIT_*` containment)                                                                                                                          |
| Client shell + board spike                     | `src/client/App.tsx`, `BoardSpike.tsx`, `main.tsx`                                                                                                                                                                                                                           | status polling; K6 card interaction; K4 retry with stable request identity; K2 disabled-in-flight; K8 error strip + recovery                                                                                  | same-origin fetch                                             | `tests/unit/client-app.test.tsx`, `tests/e2e/board-spike.spec.ts`, `tests/e2e/smoke.spec.ts`                                                                                                                 |
| Coverage gate                                  | `scripts/check-coverage.mjs`                                                                                                                                                                                                                                                 | coverage summary → per-module ≥90% lines/branches + production-source inventory; missing file = violation                                                                                                     | none                                                          | `tests/unit/check-coverage.test.ts`, CI `Coverage gate verification` job (negative fixtures)                                                                                                                 |
| Toolchain pins                                 | `.nvmrc` (Node 26.12.1), `.npmrc` (`engine-strict=true`), `package.json` (`engines.npm: "11.20.0"`, 26 exact dependency pins)                                                                                                                                                | —                                                                                                                                                                                                             | —                                                             | CI `Toolchain evidence` step; `npm ci` verified with engine-strict                                                                                                                                           |

## Per-consumer seam map (M1-0.1)

Each M1 task names the M0 seams it consumes and the missing prerequisite
that keeps it gated. F0 seams above are **verified (pending merge)**; F1–F6
seams are **pending** (not implemented). Owning modules for pending seams
are the planned modules named in the [first-pack plan](../../first-deliverable-pack/development-plan.md).

### M1-1a — shared CLI provider contract

- Consumed: F1 authenticated owner configuration (pending); F3 provider
  classification/config/probe + durable events (pending); F4/F6 managed
  launch, cancellation and reconciliation ownership (pending — must be
  verified before use).
- F0 references usable now: capability probes (`process.spawn`,
  termination facts — `launchedDetached`/`terminatedOnDemand`/
  `exitVerified`), error envelope, config guards, CI capability publishing.
- Gated by: F1, F3, F4/F6 merge + implementation.

### M1-1b — Codex adapter

- Consumed: M1-1a contract (pending); Codex app-server transport at a
  pinned version (external; behavioral reference only:
  `CodexAppServer.swift` @ `91cad1c8`).
- Gated by: M1-1a. Installed-auth smoke is manual evidence (M1-1b.3),
  excluded from CI.

### M1-1c — Claude adapter

- Consumed: M1-1a contract (pending); Claude Code CLI stream + permission
  controls at a pinned installed version (external; behavioral reference
  only: `Agents.swift#L50` @ `91cad1c8`). Independence from M1-1b required.
- Gated by: M1-1a. Installed-auth smoke is manual evidence (M1-1c.3).

### M1-2 — Git clone onboarding

- Consumed: F1 authentication (pending); F2 canonical project registration
  (pending); F4 managed process + workspace capabilities (pending); F6
  recoverable operations (pending).
- F0 references usable now: sanitized Git fixture environment
  (`sanitizedGitEnv` — verified containment of conflicting `GIT_*`),
  fixture harness, `git` capability probe, error envelope.
- Gated by: F1, F2, F4, F6. Fixture preparation (disposable remotes) can
  proceed before the process gates (task handoff).

### M1-3 — multi-area board

- Consumed: F1 sessions (pending); F2 project/card storage (pending);
  live approval/answer/review projections depend on F3–F5 (pending).
- F0 references usable now: baseline migration mechanics
  (`schema_migrations` + `app_meta`, immutable versions, checksums),
  verified backup/restore, board spike interaction patterns (K2/K4/K6/K8),
  fixture harness.
- Gated by: F1, F2 — storage work can begin once they are available
  (task handoff).

### M1-4 — team execution and scheduling

- Consumed: verified F4–F6 workspace/policy/recovery paths (pending);
  required portions of S1/S2/S5 (pending); the shared integration
  checkpoint contract with M1-5 (pending).
- Gated by: all of the above. Graph fixtures can be prepared now.

### M1-5 — combined review and apply

- Consumed: M1-4 scheduler/lease (pending); M0 immutable proposals,
  independent review, verification evidence and guarded apply (F5/F6 —
  pending).
- Gated by: all of the above. Merge-outcome fixtures can be prepared now.

### M1-6 — release verification

- Consumed: full M0 acceptance (F0 pending review; F1–F6 pending) and
  M1a/M1b evidence.
- Gated by: everything above; runs separately at M1a and M1b.

## Contract change process (M1-0.3)

A change to any contract named in this matrix requires, in the owning
task's PR:

1. an explicit consumer list (which M1 tasks/consumers the contract serves);
2. a backward-compatibility decision (additive with event versioning,
   idempotency and restore behavior preferred — task README rule);
3. verification (red/green tests for the changed behavior);
4. a migration/restore path when persistence changes (append-only
   forward-only migrations per ADR 0003's F0 support contract; verified
   backup/restore per the F0 drill);
5. updates to dependent fixtures ([fixture inventory](fixture-inventory.md))
   and a status flip here (`verified` → `changed`, then re-verified).

Decisions that gate seams are recorded in [decision-records.md](decision-records.md);
each names the test that would change it. Update [readiness.md](readiness.md)
when the corresponding M0 seam lands.
