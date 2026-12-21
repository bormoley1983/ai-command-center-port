# M1-0 Seam Matrix

The dependency/seam record required by M1-0 work item 1
([task spec](../tasks/m1-0-contracts.md)): for every M1 consumer, the
owning M0 module, input/output, side effects and the commit/test that
verifies the seam, with explicit states. **Merged implementation is
distinguished from M0 acceptance throughout**: a seam marked
_verified_ has merged code + passing tests at the pinned baseline; it
is not a claim that the corresponding M0 acceptance gate has passed
(see [readiness.md](readiness.md) for the acceptance view).

## Baseline record (refreshed 2026-12-21)

| Field                     | Value                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Reviewed `develop` SHA    | `27c88be5a8099c2ad085502ee8981dcd16b7749a` — merge of PR #31 (feat/f6-6-closeout)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| F0–F6 merged status       | **All merged.** F0–F5 via earlier PRs; F6 closeout via PR #31. **M0 acceptance is not complete**: M0-11 offline operator attestation stays OPEN (operator-gated), the M0-06 live acceptance leg and M0-07 browser/production-apply leg remain open, and M0-09/M0-10 are recorded PARTIAL/record-only in `docs/f6-6-closeout-followups.md` and `docs/f6-6-m0-09-record-only-evidence.md`. M1 preparation may proceed on merged seams; M1a/M1b release requires full M0 acceptance. Acceptance status is authoritative only in [readiness.md](readiness.md) — this matrix does not restate it.  |
| Verification this refresh | `npm ci`; `npm test` subset of 10 seam suites: 345 passed, 1 environment failure (missing `node_modules/tsx`) before `npm ci`; after `npm ci`, `tests/integration/f6-4-startup-reconciliation.test.ts` re-run: **78 passed**; `npm run typecheck` and `npm run lint` clean. Whole-PR release review passed at `aacdd72ec7efb7c44bde3b3383f571c7ee18f8c5`. Rows marked **run this refresh** were executed in that subset; other cited checks are present in the tree and covered historically (PR #31 release review) but were **not executed in this refresh** — see the Verification column. |
| Upstream reference        | `91cad1c8f82579df35cc81f33a08ed49f6217dbd` (nvlab-pro mirror), Apache-2.0; behavioral adaptation only — no upstream code copied ([source-reuse policy](../../source-reuse.md))                                                                                                                                                                                                                                                                                                                                                                                                                |

State vocabulary:

- **verified** — merged code + tests present in the tree at the pinned
  baseline SHA. Rows marked **run this refresh** additionally have
  execution evidence from the refresh subset; other rows rely on
  historical coverage (PR #31 release review, full-suite runs in
  prior slices) and are labelled accordingly in the Verification
  column. Re-verification is against merged `develop`, not a branch.
- **changed** — a verified seam was modified after this record; the
  contract-change process below applies before dependent use.
- **pending** — not yet implemented (M1-internal seams such as
  M1-1a/M1-4/M1-5 contracts, external CLI pins).
- **unproven** — code exists but the acceptance evidence for the
  capability is not yet recorded (e.g. M0-11 attestation; real-crash
  exactly-once continuation under ADR 0020).

## Merged M0 seams (verified at `27c88be` unless noted)

| Seam                                              | Owning module                                                                                                                            | Input → output                                                                                                                                  | Side effects                                                                                                                                                                     | Verified by (run this refresh vs historical presence)                                                                                                                                                                                                                                |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Config parsing + fail-closed guards               | `src/server/config.ts` (`parseConfig`, `Config`)                                                                                         | env vars → typed config; placeholder session secret rejected in production                                                                      | none (pure)                                                                                                                                                                      | `tests/unit/config.test.ts`                                                                                                                                                                                                                                                          |
| Loopback allowlist + explicit bind                | `src/server/loopback.ts`                                                                                                                 | host header/hostname → loopback verdict, bind address                                                                                           | none (pure)                                                                                                                                                                      | `tests/unit/loopback.test.ts`, `tests/integration/security.test.ts`                                                                                                                                                                                                                  |
| Error contract (shared envelope)                  | `src/server/errors.ts` (`sendError`, `mapErrorToEnvelope`)                                                                               | error → `{code, message, correlationId, retryable}`                                                                                             | response write                                                                                                                                                                   | `tests/unit/errors.test.ts`, `tests/integration/error-contract.test.ts`                                                                                                                                                                                                              |
| Server entry + request guards                     | `src/server/index.ts` (`createServer`, `runMain`)                                                                                        | options → Fastify instance; Host/Origin loopback checks                                                                                         | listen/bind                                                                                                                                                                      | `tests/integration/server-entry.test.ts`, `tests/unit/server.test.ts`                                                                                                                                                                                                                |
| Sessions + auth + CSRF                            | `src/server/auth/sessions.ts`, `auth/csrf.ts` (`verifyCsrfToken`, `CSRF_HEADER_NAME`), `auth/rate-limit.ts`                              | cookie/CSRF header → authenticated principal or fail-closed denial                                                                              | session store writes                                                                                                                                                             | `tests/integration/auth-routes.test.ts`, `tests/integration/sessions.test.ts`, `tests/unit/csrf.test.ts` (**run this refresh** for tests/integration/auth-routes.test.ts)                                                                                                            |
| Mutation guards (auth/CSRF/idempotency)           | `src/server/routes/*` guards, `src/server/board/idempotency.ts`, `src/server/runs/*`                                                     | guarded mutation → idempotent result or 401/403/409                                                                                             | durable idempotency records                                                                                                                                                      | `tests/integration/board-routes-guards.test.ts`, `tests/integration/run-idempotency.test.ts`, `tests/integration/command-routes.test.ts`                                                                                                                                             |
| Provider settings, identity, routing              | `src/server/provider/settings.ts`, `provider/client.ts`                                                                                  | operator config → validated endpoint/model/role routing                                                                                         | durable settings writes                                                                                                                                                          | `tests/integration/provider-settings-routes.test.ts`, `tests/integration/provider-probe-routes.test.ts` (**run this refresh** for tests/integration/provider-settings-routes.test.ts)                                                                                                |
| Provider probe (fail-closed)                      | `src/server/provider/probe.ts` (`probeProvider`)                                                                                         | endpoint/model → availability + capability evidence; tool probe requires a well-formed `probe_tool` call; role gates deny on own-alias evidence | outbound provider HTTP only                                                                                                                                                      | `tests/unit/provider-probe.test.ts` (incl. malformed tool-call negatives), `tests/integration/provider-probe-routes.test.ts`                                                                                                                                                         |
| Managed launch, cancellation, reconciliation      | `src/server/commands/process.ts`, `src/server/commands/orchestration.ts`, `src/server/runs/*`                                            | launch/cancel → process ownership records; restart reconciliation classifies preimage/postimage/uncertain, pauses unknown                       | child processes, durable run/ownership state                                                                                                                                     | `tests/integration/f6-4-startup-reconciliation.test.ts` (78 tests incl. real multi-process SIGKILL) (**run this refresh**), `tests/integration/command-orchestration.test.ts`, `tests/integration/crash-recovery.test.ts`                                                            |
| Workspace registration + canonical path ownership | `src/server/workspace/*` (registration, path guard, reservations, snapshot, tools)                                                       | path → canonical registration / reservation / preimage capture                                                                                  | filesystem reads, reservation state                                                                                                                                              | `tests/integration/workspace-registration.test.ts`, `tests/integration/workspace-path-guard.test.ts`, `tests/integration/workspace-reservations.test.ts`, `tests/integration/workspace-snapshot.test.ts` (**run this refresh** for tests/integration/workspace-registration.test.ts) |
| Board storage + events + polling                  | `src/server/board/cards.ts`, `board/events.ts`, `board/attempts.ts`                                                                      | card ops → durable board + event cursor                                                                                                         | database writes                                                                                                                                                                  | `tests/integration/board-persistence.test.ts`, `tests/integration/board-routes.test.ts`, `tests/unit/board.test.tsx` (**run this refresh** for tests/integration/board-persistence.test.ts)                                                                                          |
| Proposals + reviews + acceptance                  | `src/server/proposals/store.ts` (digest-bound), `src/server/review/dispatch.ts`, `review/cycle-decisions.ts`, `review/retry-dispatch.ts` | proposal → independent verified review → acceptance bound to proposal digest                                                                    | durable proposal/review/acceptance records                                                                                                                                       | `tests/integration/review-dispatch.test.ts`, `tests/integration/review-acceptance.test.ts`, `tests/integration/cycle-decisions.test.ts`, `tests/integration/retry-dispatch.test.ts` (**run this refresh**)                                                                           |
| Apply intent + guarded apply + rollback           | `src/server/runs/apply-intent.ts`, `src/server/workspace/apply.ts`, `src/server/workspace/operations.ts`                                 | intent → guarded apply with preimage/postimage digests → rollback                                                                               | apply journal; filesystem writes only through an injected backend — the production backend is typed-unavailable until platform proof, so no production apply backend is verified | `tests/integration/f6-1-apply-intent.test.ts`, `tests/integration/f6-2-apply.test.ts` (**run this refresh**), `tests/integration/f6-2-rollback.test.ts`, `tests/integration/f6-3-conflict-resolution.test.ts` (historical presence)                                                  |
| Applied-byte verification                         | `tests/integration/m0-07-applied-bytes.test.ts`                                                                                          | applied target → byte/digest comparison, Git + non-Git                                                                                          | temp fixture dirs                                                                                                                                                                | `tests/integration/m0-07-applied-bytes.test.ts` (**run this refresh**)                                                                                                                                                                                                               |
| Restore/deletion drill (file level)               | journal + content store via apply-intent service                                                                                         | corrupt/deleted target → restore from postimage digest + content-addressed object; tampered bytes refused                                       | temp fixture dirs                                                                                                                                                                | `tests/integration/m0-10-restore-drill.test.ts`, `tests/e2e/m0-10-restore-drill.spec.ts` (historical presence; browser spec not run this refresh)                                                                                                                                    |
| Startup reconciliation / recovery surface         | `src/server/runs/*`, recovery routes                                                                                                     | restart → classified, idempotent reconciliation; `GET /api/v1/recovery` authenticated, read-only                                                | durable reconciliation state                                                                                                                                                     | `tests/integration/f6-4-startup-reconciliation.test.ts`, `tests/integration/f6-5-recovery-routes.test.ts`                                                                                                                                                                            |
| DB lifecycle + migrations + backup/restore        | `src/server/db/database.ts`, `src/server/db/migrations.ts`                                                                               | forward-only immutable migrations; verified backup/restore                                                                                      | database files                                                                                                                                                                   | `tests/integration/sqlite-driver.test.ts`, `tests/integration/backup-drill.test.ts`, `tests/integration/crash-recovery.test.ts`, `tests/integration/f6-2-migration.test.ts`                                                                                                          |
| Capability probes                                 | `src/server/capabilities/index.ts`                                                                                                       | scoped dirs → supported/unsupported/unproven                                                                                                    | temp dirs, child processes                                                                                                                                                       | `tests/unit/capabilities.test.ts`, CI `Capability probes` job (3 OS)                                                                                                                                                                                                                 |
| Fixture harness + sanitized Git env               | `tests/fixtures/harness.ts`                                                                                                              | seeds → sandboxed Git/non-Git fixtures, allowlisted Git env                                                                                     | temp dirs, local git                                                                                                                                                             | `tests/integration/fixture-harness.test.ts`                                                                                                                                                                                                                                          |

**Unproven (implementation merged, acceptance open):**

- Real-crash exactly-once continuation: crash-boundary _classification_
  is verified, but executing a supported continuation exactly once
  after a real crash is unsupported/out of scope (ADR 0020,
  investigation-only). See `docs/f6-6-m0-09-record-only-evidence.md`.
- M0-11 offline operator attestation: no evidence yet; operator-gated.
- Live M0-06 acceptance leg against a real provider (plan/approval/
  review legs demonstrated; acceptance leg stopped at a correction
  refusal). M0-07 browser/production-apply leg and M0-10 product
  restore remain open per `docs/f6-6-closeout-followups.md`.

## Per-consumer seam map (M1-0.1)

### M1-1a — shared CLI provider contract

- Consumed (verified): sessions/CSRF + mutation guards; provider
  settings/identity/routing; provider probe fail-closed gates;
  managed launch/cancellation/reconciliation; error envelope; config
  guards; capability probes (spawn/termination facts).
- Consumed (pending): the M1-1a contract itself; external CLI pins.
- Gate: M1-1a contract design; M0-11 attestation does not block
  preparation, but M1a release requires full M0 acceptance.

### M1-1b — Codex adapter

- Consumed: M1-1a contract (pending); Codex app-server transport at a
  pinned version (external; behavioral reference only:
  `CodexAppServer.swift` @ `91cad1c8`).
- Gate: M1-1a. Installed-auth smoke is manual evidence (M1-1b.3),
  excluded from CI.

### M1-1c — Claude adapter

- Consumed: M1-1a contract (pending); Claude Code CLI stream +
  permission controls at a pinned installed version (external;
  behavioral reference only: `Agents.swift#L50` @ `91cad1c8`).
  Independence from M1-1b required.
- Gate: M1-1a. Installed-auth smoke is manual evidence (M1-1c.3).

### M1-2 — Git clone onboarding

- Consumed (verified): auth; workspace registration + canonical path
  ownership; managed process + workspace capabilities; sanitized Git
  fixture environment; recoverable operations (apply journal,
  rollback, reconciliation).
- Consumed (pending): clone trust policy decision (decision-records
  D2) exercised against real Git transport.
- Gate: D2 only (per the M1-2 task spec — no M1-1a dependency).
  Fixture preparation (disposable remotes) can proceed now.

### M1-3 — multi-area board

- Consumed (verified): sessions; board storage/events/polling;
  migration mechanics + verified backup/restore; approval/answer/
  review projections (proposals/review stores).
- Consumed (pending): M1-3 multi-area schema/upgrade contract.
- Gate: M1-3 contract; storage work can begin now (F1/F2 merged).

### M1-4 — team execution and scheduling

- Consumed (verified): F4–F6 workspace, policy and recovery paths
  (reservations, reconciliation, pause/uncertain handling).
- Consumed (pending): the required parts of S1/S2/S5; team
  lease/resource-ordering contract (decision-records D3); shared
  integration checkpoint contract with M1-5.
- Gate: F4–F6 paths (verified), S1/S2/S5 portions and the checkpoint
  contract (per the M1-4 task spec — no general M1-1a dependency).
  Graph fixtures can be prepared now.

### M1-5 — combined review and apply

- Consumed (verified): immutable proposals, independent verified
  review, digest-bound acceptance, guarded apply + rollback.
- Consumed (pending): M1-4 scheduler/lease; M1-5 checkpoint contract.
- Gate: M1-4 + M1-5 contract. Merge-outcome fixtures can be prepared now.

### M1-6 — release verification

- Acceptance status is authoritative in [readiness.md](readiness.md)
  (M0 acceptance incomplete: M0-11, M0-06 live acceptance leg,
  M0-07 browser/production-apply leg, M0-09/M0-10 PARTIAL). M1-6
  requires full M0 acceptance; its M1a and M1b gates are stated
  separately in readiness.md. Preparation only; no release evidence
  can be produced until the M0 and M1 prerequisites land.

## Contract change process (M1-0.3)

A change to any contract named in this matrix requires, in the owning
task's PR:

1. an explicit consumer list (which M1 tasks/consumers the contract serves);
2. a backward-compatibility decision (additive with event versioning,
   idempotency and restore behavior preferred — task README rule);
3. verification (red/green tests for the changed behavior);
4. a migration/restore path when persistence changes (append-only
   forward-only migrations; verified backup/restore);
5. updates to dependent fixtures ([fixture inventory](fixture-inventory.md))
   and a status flip here (`verified` → `changed`, then re-verified).

Decisions that gate seams are recorded in [decision-records.md](decision-records.md);
each names the test that would change it. Update [readiness.md](readiness.md)
when the corresponding M0 seam lands.
