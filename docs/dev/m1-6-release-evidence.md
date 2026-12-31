# M1-6 — Release verification and handoff evidence

Candidate: branch `feat/m1-5-team-integration`, HEAD
`5e21c00f4b543945b2bb7ff6055fe47017515ccb` (tested code `d769b3a` — docs-only successor; see CI below), PR
[#33](https://github.com/bormoley1983/ai-command-center-port/pull/33)
merged into `develop` at `1d60f11`. **Handoff done.** [Release checks](overall-development-plan.md#1-close-the-m1-6-gaps) remain open.

## Candidate, lockfile, tools, providers

| Item                                    | Value                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Candidate commit                        | `5e21c00f4b543945b2bb7ff6055fe47017515ccb`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Package                                 | `ai-command-center-port` 0.1.0, `package-lock.json` lockfileVersion 3                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Node / npm (developer-run, Windows 11)  | v26.15.1 / 11.21.3                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Node / npm (Linux evidence, WSL Ubuntu) | v26.15.1 / 11.20.0                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Provider (live demo)                    | LiteLLM `http://192.168.100.49:4000`, model `glimmer:single-low`, key from environment only (never recorded)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| CI (new HEAD)                           | [CI Fast 51896196975](https://github.com/bormoley1983/ai-command-center-port/actions/runs/51896196975) — success; [CI 51896196756](https://github.com/bormoley1983/ai-command-center-port/actions/runs/51896196756) — ubuntu coverage gate, ubuntu Test, capability probes, E2E ubuntu, container smoke, backup interchange all success; `Test (windows-latest)` failed only at the Smoke step (fixed in remediation; local `smoke:dist` PASS). [CI Fast 51898360272](https://github.com/bormoley1983/ai-command-center-port/actions/runs/51898360272) at remediation HEAD — success; [CI 51898360290](https://github.com/bormoley1983/ai-command-center-port/actions/runs/51898360290) — failure (windows Test; see Limitations). Local full `npm run test:e2e` rerun at remediation-3: **93 passed**. CI 51906610109 at `375c977`: all 14 jobs success. CI 51911858738 at candidate `5e21c00`: **all 14 jobs success** (windows + ubuntu + macOS Test, E2E, capability probes, coverage gate, container smoke, backup interchange). |

## Clean-install verification (this HEAD, Windows)

| Check                        | Exact command                                                                                                                                                                                                                                                                                                                                                                                                                             | Result                                                                                                                                                                                                                                                                                                                                               |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Clean install                | `npm ci`                                                                                                                                                                                                                                                                                                                                                                                                                                  | exit 0 (npm warns `koffi@3.5.1` install scripts are blocked by policy — see Limitations)                                                                                                                                                                                                                                                             |
| Lint                         | `npm run lint`                                                                                                                                                                                                                                                                                                                                                                                                                            | PASS, exit 0                                                                                                                                                                                                                                                                                                                                         |
| Typecheck                    | `npm run typecheck` (`tsc --noEmit`)                                                                                                                                                                                                                                                                                                                                                                                                      | PASS, exit 0                                                                                                                                                                                                                                                                                                                                         |
| Format                       | `npm run format:check`                                                                                                                                                                                                                                                                                                                                                                                                                    | PASS, exit 0                                                                                                                                                                                                                                                                                                                                         |
| Build                        | `npm run build`                                                                                                                                                                                                                                                                                                                                                                                                                           | PASS, exit 0                                                                                                                                                                                                                                                                                                                                         |
| Full suite + coverage        | `npm run test:coverage`                                                                                                                                                                                                                                                                                                                                                                                                                   | PASS, exit 0 at `d769b3a` (Windows **and** Ubuntu/WSL, identical counts) — Test Files 198 passed \| 3 skipped (201); Tests 3652 passed \| 32 skipped (3684). Statements 97.16% (12578/12945), Branches 93.41% (9043/9680), Functions 99.03% (2162/2183), Lines 97.12% (12348/12713). Per-module gate: all 202 production modules meet 90% thresholds |
| M0/provider/migration subset | `npx vitest run tests/unit/f6-6-m0-01-05-evidence.test.ts tests/unit/f6-6-m0-06-08-evidence.test.ts tests/unit/f6-6-m0-09-10-evidence.test.ts tests/unit/integration/m1-5-two-worker-demo.test.ts tests/integration/provider-probe-routes.test.ts tests/integration/auth-migrations.test.ts tests/integration/f6-2-migration.test.ts tests/integration/f6-4-startup-reconciliation.test.ts tests/integration/codex-windows-smoke.test.ts` | PASS, exit 0 — 8 files passed, 1 skipped; 102 passed, 1 skipped                                                                                                                                                                                                                                                                                      |
| ADR 0014 fixtures            | `npx vitest run tests/integration/f6-adr0014-platform-backends.test.ts tests/integration/f6-adr0014-identity-probe.test.ts`                                                                                                                                                                                                                                                                                                               | PASS, 19/19                                                                                                                                                                                                                                                                                                                                          |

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
database — the registry applies only unapplied versions in order.
Verified by `tests/integration/m1-6-a04-populated-upgrade.test.ts`
(remediation-3): a populated v6 fixture (project, 2 cards, running
attempt) is upgraded through the full registry, a card is moved during
the running attempt, a third area is added, the process restarts, and
history / lifecycle / cursor continuity are asserted (PASS, 1 test).

## Feature / mode matrix

| Capability                                     | Windows                                                                             | Linux                                                                                      | macOS                                                                                                                               |
| ---------------------------------------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| Web UI, board, LiteLLM single-worker (M0)      | Supported                                                                           | Supported                                                                                  | Supported (tests-only CI job)                                                                                                       |
| Codex / Claude CLI adapters                    | **Disabled on this machine** — Codex 0.180.0 ≠ pinned 0.179.0; Claude not installed | Fixture-only — deterministic tests only, no installed-auth smoke (unavailable for release) | Fixture-only — deterministic tests only, no installed-auth smoke (unavailable for release)                                          |
| Team execution, two-worker demo                | Supported (live LiteLLM demo)                                                       | Deterministic tests only                                                                   | Deterministic tests only                                                                                                            |
| Identity-bound F6 apply backends (ADR 0014 §3) | **Disabled** — `getApplyBackend()` returns `null` (fail-closed)                     | **Disabled** — same fail-closed gate                                                       | **Disabled / not advertised** — `PosixApplyBackend` needs Linux `libc.so.6` + `renameat2`; `probePlatformApplyBackend` fails closed |
| `legacyOnly` test apply path                   | Enabled for tests/demo only                                                         | Enabled for tests only                                                                     | Enabled for tests only                                                                                                              |
| Coverage gate (≥90% global + per-module)       | Enforced (`npm run test:coverage`)                                                  | Enforced                                                                                   | Not enforced — `npm test` only (operator disposition 2026-12-26; CI-produced/pending)                                               |

Disabled-capability causes: ADR 0014 §3 obligations (1)–(3) are not yet
proven — Windows replacement/move remain pathname-bound (`MoveFileExW`)
and POSIX `RENAME_EXCHANGE` is not identity-conditional with a
verify-to-unlink window. See `docs/decisions/0014-f6-os-primitive-selection-and-proof.md`
and `docs/dev/m1-5-coverage-evidence.md` (macOS disposition). `fs.symlinks`
was probed unsupported on the developer's Windows system
(`npm run capabilities:report`), so link-aware protections stay disabled
there.

## M1-A01–A09 mapping

| Case                                                                | Evidence on candidate revision                                                                                                                                                                                                                                                                                                                                                                                                         | Status                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M1-A01 provider status / LiteLLM fallback                           | `tests/integration/provider-probe-routes.test.ts` (session/CSRF, 409 when unconfigured); full-suite PASS                                                                                                                                                                                                                                                                                                                               | **Partial** — fake/guards only                                                                                                                                                                                                                                                                                                                                                                          |
| M1-A02 malformed/duplicate events, mid-turn termination, local-only | `tests/unit/f6-6-m0-01-05-evidence.test.ts` (M0 evidence checklist); retry-dispatch / command-routes tests in full suite                                                                                                                                                                                                                                                                                                               | **Partial** — checklist-style M0 evidence only                                                                                                                                                                                                                                                                                                                                                          |
| M1-A03 clone SSH/HTTPS, credential rejection                        | No clone tests in the suite; no live SSH/HTTPS clone run in this environment                                                                                                                                                                                                                                                                                                                                                           | **Blocked** — live clone not demonstrated                                                                                                                                                                                                                                                                                                                                                               |
| M1-A04 M0 DB upgrade, multi-area board                              | `tests/integration/m1-6-a04-populated-upgrade.test.ts` (populated v6 → full registry, move during running attempt, restart, history/cursor continuity) + `board-persistence.test.ts`, `auth-migrations.test.ts`                                                                                                                                                                                                                        | **Partial** (remediation-6): suffix now compared exactly against `all.events.slice(preUpgradeSnapshot.length)` and the pending decision is asserted on kind, decision value and expected run version after restart. **Product blocker**: card reorder is not exposed by `UpdateCardInput` (no position field) — reorder during a run is not demonstrated; A04 stays Partial until reorder support lands |
| M1-A05 two disjoint writes, overlap, worker bound                   | `tests/unit/team/team.test.ts`: "starts two disjoint writers and queues an overlap"; "an overlap waits on the shared resource, then unblocks"; "a second team is blocked while the first holds the project"; "the writer limit of two is enforced"; "an independent M0 reservation is rejected while the team holds the project"; `team-unit.test.ts`: "concurrent ticks do not duplicate child creation"; live demo (overlap blocked) | **Partial** — disjoint-writer / overlap-queue traces deterministic-test only; live demo is same-file overlap                                                                                                                                                                                                                                                                                            |
| M1-A06 restart reconciliation, pause on unproven ownership          | `tests/integration/f6-4-startup-reconciliation.test.ts` (78/78); `team.test.ts`: "restart after completion creates no duplicate children"; `team-unit.test.ts`: "reconciliation_required is retained for later review" + ownership-pause cases                                                                                                                                                                                         | **Partial** — deterministic only; no live restart with active/queued/uncertain children                                                                                                                                                                                                                                                                                                                 |
| M1-A07 conflicting child proposals, fresh review                    | Live demo: conflict on `app.txt` blocked, scoped resolution, separate reviewer approved + `m1-5-attempt6`/`m1-5-attempt7` predecessor-bound conflict suites. Combined verification and fresh review are **not** established by attempt-21 (it checks plan revocation, digest mismatch and binding) — **unverified** in deterministic tests; live evidence is `legacyOnly`                                                              | **Partial** — conflict/scoped-resolution demo only; combined verification + fresh review unverified; release NO-GO pending M0/M1a                                                                                                                                                                                                                                                                       |
| M1-A08 exact-digest acceptance, exact bytes                         | Live demo: stale-digest refused, exact-digest apply 16 bytes + `m1-5-attempt21` (apply-time revalidation, changed-original refusal) / legacy apply gate suites; attempt-23 covers changed originals and retry following refusal. Partial-write recovery and retry attribution are **not** established by attempt-21/23 — unverified; `legacyOnly` path only                                                                            | **Partial** — exact-digest/changed-original refusal demonstrated; partial-write recovery + retry attribution unverified; production apply NO-GO                                                                                                                                                                                                                                                         |
| M1-A09 M0 workflow, both CLIs disabled                              | `tests/unit/f6-6-m0-09-10-evidence.test.ts` + local-only retry-schedule tests in full suite                                                                                                                                                                                                                                                                                                                                            | **Blocked** — checklist-style M0 evidence only; no live both-CLIs-disabled run                                                                                                                                                                                                                                                                                                                          |

## M1-A01–A03 controlled-fixture evidence (remediation-3)

`tests/unit/cli-contract-suite.test.ts`, `cli-provider-contract.test.ts`,
`codex-adapter.test.ts`, `codex-frames.test.ts`,
`tests/integration/provider-probe-routes.test.ts`,
`tests/unit/provider-probe.test.ts` — **420 tests across 14 files PASS**
(1 skipped) with the A04/A05–A08 batch. Per-case fixture links:

- A01 (absent/unauthenticated/incompatible + LiteLLM fallback):
  `cli-contract-suite` "reports unavailable providers distinctly while
  keeping LiteLLM usable", "fails closed when local-only is started
  externally", "never probes an external adapter for local-only";
  `provider-probe` session/CSRF + 409-when-unconfigured.
- A02 (malformed/duplicate/mid-turn/stale/uncertain/local-only):
  `cli-provider-contract` "rejects a duplicate approval request for the
  same grant without creating a second decision", "rejects stale
  decision revisions and wrong sessions", "records a decision durably
  across adapters", "distinguishes uncertain effects from stopped
  processes", "refuses to launch an external provider when the effective
  policy is local-only"; `codex-frames` malformed-frame handling;
  `cli-contract-suite` "rejects an uncertain retry instead of assuming
  success", "restores a stale lock only when its holder is gone".
- A03 (clone rejection/collision/cancellation/interrupted publish):
  No dedicated clone test file exists in the repository (the only clone
  reference is `tests/unit/provider-probe.test.ts`); clone
  rejection/collision/cancellation/interrupted-publish behaviour is
  therefore **blocked** — no automated case and no live SSH/HTTPS
  demonstration (no authorized live remote). Installed-auth read-only
  results for each enabled CLI remain **blocked** (Codex incompatible,
  Claude absent).

## M1a provider / onboarding smoke (remediation run, HEAD 1c04c0d)

- `tests/integration/provider-probe-routes.test.ts` — PASS (fake/provider
  configuration guards only; does not prove malformed-stream handling).
- `tests/integration/codex-windows-smoke.test.ts` with
  `CODEX_SMOKE_BINARY=.../OpenAI/Codex/bin/codex.exe` — **FAIL**:
  probe returned `incompatible-version` (installed codex-cli 0.180.0
  vs pinned `PINNED_CODEX_VERSION = '0.179.0'`). Expected fail-closed
  behaviour for a mismatched binary; Codex is **disabled on this
  machine** until the pin is re-verified and bumped.
- Claude: binary not installed — **disabled**.
- Onboarding browser flow: `npm run test:e2e:dev` PASS (1 test).
  Full `npm run test:e2e`: 92 passed, 1 failed (webkit metrics
  rejected-filter test); isolated rerun PASS — flaky, not counted as
  a clean full-matrix pass.
- Live HTTPS/SSH clone with credential rejection / collision /
  cancellation / interrupted-publish recovery: **not demonstrated**
  (no live remote); deterministic tests only.
- M1-A09 / M0-11: `docs/f6-6-m0-11-checklist.md` requires an operator
  run on Windows with internet disabled against a local LiteLLM/model.
  **Not performed** (disabling internet mid-session is not safe to
  automate here); `f6-6-m0-09-10-evidence.test.ts` only checks document
  text. Full M0 sign-off is **open**; both release gates stay NO-GO.

## M1b two-worker evidence (remediation rerun, HEAD 1c04c0d)

`npx tsx scripts/live-two-worker-demo/run-live-demo.ts` rerun on the
candidate (LiteLLM `http://192.168.100.49:4000`, model
`glimmer:single-low`, Node 26.15.1): **PASS** — dispatched 4,
interrupted 1, respawns 1, candidates 2 (child-a `TITLE-A`, child-b
`title-B`); conflict on `app.txt` blocked; scoped resolution composed
(revision `341e4abd…`); separate read-only reviewer approved; stale
digest refused (M1-A08); exact-byte apply 16 bytes. Aggregate
`5c2971b3-f98a-41a3-b59c-ecff1fe2101d`, digest
`5e2a515f2881040d63bacf6b209c998d0e7f4c5f6c7c7cf62d399958051725cf`.

Deterministic traces for the remaining A05–A08 behaviours:
`tests/unit/integration/m1-5-attempt{20,21,22,23,5,6,7}.test.ts` (preflight/lifecycle/crash reconciliation, dispatch provenance + apply revalidation, run/project binding, plan-then-apply split, forward migration v53, owner-only effects + predecessor-tree merges, predecessor enforcement / project ownership) plus
`m0-10-restore-drill.test.ts`, `backup-drill.test.ts`,
`m1-0-fixture-inventory.test.ts` — 35 tests across 7 files PASS in
the remediation run. Limitation: apply uses the documented
`legacyOnly` test path; production F6 apply stays fail-closed. The
earlier live run in `m1-5-two-worker-demo.md` was from starting HEAD
`8dd8a986`; the run above pins the remediated behaviour to this
candidate.

## Independent review outcome

- Coverage/typecheck iteration: review
  `b20e36b6-6cf4-449f-97ba-6781cdebf17d` **REVIEW_PASSED** at
  `5e21c00f4b543945b2bb7ff6055fe47017515ccb` (0 findings). Prior failed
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

- **M1a: NO-GO pending prerequisites.** Full M0 sign-off (M0-11
  offline operator run) is open; installed Codex is incompatible
  (0.180.0 vs pinned 0.179.0), Claude is absent, and live clone /
  malformed-stream / mid-turn-termination demonstrations were not
  performed. The deterministic suite and coverage gate pass, but do
  not substitute for these. Owner: operator (M0-11 run) + provider
  pin re-verification; rerun the enabled-mode matrix afterwards.
- **M1b: NO-GO (release) pending M0 and M1a.** Demo-only permission: the team-execution demo / legacyOnly path only; production F6 apply stays NO-GO. Two-worker conflict/recovery/acceptance is
  demonstrated live on Windows at this candidate, but ADR 0014 §3 proof
  is incomplete and `getApplyBackend()` returns `null`. Rollout gate:
  production apply stays disabled (fail-closed) until a handle-bound
  primitive passes independent review; the enabled-mode matrix must be
  rerun then.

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
  ownership cannot be established ([F6-4 startup reconciliation](https://github.com/bormoley1983/ai-command-center-port/blob/8f8223add6fdaf6d392f7f8a49f9d2f88208d521/docs/dev/f6-4-startup-reconciliation.md)).

- Invocation (entry points in `src/server/db/database.ts`): stop all
  writers first, then `backupDatabase(app, backupPath)` (VACUUM INTO)
  while the live app is open; close the app, then
  `restoreDatabase(backupPath, dbPath)` — it stages in a fresh per-restore `*.restore-staging-<pid>-<uuid>` directory beside the target (identity-checked via `realpath` + dev/inode against the source, target, staging and `-wal`/`-shm` sidecars, so symlinks, junctions, case variants and hard links are refused before any cleanup; earlier recovery copies are never deleted by a retry),
  validates integrity + schema/migration metadata read-only, refuses a
  live write lock, moves the original aside (never deletes) until the replacement rename succeeds, then removes the saved copy; each restore uses its own staging directory, so a retry never deletes an earlier recovery copy. Keep an independent backup outside the target directory until the restore is verified. Restart and re-run
  `runMigrations(app, allMigrations)`. Configured default path:
  `./data/dev.sqlite` (override `DB_PATH`).
- Destructive simulation is confined to the disposable drill fixture and run only via the exact copyable command:
  `npx vitest run tests/integration/m1-6-backup-restore-drill.test.ts` (PASS 17 passed | 4 skipped of 21 at `3f58134`, incl. reserved-path, empty-registry and non-prefix-history refusals; the 4 skips are Windows-incompatible symlink-alias cases). Never corrupt or remove an operator database manually.
- **Operator recovery (replaces the destination — not non-destructive):** `npx tsx scripts/restore-operator.ts --backup <backup.sqlite> --target <app.sqlite>` after stopping all writers. The command copies the backup once into a private staging directory, validates that copy's original migration history, migrates and verifies it (required tables + expected schema_version), installs that same snapshot, and only removes the retained original after the installed database reopens and passes verification. Three failure phases have distinct recovery behaviour. (1) Pre-install refusals (validation, identity, lock) leave the target untouched. (2) Installation failure after the original is moved aside (sidecar move or replacement rename): `restoreDatabase` attempts to move the saved original back; if that succeeds the previous database is restored, and if it fails the error reports the retained staging directory (`*.restore-staging-<pid>-<uuid>`) for manual restoration. (3) Post-install final-verification failure in the operator command: the retained original (and `-wal`/`-shm` sidecars) is rolled back into place via `restoreSavedOriginal`; if that rollback fails, the retained staging directory and saved-original path are reported in the error and the recovery files are left in place for manual restoration. In both rollback phases the main file is moved back before its sidecars, so a sidecar failure can leave the original and its sidecars split between the destination and the reported staging directory: preserve and inspect both locations before retrying, and do not assume the saved-original path still exists. The owned staging directory is removed on success and refusal. Keep an independent backup outside the target directory until verified. Exercised at `3f581345eda355b250ac54ece96819db7317d719` against a disposable database: an older (migration version 2) backup restored with marker `gap4-disposable` and schema_version 69.
- Candidate drill: `tests/integration/m1-6-backup-restore-drill.test.ts`
  (PASS 17 passed | 4 skipped of 21 at `3f58134`: corrupt-target restore, corrupt-backup refusal with target untouched, interrupted-restore stale-artifact recovery, restart round-trip, reserved-path preservation, empty-registry and non-prefix-history refusal) plus
  `tests/integration/m0-10-restore-drill.test.ts`
  PASS (remediation batch of 35 tests incl. `backup-drill.test.ts`):
  restores exact bytes after corruption/deletion, refuses tampered
  content-store bytes leaving the target untouched. Operator action on
  a reconciliation pause: investigate the recorded ownership evidence
  (recovery panel / audit events) and do not resume blindly.

## Limitations

- `npm run smoke:dist` **fixed in remediation**: root cause was not IPv6
  — every smoke child shared `./data/dev.sqlite`, so a SIGTERM-killed
  child's ownership lease (60s staleness) blocked the next child.
  `scripts/smoke-dist.mjs` now gives each child a fresh `DB_PATH`;
  `npm run smoke:dist` PASSes all 8 checks (incl. IPv6 `[::1]`).
  CI outcome at `9a76f93` (run 51898360290): `Test (windows-latest)` **success** (smoke fix verified), `Test (ubuntu-latest)` success, coverage gate success; `Test (macos-latest)` **failed** with 2 tests, both fixed in remediation-4: `tests/unit/codex-transport.test.ts` Windows-killer describe now `skipIf(process.platform !== 'win32')`, and `tests/unit/integration/m1-5-attempt7.test.ts` now `realpathSync`-normalises tmpdir paths (macOS `/var` -> `/private/var` symlink). Local reruns PASS (43 tests incl. restore drill). CI 51901270804 at `45f9851` confirms macOS Test + E2E + capability probes **success**, but its ubuntu coverage gate failed on `codex-transport.ts` branches 89.02% because the `skipIf` removed mocked terminateChild tests from Ubuntu coverage; the describe is therefore **un-skipped again** (fixtures mock `process.kill`/`spawnFn`, no real platform dependency) and verified PASS (28 tests) on both Windows and Ubuntu (WSL) — restoring the coverage without macOS breakage.
- Candidate coverage at `bc9644f`: `codex-transport.ts` 96.11% lines / 90.24% branches on **both** Windows and Ubuntu (WSL) full `npm run test:coverage` runs (3648 passed/32 skipped, 97.13% lines / 93.42% branches, all 202 modules ≥90%) — the Ubuntu gate regression from the `skipIf` is resolved. Linux-gated modules pass the per-platform gate on Ubuntu.
- Coverage reports: `npm run test:coverage` writes
  `coverage/coverage-summary.json` + `coverage-final.json` (git-ignored
  artefacts); the gate prints global metrics and the 202-module
  inventory result. The two Linux-gated modules
  (`identity-probe.ts`, `posix-apply-backend.ts`) are reported in
  `docs/dev/m1-5-coverage-evidence.md` (Linux: 97.95%/96.42% and
  100%/95.45% lines/branches).
- `npm ci` blocks `koffi@3.5.1` install scripts by npm policy; ADR 0014
  fixtures still pass 19/19 on Windows (prebuilt bindings present).
- macOS CI: `Test (macos-latest)` + E2E + capability probes **success** in run 51901270804 at `45f9851` (tests-only job; coverage gate on Windows/Ubuntu per operator disposition).
- M1-A09 and M1-A02 evidence is checklist-style M0 evidence, not a live
  both-CLIs-disabled run; installed-auth CLI smoke and live clone not
  demonstrated in this environment.
