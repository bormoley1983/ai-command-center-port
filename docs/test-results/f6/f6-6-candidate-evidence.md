# F6-6 candidate-evidence checkpoint — PR #31

- Branch: `feat/f6-6-closeout`; PR #31.
- **Tested revision (candidate): `e1301e07553a3e517245c411114ab90e34dcc198`** — this
  checkpoint is documentation-only and changes no production code, so the checks
  below describe that revision exactly. Re-run before any merge decision.
- Criteria: `docs/first-deliverable-pack/development-plan.md` § Acceptance matrix
  (M0-01–M0-11) and F6-6 in `docs/first-deliverable-pack/f6-development-plan.md`.
- Prior slices reconciled: `docs/test-results/f6/f6-6-m0-01-05-evidence.md` (candidate
  `c81cddfc`), `docs/test-results/f6/f6-6-m0-06-08-evidence.md` (candidate `1298200a`),
  `docs/test-results/f6/f6-6-m0-09-10-evidence.md` (candidate `c069bedf`),
  `docs/test-results/f6/f6-6-m0-11-checklist.md`. Their test-file evidence remains the mapping;
  this checkpoint re-pins execution at the closeout candidate and does not
  re-claim any GAP they recorded.

## Platform

Windows 11 (win32/x64), Node `v26.15.1` (`.nvmrc` pins 26.12.1; engines
`>=26 <27`), npm `11.21.3` (engines `>=11.20.0`), Git `2.56.1.windows.1`.
All checks below were run locally on this host only — no three-platform CI run
at this candidate was observed (see Open items).

## Checks at the tested revision

| Check              | Command                                                               | Observed result                                                                                                                                       |
| ------------------ | --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Lint               | `npm run lint`                                                        | PASS (exit 0, `--max-warnings 0`)                                                                                                                     |
| Typecheck          | `npm run typecheck`                                                   | PASS (exit 0)                                                                                                                                         |
| Format             | `npm run format:check`                                                | PASS (all files Prettier-clean)                                                                                                                       |
| Coverage gate      | `npm run test:coverage`                                               | PASS — 133 files, **2808 passed, 10 skipped**; Lines 97.49%, Branches 94.08%, Functions 99.15%; `coverage:check`: all **158 production modules ≥90%** |
| Build              | `npm run build`                                                       | PASS (exit 0)                                                                                                                                         |
| Distribution smoke | `npm run smoke:dist`                                                  | PASS — `smoke:dist OK` (loopback bind, Host rejection in dev/test/production, IPv6 loopback)                                                          |
| Browser E2E        | `npm run test:e2e`                                                    | PASS — **84 passed** (chromium/firefox/webkit: auth, board, metrics, paths, retention, review-acceptance, runs, smoke)                                |
| Capabilities       | `npx tsx scripts/capability-report.mjs` (probed 2026-12-20T06:55:04Z) | PASS (exit 0) — see table below                                                                                                                       |
| Production audit   | `npm audit --omit=dev --audit-level=moderate`                         | PASS — 0 vulnerabilities                                                                                                                              |

## Capability status (Windows, this probe)

`fs.canonical-identity` supported; `fs.hardlinks` supported; `fs.symlinks`
**unsupported** (EPERM); `fs.case-sensitivity` supported (case-insensitive FS,
collisions refused by policy); `fs.reparse-detection` supported (junction
verified; other reparse types not verified); `process.spawn` supported;
`process.termination` supported; `process.detached-termination` supported;
`process.group-termination` supported; `process.containment` **unsupported**
(contained execution stays disabled); `tool.git` supported.
Linux/macOS probes: **not collected at this candidate** — GAP.

## Reconciled M0 matrix at the candidate

| Case  | Status at candidate | Basis / limit                                                                                                                                                                                                                     |
| ----- | ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M0-01 | PARTIAL             | API evidence verified in full suite; browser E2E now passes at candidate (84 tests incl. auth), but the fresh-install/host-reset narrative remains the prior slice record.                                                        |
| M0-02 | PARTIAL             | Windows integration verified; three-platform run GAP.                                                                                                                                                                             |
| M0-03 | PARTIAL             | Deterministic-fake half verified. **Real Windows LiteLLM demonstration: OPEN** (Gap D, `docs/dev/f6-human-gaps.md`).                                                                                                              |
| M0-04 | PARTIAL             | Policy/orchestration + Windows capability status verified; Linux/macOS GAP; containment unsupported.                                                                                                                              |
| M0-05 | PARTIAL             | Windows + synthetic/mocked fixtures verified; live Linux/macOS symlink/reparse GAP (Windows symlinks unsupported).                                                                                                                |
| M0-06 | PARTIAL             | API/state-transition verified. Provider-backed full-lifecycle browser E2E and usable browser triggering path GAP.                                                                                                                 |
| M0-07 | PARTIAL             | API/filesystem assertions verified; browser E2E passes at candidate generally, but the M0-07 Git/non-Git assertion run at this candidate is not separately recorded.                                                              |
| M0-08 | PARTIAL             | Fault-injection/digest tests verified; standalone recovered-path report GAP.                                                                                                                                                      |
| M0-09 | PARTIAL             | Windows classification/idempotency + durable-store reopen verified (148 targeted tests in prior slice, re-covered by full suite); executing a supported continuation exactly once after a real crash and Linux/macOS restart GAP. |
| M0-10 | PARTIAL             | Event-projection and retention API evidence verified; browser UI dashboard assertions and restore/deletion run at this candidate GAP.                                                                                             |
| M0-11 | OPEN                | Checklist only (`docs/test-results/f6/f6-6-m0-11-checklist.md`). **Offline Windows operator demo not performed**; deterministic CI substitute does not replace it.                                                                                |

No M0 case is claimed complete. The passing browser E2E at this candidate
improves confidence for M0-01/M0-07-adjacent flows but does not close any row
whose remaining gap is a real provider, real crash continuation, three-platform
run, or operator-run demonstration.

## Dependency / license inventory (production)

Pinned in `package.json` / `package-lock.json`; `npm audit --omit=dev` found 0
vulnerabilities at this candidate. All eight production dependencies carry MIT
licenses (verified from their `LICENSE` files in `node_modules` at this
revision): `@fastify/cookie` 11.1.5, `@fastify/static` 11.0.0, `fastify`
5.12.8, `pino` 9.14.0, `pino-pretty` 13.2.0, `react` 19.3.1, `react-dom`
19.3.1, `zod` 4.6.7. Dev-tooling advisories are triaged in `docs/backlog.md`.
Upstream source provenance remains in `docs/source-analysis/source-reference.md` /
`docs/source-analysis/port-map.md` / `docs/source-analysis/source-comparison.md` / `docs/source-analysis/source-reuse.md`.

## Open items (not claimed)

1. M0-03 real configured Windows LiteLLM demonstration.
2. M0-11 offline operator demo (internet disabled, local LiteLLM/model).
3. Unresolved browser gaps: provider-backed full-lifecycle E2E (M0-06),
   recovery-panel keyboard/narrow-viewport verification in a real browser
   (deferred to M0-11 per ADR 0020), M0-10 dashboard UI assertions.
4. Three-platform CI re-record at the closeout candidate (windows/ubuntu/macos
   in `.github/workflows/ci.yml`).
5. Whole-PR independent release review; this checkpoint's review is only for
   this evidence commit. Operator controls publication and merge.
