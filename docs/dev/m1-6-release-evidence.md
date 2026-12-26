# M1-6 — Release verification and handoff evidence

Candidate: branch `feat/m1-5-team-integration`, HEAD
`08cfdf46e34d06d4907b0b8978bc2c41ed92c1f4`, PR
[#33](https://github.com/bormoley1983/ai-command-center-port/pull/33)
(state OPEN, base `develop`, not merged — pending operator review/merge).

## Candidate, lockfile, tools, providers

| Item                                    | Value                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Candidate commit                        | `08cfdf46e34d06d4907b0b8978bc2c41ed92c1f4`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Package                                 | `ai-command-center-port` 0.1.0, `package-lock.json` lockfileVersion 3                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Node / npm (developer-run, Windows 11)  | v26.15.1 / 11.21.3                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Node / npm (Linux evidence, WSL Ubuntu) | v26.15.1 / 11.20.0                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Provider (live demo)                    | LiteLLM `http://192.168.100.49:4000`, model `glimmer:single-low`, key from environment only (never recorded)                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| CI (new HEAD)                           | [CI Fast 51896196975](https://github.com/bormoley1983/ai-command-center-port/actions/runs/51896196975) — success; [CI 51896196756](https://github.com/bormoley1983/ai-command-center-port/actions/runs/51896196756) — ubuntu coverage gate, ubuntu Test, capability probes, E2E ubuntu, container smoke, backup interchange all success; `Test (windows-latest)` failed only at the Smoke step (see Limitations); `Test (macos-latest)` / E2E macOS queued at evidence time (CI-produced/pending). Prior CI 51895058007 (parent `3b25b5f`) shows the same pattern. |

## Clean-install verification (this HEAD, Windows)

| Check                        | Exact command                                                                                                                                                                                                                                                                                                                                                                                                                             | Result                                                                                                                                                                                                                                                                                   |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Clean install                | `npm ci`                                                                                                                                                                                                                                                                                                                                                                                                                                  | exit 0 (npm warns `koffi@3.5.1` install scripts are blocked by policy — see Limitations)                                                                                                                                                                                                 |
| Lint                         | `npm run lint`                                                                                                                                                                                                                                                                                                                                                                                                                            | PASS, exit 0                                                                                                                                                                                                                                                                             |
| Typecheck                    | `npm run typecheck` (`tsc --noEmit`)                                                                                                                                                                                                                                                                                                                                                                                                      | PASS, exit 0                                                                                                                                                                                                                                                                             |
| Format                       | `npm run format:check`                                                                                                                                                                                                                                                                                                                                                                                                                    | PASS, exit 0                                                                                                                                                                                                                                                                             |
| Build                        | `npm run build`                                                                                                                                                                                                                                                                                                                                                                                                                           | PASS, exit 0                                                                                                                                                                                                                                                                             |
| Full suite + coverage        | `npm run test:coverage`                                                                                                                                                                                                                                                                                                                                                                                                                   | PASS, exit 0 — Test Files 196 passed \| 3 skipped (199); Tests 3642 passed \| 32 skipped (3674). Statements 97.17% (12568/12934), Branches 93.42% (9038/9674), Functions 99.03% (2160/2181), Lines 97.13% (12339/12703). Per-module gate: all 202 production modules meet 90% thresholds |
| M0/provider/migration subset | `npx vitest run tests/unit/f6-6-m0-01-05-evidence.test.ts tests/unit/f6-6-m0-06-08-evidence.test.ts tests/unit/f6-6-m0-09-10-evidence.test.ts tests/unit/integration/m1-5-two-worker-demo.test.ts tests/integration/provider-probe-routes.test.ts tests/integration/auth-migrations.test.ts tests/integration/f6-2-migration.test.ts tests/integration/f6-4-startup-reconciliation.test.ts tests/integration/codex-windows-smoke.test.ts` | PASS, exit 0 — 8 files passed, 1 skipped; 102 passed, 1 skipped                                                                                                                                                                                                                          |
| ADR 0014 fixtures            | `npx vitest run tests/integration/f6-adr0014-platform-backends.test.ts tests/integration/f6-adr0014-identity-probe.test.ts`                                                                                                                                                                                                                                                                                                               | PASS, 19/19                                                                                                                                                                                                                                                                              |

Linux (WSL Ubuntu) full-suite coverage at the pre-rebase HEAD is recorded in
`docs/dev/m1-5-coverage-evidence.md` (3663 passed, 97.57% lines / 93.64%
branches, all 202 modules ≥90%); the committed CI command runs unmodified
on `ubuntu-latest` (see CI links above). Full detail and pre-existing-failure
baselineing: `docs/dev/m1-5-coverage-evidence.md`.

## Migration path

SQLite, versioned registry: `src/server/db/migrations-baseline.ts`
(`export const allMigrations`) plus per-area modules
(`migrations-*.ts`, e.g. `migrations-integration-53.ts` … `-69.ts`),
applied by `runMigrations()` (`src/server/db/migrations.ts`). Applied
versions are recorded with checksums in the `schema_migrations` table;
tests derive expected counts from the `allMigrations` registry (no
hard-coded totals). Migration correctness is exercised by
`tests/integration/auth-migrations.test.ts`, `f6-2-migration.test.ts`,
`board-persistence.test.ts`, `sqlite-driver.test.ts` and
`workspace-registration.test.ts` (all in the full-suite PASS above).
Upgrade an M0 fixture: run `runMigrations()` against an existing M0
database — the registry applies only unapplied versions in order; the
M1-A04 board-persistence tests open a pre-existing database and add
areas / move cards during a run, preserving history and cursor sequencing
after restart.

## Feature / mode matrix

| Capability                                     | Windows                                                         | Linux                                | macOS                                                                                                                               |
| ---------------------------------------------- | --------------------------------------------------------------- | ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| Web UI, board, LiteLLM single-worker (M0)      | Supported                                                       | Supported                            | Supported (tests-only CI job)                                                                                                       |
| Codex / Claude CLI adapters                    | Supported, binary-gated smoke                                   | Supported                            | Supported (no live smoke run in this environment)                                                                                   |
| Team execution, two-worker demo                | Supported (live LiteLLM demo)                                   | Supported (deterministic tests)      | Supported (deterministic tests)                                                                                                     |
| Identity-bound F6 apply backends (ADR 0014 §3) | **Disabled** — `getApplyBackend()` returns `null` (fail-closed) | **Disabled** — same fail-closed gate | **Disabled / not advertised** — `PosixApplyBackend` needs Linux `libc.so.6` + `renameat2`; `probePlatformApplyBackend` fails closed |
| `legacyOnly` test apply path                   | Enabled for tests/demo only                                     | Enabled for tests only               | Enabled for tests only                                                                                                              |
| Coverage gate (≥90% global + per-module)       | Enforced (`npm run test:coverage`)                              | Enforced                             | Not enforced — `npm test` only (operator disposition 2026-12-26; CI-produced/pending)                                               |

Disabled-capability causes: ADR 0014 §3 obligations (1)–(3) are not yet
proven — Windows replacement/move remain pathname-bound (`MoveFileExW`)
and POSIX `RENAME_EXCHANGE` is not identity-conditional with a
verify-to-unlink window. See `docs/decisions/0014-f6-os-primitive-selection-and-proof.md`
and `docs/dev/m1-5-coverage-evidence.md` (macOS disposition). `fs.symlinks`
was probed unsupported on the developer's Windows system
(`npm run capabilities:report`), so link-aware protections stay disabled
there.

## M1-A01–A09 mapping

| Case                                                                | Evidence on candidate revision                                                                                           | Status                                                                                |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| M1-A01 provider status / LiteLLM fallback                           | `tests/integration/provider-probe-routes.test.ts` (session/CSRF, 409 when unconfigured); full-suite PASS                 | Automated PASS                                                                        |
| M1-A02 malformed/duplicate events, mid-turn termination, local-only | `tests/unit/f6-6-m0-01-05-evidence.test.ts` (M0 evidence checklist); retry-dispatch / command-routes tests in full suite | Automated PASS (checklist-style M0 evidence)                                          |
| M1-A03 clone SSH/HTTPS, credential rejection                        | Clone tests in full suite; no live SSH/HTTPS clone run in this environment                                               | Automated PASS; live clone not demonstrated here                                      |
| M1-A04 M0 DB upgrade, multi-area board                              | `tests/integration/board-persistence.test.ts`, `auth-migrations.test.ts` (full suite PASS)                               | Automated PASS                                                                        |
| M1-A05 two disjoint writes, overlap, worker bound                   | `tests/unit/integration/m1-5-two-worker-demo.test.ts` (deterministic) + live demo below                                  | PASS (live, Windows)                                                                  |
| M1-A06 restart reconciliation, pause on unproven ownership          | `tests/integration/f6-4-startup-reconciliation.test.ts` (78/78, full suite PASS)                                         | Automated PASS                                                                        |
| M1-A07 conflicting child proposals, fresh review                    | Live demo: conflict on `app.txt` blocked, scoped resolution composed; deterministic demo test                            | PASS (live, Windows)                                                                  |
| M1-A08 exact-digest acceptance, exact bytes                         | Live demo: stale-digest refused, exact-digest apply 16 bytes exact; deterministic demo test                              | PASS (live, Windows; `legacyOnly` path only)                                          |
| M1-A09 M0 workflow, both CLIs disabled                              | `tests/unit/f6-6-m0-09-10-evidence.test.ts` + local-only retry-schedule tests in full suite                              | Automated PASS (checklist-style M0 evidence; no live both-CLIs-disabled run recorded) |

## M1a provider / onboarding smoke

- `tests/integration/provider-probe-routes.test.ts` — PASS (in subset above).
- `tests/integration/codex-windows-smoke.test.ts` — binary-gated
  (`describe.skip` when the Codex binary is absent); it was in the
  skipped file in the subset run, so **installed-auth read-only result
  was not demonstrated live in this run**. Claude installed-auth smoke:
  not run (no binary in this environment). Onboarding UI smoke: not
  separately run; covered by `tests/unit` onboarding tests in the full
  suite. These are recorded as unavailable-mode gaps, not passes.

## M1b two-worker evidence

`docs/second-deliverable-pack/tasks/m1-5-two-worker-demo.md` — live
Windows evidence: `npx tsx scripts/live-two-worker-demo/run-live-demo.ts`,
counts dispatched 4, interrupted 1, respawns 1, candidates 2, conflict on
`app.txt` blocked, scoped resolution, separate read-only reviewer via
LiteLLM, stale-digest refused, exact-byte apply (16 bytes). Deterministic
regression: `tests/unit/integration/m1-5-two-worker-demo.test.ts` PASS
(1 test, in subset above). Limitation: apply uses the documented
`legacyOnly` test path; production F6 apply stays fail-closed.

## Independent review outcome

- Coverage/typecheck iteration: review
  `b20e36b6-6cf4-449f-97ba-6781cdebf17d` **REVIEW_PASSED** at
  `08cfdf46e34d06d4907b0b8978bc2c41ed92c1f4` (0 findings). Prior failed
  reviews and their verified dispositions are recorded in the
  `m1-5-coverage-typecheck` handoff and in
  `docs/dev/m1-5-coverage-evidence.md`.
- Live-demo iteration: review `476fcaf735fc4c72a840a8c1e59ee19e`
  REVIEW_PASSED (after remediation of `74294b038987442e9ccac525a1a8ef1f`).
- ADR 0014 iteration: review `e5b126a1-4874-4bbe-a039-a0e05dead191`
  REVIEW_PASSED at `8fb9b67` — obligations (1)–(3) explicitly left open,
  production fail-closed.
- This M1-6 evidence document is itself subject to independent review
  (requested with this iteration); outcome recorded in the handoff.

## Go / no-go (M1-6.2)

- **M1a: GO (conditional)** — deterministic suite, coverage gate, provider
  probe and migration evidence pass on Windows and Linux; live
  installed-auth smoke for Codex/Claude and live SSH/HTTPS clone were not
  demonstrated in this environment (see above) — re-verify on a
  teammate machine with both CLIs installed before external release.
- **M1b: NO-GO for production F6 apply; GO for the team-execution demo /
  legacyOnly path only.** Two-worker conflict/recovery/acceptance is
  demonstrated live on Windows, but ADR 0014 §3 proof is incomplete and
  `getApplyBackend()` returns `null`. Rollout gate: production apply
  stays disabled (fail-closed) until a handle-bound primitive passes
  independent review; the enabled-mode matrix above must be rerun then.

## Recovery / restore procedure

- Failed upgrade: stop processes, `sqlite3 ./data/dev.sqlite "PRAGMA
wal_checkpoint(TRUNCATE);"` then `PRAGMA integrity_check;` before
  trusting/replacing anything (`docs/dev/development.md` § recovery).
- Corrupt/lost database: restore from a backup — the restore path
  validates integrity + schema metadata before replacing, keeps the
  original until the replacement is verified, and rolls back on failure.
  Backup interchange is exercised in CI (linux export / windows+linux
  import jobs, see CI links).
- Unresolved operations: startup reconciliation (`f6-4`) probes
  `intent`/`started`/`recovery_required` operations once, reconciles
  reservations/workspaces, and pauses the affected capability if
  ownership cannot be established (`docs/dev/f6-4-startup-reconciliation.md`).

## Limitations

- `npm run smoke:dist` fails locally on Windows ("IPv6 loopback server
  exited early") and CI `Test (windows-latest)` fails only at the same
  Smoke step; coverage step passes. Environment-specific, not a
  coverage/typecheck failure.
- `npm ci` blocks `koffi@3.5.1` install scripts by npm policy; ADR 0014
  fixtures still pass 19/19 on Windows (prebuilt bindings present).
- macOS result is CI-produced/pending (tests-only job).
- M1-A09 and M1-A02 evidence is checklist-style M0 evidence, not a live
  both-CLIs-disabled run; installed-auth CLI smoke and live clone not
  demonstrated in this environment.
